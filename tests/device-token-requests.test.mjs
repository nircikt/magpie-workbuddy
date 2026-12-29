import { after, before, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal as I } from "../index.mjs"
import { status as deviceTokenStatus, gateDeviceToken, markTokenBad, reset } from "../lib/device-token.mjs"

// These tests drive the plugin's own request builders (the product config and
// the billing meter) with a stub fetch, so what is checked is the header that
// would really go out, not just the helper.
//
// The module the device token comes from is a stand-in: a CommonJS package
// that answers a token, written into a temporary directory and pointed at
// with WORKBUDDY_DEVICE_TOKEN_SDK. Nothing here needs WorkBuddy installed.

const TOKEN = "v3:" + "f".repeat(140)

function fakeSdk(root) {
  const dir = join(root, "sdk")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fake-turing", version: "1.0.0", main: "index.js" }))
  writeFileSync(
    join(dir, "index.js"),
    [
      '"use strict"',
      'const { appendFileSync } = require("node:fs")',
      "let configured = null",
      "module.exports = {",
      "  isSupported: () => true,",
      "  configure: (...args) => { configured = args },",
      `  fetchDeviceToken: () => { appendFileSync(${JSON.stringify(join(root, "calls.log"))}, JSON.stringify(configured) + "\\n"); return Promise.resolve(${JSON.stringify(TOKEN)}) },`,
      "}",
      "",
    ].join("\n"),
  )
  return dir
}

const site = (ai) => (ai ? I.SITES["workbuddy-ai"] : I.SITES.workbuddy)
const account = { access: "access-token-abc", uid: "uid-1", domain: "copilot.tencent.com", source: "oauth" }
const keyed = { key: "ck_1234567890", access: "ck_1234567890", uid: "anonymous_567890", source: "key" }

const SET = ["WORKBUDDY_DEVICE_TOKEN_SDK", "WORKBUDDY_DEVICE_TOKEN_NODE", "WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS", "WORKBUDDY_DEVICE_TOKEN_VALUE"]
const saved = {}
let root = ""

before(() => {
  root = mkdtempSync(join(tmpdir(), "wb-device-token-requests-"))
  for (const name of SET) saved[name] = process.env[name]
  process.env.WORKBUDDY_DEVICE_TOKEN_SDK = fakeSdk(root)
  process.env.WORKBUDDY_DEVICE_TOKEN_NODE = process.execPath
  delete process.env.WORKBUDDY_DEVICE_TOKEN_VALUE
  delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
  reset()
})

after(() => {
  for (const name of SET) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  reset()
  rmSync(root, { recursive: true, force: true })
})

const stubConfig = (seen) => async (url, init) => {
  seen.push({ url: String(url), headers: new Headers(init?.headers ?? {}) })
  return new Response(JSON.stringify({ data: { models: [] } }), { status: 200, headers: { "content-type": "application/json" } })
}

test("the China build's product config goes out with the device token", async () => {
  const seen = []
  await I.liveModels(stubConfig(seen), site(false), account)
  assert.equal(seen.length, 1)
  assert.match(seen[0].url, /\/v3\/config$/)
  assert.equal(seen[0].headers.get("x-device-token"), TOKEN)
  // the two headers the token replaced are not sent alongside it
  assert.equal(seen[0].headers.get("x-machine-id"), null)
  assert.equal(seen[0].headers.get("x-session-id"), null)
})

test("the international build's config goes out without one, and mints none", async () => {
  const seen = []
  await I.liveModels(stubConfig(seen), site(true), account)
  assert.equal(seen[0].headers.get("x-device-token"), null)
})

test("an API key's session is given no device token", async () => {
  const seen = []
  await I.liveModels(stubConfig(seen), site(false), keyed)
  assert.equal(seen[0].headers.get("x-device-token"), null)
})

test("the billing meter carries it on a sign-in, and never on a key", async () => {
  const seen = []
  const stub = async (url, init) => {
    seen.push({ url: String(url), headers: init?.headers ?? {} })
    return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
  }
  await I.meterAsked(stub, site(false), account, "/billing/meter/get-user-resource-summary")
  assert.equal(seen[0].headers["X-Device-Token"], TOKEN)
  assert.equal(seen[0].headers["X-Machine-ID"], undefined)

  const keyedSeen = []
  await I.meterAsked(async (url, init) => (keyedSeen.push(init?.headers ?? {}), new Response("{}", { status: 200 })), site(false), keyed, "/billing/meter/get-user-resource-summary")
  assert.equal(keyedSeen[0]["X-Device-Token"], undefined)
})

test("the provider switch turns it off for that provider only", async () => {
  const seen = []
  gateDeviceToken("workbuddy", () => true)
  try {
    await I.liveModels(stubConfig(seen), site(false), account)
    assert.equal(seen[0].headers.get("x-device-token"), null)
    // the other provider's gate was never set by this, so it is unaffected
    const other = []
    await I.liveModels(async (url, init) => {
      other.push(new Headers(init?.headers ?? {}))
      return new Response(JSON.stringify({ data: { models: [] } }), { status: 200 })
    }, site(false), account)
    assert.equal(other[0].get("x-device-token"), null)
  } finally {
    gateDeviceToken("workbuddy", () => false)
  }
  const back = []
  await I.liveModels(stubConfig(back), site(false), account)
  assert.equal(back[0].headers.get("x-device-token"), TOKEN)
})

test("a config 401 is asked once without the token before the token is blamed", async () => {
  const seen = []
  const stub = async (url, init) => {
    seen.push(new Headers(init?.headers ?? {}))
    if (seen.at(-1).get("x-device-token")) return new Response("401", { status: 401 })
    return new Response(JSON.stringify({ data: { models: [] } }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    await I.liveModels(stub, site(false), account)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].get("x-device-token"), TOKEN)
    assert.equal(seen[1].get("x-device-token"), null)
    assert.equal(deviceTokenStatus().lastError, "refused")
  } finally {
    reset()
  }
})

test("a config 401 that persists without the token stays a sign-in refusal", async () => {
  const seen = []
  const stub = async (url, init) => {
    seen.push(new Headers(init?.headers ?? {}))
    return new Response("401", { status: 401 })
  }
  try {
    await assert.rejects(() => I.liveModels(stub, site(false), account), /HTTP 401/)
    assert.equal(seen.length, 2)
    assert.equal(seen[0].get("x-device-token"), TOKEN)
    assert.equal(seen[1].get("x-device-token"), null)
    assert.notEqual(deviceTokenStatus().lastError, "refused")
  } finally {
    reset()
  }
})

test("the meter retries a 401 bare on plain-object headers too", async () => {
  const seen = []
  const stub = async (url, init) => {
    seen.push(init?.headers ?? {})
    if (seen.at(-1)["X-Device-Token"]) return new Response("401", { status: 401 })
    return new Response("{}", { status: 200 })
  }
  try {
    await I.meterAsked(stub, site(false), account, "/billing/meter/get-user-resource-summary")
    assert.equal(seen.length, 2)
    assert.equal(seen[0]["X-Device-Token"], TOKEN)
    assert.equal(seen[1]["X-Device-Token"], undefined)
    assert.equal(deviceTokenStatus().lastError, "refused")
  } finally {
    reset()
  }
})

test("a persistent meter 401 does not blame the token", async () => {
  const seen = []
  const stub = async (url, init) => (seen.push(init?.headers ?? {}), new Response("401", { status: 401 }))
  try {
    const res = await I.meterAsked(stub, site(false), account, "/billing/meter/get-user-resource-summary")
    assert.equal(res.status, 401)
    assert.equal(seen.length, 2)
    assert.equal(seen[1]["X-Device-Token"], undefined)
    assert.notEqual(deviceTokenStatus().lastError, "refused")
  } finally {
    reset()
  }
})

test("auth paths carry the token only when explicitly allowlisted", async () => {
  const path = "/v2/plugin/auth/token/refresh"
  assert.deepEqual(I.DEVICE_TOKEN_AUTH_PATHS(), [])
  assert.deepEqual(await I.authDeviceHeaders(site(false), account, path), {})
  process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS = path
  try {
    assert.deepEqual(I.DEVICE_TOKEN_AUTH_PATHS(), [path])
    const headers = await I.authDeviceHeaders(site(false), account, path)
    assert.equal(headers["X-Device-Token"], TOKEN)
    assert.deepEqual(await I.authDeviceHeaders(site(true), account, path), {})
    assert.deepEqual(await I.authDeviceHeaders(site(false), keyed, path), {})
    assert.deepEqual(await I.authDeviceHeaders(site(false), account, "/v2/other"), {})
  } finally {
    delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
    reset()
  }
})

test("a credits-exhausted 429 invalidates the cached credits read", async () => {
  let calls = 0
  const body = JSON.stringify({ code: 14018, msg: "Credits exhausted. WorkBuddy requires an active credit package even for 0-rate free models." })
  const res = await I.explained(new Response(body, { status: 429 }), "", () => { calls += 1 })
  assert.equal(res.status, 429)
  assert.equal(calls, 1)
  assert.match(await res.text(), /active credit package/)

  const ok = await I.explained(new Response("{}", { status: 200 }), "", () => { calls += 1 })
  assert.equal(ok.status, 200)
  assert.equal(calls, 1)
})

test("attachDeviceTokenFor answers whether a header went on", async () => {
  assert.equal(await I.attachDeviceTokenFor(site(false), account, {}), true)
  assert.equal(await I.attachDeviceTokenFor(site(true), account, {}), false)
  assert.equal(await I.attachDeviceTokenFor(site(false), keyed, {}), false)
})

test("a token the gateway refuses is dropped instead of being renewed over", async () => {
  // what the chat path says when the same request without the header was
  // answered: the token in hand goes, and the next ten minutes carry none
  assert.equal(await I.attachDeviceTokenFor(site(false), account, {}), true)
  markTokenBad("the gateway refused a request that carried it")
  assert.equal(deviceTokenStatus().lastError, "refused")
  assert.equal(deviceTokenStatus().cached, false)
  const headers = {}
  assert.equal(await I.attachDeviceTokenFor(site(false), account, headers), false)
  assert.equal(headers["X-Device-Token"], undefined)

  const seen = []
  await I.liveModels(stubConfig(seen), site(false), account)
  assert.equal(seen[0].headers.get("x-device-token"), null)

  // a new process, or the app updated, clears it again
  reset()
  const back = []
  await I.liveModels(stubConfig(back), site(false), account)
  assert.equal(back[0].headers.get("x-device-token"), TOKEN)
})
