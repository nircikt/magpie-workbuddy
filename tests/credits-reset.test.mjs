// 0.1.16: a 14018 "Credits exhausted" names no instant of its own, so the
// reset the account's credits card already knows (its package's cycle end,
// read by usageOf/cycleOf) is what the refusal carries. Without it magpie
// rests an empty account for its generic half hour and asks again all day,
// and the error never says when the balance comes back.
//
// Measured 2026-12-31 on www.workbuddy.ai: four Free-plan accounts answered
// `{"error":{"data":{"code":14018,"msg":"Credits exhausted. Please visit the
// link below to purchase add-on packs and get more credits: …"}}}` with no
// resetAt and no Retry-After, while each account's card said "8 小时后重置".

import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkBuddyAIAuthPlugin, _internal as I } from "../index.mjs"

const HOUR = 3600_000
const site = I.SITES["workbuddy-ai"]
const json = (body, init = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init })
const beijing = (ms) => new Date(ms + 8 * HOUR).toISOString().slice(0, 19).replace("T", " ")
const exhausted = () =>
  json({ error: { data: { code: 14018, msg: "Credits exhausted. Please visit the link below to purchase add-on packs and get more credits: https://www.codebuddy.ai/profile/usage " } } }, { status: 429 })
const creditsWindow = (resetsAt, { used = 100, limit = 100, name = "Total credits" } = {}) => ({ name, used: (100 * used) / limit, amount: used, limit, unit: "credits", resetsAt })
const account = (uid) => ({ uid, domain: "www.workbuddy.ai", accountId: `${uid}-name` })

test("a 14018 carries the cycle end the account's credits card knows", async () => {
  const a = account("u-renew")
  const at = Date.now() + 8 * HOUR
  const iso = new Date(at).toISOString()
  I.noteCreditsRenewal(a, [creditsWindow(iso)])

  const res = await I.explained(exhausted(), "", () => {}, a)
  assert.equal(res.status, 429)
  // the wait a client is asked for stays in the half-hour range the empty
  // balance's own ladder uses: the cycle end is hours away, and a top-up
  // lifts the refusal before it
  const wait = Number(res.headers.get("Retry-After"))
  assert.ok(wait >= 1 && wait <= I.CREDITS_WAIT_MOST, `Retry-After ${wait}`)
  // ... while the instant itself goes out whole, in the headers, the body
  // and the words
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso)
  assert.equal(res.headers.get("X-Magpie-Credits-Exhausted"), "1")
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
  const body = await res.json()
  assert.equal(body.error.reset_at, iso)
  assert.equal(body.error.type, "insufficient_quota")
  // WorkBuddy's own spelling with its zone: an ISO "…Z" in prose is read as
  // local time by the parsers written for this build
  const said = ` (its credits renew at ${I.wbTime(at)})`
  assert.ok(body.error.message.includes(said), body.error.message)
  assert.match(said, /^\ \(its credits renew at \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\+8\)$/)
  // the hint stays the message's end: magpie tells it from WorkBuddy's words
  assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT), body.error.message)
})

test("nothing known leaves the 14018 as it came, with no invented reset", async () => {
  const res = await I.explained(exhausted(), "", () => {}, account("u-unknown"))
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), null)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), null)
  const body = await res.json()
  assert.equal(body.error.reset_at, undefined)
  assert.ok(!/renew at/.test(body.error.message))
  assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT))
})

test("a past cycle end or credits left keeps nothing to rest on", async () => {
  const past = account("u-past")
  I.noteCreditsRenewal(past, [creditsWindow(new Date(Date.now() - HOUR).toISOString())])
  assert.ok(Number.isNaN(I.creditsRenewalAt(past)))
  assert.equal((await I.explained(exhausted(), "", () => {}, past)).headers.get("Retry-After"), null)

  // credits left again: a top-up clears what an earlier read kept
  const topped = account("u-topped")
  I.noteCreditsRenewal(topped, [creditsWindow(new Date(Date.now() + 8 * HOUR).toISOString())])
  assert.ok(Number.isFinite(I.creditsRenewalAt(topped)))
  I.noteCreditsRenewal(topped, [creditsWindow(new Date(Date.now() + 8 * HOUR).toISOString(), { used: 40 })])
  assert.ok(Number.isNaN(I.creditsRenewalAt(topped)))
})

test("an unknown or too distant cycle end is not a reset", () => {
  const unknown = account("u-no-end")
  I.noteCreditsRenewal(unknown, [{ name: "Total credits", used: 100, amount: 100, limit: 100, unit: "credits" }])
  assert.ok(Number.isNaN(I.creditsRenewalAt(unknown)))

  const far = account("u-far")
  I.noteCreditsRenewal(far, [creditsWindow(new Date(Date.now() + I.CREDITS_RENEWAL_MOST + HOUR).toISOString())])
  assert.ok(Number.isNaN(I.creditsRenewalAt(far)))

  // a wallet with no total says nothing either
  const wallet = account("u-wallet")
  I.noteCreditsRenewal(wallet, [{ name: "Prepaid credits", balance: 40, unit: "credits" }])
  assert.ok(Number.isNaN(I.creditsRenewalAt(wallet)))
})

test("a card that failed to parse keeps what an earlier read kept", () => {
  const a = account("u-blip")
  const at = new Date(Date.now() + 8 * HOUR).toISOString()
  I.noteCreditsRenewal(a, [creditsWindow(at)])
  assert.ok(Number.isFinite(I.creditsRenewalAt(a)))
  // "? / 100": the plan's numbers could not be read, which is not a top-up
  I.noteCreditsRenewal(a, [{ name: "Total credits", display: "? / 100", limit: 100, unit: "credits", usedKnown: false, aside: true }])
  assert.equal(I.creditsRenewalAt(a), Date.parse(at))
  // an answer is the fact that beats a reading
  I.clearCreditsRenewal(a)
  assert.ok(Number.isNaN(I.creditsRenewalAt(a)))
})

test("one person's personal account and team account keep their own ends", () => {
  const own = { uid: "u-two-accounts", domain: "www.workbuddy.ai", enterpriseId: "" }
  const team = { uid: "u-two-accounts", domain: "www.workbuddy.ai", enterpriseId: "ent-1" }
  const at = new Date(Date.now() + 8 * HOUR).toISOString()
  I.noteCreditsRenewal(own, [creditsWindow(at)])
  assert.ok(Number.isFinite(I.creditsRenewalAt(own)))
  assert.ok(Number.isNaN(I.creditsRenewalAt(team)))
})

test("the vendor's own reset wins over the account's cycle end", async () => {
  const a = account("u-vendor")
  I.noteCreditsRenewal(a, [creditsWindow(new Date(Date.now() + 8 * HOUR).toISOString())])
  const reset = Math.floor((Date.now() + 1800_000) / 1000)
  const res = await I.explained(
    new Response(JSON.stringify({ code: 6004, msg: "usage exceeds frequency limit", resetAt: reset }), { status: 429, headers: { "content-type": "application/json" } }),
    "",
    () => {},
    a,
  )
  assert.ok(Number(res.headers.get("Retry-After")) <= 1800)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), new Date(reset * 1000).toISOString())
})

test("one account's cycle end is never another's", async () => {
  const one = account("u-one")
  I.noteCreditsRenewal(one, [creditsWindow(new Date(Date.now() + 8 * HOUR).toISOString())])
  const two = account("u-two")
  assert.ok(Number.isNaN(I.creditsRenewalAt(two)))
  assert.equal((await I.explained(exhausted(), "", () => {}, two)).headers.get("Retry-After"), null)
  // ... and not an account on the other build either
  const elsewhere = { uid: "u-one", domain: "www.workbuddy.cn" }
  assert.ok(Number.isNaN(I.creditsRenewalAt(elsewhere)))
})

test("only a 429 refusal takes the cycle end as its reset", async () => {
  const a = account("u-400")
  I.noteCreditsRenewal(a, [creditsWindow(new Date(Date.now() + 8 * HOUR).toISOString())])
  const res = await I.explained(json({ code: 14018, msg: "credits exhausted" }, { status: 400 }), "", () => {}, a)
  assert.equal(res.status, 400)
  assert.equal(res.headers.get("Retry-After"), null)
})

// ---- through the plugin: usage() reads it, the loader's refusal carries it --

const AUTH = { type: "oauth", uid: "u-plugin", access: "access-plugin", refresh: "refresh-plugin", source: "browser", domain: "www.workbuddy.ai", accountId: "cat-clash" }
const client = { auth: { get: async () => AUTH, set: async () => {}, remove: async () => {}, lock: async (_key, fn) => fn() } }

function backend({ cycleEnd, creditsUsed = 100, chatAnswer = false } = {}) {
  const seen = []
  const fetchImpl = async (input) => {
    const url = String(input)
    seen.push(url)
    if (url.includes("/v3/config")) {
      return json({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", credits: "0.11" }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } })
    }
    if (url.includes("get-user-resource-summary")) {
      return json({ code: 0, data: { SubscriptionPackageCode: "", Packages: [], CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: "100", CycleUsedCapacity: String(creditsUsed) }] } })
    }
    if (url.includes("get-user-resource-paid-packages")) return json({ code: 0, data: { Accounts: [], TotalCount: 0 } })
    if (url.includes("get-user-resource-free-packages")) {
      return json({ code: 0, data: { Accounts: [{ PackageCode: "TCACA_code_001_PqouKr6QWV", CapacityType: "4", CycleStartTime: beijing(Date.now() - 22 * HOUR), CycleEndTime: beijing(cycleEnd) }], TotalCount: 1 } })
    }
    if (url.includes("/v2/chat/completions")) {
      return chatAnswer
        ? new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } })
        : exhausted()
    }
    return json({ code: 0, data: {} })
  }
  return { fetchImpl, seen }
}

test("usage() keeps the cycle end it read for the account", async () => {
  const cycleEnd = Date.now() + 8 * HOUR
  const { fetchImpl, seen } = backend({ cycleEnd })
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => false }, fetch: fetchImpl })
  const usage = await plugin.auth.usage(async () => AUTH)
  assert.ok(!(usage instanceof Response), "usage answers a card")
  assert.ok(Array.isArray(usage.windows) && usage.windows.length > 0)
  const credits = usage.windows.find((w) => w.name === "Credits")
  assert.equal(credits.resetsAt, new Date(Math.floor(cycleEnd / 1000) * 1000).toISOString())
  assert.ok(seen.length > 0, "the usage read went through the injected fetch")
  // the cycle end is read in whole seconds (WorkBuddy spells it that way)
  assert.equal(I.creditsRenewalAt(AUTH), Math.floor(cycleEnd / 1000) * 1000)
})

test("a refused chat carries the cycle end the usage read kept", async () => {
  const cycleEnd = Date.now() + 8 * HOUR
  const { fetchImpl } = backend({ cycleEnd })
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => false }, fetch: fetchImpl })
  await plugin.auth.usage(async () => AUTH)
  const loader = await plugin.auth.loader(async () => AUTH)
  const res = await loader.fetch(`${site.endpoint}/v2/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: false }),
  })
  assert.equal(res.status, 429)
  const wait = Number(res.headers.get("Retry-After"))
  assert.ok(wait >= 1 && wait <= I.CREDITS_WAIT_MOST, `Retry-After ${wait}`)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), new Date(Math.floor(cycleEnd / 1000) * 1000).toISOString())
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), new Date(Math.floor(cycleEnd / 1000) * 1000).toISOString())
  const body = await res.json()
  const message = body.error?.message ?? body.msg ?? ""
  assert.match(message, /Credits exhausted/)
  assert.match(message, /its credits renew at/)
  assert.ok(message.endsWith(I.EXHAUSTED_HINT), message)
})

test("an answer forgets the cycle end: the account has credits again", async () => {
  const cycleEnd = Date.now() + 8 * HOUR
  const auth = { ...AUTH, uid: "u-plugin-answer" }
  const { fetchImpl } = backend({ cycleEnd, chatAnswer: true })
  const plugin = await WorkBuddyAIAuthPlugin({ client: { auth: { ...client.auth, get: async () => auth } }, magpie: { option: () => false }, fetch: fetchImpl })
  await plugin.auth.usage(async () => auth)
  assert.ok(Number.isFinite(I.creditsRenewalAt(auth)))
  const loader = await plugin.auth.loader(async () => auth)
  const res = await loader.fetch(`${site.endpoint}/v2/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream: true }),
  })
  assert.equal(res.status, 200)
  await res.body?.cancel().catch(() => {})
  assert.ok(Number.isNaN(I.creditsRenewalAt(auth)))
})

test("an account with credits left never gets a rest from its card", async () => {
  const cycleEnd = Date.now() + 8 * HOUR
  const auth = { ...AUTH, uid: "u-plugin-left" }
  const { fetchImpl } = backend({ cycleEnd, creditsUsed: 40 })
  const plugin = await WorkBuddyAIAuthPlugin({ client: { auth: { ...client.auth, get: async () => auth } }, magpie: { option: () => false }, fetch: fetchImpl })
  await plugin.auth.usage(async () => auth)
  assert.ok(Number.isNaN(I.creditsRenewalAt(auth)))
})
