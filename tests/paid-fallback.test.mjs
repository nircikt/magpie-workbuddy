import { test } from "node:test"
import assert from "node:assert/strict"
import { gunzipSync } from "node:zlib"
import { _internal, WorkBuddyAIAuthPlugin } from "../index.mjs"

const RESET_S = 1798068547 // 2026-12-24 07:29:07 UTC+8
const REFUSAL = {
  code: 6004,
  msg: "usage exceeds frequency limit, but don't worry, your usage will reset at 2026-12-24 07:29:07 UTC+8, alternatively, you can switch to the other models to continue using it.",
  requestId: "req-6004",
  resetAt: RESET_S,
  extra: { resetAt: RESET_S },
}

test("resetAtOf reads the body's own instant and leaves a bare sentence alone", () => {
  assert.equal(_internal.resetAtOf(JSON.stringify(REFUSAL)), RESET_S * 1000)
  assert.equal(_internal.resetAtOf(JSON.stringify({ extra: { resetAt: RESET_S } })), RESET_S * 1000)
  assert.equal(_internal.resetAtOf(JSON.stringify({ resetAt: RESET_S * 1000 })), RESET_S * 1000)
  assert.ok(Number.isNaN(_internal.resetAtOf(REFUSAL.msg)))
  assert.ok(Number.isNaN(_internal.resetAtOf("")))
  assert.ok(Number.isNaN(_internal.resetAtOf("resetAt not json")))
})

test("resetOf prefers the body's instant over the sentence", () => {
  const fromBody = _internal.resetOf({ err: JSON.stringify(REFUSAL) })
  assert.equal(fromBody, RESET_S * 1000)
  const fromWords = _internal.resetOf({ err: REFUSAL.msg })
  assert.equal(fromWords, RESET_S * 1000)
  assert.ok(Number.isNaN(_internal.resetOf({ err: "no reset named here" })))
})

test("withModel rewrites the chat's model and refuses what it can't read", () => {
  const body = JSON.stringify({ model: "hy4flash-free", messages: [{ role: "user", content: "hi" }], stream: true })
  const switched = _internal.withModel(body, "hy4flash")
  assert.equal(JSON.parse(switched).model, "hy4flash")
  assert.equal(JSON.parse(switched).messages.length, 1)
  assert.equal(_internal.withModel("not json", "hy4flash"), null)
  assert.equal(_internal.withModel(JSON.stringify({ messages: [] }), "hy4flash"), null)
  assert.equal(_internal.withModel(body, ""), null)
})

test("FREQUENCY names a spent window and nothing else", () => {
  assert.ok(_internal.FREQUENCY.test(JSON.stringify(REFUSAL)))
  assert.ok(_internal.FREQUENCY.test(JSON.stringify({ code: 6003, msg: "rate limited" })))
  assert.ok(_internal.FREQUENCY.test("WorkBuddy: 您的使用量已超出频率限制，将在 … 重置"))
  assert.ok(!_internal.FREQUENCY.test(JSON.stringify({ code: 14003, msg: "model busy" })))
  assert.ok(!_internal.FREQUENCY.test(JSON.stringify({ code: 6021, msg: "queue.full" })))
  assert.ok(!_internal.FREQUENCY.test(JSON.stringify({ code: 14018, msg: "credits exhausted" })))
})

test("a 429 that names its reset goes out with Retry-After and the instant", async () => {
  const source = new Response(JSON.stringify(REFUSAL), { status: 429, headers: { "content-type": "application/json" } })
  const res = await _internal.explained(source)
  assert.equal(res.status, 429)
  const retry = Number(res.headers.get("Retry-After"))
  assert.ok(Number.isFinite(retry) && retry >= 1, `Retry-After ${res.headers.get("Retry-After")}`)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), new Date(RESET_S * 1000).toISOString())
  const body = await res.json()
  assert.equal(body.resetAt, RESET_S)
  assert.match(body.msg, /frequency limit/)
})

const bodyText = (init) => {
  const raw = init?.body ?? ""
  const bytes = typeof raw === "string" ? Buffer.from(raw) : raw instanceof ArrayBuffer ? Buffer.from(raw) : ArrayBuffer.isView(raw) ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.from(String(raw))
  const headers = new Headers(init?.headers ?? {})
  return headers.get("content-encoding") === "gzip" ? gunzipSync(bytes).toString("utf8") : bytes.toString("utf8")
}

test("rateCapLines reads the config's ModelRateLimitCap lines", async () => {
  const config = {
    code: 0,
    data: {
      models: [{ id: "hy4flash-free" }, { id: "hy4flash" }],
      productFeaturesConfig: {
        ModelRateLimitCap: {
          lines: [{ allowPaidSwitch: true, freeId: "hy4flash-free", paidId: "hy4flash" }],
        },
      },
    },
  }
  const fetchStub = async () => new Response(JSON.stringify(config), { status: 200, headers: { "content-type": "application/json" } })
  const lines = await _internal.rateCapLines(fetchStub, _internal.SITES["workbuddy-ai"], { access: "token", uid: "u", domain: "www.workbuddy.ai" })
  assert.equal(lines.length, 1)
  assert.equal(lines[0].paidId, "hy4flash")
})

// A spent free window answered as the paid id the config names: the same chat
// goes out once more, and the answer is the paid one's.
test("a spent free window is answered as the paid id the config names", async () => {
  const sent = []
  const fetchStub = async (input, init) => {
    const url = String(input)
    if (url.endsWith("/v3/config")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            models: [{ id: "hy4flash-free" }, { id: "hy4flash" }],
            productFeaturesConfig: { ModelRateLimitCap: { lines: [{ allowPaidSwitch: true, freeId: "hy4flash-free", paidId: "hy4flash" }] } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.endsWith("/v2/chat/completions")) {
      const body = JSON.parse(bodyText(init) || "{}")
      sent.push(body.model)
      if (body.model === "hy4flash-free") {
        return new Response(JSON.stringify(REFUSAL), { status: 429, headers: { "content-type": "application/json" } })
      }
      const chunk = { id: "1", model: body.model, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: "stop" }] }
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await WorkBuddyAIAuthPlugin({
    client: { auth: { async get() { return undefined }, async set() {}, async lock(_p, fn) { return await fn(undefined) }, recovering: new Set() }, app: { async log() {} } },
    magpie: { option: () => undefined },
    fetch: fetchStub,
  })
  const loader = await plugin.auth.loader(async () => ({ type: "oauth", access: "token", refresh: "refresh", uid: "u", accountId: "tester", domain: "www.workbuddy.ai", expires: Date.now() + 3600_000 }))
  const res = await loader.fetch("https://www.workbuddy.ai/v2/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "hy4flash-free", messages: [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "ping" }], stream: true, max_tokens: 16 }),
  })
  assert.equal(res.status, 200)
  assert.deepEqual(sent, ["hy4flash-free", "hy4flash"])
  const text = await res.text()
  assert.match(text, /pong/)
})

// A free model's window is spent, but the paid id has no credits to go on
// with: the free window's own refusal is the honest answer, not "credits
// exhausted" on a model the user picked because it was free.
test("a paid fallback turned away for credits keeps the free window's refusal", async () => {
  const sent = []
  const creditsOut = { code: 14018, msg: "Credits exhausted. WorkBuddy requires an active credit package even for 0-rate free models." }
  const fetchStub = async (input, init) => {
    const url = String(input)
    if (url.endsWith("/v3/config")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            models: [{ id: "hy4flash-free" }, { id: "hy4flash" }],
            productFeaturesConfig: { ModelRateLimitCap: { lines: [{ allowPaidSwitch: true, freeId: "hy4flash-free", paidId: "hy4flash" }] } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.endsWith("/v2/chat/completions")) {
      const model = JSON.parse(bodyText(init) || "{}").model
      sent.push(model)
      return model === "hy4flash-free"
        ? new Response(JSON.stringify(REFUSAL), { status: 429, headers: { "content-type": "application/json" } })
        : new Response(JSON.stringify(creditsOut), { status: 429, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: 0 }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await WorkBuddyAIAuthPlugin({
    client: { auth: { async get() { return undefined }, async set() {}, async lock(_p, fn) { return await fn(undefined) }, recovering: new Set() }, app: { async log() {} } },
    magpie: { option: () => undefined },
    fetch: fetchStub,
  })
  const loader = await plugin.auth.loader(async () => ({ type: "oauth", access: "token", refresh: "refresh", uid: "u", accountId: "tester", domain: "www.workbuddy.ai", expires: Date.now() + 3600_000 }))
  const res = await loader.fetch("https://www.workbuddy.ai/v2/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "hy4flash-free", messages: [{ role: "user", content: "ping" }], stream: true, max_tokens: 16 }),
  })
  assert.equal(res.status, 429)
  assert.deepEqual(sent, ["hy4flash-free", "hy4flash"])
  const text = await res.text()
  assert.match(text, /frequency limit/)
  assert.ok(!/Credits exhausted|14018|requires an active credit package/.test(text), text)
  assert.ok(Number(res.headers.get("Retry-After")) >= 1)
})

// With the switch off the 429 goes to the client as it came, with the instant.
test("with the fallback off the refusal goes to the client as it came", async () => {
  const sent = []
  const fetchStub = async (input, init) => {
    const url = String(input)
    if (url.endsWith("/v3/config")) {
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            models: [{ id: "hy4flash-free" }, { id: "hy4flash" }],
            productFeaturesConfig: { ModelRateLimitCap: { lines: [{ allowPaidSwitch: true, freeId: "hy4flash-free", paidId: "hy4flash" }] } },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )
    }
    if (url.endsWith("/v2/chat/completions")) {
      sent.push(JSON.parse(bodyText(init) || "{}").model)
      return new Response(JSON.stringify(REFUSAL), { status: 429, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const plugin = await WorkBuddyAIAuthPlugin({
    client: { auth: { async get() { return undefined }, async set() {}, async lock(_p, fn) { return await fn(undefined) }, recovering: new Set() }, app: { async log() {} } },
    magpie: { option: (_id, key) => (key === "paid_fallback" ? false : undefined) },
    fetch: fetchStub,
  })
  const loader = await plugin.auth.loader(async () => ({ type: "oauth", access: "token", refresh: "refresh", uid: "u", accountId: "tester", domain: "www.workbuddy.ai", expires: Date.now() + 3600_000 }))
  const res = await loader.fetch("https://www.workbuddy.ai/v2/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "hy4flash-free", messages: [{ role: "system", content: "You are a helpful assistant." }, { role: "user", content: "ping" }], stream: true, max_tokens: 16 }),
  })
  assert.equal(res.status, 429)
  assert.deepEqual(sent, ["hy4flash-free"])
  assert.ok(Number(res.headers.get("Retry-After")) >= 1)
})
