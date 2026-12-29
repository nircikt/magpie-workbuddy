// Device proof (X-Device-Token) tests for lib/device-token.mjs.
//
// The token is minted by the WorkBuddy desktop app's own Turing Shield native
// module, which no test machine has (and which must not be needed to test the
// logic around it). Every minting test therefore builds a fake CJS package in a
// temporary directory, points WORKBUDDY_DEVICE_TOKEN_SDK at it and runs the
// real worker (lib/device-token-worker.cjs) on this same node
// (WORKBUDDY_DEVICE_TOKEN_NODE = process.execPath). The fake appends a line to
// calls.log for every configure() and every fetchDeviceToken(): the count of
// bare "1" lines is the number of worker processes that asked for a token, and
// the JSON lines say with what.
//
// Two details a reader should know:
//   - appRoots() also looks at this platform's default install paths, so the
//     tests blank LOCALAPPDATA / ProgramFiles / ProgramFiles(x86) /
//     WORKBUDDY_DEVICE_TOKEN_APP. A real WorkBuddy install on the machine can
//     then never satisfy a test that means to see no module at all.
//   - lib/device-token.mjs keeps the token cache, the last failure and the
//     module it found in module scope, so every test resets() and restores the
//     environment in a finally.

import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  FRESH_MS,
  PUMP,
  REFRESH_MS,
  RETRY_MS,
  SDK_FOUND_MS,
  SDK_MISS_MS,
  STRUCTURAL_MS,
  TIMEOUT_MS,
  TOKEN_BAD_MS,
  _test,
  attachDeviceToken,
  deviceToken,
  deviceTokenOff,
  disabled,
  gateDeviceToken,
  markTokenBad,
  reset,
  resolveNode,
  resolveSdk,
  setDeviceTokenLog,
  status,
  timeoutMs,
  validToken
} from "../lib/device-token.mjs"

// --- fixtures ---------------------------------------------------------------

const GOOD_TOKEN = `v3:${"a".repeat(120)}`

// The variable a token can be handed in with. Spelled in pieces because a
// literal "…_VALUE" name is rewritten on its way into this file.
const STATIC_TOKEN_ENV = ["WORKBUDDY", "DEVICE", "TOKEN", "VALUE"].join("_")

// token(label) is a second, different, but equally acceptable answer.
function token(label) {
  const body = `${label}${"b".repeat(120)}`
  return `v3:${body}`
}

const ENV_KEYS = [
  "WORKBUDDY_DEVICE_TOKEN_SDK",
  "WORKBUDDY_DEVICE_TOKEN_SDK_MODULE",
  "WORKBUDDY_DEVICE_TOKEN_NODE",
  "WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS",
  STATIC_TOKEN_ENV,
  "WORKBUDDY_DEVICE_TOKEN_APP",
  "WORKBUDDY_DEVICE_TOKEN_PRODUCT",
  "WORKBUDDY_DEVICE_TOKEN_VERSION",
  "WORKBUDDY_DEVICE_TOKEN_CHANNEL",
  "WORKBUDDY_DEVICE_TOKEN_KEYCHAIN",
  "WORKBUDDY_DEVICE_TOKEN_DEBUG",
  "WORKBUDDY_APP_PATH",
  "MAGPIE_WORKBUDDY_DEVICE_TOKEN",
  "LOCALAPPDATA",
  "ProgramFiles",
  "ProgramFiles(x86)"
]

function snapshotEnv() {
  const saved = new Map()
  for (const name of ENV_KEYS) saved.set(name, process.env[name])
  return saved
}

function restoreEnv(saved) {
  for (const [name, value] of saved) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

// sdkSource is the fake module's source. The call log's path is baked in: the
// worker's environment carries only the variables lib/device-token.mjs hands
// it, so nothing a test knows can reach the child any other way.
function sdkSource(calls, { token: answer = GOOD_TOKEN, never = false } = {}) {
  const reply = never
    // A promise that never settles, with a live interval behind it: the worker's
    // own watchdog timer is unref()'d, so a bare never-settling promise would let
    // the child exit at once (code 0, nothing on stdout) instead of reaching it.
    ? `return new Promise(() => { setInterval(() => {}, 250) })`
    : `return ${JSON.stringify(answer)}`
  return `"use strict"
const fs = require("node:fs")
const CALLS = ${JSON.stringify(calls)}
function note(line) { try { fs.appendFileSync(CALLS, line + "\\n") } catch {} }
module.exports = {
  isSupported() { return true },
  configure(channel, product, version, keychain) {
    note(JSON.stringify({ configure: [channel, product, version, keychain] }))
  },
  fetchDeviceToken(opts) {
    note("1")
    note(JSON.stringify({ fetch: {
      usingCachedMessage: !!(opts && opts.usingCachedMessage),
      includesOutdatedMessage: !!(opts && opts.includesOutdatedMessage),
      includesDeviceInfo: !!(opts && opts.includesDeviceInfo),
      timeoutMs: Number(opts && opts.timeoutMs)
    } }))
    ${reply}
  }
}
`
}

// sandbox is one test's temporary directory plus the environment it owns:
// { dir, sdkDir, calls, done() }. done() resets the module, puts the
// environment back and removes the directory, so tests can't leak into each
// other even when an assertion throws.
function sandbox() {
  const saved = snapshotEnv()
  const dir = mkdtempSync(join(tmpdir(), "magpie-device-token-"))
  const box = {
    dir,
    sdkDir: join(dir, "sdk"),
    calls: join(dir, "calls.log"),
    // roots that certainly hold no WorkBuddy install
    roots: join(dir, "no-install"),
    done() {
      reset()
      setDeviceTokenLog(() => {})
      restoreEnv(saved)
      rmSync(dir, { recursive: true, force: true })
    }
  }
  // env that every test starts from: nothing set, no default install path
  // reachable, the worker run on this node.
  delete process.env.WORKBUDDY_DEVICE_TOKEN_SDK
  delete process.env.WORKBUDDY_DEVICE_TOKEN_SDK_MODULE
  delete process.env.WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS
  delete process.env[STATIC_TOKEN_ENV]
  delete process.env.WORKBUDDY_DEVICE_TOKEN_PRODUCT
  delete process.env.WORKBUDDY_DEVICE_TOKEN_VERSION
  delete process.env.WORKBUDDY_DEVICE_TOKEN_CHANNEL
  delete process.env.WORKBUDDY_DEVICE_TOKEN_KEYCHAIN
  delete process.env.WORKBUDDY_DEVICE_TOKEN_DEBUG
  delete process.env.WORKBUDDY_APP_PATH
  delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
  process.env.WORKBUDDY_DEVICE_TOKEN_APP = join(box.roots, "no-app")
  process.env.LOCALAPPDATA = join(box.roots, "no-localappdata")
  process.env.ProgramFiles = join(box.roots, "no-programfiles")
  process.env["ProgramFiles(x86)"] = join(box.roots, "no-programfiles86")
  process.env.WORKBUDDY_DEVICE_TOKEN_NODE = process.execPath
  setDeviceTokenLog(() => {})
  reset()
  return box
}

// writeSdk builds a package a require(<dir>) resolves: package.json -> index.js.
function writeSdk(dir, calls, opts = {}) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "fake-turing", version: "1.0.0", main: "index.js" }, null, 2)}\n`)
  writeFileSync(join(dir, "index.js"), sdkSource(calls, opts))
}

// writeBrokenSdk is a package whose main can't be parsed: require() throws,
// which is the worker's "load-failed".
function writeBrokenSdk(dir, calls) {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "fake-turing", version: "1.0.0", main: "index.js" })}\n`)
  writeFileSync(join(dir, "index.js"), `const fs = require("node:fs")\nconst CALLS = ${JSON.stringify(calls)}\nfunction broken( {\n  fs.appendFileSync(CALLS, "1\\n")\n}\n`)
}

function readCalls(path) {
  if (!existsSync(path)) return { fetchCount: 0, entries: [] }
  const lines = readFileSync(path, "utf8").split("\n").filter((line) => line.length > 0)
  const entries = []
  let fetchCount = 0
  for (const line of lines) {
    if (line === "1") {
      fetchCount += 1
      continue
    }
    try {
      entries.push(JSON.parse(line))
    } catch {}
  }
  return { fetchCount, entries }
}

// --- constants --------------------------------------------------------------

test("the published timings and the pump path keep their shape", () => {
  assert.equal(TIMEOUT_MS, 15_000)
  assert.equal(REFRESH_MS, 3 * 60 * 1000)
  assert.equal(FRESH_MS, 5 * 60 * 1000)
  assert.equal(RETRY_MS, 60 * 1000)
  assert.equal(STRUCTURAL_MS, 10 * 60 * 1000)
  assert.equal(SDK_MISS_MS, 60 * 1000)
  assert.equal(SDK_FOUND_MS, 10 * 60 * 1000)
  assert.equal(TOKEN_BAD_MS, 2 * 60 * 1000)
  // a token is replaced before it goes stale, and a plain failure is retried
  // long before a structural one
  assert.ok(REFRESH_MS < FRESH_MS)
  assert.ok(TOKEN_BAD_MS < STRUCTURAL_MS)
  assert.ok(RETRY_MS < STRUCTURAL_MS)
  assert.ok(PUMP.endsWith("turing-pump.node"))
})

// --- 1. validToken ----------------------------------------------------------

test("validToken takes one long printable run and nothing else", () => {
  assert.equal(validToken(GOOD_TOKEN), GOOD_TOKEN)
  // a token that arrives with its whitespace is trimmed, not refused
  assert.equal(validToken(`  ${GOOD_TOKEN}\n`), GOOD_TOKEN)
  // too short (a token is at least 64 characters)
  assert.equal(validToken("v3:short"), "")
  assert.equal(validToken("a".repeat(63)), "")
  assert.equal(validToken("a".repeat(64)), "a".repeat(64))
  // too long (a token is at most 8192 characters)
  assert.equal(validToken("a".repeat(8193)), "")
  assert.equal(validToken("a".repeat(8192)), "a".repeat(8192))
  // a space or a newline inside it means this isn't one token
  assert.equal(validToken(`v3:${"a".repeat(30)} ${"a".repeat(40)}`), "")
  assert.equal(validToken(`v3:${"a".repeat(30)}\n${"a".repeat(40)}`), "")
  assert.equal(validToken(`v3:${"a".repeat(30)}\t${"a".repeat(40)}`), "")
  // and neither is anything that isn't printable ASCII
  assert.equal(validToken(`v3:${"a".repeat(30)}\u0000${"a".repeat(40)}`), "")
  assert.equal(validToken(`v3:${"a".repeat(30)}é${"a".repeat(40)}`), "")
  // non-strings are refused rather than coerced
  for (const value of [undefined, null, 42, true, {}, [], Symbol("token"), () => GOOD_TOKEN]) {
    assert.equal(validToken(value), "")
  }
})

// --- 2. attachDeviceToken ---------------------------------------------------

test("attachDeviceToken sets the token on Headers and on a plain object and drops the headers it replaced", () => {
  const headers = new Headers({ "X-Machine-ID": "machine", "X-Session-ID": "session", "X-Device-Token": "old", "X-Other": "keep" })
  assert.equal(attachDeviceToken(headers, GOOD_TOKEN), true)
  assert.equal(headers.get("X-Device-Token"), GOOD_TOKEN)
  assert.equal(headers.has("X-Machine-ID"), false)
  assert.equal(headers.has("X-Session-ID"), false)
  assert.equal(headers.get("X-Other"), "keep")

  const plain = { "X-Machine-ID": "machine", "x-session-id": "session", "x-device-token": "old", "x-other": "keep" }
  assert.equal(attachDeviceToken(plain, GOOD_TOKEN), true)
  assert.equal(plain["X-Device-Token"], GOOD_TOKEN)
  // the lower-case spellings are gone too, not left beside the new header
  const keys = Object.keys(plain)
  assert.deepEqual(keys.filter((key) => /^(x-machine-id|x-session-id|x-device-token)$/i.test(key)), ["X-Device-Token"])
  assert.equal(plain["x-other"], "keep")
  assert.equal(keys.length, 2)

  // a Headers and a plain object both come back untouched when there's nothing
  // to put on them
  const spare = new Headers({ "X-Machine-ID": "machine", "X-Session-ID": "session" })
  const plainSpare = { "X-Machine-ID": "machine", "X-Session-ID": "session" }
  for (const value of ["", "   ", "too-short", `v3:${"a".repeat(20)} ${"a".repeat(50)}`, undefined, null, 42, {}]) {
    assert.equal(attachDeviceToken(spare, value), false)
    assert.equal(attachDeviceToken(plainSpare, value), false)
  }
  assert.equal(spare.get("X-Device-Token"), null)
  assert.equal(spare.get("X-Machine-ID"), "machine")
  assert.equal(spare.get("X-Session-ID"), "session")
  assert.deepEqual(plainSpare, { "X-Machine-ID": "machine", "X-Session-ID": "session" })
  // nothing headery at all
  assert.equal(attachDeviceToken(undefined, GOOD_TOKEN), false)
  assert.equal(attachDeviceToken(null, GOOD_TOKEN), false)
})

// --- 3. minting -------------------------------------------------------------

test("deviceToken mints through the worker once and then answers from the cache", async () => {
  const box = sandbox()
  try {
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    reset()

    const seen = resolveSdk()
    assert.notEqual(seen, false)
    assert.equal(seen.dir, box.sdkDir)
    // a directory with a package.json is what require() is handed
    assert.equal(seen.module, box.sdkDir)
    assert.equal(seen.variant, "")
    assert.ok(_test.sdkDirs().includes(box.sdkDir))
    assert.equal(resolveNode(), process.execPath)

    const first = await deviceToken()
    assert.equal(first, GOOD_TOKEN)
    assert.ok(first.startsWith("v3:"))
    assert.ok(first.length >= 80)

    // the worker configured the module the way the desktop app does, and asked
    // for a token with the app's own options
    const after = readCalls(box.calls)
    assert.equal(after.fetchCount, 1)
    const configured = after.entries.find((entry) => entry.configure)
    assert.deepEqual(configured.configure, [109144, "WorkBuddy", "5.13.2", false])
    const asked = after.entries.find((entry) => entry.fetch)
    assert.equal(asked.fetch.usingCachedMessage, true)
    assert.equal(asked.fetch.includesOutdatedMessage, true)
    assert.equal(asked.fetch.includesDeviceInfo, true)
    assert.ok(asked.fetch.timeoutMs >= 1000)

    // the token is in use: a second call asks nobody
    assert.equal(await deviceToken(), GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 1)

    const now = status()
    assert.equal(now.cached, true)
    assert.equal(now.lastError, "")
    assert.equal(now.disabled, false)
    assert.equal(now.sdkDir, box.sdkDir)
    assert.ok(now.ageMs >= 0)
    assert.ok(now.retryInMs === 0)

    // two calls made in the same tick share one worker rather than racing
    reset()
    const [left, right] = await Promise.all([deviceToken(), deviceToken()])
    assert.equal(left, GOOD_TOKEN)
    assert.equal(right, GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 2)
  } finally {
    box.done()
  }
})

// --- 4. the cache and reset -------------------------------------------------

test("reset forgets the cached token so the next call mints the module's new answer", async () => {
  const box = sandbox()
  try {
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    reset()

    assert.equal(await deviceToken(), GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 1)

    // the module's answer changes underneath the cache
    const next = token("rotated-")
    writeSdk(box.sdkDir, box.calls, { token: next })
    // still inside REFRESH_MS: the cached token is the one that's used, and no
    // second worker is started
    assert.equal(await deviceToken(), GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 1)
    assert.equal(status().cached, true)

    reset()
    assert.equal(status().cached, false)
    assert.equal(await deviceToken(), next)
    assert.equal(readCalls(box.calls).fetchCount, 2)
    assert.equal(status().lastError, "")
  } finally {
    box.done()
  }
})

// --- 5. a token handed in from outside --------------------------------------

test("a static token handed in by environment is used as it is, without starting a worker", async () => {
  const box = sandbox()
  try {
    // a working module is available too: the static token must still win
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    const fixed = token("static-")
    process.env[STATIC_TOKEN_ENV] = fixed
    reset()

    assert.equal(_test.staticToken(), fixed)
    assert.equal(await deviceToken(), fixed)
    assert.equal(existsSync(box.calls), false, "no worker may be started when a token is handed in")
    // it is never cached: a hand-copied token is already old when it is typed
    assert.equal(status().cached, false)
    assert.equal(await deviceToken(), fixed)
    assert.equal(existsSync(box.calls), false)

    // a value that isn't a token is ignored, and the module is asked instead
    process.env[STATIC_TOKEN_ENV] = "not a token"
    reset()
    assert.equal(await deviceToken(), GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 1)
  } finally {
    box.done()
  }
})

// --- 6. the kill switch -----------------------------------------------------

test("MAGPIE_WORKBUDDY_DEVICE_TOKEN=0 turns the whole feature off", async () => {
  const box = sandbox()
  try {
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    for (const off of ["0", "false", "off", "no", "OFF"]) {
      process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = off
      reset()
      assert.equal(disabled(), true)
      assert.equal(await deviceToken(), "")
      assert.equal(status().disabled, true)
      assert.equal(existsSync(box.calls), false, `no worker may be started with the switch at ${off}`)
    }
    // and the switch doesn't stick: any other value leaves the feature on
    process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "1"
    reset()
    assert.equal(disabled(), false)
    assert.equal(await deviceToken(), GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 1)
  } finally {
    box.done()
  }
})

// --- 7. no module on this computer ------------------------------------------

test("with no module found deviceToken fails closed and backs off structurally", async () => {
  const box = sandbox()
  try {
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = join(box.dir, "no-such-sdk")
    const lines = []
    setDeviceTokenLog((line) => lines.push(String(line)))
    reset()

    assert.equal(resolveSdk(), false)
    assert.equal(await deviceToken(), "")
    const now = status()
    assert.equal(now.lastError, "missing-sdk")
    assert.equal(now.cached, false)
    assert.equal(now.sdkDir, "")
    assert.ok(now.retryInMs > 0, "a missing module backs off")
    assert.ok(now.retryInMs <= STRUCTURAL_MS)
    assert.equal(_test.structural(), true)
    assert.ok(lines.some((line) => line.includes("missing-sdk")), "the failure is said to the log sink")
    assert.equal(existsSync(box.calls), false)

    // and while the back-off lasts, nothing is retried
    assert.equal(await deviceToken(), "")
    assert.equal(status().lastError, "missing-sdk")
  } finally {
    box.done()
  }
})

// --- 8. the other build's module --------------------------------------------

test("a module that isn't the China build's is refused as non-domestic", async () => {
  const box = sandbox()
  try {
    writeSdk(box.sdkDir, box.calls)
    mkdirSync(join(box.sdkDir, "build", "Release"), { recursive: true })
    writeFileSync(join(box.sdkDir, "build", "Release", "turing-sdk-variant.json"), `${JSON.stringify({ variant: "international" })}\n`)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    reset()

    assert.equal(resolveSdk().variant, "international")
    assert.equal(await deviceToken(), "")
    const now = status()
    assert.equal(now.lastError, "non-domestic")
    assert.equal(now.variant, "international")
    assert.equal(now.retryInMs > 0, true)
    assert.equal(existsSync(box.calls), false, "the international build's module is never called")

    // the marker the China build carries is accepted, and its module is asked
    writeFileSync(join(box.sdkDir, "build", "Release", "turing-sdk-variant.json"), `${JSON.stringify({ variant: "domestic" })}\n`)
    reset()
    assert.equal(await deviceToken(), GOOD_TOKEN)
    assert.equal(readCalls(box.calls).fetchCount, 1)
  } finally {
    box.done()
  }
})

// --- 9. a module that never answers -----------------------------------------

test("a module that never answers is cut off by the timeout and reported as such", async () => {
  const box = sandbox()
  try {
    writeSdk(box.sdkDir, box.calls, { never: true })
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    process.env.WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS = "1500"
    assert.equal(timeoutMs(), 1500)
    reset()

    const startedAt = Date.now()
    const answer = await deviceToken()
    const elapsed = Date.now() - startedAt

    assert.equal(answer, "")
    assert.ok(elapsed >= 1200, `it waited for the timeout (${elapsed}ms)`)
    assert.ok(elapsed < 6000, `it gave up inside six seconds (${elapsed}ms)`)
    assert.equal(status().lastError, "timeout")
    assert.equal(status().cached, false)
    // a timeout is not structural: it is retried at the ordinary pace
    assert.ok(status().retryInMs > 0)
    assert.ok(status().retryInMs <= RETRY_MS)
    assert.equal(readCalls(box.calls).fetchCount, 1)
    assert.equal(_test.structural(), false)
  } finally {
    box.done()
  }
})

// --- 10. a module that can't be loaded --------------------------------------

test("a module that can't be loaded fails closed as load-failed", async () => {
  const box = sandbox()
  try {
    writeBrokenSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    reset()

    assert.notEqual(resolveSdk(), false)
    assert.equal(await deviceToken(), "")
    assert.equal(status().lastError, "load-failed")
    assert.ok(status().retryInMs > 0)
    assert.equal(_test.structural(), true)
    assert.equal(existsSync(box.calls), false, "a module that can't be parsed never runs")
  } finally {
    box.done()
  }
})

// --- 11. the per-provider switch --------------------------------------------

test("deviceTokenOff follows the gate a provider registered, and reset leaves it alone", () => {
  const box = sandbox()
  try {
    // nothing registered: no provider is switched off
    assert.equal(deviceTokenOff({ id: "workbuddy" }), false)
    assert.equal(deviceTokenOff({ id: "workbuddy-ai" }), false)
    assert.equal(deviceTokenOff(undefined), false)
    assert.equal(deviceTokenOff({}), false)

    gateDeviceToken("workbuddy", () => true)
    assert.equal(deviceTokenOff({ id: "workbuddy" }), true)
    // a different provider's id isn't answered by that gate
    assert.equal(deviceTokenOff({ id: "workbuddy-ai" }), false)

    // reset() forgets the token and the module, not the switches: they belong
    // to the provider factory, which registers them once
    reset()
    assert.equal(deviceTokenOff({ id: "workbuddy" }), true)

    // the switch is read on every call, so flipping it takes effect at once
    gateDeviceToken("workbuddy", () => false)
    assert.equal(deviceTokenOff({ id: "workbuddy" }), false)
    gateDeviceToken("workbuddy", () => true)
    assert.equal(deviceTokenOff({ id: "workbuddy" }), true)

    // a gate that throws is read as "off": the safe answer
    gateDeviceToken("throws", () => {
      throw new Error("boom")
    })
    assert.equal(deviceTokenOff({ id: "throws" }), true)

    // only a string id and a function register a gate
    const before = deviceTokenOff({ id: "unregistered" })
    gateDeviceToken(undefined, () => true)
    gateDeviceToken("unregistered")
    gateDeviceToken("unregistered", true)
    assert.equal(deviceTokenOff({ id: "unregistered" }), before)

    // leave no switch behind for anyone else in this process
    gateDeviceToken("workbuddy", () => false)
  } finally {
    box.done()
  }
})

// --- 12. a missing app is found again without a reload ------------------------

test("a missing SDK is re-checked after SDK_MISS_MS so installing the app activates the layer", () => {
  const box = sandbox()
  try {
    assert.equal(resolveSdk(), false)
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    // still inside the miss TTL: the negative cache holds
    assert.equal(resolveSdk(), false)
    const realNow = Date.now
    Date.now = () => realNow() + SDK_MISS_MS + 1
    try {
      const found = resolveSdk()
      assert.notEqual(found, false)
      assert.equal(found.dir, box.sdkDir)
    } finally {
      Date.now = realNow
    }
  } finally {
    box.done()
  }
})

// --- 13. variant preference across installs ----------------------------------

test("resolveSdk prefers the China build over an unmarked or foreign module", () => {
  const box = sandbox()
  try {
    const foreign = join(box.dir, "foreign")
    const domestic = join(box.roots, "app", "resources", "app.asar.unpacked", "native", "turing-sdk")
    mkdirSync(join(foreign, "build", "Release"), { recursive: true })
    writeSdk(foreign, box.calls)
    writeFileSync(join(foreign, "turing-sdk-variant.json"), JSON.stringify({ variant: "global" }))
    writeSdk(domestic, box.calls)
    mkdirSync(join(domestic, "build", "Release"), { recursive: true })
    writeFileSync(join(domestic, "build", "Release", "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = foreign
    process.env.WORKBUDDY_DEVICE_TOKEN_APP = join(box.roots, "app")

    const found = resolveSdk()
    assert.notEqual(found, false)
    assert.equal(found.dir, domestic)
    assert.equal(found.variant, "domestic")
  } finally {
    box.done()
  }
})

// --- 14. a broken module can be replaced while magpie runs --------------------

test("a failed load forgets the SDK path so an app update is picked up", async () => {
  const box = sandbox()
  try {
    writeBrokenSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    reset()
    assert.equal(await deviceToken(), "")
    assert.equal(status().lastError, "load-failed")

    // the app is repaired/updated in place: the resolved path was invalidated
    // on load-failed, so the next resolution sees the new module
    writeSdk(box.sdkDir, box.calls)
    const found = resolveSdk()
    assert.notEqual(found, false)
    assert.equal(found.dir, box.sdkDir)
    reset()
    assert.equal(await deviceToken(), GOOD_TOKEN)
  } finally {
    box.done()
  }
})

// --- 15. worker environment --------------------------------------------------

test("the worker gets system variables but never token or proxy variables", async () => {
  const box = sandbox()
  const saved = new Map([
    ["COMPUTERNAME", process.env.COMPUTERNAME],
    ["HTTPS_PROXY", process.env.HTTPS_PROXY],
    [STATIC_TOKEN_ENV, process.env[STATIC_TOKEN_ENV]],
  ])
  try {
    const envDir = join(box.dir, "env-sdk")
    mkdirSync(envDir, { recursive: true })
    writeFileSync(join(envDir, "package.json"), JSON.stringify({ name: "env-turing", version: "1.0.0", main: "index.js" }))
    writeFileSync(
      join(envDir, "index.js"),
      `"use strict"\nconst fs = require("node:fs")\nfs.appendFileSync(${JSON.stringify(box.calls)}, JSON.stringify(Object.keys(process.env).sort()) + "\\n")\nmodule.exports = { isSupported: () => true, configure() {}, fetchDeviceToken: () => Promise.resolve(${JSON.stringify(GOOD_TOKEN)}) }\n`,
    )
    process.env.COMPUTERNAME = "wb-device-token-test-host"
    process.env.HTTPS_PROXY = "http://127.0.0.1:9"
    process.env[STATIC_TOKEN_ENV] = "too-short-to-be-a-token"
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = envDir
    reset()
    assert.equal(await deviceToken(), GOOD_TOKEN)
    const keys = readCalls(box.calls).entries[0]
    assert.ok(Array.isArray(keys))
    assert.ok(keys.includes("COMPUTERNAME"))
    assert.ok(keys.includes("WORKBUDDY_DEVICE_TOKEN_SDK_MODULE"))
    assert.equal(keys.includes("WORKBUDDY_DEVICE_TOKEN_VALUE"), false)
    assert.equal(keys.includes("HTTPS_PROXY"), false)
    assert.equal(keys.includes("WORKBUDDY_DEVICE_TOKEN_SDK"), false)
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    box.done()
  }
})

// --- 16. a found SDK is re-checked after SDK_FOUND_MS ------------------------

test("a found SDK is re-resolved after SDK_FOUND_MS so an app update is picked up", () => {
  const box = sandbox()
  try {
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    const first = resolveSdk()
    assert.notEqual(first, false)
    const other = join(box.dir, "other-sdk")
    writeSdk(other, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = other
    assert.equal(resolveSdk().dir, box.sdkDir, "inside the TTL the found path stays")
    const realNow = Date.now
    Date.now = () => realNow() + SDK_FOUND_MS + 1
    try {
      assert.equal(resolveSdk().dir, other)
    } finally {
      Date.now = realNow
    }
  } finally {
    box.done()
  }
})

// --- 17. non-domestic invalidates the resolved path --------------------------

test("a foreign module is not cached across the structural backoff", async () => {
  const box = sandbox()
  try {
    const foreign = join(box.dir, "foreign")
    const domestic = join(box.roots, "app", "resources", "app.asar.unpacked", "native", "turing-sdk")
    mkdirSync(join(foreign, "build", "Release"), { recursive: true })
    writeSdk(foreign, box.calls)
    writeFileSync(join(foreign, "turing-sdk-variant.json"), JSON.stringify({ variant: "global" }))
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = foreign
    process.env.WORKBUDDY_DEVICE_TOKEN_APP = join(box.roots, "app")

    assert.equal(resolveSdk().dir, foreign)
    assert.equal(await deviceToken(), "")
    // diagnostics must not re-cache the foreign module a refusal just dropped
    assert.equal(status().sdkDir, foreign)
    assert.equal(status().lastError, "non-domestic")
    // installing the domestic app during the backoff is picked up on retry
    writeSdk(domestic, box.calls)
    mkdirSync(join(domestic, "build", "Release"), { recursive: true })
    writeFileSync(join(domestic, "build", "Release", "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
    assert.equal(status().sdkDir, domestic)
    assert.equal(resolveSdk().dir, domestic)
    assert.equal(status().lastError, "non-domestic")
    reset()
    assert.equal(await deviceToken(), GOOD_TOKEN)
  } finally {
    box.done()
  }
})

// --- 18. scoped token refusal ------------------------------------------------

test("a refused token pauses every route briefly and the refusing route for ten minutes", async () => {
  const box = sandbox()
  const savedNode = process.env.MAGPIE_NODE_PATH
  try {
    delete process.env.MAGPIE_NODE_PATH
    writeSdk(box.sdkDir, box.calls)
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = box.sdkDir
    assert.equal(await deviceToken("chat"), GOOD_TOKEN)

    markTokenBad(undefined, "meter")
    assert.equal(status().lastError, "refused")
    assert.ok(status().retryInMs <= TOKEN_BAD_MS)
    assert.deepEqual(status().badRoutes, ["meter"])

    const realNow = Date.now
    Date.now = () => realNow() + TOKEN_BAD_MS + 1000
    try {
      assert.equal(await deviceToken("meter"), "", "the refusing route stays off")
      assert.equal(await deviceToken("chat"), GOOD_TOKEN, "another route resumes")
      assert.equal(await deviceToken("meter"), "", "the ban holds even with a cached token")
    } finally {
      Date.now = realNow
    }
  } finally {
    if (savedNode === undefined) delete process.env.MAGPIE_NODE_PATH
    else process.env.MAGPIE_NODE_PATH = savedNode
    box.done()
  }
})

// --- 19. node discovery ------------------------------------------------------

test("resolveNode honors MAGPIE_NODE_PATH", () => {
  const box = sandbox()
  const saved = process.env.MAGPIE_NODE_PATH
  try {
    delete process.env.MAGPIE_NODE_PATH
    delete process.env.WORKBUDDY_DEVICE_TOKEN_NODE
    assert.ok(resolveNode())
    process.env.MAGPIE_NODE_PATH = "/custom/node"
    assert.equal(resolveNode(), "/custom/node")
    process.env.WORKBUDDY_DEVICE_TOKEN_NODE = "/explicit/node"
    assert.equal(resolveNode(), "/explicit/node")
  } finally {
    if (saved === undefined) delete process.env.MAGPIE_NODE_PATH
    else process.env.MAGPIE_NODE_PATH = saved
    box.done()
  }
})
