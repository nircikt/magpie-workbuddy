import { after, before, beforeEach, test } from "node:test"
import assert from "node:assert/strict"

import { WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin, _internal as I } from "../index.mjs"
import { __setDeviceTokenHooks, reset as resetDeviceToken } from "../lib/device-token.mjs"
import { __setRemoteFetch, resetRemoteTokenState } from "../lib/turing-remote.mjs"

// Integration wiring for the Turing fail-closed guard (lib/turing-guard.mjs).
// Every test drives real source through the plugin's own fetch hook or the
// exported _internal helpers; all network calls are stubbed.

const CN = I.SITES.workbuddy
const AI = I.SITES["workbuddy-ai"]
const TOKEN = "v3:" + "a".repeat(120)
const CHAT_URL = "https://copilot.tencent.com/v2/chat/completions"
const CONFIG_URL = "https://copilot.tencent.com/v3/config"
const METER_PATH = "/billing/meter/get-user-resource-summary"
const TTS_URL = "https://copilot.tencent.com/v1/audio/speech"
const ASR_URL = "https://copilot.tencent.com/v1/audio/transcriptions"
const CHAT_BODY = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] })
const TTS_BODY = JSON.stringify({ model: "tts", input: "hi" })

const oauth = (uid = "u1") => ({
  type: "oauth", uid, access: "acc-" + uid, refresh: "ref-" + uid, source: "browser",
  domain: "copilot.tencent.com", expires: Date.now() + 3600_000,
})
const apiKey = () => ({ type: "api", source: "key", key: "ck_test_key_123456", access: "ck_test_key_123456" })
const okFetch = (seen) => async (url, init) => {
  if (seen) seen.push({ url: String(url), headers: new Headers(init?.headers ?? {}) })
  if (String(url).includes("/agenttool/v1/tts")) {
    return new Response(`event: audio\ndata: ${Buffer.from("pcm-bytes").toString("base64")}\n\n`, { status: 200 })
  }
  return new Response("ok", { status: 200 })
}

const ENV_KEYS = [
  "WORKBUDDY_TURING_FAIL_OPEN", "WORKBUDDY_DEVICE_TOKEN", "MAGPIE_WORKBUDDY_DEVICE_TOKEN",
  "WORKBUDDY_TURING_PER_ACCOUNT", "WORKBUDDY_DEVICE_TOKEN_VALUE", "WORKBUDDY_DEVICE_TOKEN_SDK",
  "WORKBUDDY_TURING_URL", "WORKBUDDY_TURING_KEY", "WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS",
]
const savedEnv = {}
const clearEnv = () => { for (const key of ENV_KEYS) delete process.env[key] }

async function harness(auth, fakeFetch, options = {}, site = CN) {
  const client = {
    auth: {
      get: async () => auth,
      set: async () => {},
      remove: async () => {},
      lock: async (_key, fn) => fn(undefined),
    },
    app: { log: () => Promise.resolve() },
  }
  const magpie = { option: (id, key) => (id === site.id ? options[key] : undefined) }
  const plugin = await (site === AI ? WorkBuddyAIAuthPlugin : WorkBuddyAuthPlugin)({ client, magpie, fetch: fakeFetch })
  return {
    plugin,
    loader: async () => plugin.auth.loader(async () => auth),
  }
}

const assertGuard503 = async (res, fakeCalls = 0) => {
  assert.equal(res.status, I.GUARD_STATUS)
  assert.equal(res.status, 503)
  assert.notEqual(res.status, 401)
  assert.equal(res.headers.get(I.SIGN_IN_HEADER), "kept")
  const body = await res.json()
  assert.equal(body.error.code, I.GUARD_CODE)
  assert.equal(body.error.type, "turing_token_unavailable")
  assert.match(body.error.message, /device token unavailable/i)
  assert.equal(fakeCalls, 0, "no bare request was sent")
}

before(() => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key]
  clearEnv()
})

after(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  __setDeviceTokenHooks(null)
  __setRemoteFetch()
  resetRemoteTokenState()
  resetDeviceToken()
})

beforeEach(() => {
  clearEnv()
  __setRemoteFetch()
  resetRemoteTokenState()
  resetDeviceToken()
  __setDeviceTokenHooks({ mint: async () => "" })
})

test("fail-closed option is CN-only, default false, with multilingual labels", async () => {
  const cn = await harness(oauth(), async () => new Response("{}"), {})
  const ai = await harness(oauth(), async () => new Response("{}"), {}, AI)
  const opt = cn.plugin.auth.options.find((o) => o.key === I.DEVICE_TOKEN_FAIL_CLOSED)
  assert.equal(I.DEVICE_TOKEN_FAIL_CLOSED, "device_token_fail_closed")
  assert.ok(opt)
  assert.equal(opt.default, false)
  assert.equal(typeof opt.label, "string")
  assert.equal(typeof opt.description, "string")
  assert.ok(opt.labels?.zh && opt.labels?.["zh-TW"])
  assert.ok(opt.descriptions?.zh && opt.descriptions?.["zh-TW"])
  assert.equal(ai.plugin.auth.options.some((o) => o.key === I.DEVICE_TOKEN_FAIL_CLOSED), false)
})

test("fail-closed + no token -> 503 turing_token_unavailable with X-Magpie-Sign-In: kept on chat/config/meter/speech", async () => {
  const seen = []
  const fakeFetch = async (url, init) => { seen.push(String(url)); return new Response("{}") }
  const { loader } = await harness(oauth("fail-1"), fakeFetch, { [I.DEVICE_TOKEN_FAIL_CLOSED]: true })
  const l = await loader()

  await assertGuard503(await l.fetch(CHAT_URL, { method: "POST", body: CHAT_BODY }), seen.length)
  await assertGuard503(await I.askWithDeviceToken(fakeFetch, CN, oauth("fail-1"), CONFIG_URL, {}, new Headers(), "config"), seen.length)
  await assertGuard503(await I.meterAsked(fakeFetch, CN, oauth("fail-1"), METER_PATH), seen.length)
  await assertGuard503(await I.askWithDeviceToken(fakeFetch, CN, oauth("fail-1"), CONFIG_URL, {}, {}, "config"), seen.length)

  // speech routes: TTS and ASR
  await assertGuard503(await l.fetch(TTS_URL, { method: "POST", body: TTS_BODY }), seen.length)
  const form = new FormData()
  form.append("file", new Blob(["RIFF"], { type: "audio/wav" }), "audio.wav")
  await assertGuard503(await l.fetch(ASR_URL, { method: "POST", body: form }), seen.length)
  assert.equal(seen.length, 0, "no outbound request was made on any route")
})

test("fail-open is the default: option false and no option preserve the legacy token-less request", async () => {
  for (const options of [{}, { [I.DEVICE_TOKEN_FAIL_CLOSED]: false }]) {
    resetRemoteTokenState()
    resetDeviceToken()
    const seen = []
    const fakeFetch = okFetch(seen)
    const { loader } = await harness(oauth("open-1"), fakeFetch, options)
    const l = await loader()
    const res = await l.fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
    assert.equal(res.status, 200)
    assert.equal(seen.find((s) => s.url === CHAT_URL).headers.get("x-device-token"), null)
    const cfg = await I.askWithDeviceToken(fakeFetch, CN, oauth("open-1"), CONFIG_URL, {}, new Headers(), "config")
    assert.equal(cfg.status, 200)
    const meter = await I.meterAsked(fakeFetch, CN, oauth("open-1"), METER_PATH)
    assert.equal(meter.status, 200)
    const tts = await l.fetch(TTS_URL, { method: "POST", body: TTS_BODY })
    assert.equal(tts.status, 200)
  }
})

test("escape hatches always restore fail-open even with device_token_fail_closed=true", async () => {
  const hatches = [
    { WORKBUDDY_TURING_FAIL_OPEN: "1" },
    { WORKBUDDY_DEVICE_TOKEN: "off" },
    { MAGPIE_WORKBUDDY_DEVICE_TOKEN: "off" },
    { OPTION: { device_token: false } },
  ]
  for (const hatch of hatches) {
    resetRemoteTokenState()
    resetDeviceToken()
    const { OPTION, ...env } = hatch
    Object.assign(process.env, env)
    const seen = []
    const fakeFetch = okFetch(seen)
    const { loader } = await harness(oauth("hatch-1"), fakeFetch, { [I.DEVICE_TOKEN_FAIL_CLOSED]: true, ...OPTION })
    const l = await loader()
    const res = await l.fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
    assert.equal(res.status, 200, `fail-open preserved for ${JSON.stringify(hatch)}`)
    assert.equal((await I.askWithDeviceToken(fakeFetch, CN, oauth("hatch-1"), CONFIG_URL, {}, new Headers(), "config")).status, 200)
    assert.equal((await I.meterAsked(fakeFetch, CN, oauth("hatch-1"), METER_PATH)).status, 200)
    assert.equal((await l.fetch(TTS_URL, { method: "POST", body: TTS_BODY })).status, 200)
    assert.ok(seen.length >= 4)
    clearEnv()
    __setDeviceTokenHooks({ mint: async () => "" })
  }
})

test("workbuddy-ai and API-key sessions are never fail-closed", async () => {
  const seen = []
  const fakeFetch = okFetch(seen)
  const ai = await harness(oauth("ai-1"), fakeFetch, { [I.DEVICE_TOKEN_FAIL_CLOSED]: true }, AI)
  assert.equal((await (await ai.loader()).fetch("https://www.workbuddy.ai/v2/chat/completions", { method: "POST", body: CHAT_BODY })).status, 200)
  assert.equal(seen.some((s) => s.url === "https://www.workbuddy.ai/v2/chat/completions"), true)

  seen.length = 0
  const keyed = await harness(apiKey(), fakeFetch, { [I.DEVICE_TOKEN_FAIL_CLOSED]: true }, CN)
  assert.equal((await (await keyed.loader()).fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })).status, 200)
  assert.equal(seen.some((s) => s.url === CHAT_URL), true)
  assert.equal((await I.askWithDeviceToken(fakeFetch, CN, apiKey(), CONFIG_URL, {}, new Headers(), "config")).status, 200)
  assert.equal((await I.meterAsked(fakeFetch, CN, apiKey(), METER_PATH)).status, 200)
})

test("401 bare-retry still works when fail-closed is off", async () => {
  __setDeviceTokenHooks({ mint: async () => TOKEN })
  const seen = []
  const fakeFetch = async (url, init) => {
    const h = new Headers(init?.headers ?? {})
    seen.push({ url: String(url), token: h.get("x-device-token") })
    const u = String(url)
    if ((u === CHAT_URL || u.endsWith(METER_PATH)) && h.get("x-device-token")) {
      return new Response("<html>401</html>", { status: 401, headers: { "content-type": "text/html" } })
    }
    return new Response("ok", { status: 200 })
  }
  const { loader } = await harness(oauth("bare-1"), fakeFetch, {})
  const res = await (await loader()).fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
  assert.equal(res.status, 200)
  const chats = seen.filter((s) => s.url === CHAT_URL)
  assert.equal(chats.length, 2)
  assert.equal(chats[0].token, TOKEN)
  assert.equal(chats[1].token, null)

  // the config/meter counterpart keeps the same one bare resend
  resetDeviceToken()
  __setDeviceTokenHooks({ mint: async () => TOKEN })
  seen.length = 0
  const meter = await I.meterAsked(fakeFetch, CN, oauth("bare-1"), METER_PATH)
  assert.equal(meter.status, 200)
  assert.equal(seen.length, 2)
  assert.equal(seen[0].token, TOKEN)
  assert.equal(seen[1].token, null)
})

test("WORKBUDDY_TURING_PER_ACCOUNT=1 selects per-account identity, default shared", async () => {
  __setDeviceTokenHooks(null)
  const bodies = []
  __setRemoteFetch(async (_url, init) => {
    bodies.push(JSON.parse(init?.body ?? "{}"))
    return new Response(JSON.stringify({ token: TOKEN }), { status: 200 })
  })
  process.env.WORKBUDDY_TURING_URL = "http://127.0.0.1:9/token"
  const seen = []
  const fakeFetch = okFetch(seen)
  const { loader } = await harness(oauth("alice"), fakeFetch, {})
  const l = await loader()

  // default: shared identity, no account field in the signing request
  await l.fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
  resetDeviceToken(); resetRemoteTokenState()
  const { loader: loader2 } = await harness(oauth("bob"), fakeFetch, {})
  await (await loader2()).fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
  assert.equal(I.perAccountEnabled(), false)
  assert.deepEqual(bodies, [{}, {}])

  // opt-in: each account gets its own identity key
  bodies.length = 0
  process.env.WORKBUDDY_TURING_PER_ACCOUNT = "1"
  assert.equal(I.perAccountEnabled(), true)
  resetDeviceToken(); resetRemoteTokenState()
  const { loader: loader3 } = await harness(oauth("alice"), fakeFetch, {})
  await (await loader3()).fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
  resetDeviceToken(); resetRemoteTokenState()
  const { loader: loader4 } = await harness(oauth("bob"), fakeFetch, {})
  await (await loader4()).fetch(CHAT_URL, { method: "POST", body: CHAT_BODY })
  assert.deepEqual(bodies, [{ account: "alice" }, { account: "bob" }])
  assert.equal(seen.filter((s) => s.url === CHAT_URL).length, 4)
})

test("_internal exposes guard wiring without removing existing keys", () => {
  for (const key of [
    "withTuringErrorResponse", "requireDeviceToken", "turingGuardEnabled", "gateDeviceToken",
    "attachDeviceTokenFor", "deviceToken", "deviceTokenOff", "meterAsked", "saveRenewed",
    "DEVICE_TOKEN_FAIL_CLOSED", "gateTuringFailClosed", "turingFailClosed", "guardActive",
    "withTuringGuard", "askWithDeviceToken", "TuringTokenUnavailableError", "shouldSendDeviceToken",
    "turingFailOpen", "deviceTokenDisabled", "GUARD_CODE", "GUARD_STATUS", "SIGN_IN_HEADER",
    "deviceTokenForAccount", "perAccountEnabled",
  ]) assert.equal(typeof I[key] !== "undefined", true, `missing _internal.${key}`)
  assert.equal(I.GUARD_CODE, "turing_token_unavailable")
  assert.equal(I.GUARD_STATUS, 503)
  assert.equal(I.SIGN_IN_HEADER, "X-Magpie-Sign-In")
})
