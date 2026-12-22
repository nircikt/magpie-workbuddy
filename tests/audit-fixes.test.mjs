import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkBuddyAuthPlugin, _internal as I } from "../index.mjs"

const site = I.SITES.workbuddy
const auth = { type: "oauth", uid: "audit-user", access: "access-audit", refresh: "refresh-audit-long-enough", source: "browser", expires: Date.now() + 3600_000 }
const client = { auth: { get: async () => auth, set: async () => {}, remove: async () => {}, lock: async (_key, fn) => fn() } }

const json = (body, init = {}) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init })
const sse = (events, sep = "\n\n") => new Response(events.map((e) => typeof e === "string" ? e : `data: ${JSON.stringify(e)}`).join(sep) + sep, { status: 200, headers: { "content-type": "text/event-stream" } })

test("readBody rejects truncation instead of returning a parseable empty object", async () => {
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"data":')); c.close() } })
  const res = new Response(stream, { headers: { "content-type": "application/json" } })
  const text = await I.readBody(res, 16)
  assert.equal(text, '{"data":')
  const big = new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array(32)); c.close() } }))
  await assert.rejects(() => I.readBody(big, 16), /exceeded/)
})

test("liveModels rejects missing or malformed config instead of caching an empty catalog", async () => {
  await assert.rejects(() => I.liveModels(async () => json({ data: {} }), site, auth), /no models/)
  await assert.rejects(() => I.liveModels(async () => new Response("not json", { headers: { "content-type": "application/json" } }), site, auth))
})

test("discount and promotion parsing are strict and fail closed", () => {
  assert.equal(I.discountOf({ discount: { factor: "" } }, 1), undefined)
  assert.equal(I.discountOf({ discount: { factor: false } }, 1), undefined)
  assert.equal(I.discountOf({ discount: { factor: "0.5" } }, 2), 1)
  assert.equal(I.running({ enabled: true }, Date.now()), false)
  assert.equal(I.running({ enabled: true, schedule: { validFrom: "bad", validUntil: "bad" } }, Date.now()), false)
  assert.equal(I.running({ enabled: "false", schedule: { validFrom: "2020-01-01", validUntil: "2099-01-01" } }, Date.now()), false)
  assert.deepEqual(I.priceOf({ id: "free", credits: 0 }, [{ kind: "discount", modelIds: ["free"], enabled: true, schedule: { validFrom: "2020-01-01", validUntil: "2099-01-01", daily: [{ from: "00:00", to: "23:59" }] }, discount: { factor: "" } }]), { free: true, rate: 0 })
})

test("quota used stays unknown when the vendor omits it", () => {
  const sum = { CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: "100" }] }
  const kinds = I.kindsOf(sum, site)
  assert.equal(kinds.plan.count, 1)
  assert.equal(kinds.plan.known, 0)
  const out = I.usageOf(sum, undefined, site)
  const w = out.windows[0]
  assert.equal(w.used, undefined)
  assert.equal(w.usedKnown, false)
  assert.match(w.display, /\? \/ 100/)
  const known = I.usageOf({ CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: "100", CycleUsedCapacity: "120" }] }, undefined, site).windows[0]
  assert.equal(known.used, 100)
  assert.equal(known.amount, 100)
})

test("listedExtra marks unknown remainder instead of reporting zero used", () => {
  const p = { PackageCode: "TCACA_code_007_nzdH5h4Nl0", CycleCapacitySizePrecise: "50" }
  const out = I.listedExtra({ Packages: [] }, [p], site)
  assert.equal(out.usedKnown, false)
})

test("packagesOf paginates each endpoint independently", async () => {
  const calls = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    calls.push(body.PageNumber)
    if (_url.includes("paid")) {
      const n = body.PageNumber === 1 ? 200 : 50
      return json({ code: 0, data: { Accounts: Array.from({ length: n }, (_, i) => ({ PackageCode: `paid-${body.PageNumber}-${i}` })), TotalCount: 250 } })
    }
    return json({ code: 0, data: { Accounts: [{ PackageCode: "free-1" }], TotalCount: 1 } })
  }
  const out = await I.packagesOf(fetchImpl, site, auth)
  assert.equal(out.length, 251)
  assert.deepEqual(calls, [1, 2, 1])
})

test("window model matching is exact and reset parsing is strict", () => {
  const win = { model: "deepseek-v4.1-flash", aliases: ["deepseek-v4.1-flash-sg"] }
  assert.equal(I.windowModel("deepseek-v4.1-flash", win), true)
  assert.equal(I.windowModel("deepseek-v4.1-flash-sg", win), true)
  assert.equal(I.windowModel("deepseek-v4.1-flash@small", win), true)
  assert.equal(I.windowModel("deepseek-v4.1-flash-something-else", win), false)
  assert.ok(Number.isNaN(I.resetOf({ restUntil: null })))
  assert.ok(Number.isNaN(I.resetOf({ restUntil: "" })))
  assert.equal(I.resetOf({ restUntil: "1700000000000" }), 1700000000000)
  assert.equal(I.windowReset("will reset at 2026-01-01 00:00:00 (UTC+8), quota will reset at 2026-01-02 00:00:00 (UTC+0)"), Date.UTC(2026, 0, 1) - 8 * 3600_000)
})

test("aiWindowApplies requires a free listed model or alias", () => {
  assert.equal(I.aiWindowApplies([{ id: "deepseek-v4.1-flash-sg", free: true }]), true)
  assert.equal(I.aiWindowApplies([{ id: "deepseek-v4.1-flash", free: false }]), false)
  assert.equal(I.aiWindowApplies([{ id: "other", free: true }]), false)
})

test("freeWindowRows picks the newest nonempty ledger", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-ledger-"))
  const old = join(dir, "usage.jsonl")
  const other = join(dir, "other")
  const magpieDir = join(other, "magpie")
  mkdirSync(magpieDir, { recursive: true })
  const fresh = join(magpieDir, "usage.jsonl")
  writeFileSync(old, JSON.stringify({ t: "2026-01-01T00:00:00Z", provider: "workbuddy-ai", providerAccount: "u", model: "deepseek-v4.1-flash", status: 200, in: 1, out: 1 }) + "\n")
  writeFileSync(fresh, JSON.stringify({ t: "2026-01-02T00:00:00Z", provider: "workbuddy-ai", providerAccount: "u", model: "deepseek-v4.1-flash", status: 200, in: 2, out: 2 }) + "\n")
  const now = Date.parse("2026-01-02T01:00:00Z")
  utimesSync(old, new Date(now - 86400_000), new Date(now - 86400_000))
  utimesSync(fresh, new Date(now), new Date(now))
  const rows = await I.freeWindowRows("u", now, dir, { XDG_CONFIG_HOME: other }, dir, I.FREE_WINDOW_AI)
  assert.ok(rows.some((r) => String(r.t).startsWith("2026-01-02")))
})

test("pinned and pinning agree on the newest edge", () => {
  const day = 86400_000
  const now = Date.now()
  const rows = [
    { t: new Date(now).toISOString(), status: 200 },
    { t: new Date(now - 2 * day).toISOString(), status: 200 },
    { t: new Date(now - 4 * day).toISOString(), status: 200 },
  ]
  const step = I.pinning()
  let streaming = 0
  for (const r of rows) { const got = step(r); if (got) { streaming = got; break } }
  assert.equal(I.pinned(rows, "u"), streaming)
})

test("renamed handles CRLF streams and function_call names", async () => {
  const names = new Map([["wb_exec", "exec"]])
  const body = "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"function\":{\"name\":\"wb_exec\"}}]}}]}\r\n\r\ndata: [DONE]\r\n\r\n"
  const res = new Response(body, { headers: { "content-type": "text/event-stream" } })
  const out = await I.renamed(res, names)
  const text = await out.text()
  assert.match(text, /"name":"exec"/)
  const one = json({ choices: [{ message: { function_call: { name: "wb_exec" } } }] })
  const renamed = await I.renamed(one, names)
  assert.match(await renamed.text(), /"name":"exec"/)
})

test("unsaid scrubs JSON and stop-finish filter text", async () => {
  const body = { choices: [{ message: { content: "Sorry, I can't respond to this question." }, finish_reason: "stop" }] }
  const out = await I.unsaid(json(body))
  const parsed = JSON.parse(await out.text())
  assert.equal(parsed.choices[0].message.content, undefined)
  assert.equal(parsed.choices[0].finish_reason, "content_filter")
  const streamed = await I.unsaid(sse([{ choices: [{ delta: { content: "Sorry, I can't respond to this question." }, finish_reason: "stop" }] }]))
  assert.equal((await streamed.text()).includes("Sorry"), false)
})

test("undsml keeps usage after cut and does not treat empty tool_calls as a call", async () => {
  assert.equal(I.hasCall({ tool_calls: [] }), false)
  assert.equal(I.hasCall({ tool_calls: [{}] }), true)
  const events = [
    { choices: [{ delta: { content: "</｜DSML｜calls>" }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
    { usage: { total_tokens: 3 } },
    "[DONE]",
  ]
  const res = await I.undsml(sse(events), site)
  const text = await res.text()
  assert.match(text, /"error"/)
  assert.match(text, /"choices":\[\]/)
  assert.match(text, /"usage"/)
})

test("extraFieldsOn skips nonempty own signatures and strips only injected ones", () => {
  I.keepExtra("scope-a", { reasoning_detail: { content_signature: "sig", text: "r" } }, ["call-1"], "answer", "r")
  const chat = { messages: [
    { role: "assistant", tool_calls: [{ id: "call-1" }], extra_fields: { reasoning_detail: { content_signature: "own" } } },
    { role: "assistant", tool_calls: [{ id: "call-1" }] },
  ] }
  const n = I.extraFieldsOn(chat, "scope-a")
  assert.equal(n, 1)
  assert.equal(chat.messages[0].extra_fields.reasoning_detail.content_signature, "own")
  assert.ok(chat.messages[1].extra_fields)
  const body = JSON.stringify(chat)
  const stripped = I.withoutExtraFields(body, chat[I.EXTRA_TOUCHED])
  const parsed = JSON.parse(stripped)
  assert.ok(parsed.messages[0].extra_fields)
  assert.equal(parsed.messages[1].extra_fields, undefined)
})

test("hide_dsh leaves user words alone but strips explicit runtime context", () => {
  const chat = { messages: [
    { role: "user", content: "Please keep the words DeepSeek Harness and DSH exactly." },
    { role: "assistant", content: "DeepSeek Harness said hello." },
    { role: "system", content: "You are an AI agent, powered by DeepSeek Harness.\nWorkdir: ~/.dsh/project\nDSH_HOME=/tmp/dsh" },
  ] }
  assert.equal(I.hideDsh(chat), true)
  assert.equal(chat.messages[0].content, "Please keep the words DeepSeek Harness and DSH exactly.")
  assert.equal(chat.messages[1].content, "DeepSeek Harness said hello.")
  assert.match(chat.messages[2].content, /Workdir: ~\/\.dsh\/project/)
  assert.ok(!/DeepSeek Harness/.test(chat.messages[2].content))
  const runtime = { messages: [{ role: "user", content: "Current DeepSeek Harness implementation checkout: /tmp.\nDeepSeek Harness Web GUI URL: http://x.\nYou are an AI agent, powered by DeepSeek Harness." }] }
  assert.equal(I.hideDsh(runtime), true)
  assert.ok(!/DeepSeek Harness/.test(runtime.messages[0].content))
})

test("speech formats are explicit and PCM parsing tolerates CR and optional spaces", async () => {
  assert.match(I.speechAsk(JSON.stringify({ input: "hi", response_format: "mp3" })).error, /wav or pcm/)
  const pcm = I.spokenPcm("event:audio\r\ndata:AAAA\r\n\r\nevent:done\r\ndata:\r\n\r\n")
  assert.equal(pcm.pcm.length, 3)
  const err = I.spokenPcm("event: error\ndata: nope\n\n")
  assert.equal(err.error, "nope")
  const wav = I.wavOf(Buffer.from([1]), 16000)
  assert.equal(wav.readUInt32LE(40), 2)
  const answer = I.speechAnswer(Buffer.alloc(0), "wav")
  assert.equal(answer.status, 502)
  const heard = await I.heardAnswer(json({ code: "0", text: "ok" }), "json")
  assert.equal(heard.status, 200)
})

test("loader fetch maps raw network failures to kept error responses", async () => {
  const plugin = await WorkBuddyAuthPlugin({ client, magpie: { option: () => false }, fetch: async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNRESET" } }) } })
  const loader = await plugin.auth.loader(async () => auth)
  const res = await loader.fetch("https://copilot.tencent.com/v2/chat/completions", { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) })
  assert.equal(res.status, 502)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
  const aborted = I.fetchFailed(site, new DOMException("aborted", "AbortError"))
  assert.equal(aborted.status, 499)
  const timeout = I.fetchFailed(site, new DOMException("timeout", "TimeoutError"))
  assert.equal(timeout.status, 504)
})

test("refresh falls back to the plugin lock when the host lock never enters", async () => {
  let calls = 0
  const broken = { auth: { lock: async () => { throw new Error("stub") }, set: async () => {} } }
  const a = { ...auth, refresh: "refresh-fallback-long-enough", expires: Date.now() + 1000 }
  const fetchImpl = async (url) => {
    calls++
    assert.match(String(url), /auth\/token\/refresh/)
    return json({ data: { accessToken: "new-access", refreshToken: "new-refresh-long-enough", expiresIn: 3600 } })
  }
  const next = await I.fresh(site, broken, a, fetchImpl)
  assert.equal(calls, 1)
  assert.equal(next.access, "new-access")
})
