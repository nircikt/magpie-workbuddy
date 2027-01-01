import test from "node:test"
import assert from "node:assert/strict"
import http from "node:http"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  BACKOFF_BASE_MS,
  MAX_RESPONSE_BYTES,
  REMOTE_TOKEN_HARD_MS,
  REMOTE_TOKEN_TTL_MS,
  SIGNER_TIMEOUT_MS,
  TuringRemoteError,
  __setRemoteFetch,
  clientTimeoutMs,
  getRemoteToken,
  remoteTuringKey,
  remoteTuringUrl,
  resetRemoteTokenState,
  sanitize,
  signerTimeoutMs,
} from "../lib/turing-remote.mjs"
import {
  _test,
  deviceToken,
  deviceTokenForAccount,
  reset,
  resolveSdk,
  setDeviceTokenLog,
} from "../lib/device-token.mjs"

const REMOTE_TOKEN = "v3:" + "REMOTE-TEST-TOKEN-".repeat(5) + "END"
const ENV_KEYS = [
  "WORKBUDDY_TURING_URL",
  "WORKBUDDY_TURING_KEY",
  "WORKBUDDY_TURING_TIMEOUT_MS",
  "WORKBUDDY_TURING_PER_ACCOUNT",
  "WORKBUDDY_DEVICE_TOKEN_SDK",
  "WORKBUDDY_DEVICE_TOKEN_APP",
  "WORKBUDDY_APP_PATH",
  "WORKBUDDY_DEVICE_TOKEN_NODE",
  "WORKBUDDY_DEVICE_TOKEN_DEBUG",
  "MAGPIE_WORKBUDDY_DEVICE_TOKEN",
  "WORKBUDDY_DEVICE_TOKEN",
]

function saveEnv() {
  const saved = new Map()
  for (const k of ENV_KEYS) saved.set(k, process.env[k])
  return saved
}
function restoreEnv(saved) {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
}

function fakeFetch(handler) {
  let calls = 0
  const impl = async (url, init) => {
    calls++
    return handler(url, init, calls)
  }
  return { impl, count: () => calls }
}
function jsonResponse(body, status = 200) {
  const text = JSON.stringify(body)
  return { ok: status >= 200 && status < 300, status, text: async () => text }
}

async function startServer(handler) {
  const requests = []
  const server = http.createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    requests.push({ method: req.method, url: req.url, headers: req.headers, body })
    if (handler) return handler(req, res, requests.at(-1))
    res.writeHead(200, { "content-type": "application/json" })
    res.end(JSON.stringify({ ok: true, token: REMOTE_TOKEN, expiresAt: Date.now() + REMOTE_TOKEN_TTL_MS }))
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((r) => server.close(r)),
  }
}

test("remote URL normalization, key and timeouts", () => {
  assert.equal(remoteTuringUrl({}), "")
  assert.equal(remoteTuringUrl({ WORKBUDDY_TURING_URL: "http://127.0.0.1:4618/" }), "http://127.0.0.1:4618/token")
  assert.equal(remoteTuringUrl({ WORKBUDDY_TURING_URL: "http://127.0.0.1:4618/token" }), "http://127.0.0.1:4618/token")
  assert.throws(() => remoteTuringUrl({ WORKBUDDY_TURING_URL: "ftp://127.0.0.1:4618" }), TuringRemoteError)
  assert.equal(remoteTuringKey({ WORKBUDDY_TURING_KEY: "  secret  " }), "secret")
  assert.equal(clientTimeoutMs({}), 15_000)
  assert.equal(clientTimeoutMs({ WORKBUDDY_TURING_TIMEOUT_MS: "20000" }), 20_000)
  assert.equal(signerTimeoutMs({}), SIGNER_TIMEOUT_MS)
  assert.equal(signerTimeoutMs({ WORKBUDDY_TURING_TIMEOUT_MS: "20000" }), SIGNER_TIMEOUT_MS)
})

test("getRemoteToken appends /token, sends Bearer key, caches within 4 minutes, single-flight", async () => {
  const env = {
    WORKBUDDY_TURING_URL: "http://signer.local:4618",
    WORKBUDDY_TURING_KEY: "remote-test-key",
  }
  let now = 1_000_000
  const { impl, count } = fakeFetch(async (url, init) => {
    assert.equal(url, "http://signer.local:4618/token")
    assert.equal(init.method, "POST")
    assert.equal(init.headers.Authorization, "Bearer remote-test-key")
    assert.equal(init.body, "{}")
    await new Promise((r) => setTimeout(r, 5))
    return jsonResponse({ ok: true, token: REMOTE_TOKEN, expiresAt: now + REMOTE_TOKEN_TTL_MS })
  })
  resetRemoteTokenState()
  try {
    const [a, b] = await Promise.all([
      getRemoteToken({ env, fetchImpl: impl, now: () => now }),
      getRemoteToken({ env, fetchImpl: impl, now: () => now }),
    ])
    assert.equal(a.token, REMOTE_TOKEN)
    assert.equal(b.token, REMOTE_TOKEN)
    assert.equal(count(), 1, "concurrent callers share one mint")
    now += REMOTE_TOKEN_TTL_MS - 1
    const c = await getRemoteToken({ env, fetchImpl: impl, now: () => now })
    assert.equal(c.token, REMOTE_TOKEN)
    assert.equal(count(), 1, "cached inside the 4-minute TTL")
    now += 1
    await getRemoteToken({ env, fetchImpl: impl, now: () => now })
    assert.equal(count(), 2, "re-mints after the 4-minute TTL")
  } finally {
    resetRemoteTokenState()
    __setRemoteFetch()
  }
})

test("5-minute hard cap expires a token even when the server claims a longer expiresAt", async () => {
  const env = { WORKBUDDY_TURING_URL: "http://signer.local:4618" }
  let now = 1_000_000
  const { impl, count } = fakeFetch(async () => jsonResponse({ ok: true, token: REMOTE_TOKEN, expiresAt: now + 10 * 60_000 }))
  resetRemoteTokenState()
  try {
    const first = await getRemoteToken({ env, fetchImpl: impl, now: () => now })
    assert.ok(first.expiresAt <= now + REMOTE_TOKEN_HARD_MS)
    now += REMOTE_TOKEN_HARD_MS
    await getRemoteToken({ env, fetchImpl: impl, now: () => now })
    assert.equal(count(), 2)
  } finally {
    resetRemoteTokenState()
  }
})

test("failure backoff suppresses retries, sanitizes token-like error text, accepts value field", async () => {
  const env = { WORKBUDDY_TURING_URL: "http://signer.local:4618" }
  let now = 1_000_000
  const { impl, count } = fakeFetch(async () => jsonResponse({ ok: false, error: `leak ${REMOTE_TOKEN}` }, 500))
  resetRemoteTokenState()
  try {
    await assert.rejects(
      () => getRemoteToken({ env, fetchImpl: impl, now: () => now }),
      (e) => e instanceof TuringRemoteError && e.code === "http_error" && e.status === 500 && !e.message.includes(REMOTE_TOKEN),
    )
    now += BACKOFF_BASE_MS - 1
    await assert.rejects(
      () => getRemoteToken({ env, fetchImpl: impl, now: () => now }),
      (e) => e instanceof TuringRemoteError && e.code === "backoff" && e.retryInMs > 0,
    )
    assert.equal(count(), 1, "backoff avoids hammering the signer")
    now += BACKOFF_BASE_MS
    const okFetch = fakeFetch(async () => jsonResponse({ ok: true, value: REMOTE_TOKEN }))
    const got = await getRemoteToken({ env, fetchImpl: okFetch.impl, now: () => now })
    assert.equal(got.token, REMOTE_TOKEN)
  } finally {
    resetRemoteTokenState()
  }
  assert.ok(!sanitize(`Bearer ${REMOTE_TOKEN} ${REMOTE_TOKEN}`).includes(REMOTE_TOKEN))
})

test("bounded response reads and invalid token shapes produce typed errors", async () => {
  const env = { WORKBUDDY_TURING_URL: "http://signer.local:4618" }
  resetRemoteTokenState()
  try {
    resetRemoteTokenState()
    const huge = fakeFetch(async () => ({
      ok: true, status: 200,
      text: async () => "x".repeat(MAX_RESPONSE_BYTES + 1),
    }))
    await assert.rejects(
      () => getRemoteToken({ env, fetchImpl: huge.impl }),
      (e) => e instanceof TuringRemoteError && e.code === "response_too_large",
    )

    resetRemoteTokenState()
    const bad = fakeFetch(async () => jsonResponse({ ok: true, token: "short" }))
    await assert.rejects(
      () => getRemoteToken({ env, fetchImpl: bad.impl }),
      (e) => e instanceof TuringRemoteError && e.code === "invalid_token",
    )

    resetRemoteTokenState()
    await assert.rejects(
      () => getRemoteToken({ env: {}, fetchImpl: bad.impl }),
      (e) => e instanceof TuringRemoteError && e.code === "not_configured",
    )
  } finally {
    resetRemoteTokenState()
  }
})

test("Windows uninstall registry rows parse InstallLocation / DisplayVersion and prefer domestic 5.13+", () => {
  const rows = [
    { displayName: "WorkBuddy", displayVersion: "5.12.3", installLocation: "D:\\old\\workbuddy" },
    { displayName: "WorkBuddy 5.13.2", displayVersion: "5.13.2", uninstallString: '"D:\\apps\\WorkBuddy\\Uninstall WorkBuddy.exe" /currentuser' },
    { displayName: "WorkBuddy 5.14.2", displayVersion: "5.14.2", installLocation: '"D:\\new\\workbuddy"' },
    { displayName: "WorkBuddy AI", displayVersion: "5.13.4", installLocation: "D:\\ai\\workbuddy" },
    { displayName: "Other App", displayVersion: "1.0", installLocation: "D:\\other" },
  ]
  const parsed = _test.parseWindowsUninstallRows(rows)
  assert.equal(parsed.length, 3)
  assert.equal(parsed[0].version, "5.14.2")
  assert.equal(parsed[0].root, "D:\\new\\workbuddy")
  assert.equal(parsed[0].preferred, true)
  assert.equal(parsed[1].root, "D:\\apps\\WorkBuddy")
  assert.equal(parsed[2].preferred, false)
})

test("per-account identity is shared by default and opt-in via WORKBUDDY_TURING_PER_ACCOUNT=1", () => {
  const acct = { uid: "u1", accountId: "acct-1" }
  assert.equal(_test.perAccountEnabled({}), false)
  assert.equal(_test.identityKeyForAccount(acct, {}), "")
  assert.equal(_test.identityKeyForAccount(acct, { WORKBUDDY_TURING_PER_ACCOUNT: "1" }), "u1")
  assert.equal(_test.identityKeyForAccount({ accountId: "acct-1" }, { WORKBUDDY_TURING_PER_ACCOUNT: "1" }), "acct-1")
})

test("device-token.mjs falls back to remote signing only when configured and local SDK is absent", async () => {
  const saved = saveEnv()
  const dir = mkdtempSync(join(tmpdir(), "magpie-remote-test-"))
  delete process.env.WORKBUDDY_DEVICE_TOKEN_SDK
  process.env.WORKBUDDY_DEVICE_TOKEN_APP = join(dir, "no-app")
  process.env.WORKBUDDY_DEVICE_TOKEN_NODE = process.execPath
  setDeviceTokenLog(() => {})
  reset()
  resetRemoteTokenState()
  const srv = await startServer()
  try {
    // default: no URL configured, no SDK -> "" (existing behavior unchanged)
    assert.equal(await deviceToken(), "")

    // remote opt-in: URL set, no local SDK -> remote token
    process.env.WORKBUDDY_TURING_URL = srv.url
    process.env.WORKBUDDY_TURING_KEY = "remote-key"
    assert.equal(await deviceToken(), REMOTE_TOKEN)
    assert.equal(srv.requests.length, 1)
    assert.equal(srv.requests[0].headers.authorization, "Bearer remote-key")
    assert.equal(await deviceToken(), REMOTE_TOKEN)
    assert.equal(srv.requests.length, 1, "cached by the remote client")

    // per-account opt-in sends an account key to a capable signer
    delete process.env.WORKBUDDY_TURING_PER_ACCOUNT
    assert.equal(await deviceTokenForAccount({ uid: "u1" }), REMOTE_TOKEN)
    assert.equal(srv.requests.length, 1, "default shared identity")
    reset()
    process.env.WORKBUDDY_TURING_PER_ACCOUNT = "1"
    assert.equal(await deviceTokenForAccount({ uid: "u2" }), REMOTE_TOKEN)
    assert.equal(srv.requests.length, 2)
    assert.equal(JSON.parse(srv.requests[1].body).account, "u2")

    // an explicit local SDK takes precedence over the remote URL
    const sdk = join(dir, "sdk")
    mkdirSync(join(sdk, "build", "Release"), { recursive: true })
    writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "fake-turing", main: "index.js" }))
    writeFileSync(join(sdk, "index.js"), 'module.exports={isSupported(){return true},configure(){},fetchDeviceToken(){return "v3:' + "LOCAL-SDK-TOKEN-".repeat(5) + 'END"}}\n')
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = sdk
    process.env.WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS = "3000"
    reset()
    resetRemoteTokenState()
    const local = await deviceToken()
    assert.ok(local && local.startsWith("v3:LOCAL-SDK-TOKEN-"))
    assert.equal(srv.requests.length, 2, "remote service not called when the local SDK works")
    assert.equal(resolveSdk().dir, sdk)
  } finally {
    reset()
    resetRemoteTokenState()
    restoreEnv(saved)
    await srv.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
