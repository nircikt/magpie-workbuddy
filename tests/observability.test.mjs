// Observability and robustness checks added with 0.1.14:
//   - the 14018 credits-exhausted response header
//   - token-free mint/failure counters in device-token status()
//   - malformed error bodies must not crash explained()/resetAtOf()
//   - the macOS pump shell script and release workflow stay syntactically sound

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { _internal as I } from "../index.mjs"
import { status as deviceTokenStatus, reset } from "../lib/device-token.mjs"

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..")

test("a 14018 refusal carries X-Magpie-Credits-Exhausted and keeps the sign-in", async () => {
  const body = JSON.stringify({ code: 14018, msg: "Credits exhausted. WorkBuddy requires an active credit package even for 0-rate free models." })
  const res = await I.explained(new Response(body, { status: 429, headers: { "content-length": String(body.length) } }), "", () => {})
  assert.equal(res.headers.get("X-Magpie-Credits-Exhausted"), "1")
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(res.headers.get("content-length"), null)
  assert.match(await res.text(), /active credit package/)

  // a 14018 that needs no hint still gets the header on the pass-through path
  const plain = await I.explained(new Response(JSON.stringify({ code: 14018 }), { status: 429 }))
  assert.equal(plain.headers.get("X-Magpie-Credits-Exhausted"), "1")
  assert.equal(plain.headers.get("X-Magpie-Sign-In"), "kept")

  // unrelated errors do not set it
  const ok = await I.explained(new Response("{}", { status: 200 }))
  assert.equal(ok.headers.get("X-Magpie-Credits-Exhausted"), null)
})

test("malformed error bodies cannot crash explained() or fabricate reset headers", async () => {
  const fragments = [
    "", "null", "undefined", "0", "[]", "{}", "{", "}{", '"text"', "NaN", "Infinity",
    "true", "false", '{"code":"14018"}', '{"code":14018', '{"error":{"code":null}}',
    '{"error":{"internal_code":[]}}', '{"error":{"message":{"nested":true}}}',
    '{"msg":"resetAt=99999999999999"}', '{"resetAt":-1}', '{"resetAt":0}',
    '{"resetAt":"not-a-number"}', '{"code":6004,"msg":"429 resetAt=NaN"}',
    "¥§±".repeat(64), "\u0000".repeat(64), "A".repeat(8192),
  ]
  for (const b of fragments) {
    for (const status of [200, 400, 429, 500]) {
      const res = await I.explained(new Response(b, { status }))
      assert.ok(res instanceof Response)
      const ra = res.headers.get("Retry-After")
      if (ra !== null) assert.match(ra, /^\d+$/)
      const at = res.headers.get("X-WorkBuddy-Reset-At")
      if (at !== null) assert.ok(!Number.isNaN(Date.parse(at)))
      // no token or secret ever appears in the diagnostic header
      assert.equal(res.headers.get("X-Device-Token"), null)
    }
  }
})

test("device-token status counts mints and failure reasons without keeping tokens", async () => {
  const root = mkdtempSync(join(tmpdir(), "wb-device-counters-"))
  const sdk = join(root, "sdk")
  const saved = {}
  const keys = ["WORKBUDDY_DEVICE_TOKEN_SDK", "WORKBUDDY_DEVICE_TOKEN_NODE", "WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS"]
  try {
    mkdirSync(sdk, { recursive: true })
    writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "counter-sdk", main: "index.js" }))
    writeFileSync(join(sdk, "index.js"), '"use strict"; module.exports = { isSupported: () => true, configure: () => {}, fetchDeviceToken: () => Promise.resolve("v3:" + "a".repeat(140)) }')
    for (const k of keys) saved[k] = process.env[k]
    process.env.WORKBUDDY_DEVICE_TOKEN_SDK = sdk
    process.env.WORKBUDDY_DEVICE_TOKEN_NODE = process.execPath
    delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
    reset()
    const before = deviceTokenStatus()
    assert.equal(before.mintCount, 0)
    assert.deepEqual(before.failureCounts, {})

    const { deviceToken } = await import("../lib/device-token.mjs")
    const token = await deviceToken()
    assert.equal(typeof token, "string")
    assert.ok(token.length > 140)
    const after = deviceTokenStatus()
    assert.equal(after.mintCount, 1)
    assert.deepEqual(after.failureCounts, {})
    assert.ok(!JSON.stringify(after).includes(token))
    assert.ok(!JSON.stringify(after).includes("a".repeat(140)))
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
    reset()
    rmSync(root, { recursive: true, force: true })
  }
})

test("release workflow triggers on tags and macOS pump script parses cleanly", () => {
  const yml = readFileSync(join(ROOT, ".github", "workflows", "release.yml"), "utf8")
  assert.match(yml, /tags: \['v\*'\]/)
  assert.match(yml, /verify-release\.mjs/)
  assert.match(yml, /gh release create/)
  const sh = join(ROOT, "scripts", "build-turing-pump.sh")
  try {
    execFileSync("bash", ["-n", sh], { stdio: "ignore" })
  } catch (error) {
    if (error.code === "ENOENT") return // bash not installed on this host
    throw error
  }
})
