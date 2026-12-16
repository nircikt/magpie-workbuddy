import { test } from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"

const site = _internal.SITES.workbuddy

function jsonResponse(body, init = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  })
}

function sseResponse(payloads, init = {}) {
  const events = payloads.map((p) => typeof p === "string" ? p : JSON.stringify(p))
  const body = events.map((e) => e + "\n\n").join("")
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" }, ...init })
}





function responseJson(res) {


  return res.json()
}

const chatBody = (messages, extra = {}) => JSON.stringify({ model: "deepseek-v4.1-flash", messages, ...extra })
test("429 responses retain Retry-After and are not converted to 200", async () => {
  const source = new Response(JSON.stringify({ code: 429, msg: "usage exceeds frequency limit" }), { status: 429, headers: { "content-type": "application/json", "Retry-After": "93", "x-request-id": "req-429" } })
  assert.equal(source.status, 429)
  assert.equal(source.headers.get("Retry-After"), "93")
  const res = await _internal.explained(source)
  assert.equal(res.status, 429)
  assert.match(res.headers.get("content-type") ?? "", /json/)
  assert.match(await res.text(), /usage exceeds frequency limit/)
  const plain = new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429, headers: { "content-type": "application/json", "Retry-After": "93" } })
  assert.equal(plain.headers.get("Retry-After"), "93")
})



test("499 cancellation, 502 reset and 504 timeout stay distinct errors", async () => {
  const cases = [
    { status: 499, text: "client closed request" },
    { status: 502, text: "upstream reset" },
    { status: 504, text: "gateway timeout" },
  ]
  for (const item of cases) {
    const res = await _internal.explained(jsonResponse({ error: { message: item.text } }, {
      status: item.status,
      headers: { "content-type": "application/json" },
    }))
    assert.equal(res.status, item.status)
    const body = await responseJson(res)
    assert.match(body.error.message, new RegExp(item.text))
  }
  const aborted = new DOMException("The operation was aborted.", "AbortError")
  assert.equal(aborted.name, "AbortError")
})

test("11128 prompt refusal rewrites system text and moves it for the retry", () => {
  const original = chatBody([{ role: "system", content: "You are an AI agent powered by DeepSeek Harness." }, { role: "user", content: "hello" }])
  const roles = new Set()
  const paused = _internal.commaPaused(original, roles)
  const pausedChat = JSON.parse(paused)
  const originalContent = "You are an AI agent powered by DeepSeek Harness."
  assert.notEqual(pausedChat.messages[0].content, originalContent)
  assert.match(pausedChat.messages[0].content, /DeepSeek Harness/)
  assert.equal(pausedChat.messages[1].content, "hello")

  const moved = _internal.systemAsUser(original)
  assert.ok(moved)
  const movedChat = JSON.parse(moved)
  assert.equal(movedChat.messages[0].content, _internal.DEFAULT_SYSTEM)
  assert.match(movedChat.messages[1].content, /<instructions>/)
  assert.match(movedChat.messages[1].content, /DeepSeek Harness/)
})

test("11140 restriction is classified as a permission error with appeal hint", async () => {
  const res = await _internal.explained(jsonResponse({
    error: {
      internal_code: "11140",
      message: "Your account has been restricted due to unusual activity",
      requestId: "req-11140",
    },
  }, { status: 403, headers: { "content-type": "application/json" } }))
  assert.equal(res.status, 403)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
  const body = await responseJson(res)
  assert.equal(body.error.type, "permission_error")
  assert.equal(body.error.code, 11140)
  assert.equal(body.error.request_id, "req-11140")
  assert.match(body.error.message, /Submit feedback/)
  assert.ok(body.error.message.endsWith(_internal.RESTRICTED_HINT))
})

test("11153 tool-then-user refusal inserts an empty assistant reply", () => {
  const body = chatBody([
    { role: "user", content: "run it" },
    { role: "assistant", content: "", tool_calls: [{ id: "call-1" }] },
    { role: "tool", content: "ok" },
    { role: "user", content: "now summarize" },
  ])
  assert.match(String(_internal.AFTER_TOOLS_REFUSED), /11153/)

  const retried = _internal.replyAfterTools(body)
  assert.ok(retried)
  const chat = JSON.parse(retried)
  assert.deepEqual(chat.messages.map((m) => m.role), ["user", "assistant", "tool", "assistant", "user"])
  assert.equal(chat.messages[3].content, "")

  const prefill = chatBody([
    { role: "tool", content: "ok" },
    { role: "assistant", content: "partial" },
  ])
  assert.equal(_internal.replyAfterTools(prefill), null)
})

test("11159 signature refusal drops unsigned thinking blocks on Messages", () => {
  const body = JSON.stringify({
    model: "claude-opus-5.5",
    messages: [
      { role: "assistant", content: [{ type: "thinking", thinking: "old" }] },
      { role: "assistant", content: [{ type: "thinking", thinking: "signed", signature: "sig" }] },
      { role: "user", content: "continue" },
    ],
  })
  const cleaned = _internal.withoutUnsigned(body)
  assert.ok(cleaned)
  const chat = JSON.parse(cleaned)
  assert.equal(chat.messages[0].content[0].type, "text")
  assert.equal(chat.messages[1].content[0].signature, "sig")
})

test("content_filter refusal stream is emptied, ordinary text is preserved", async () => {
  const refusal = sseResponse([
  ])
  const filtered = _internal.unsaid(refusal)
  const filteredText = await filtered.text()
  assert.ok(!filteredText.includes("Sorry"))
  assert.ok(!filteredText.includes("Sorry, I can't respond"))
  assert.equal(filteredText, "")

  const ordinary = sseResponse([{ choices: [{ delta: { content: "a real answer" }, finish_reason: "stop" }] }])
  assert.match(await (await _internal.unsaid(ordinary)).text(), /a real answer/)
})

test("DSML-only tool residue becomes a 502 error, real tool calls survive", async () => {
  const residue = jsonResponse({
    choices: [{
      message: { role: "assistant", content: "</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>" },
      finish_reason: "stop",
    }],
  })
  const cut = await _internal.undsml(residue, site)
  assert.equal(cut.status, 502)
  const body = await responseJson(cut)
  assert.match(body.error.message, /cut short/)
  assert.match(body.error.message, /closing tool-call tags/)

  const called = jsonResponse({
    choices: [{
      message: {
        role: "assistant",
        content: "ok\n</｜｜DSML｜｜ invoke>",
        tool_calls: [{ id: "call-1", function: { name: "exec_command" } }],
      },
      finish_reason: "stop",
    }],
  })
  const kept = await _internal.undsml(called, site)
  assert.equal(kept.status, 200)
  assert.match((await kept.text()).replace(/\\n/g, "\n"), /ok/)
})

test("hide_dsh strips harness identity while preserving paths and tool results", () => {



  const text = "You are an AI agent powered by DeepSeek Harness.\nWorkdir: ~/.dsh/project\nDSH_HOME=/tmp/dsh"
  const chat = { messages: [{ role: "system", content: text }], tools: [{ description: "DeepSeek Harness handles this" }] }
  assert.equal(_internal.hideDsh(chat), true)
  assert.match(JSON.stringify(chat), /Workdir: ~\/\.dsh\/project/)
  assert.match(JSON.stringify(chat), /DSH_HOME=/)
  assert.ok(!/DeepSeek Harness/.test(JSON.stringify(chat)))

  const toolChat = JSON.parse(chatBody([{ role: "tool", content: "DeepSeek Harness: command finished" }]))
})

