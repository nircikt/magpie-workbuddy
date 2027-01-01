import test from "node:test"
import assert from "node:assert/strict"

import {
  GUARD_CODE,
  GUARD_STATUS,
  TuringTokenUnavailableError,
  deviceTokenDisabled,
  requireDeviceToken,
  shouldSendDeviceToken,
  turingFailOpen,
  turingGuardEnabled,
  turingUnavailableResponse,
  withTuringErrorResponse,
} from "../lib/turing-guard.mjs"

const cn = { id: "workbuddy", ai: false }
const ai = { id: "workbuddy-ai", ai: true }
const oauth = { type: "oauth", source: "browser", uid: "u1" }
const key = { type: "api", source: "key", key: "ck_test_key" }

test("TuringTokenUnavailableError is a typed 503 with the guard code", () => {
  const e = new TuringTokenUnavailableError("sdk missing")
  assert.equal(e.name, "TuringTokenUnavailableError")
  assert.equal(e.status, GUARD_STATUS)
  assert.equal(e.code, GUARD_CODE)
  assert.match(e.message, /device token unavailable/i)
  assert.match(e.message, /WORKBUDDY_TURING_URL/)
})

test("withTuringErrorResponse returns a 503 JSON with X-Magpie-Sign-In: kept, never a bare 401", async () => {
  const wrapped = withTuringErrorResponse(async () => {
    throw new TuringTokenUnavailableError("Turing Shield SDK unavailable or mint failed")
  }, { site: cn })
  const res = await wrapped("https://copilot.tencent.com/v2/chat/completions", {})
  assert.equal(res.status, 503)
  assert.notEqual(res.status, 401)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  const body = await res.json()
  assert.equal(body.error.code, "turing_token_unavailable")
  assert.equal(body.error.type, "turing_token_unavailable")
  assert.match(body.error.message, /device token unavailable/i)
})

test("withTuringErrorResponse passes through normal responses and rethrows other errors", async () => {
  const ok = withTuringErrorResponse(async () => new Response("ok"))
  const res = await ok("x", {})
  assert.equal(res.status, 200)
  assert.equal(await res.text(), "ok")

  const other = withTuringErrorResponse(async () => { throw new Error("boom") })
  await assert.rejects(() => other("x", {}), /boom/)
})

test("fail-open escape hatches: WORKBUDDY_TURING_FAIL_OPEN=1 and WORKBUDDY_DEVICE_TOKEN=off", async () => {  assert.equal(turingFailOpen({}), false)
  assert.equal(turingFailOpen({ WORKBUDDY_TURING_FAIL_OPEN: "1" }), true)
  assert.equal(turingFailOpen({ WORKBUDDY_TURING_FAIL_OPEN: "yes" }), true)
  assert.equal(deviceTokenDisabled({ WORKBUDDY_DEVICE_TOKEN: "off" }), true)
  assert.equal(deviceTokenDisabled({ MAGPIE_WORKBUDDY_DEVICE_TOKEN: "0" }), true)
  assert.equal(turingGuardEnabled({ env: { WORKBUDDY_TURING_FAIL_OPEN: "1" } }), false)
  assert.equal(turingGuardEnabled({ env: { WORKBUDDY_DEVICE_TOKEN: "off" } }), false)
  assert.equal(turingGuardEnabled({ enabled: false }), false)
  assert.equal(turingGuardEnabled({}), true)

  for (const env of [{ WORKBUDDY_TURING_FAIL_OPEN: "1" }, { WORKBUDDY_DEVICE_TOKEN: "off" }]) {
    const wrapped = withTuringErrorResponse(async () => {
      requireDeviceToken("", { env })
      return new Response("legacy")
    }, { env })
    assert.equal((await wrapped("x", {})).status, 200, "escape hatches keep the legacy token-less path")
  }
})

test("shouldSendDeviceToken mirrors gateDeviceToken's CN / non-API-key scope", () => {
  assert.equal(shouldSendDeviceToken(cn, oauth), true)
  assert.equal(shouldSendDeviceToken(ai, oauth), false)
  assert.equal(shouldSendDeviceToken(cn, key), false)
  assert.equal(shouldSendDeviceToken(cn, null), false)
  assert.equal(shouldSendDeviceToken({ ...cn, device_token: false }, oauth), false)
  assert.equal(shouldSendDeviceToken({ ...cn, options: { device_token: false } }, oauth), false)
  assert.equal(shouldSendDeviceToken(cn, oauth, { WORKBUDDY_DEVICE_TOKEN: "off" }), false)
})

test("requireDeviceToken fails closed by default and lets non-guarded sites through", () => {
  assert.throws(() => requireDeviceToken("", { site: cn, account: oauth }), TuringTokenUnavailableError)
  assert.equal(requireDeviceToken("v3:" + "a".repeat(80)), "v3:" + "a".repeat(80))
  assert.equal(requireDeviceToken("", { site: ai, account: oauth }), "")
  assert.equal(requireDeviceToken("", { site: cn, account: key }), "")
})

test("turingUnavailableResponse builds the same 503 body as the wrapper", async () => {
  const res = turingUnavailableResponse(new TuringTokenUnavailableError("no sdk"))
  assert.equal(res.status, 503)
  assert.equal(res.headers.get("x-magpie-sign-in"), "kept")
  assert.equal((await res.json()).error.code, "turing_token_unavailable")
})
