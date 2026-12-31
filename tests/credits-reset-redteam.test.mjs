// Red-team suite for 0.1.16's credits-renewal memory (see index.mjs
// "credits renewals" and lib/wb-errors.mjs explained()). Written independently
// of tests/credits-reset.test.mjs: every case here builds its own inputs and
// states its own assertion, so a passing run says something the happy-path
// suite does not.
//
// The contract under test, in the words of the source:
//   - noteCreditsRenewal keeps an account's cycle end "while the credits are
//     spent and the end is ahead and near", drops it "as soon as any [credits]
//     is left, or the end is unknown or far off", and a reading that says
//     nothing keeps what an earlier read kept (index.mjs 80-97).
//   - a 429 + 14018 with no instant of its own takes that cycle end; only
//     that instant's wait is capped (CREDITS_WAIT_MOST), an instant the vendor
//     named is never capped, and the hint ends the message (wb-errors.mjs
//     196-292).
//   - the memory is keyed by domain, uid (else accountId) and enterpriseId,
//     never by a token (index.mjs 46-51).
// Nothing here touches the network: every fetch is the fake below, and every
// account object is an in-memory one.

import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkBuddyAIAuthPlugin, _internal as I } from "../index.mjs"

const HOUR = 3_600_000
const site = I.SITES["workbuddy-ai"]
const HOST = "www.workbuddy.ai"

let seq = 0
// a fresh identity per call, so one case can never read another's record
const uniq = (tag) => `rt-${tag}-${++seq}`
const iso = (ms) => new Date(ms).toISOString()
const secAligned = (ms) => Math.ceil(ms / 1000) * 1000
const beijing = (ms) => new Date(ms + 8 * HOUR).toISOString().slice(0, 19).replace("T", " ")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const json = (body, init = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init })

// WorkBuddy's own 14018 words, as measured on www.workbuddy.ai
const exhaustedWords =
  "Credits exhausted. Please visit the link below to purchase add-on packs and get more credits: https://www.codebuddy.ai/profile/usage "
const exhaustedBody = (code = 14018) => ({ error: { data: { code, msg: exhaustedWords } } })
const exhausted = (status = 429, body = exhaustedBody(), headers = {}) =>
  json(body, { status, headers: { "content-type": "application/json", ...headers } })

// a fully spent "Total credits" card, the shape totalOf() builds
const spentCard = (resetsAt, extra = {}) =>
  ({ name: "Total credits", used: 100, amount: 100, limit: 100, unit: "credits", resetsAt, ...extra })
const account = (uid, extra = {}) => ({ uid, domain: HOST, accountId: `${uid}-account`, ...extra })

// ---- account identity: what a cycle end is filed under ---------------------

test("same uid on the other build's domain: neither sees the other's end, and clearing one leaves the other", () => {
  const uid = uniq("twobuilds")
  const ai = { uid, domain: HOST }
  const cn = { uid, domain: "copilot.tencent.com" }
  const at = secAligned(Date.now() + 8 * HOUR)
  I.clearCreditsRenewal(ai)
  I.clearCreditsRenewal(cn)

  I.noteCreditsRenewal(ai, [spentCard(iso(at))])
  assert.equal(I.creditsRenewalAt(ai), at)
  assert.ok(Number.isNaN(I.creditsRenewalAt(cn)), "the China build's account must not read the AI build's end")

  I.clearCreditsRenewal(cn)
  assert.equal(I.creditsRenewalAt(ai), at, "clearing the other build's account must not clear this one")

  const later = secAligned(Date.now() + 3 * HOUR)
  I.noteCreditsRenewal(cn, [spentCard(iso(later))])
  assert.equal(I.creditsRenewalAt(cn), later)
  assert.equal(I.creditsRenewalAt(ai), at, "each build keeps its own instant")
})

test("same uid in a team and out of one: personal and team ends stay apart", () => {
  const uid = uniq("twoteams")
  const own = { uid, domain: HOST, enterpriseId: "" }
  const team = { uid, domain: HOST, enterpriseId: uniq("ent") }
  const atOwn = secAligned(Date.now() + 8 * HOUR)
  const atTeam = secAligned(Date.now() + 5 * HOUR)
  I.clearCreditsRenewal(own)
  I.clearCreditsRenewal(team)

  I.noteCreditsRenewal(own, [spentCard(iso(atOwn))])
  assert.equal(I.creditsRenewalAt(own), atOwn)
  assert.ok(Number.isNaN(I.creditsRenewalAt(team)))

  I.noteCreditsRenewal(team, [spentCard(iso(atTeam))])
  assert.equal(I.creditsRenewalAt(team), atTeam)
  assert.equal(I.creditsRenewalAt(own), atOwn, "the team's read must not overwrite the personal one")

  I.clearCreditsRenewal(team)
  assert.equal(I.creditsRenewalAt(own), atOwn, "the team answering must not forget the personal end")
  assert.ok(Number.isNaN(I.creditsRenewalAt(team)))
})

test("no uid at all: accountId carries the identity, empty uid is the same as none", () => {
  const onlyA = { domain: HOST, accountId: uniq("acctA") }
  const onlyB = { domain: HOST, accountId: uniq("acctB") }
  const atA = secAligned(Date.now() + 8 * HOUR)
  const atB = secAligned(Date.now() + 2 * HOUR)
  I.clearCreditsRenewal(onlyA)
  I.clearCreditsRenewal(onlyB)

  I.noteCreditsRenewal(onlyA, [spentCard(iso(atA))])
  assert.equal(I.creditsRenewalAt(onlyA), atA)
  assert.ok(Number.isNaN(I.creditsRenewalAt(onlyB)), "another accountId must not inherit this end")
  // uid: "" is the same bucket as no uid, which is what the fallback means
  assert.equal(I.creditsRenewalAt({ domain: HOST, accountId: onlyA.accountId, uid: "" }), atA)

  I.noteCreditsRenewal(onlyB, [spentCard(iso(atB))])
  assert.equal(I.creditsRenewalAt(onlyA), atA)
  I.clearCreditsRenewal(onlyA)
  assert.ok(Number.isNaN(I.creditsRenewalAt(onlyA)))
  assert.equal(I.creditsRenewalAt(onlyB), atB, "clearing one accountId must not clear the other")
})

test("a null, undefined, string or number account neither throws nor records", () => {
  const at = secAligned(Date.now() + 8 * HOUR)
  for (const bad of [null, undefined, 0, 1, -1, "", "uid-string", true, false]) {
    const label = String(bad)
    assert.doesNotThrow(() => I.noteCreditsRenewal(bad, [spentCard(iso(at))]), `note(${label})`)
    assert.ok(Number.isNaN(I.creditsRenewalAt(bad)), `creditsRenewalAt(${label}) must be NaN`)
    assert.doesNotThrow(() => I.clearCreditsRenewal(bad), `clear(${label})`)
  }
  // explained() takes the account straight through, so the same holds there
  return I.explained(exhausted(), "", null, null).then(async (res) => {
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("Retry-After"), null)
    assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), null)
    const body = await res.json()
    assert.equal(body.error.reset_at, undefined)
    assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT))
  })
})

test("an account with no field at all shares one bucket with every other such object", () => {
  // creditsWho({}) is "||"" -- truthy, so the record is kept. Everything that
  // lacks domain, uid and accountId reads that same record: documented here
  // rather than asserted away, because the plugin's own account objects always
  // come from current() with a domain and an identity.
  const at = secAligned(Date.now() + 8 * HOUR)
  I.clearCreditsRenewal({})
  I.noteCreditsRenewal({}, [spentCard(iso(at))])
  assert.equal(I.creditsRenewalAt({}), at)
  assert.equal(I.creditsRenewalAt([]), at, "[] is an object with the same empty identity")
  I.clearCreditsRenewal([])
  assert.ok(Number.isNaN(I.creditsRenewalAt({})))
})

test("one account spelled with and without its domain is two keys: the record survives the answer that should drop it", () => {
  const uid = uniq("nodomain")
  const withDomain = { uid, domain: HOST }
  const bare = { uid }
  I.clearCreditsRenewal(withDomain)
  I.clearCreditsRenewal(bare)
  const at = secAligned(Date.now() + 8 * HOUR)

  I.noteCreditsRenewal(withDomain, [spentCard(iso(at))])
  I.clearCreditsRenewal(bare) // the same account, as magpie hands it over without a domain
  assert.equal(I.creditsRenewalAt(withDomain), at, "different key: the answer does not forget it")
  assert.ok(Number.isNaN(I.creditsRenewalAt(bare)))
  I.clearCreditsRenewal(withDomain)
})

// ---- noteCreditsRenewal's inputs -------------------------------------------

test("windows that are not an array of cards leave the record alone and never throw", () => {
  const a = account(uniq("windows"))
  const at = secAligned(Date.now() + 8 * HOUR)
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(at))])

  for (const windows of [null, undefined, "Total credits", 42, {}, [], [null], [undefined], [{ name: "Credits" }], [{ name: "Total credits" }]]) {
    const label = (() => {
      try {
        return JSON.stringify(windows) ?? String(windows)
      } catch {
        return String(windows)
      }
    })()
    assert.doesNotThrow(() => I.noteCreditsRenewal(a, windows), `windows=${label}`)
    assert.equal(I.creditsRenewalAt(a), at, `windows=${label} said nothing, so the kept end stays`)
  }
})

test("numbers the card cannot give up (abc / NaN / Infinity) are a reading that says nothing", () => {
  const a = account(uniq("numbers"))
  const at = secAligned(Date.now() + 8 * HOUR)
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(at))])

  for (const [limit, amount] of [["abc", "abc"], [NaN, 0], [0, NaN], [Infinity, 0], [0, Infinity], [null, null], ["", ""]]) {
    assert.doesNotThrow(() => I.noteCreditsRenewal(a, [{ name: "Total credits", limit, amount, resetsAt: iso(at) }]), `limit=${String(limit)} amount=${String(amount)}`)
    assert.equal(I.creditsRenewalAt(a), at, `limit=${String(limit)} amount=${String(amount)} is unreadable, so the record stays`)
  }
})

test("string numbers are readable: \"100\" / \"100\" is a spent card and its end is kept", () => {
  const a = account(uniq("stringnumbers"))
  const at = secAligned(Date.now() + 8 * HOUR)
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [{ name: "Total credits", limit: "100", amount: "100", unit: "credits", resetsAt: iso(at) }])
  assert.equal(I.creditsRenewalAt(a), at)
})

test("a negative card (limit -5, amount -5) is taken as spent and recorded: tolerated, never produced by creditWindow", () => {
  const a = account(uniq("negative"))
  const at = secAligned(Date.now() + 8 * HOUR)
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [{ name: "Total credits", limit: -5, amount: -5, resetsAt: iso(at) }])
  // creditsLeft() is limit - amount = 0, which reads as "spent". Recorded as
  // the current behaviour; real cards are clamped by creditWindow (0..total).
  assert.equal(I.creditsRenewalAt(a), at)
  I.clearCreditsRenewal(a)
})

test("resetsAt that is unreadable, \"0\", an epoch number, or past: nothing to rest on, and the old record goes", () => {
  const at = secAligned(Date.now() + 8 * HOUR)
  const cases = [
    ["not a date", "whenever"],
    ["the string \"0\"", "0"],
    ["an epoch millisecond number", Date.now() + 8 * HOUR],
    ["an hour ago", iso(Date.now() - HOUR)],
  ]
  for (const [label, resetsAt] of cases) {
    const a = account(uniq("resetsat"))
    I.clearCreditsRenewal(a)
    I.noteCreditsRenewal(a, [spentCard(iso(at))])
    assert.equal(I.creditsRenewalAt(a), at, `${label}: baseline`)
    assert.doesNotThrow(() => I.noteCreditsRenewal(a, [spentCard(resetsAt)]), `${label}`)
    assert.ok(Number.isNaN(I.creditsRenewalAt(a)), `${label} must not be a reset`)
  }
})

test("the 7-day reach: five seconds inside it counts, five seconds beyond it does not", () => {
  const inside = account(uniq("inside"))
  const beyond = account(uniq("beyond"))
  const near = secAligned(Date.now() + I.CREDITS_RENEWAL_MOST - 5000)
  const far = secAligned(Date.now() + I.CREDITS_RENEWAL_MOST + 5000)
  I.clearCreditsRenewal(inside)
  I.clearCreditsRenewal(beyond)

  I.noteCreditsRenewal(inside, [spentCard(iso(near))])
  assert.equal(I.creditsRenewalAt(inside), near)
  I.noteCreditsRenewal(beyond, [spentCard(iso(far))])
  assert.ok(Number.isNaN(I.creditsRenewalAt(beyond)), "an instant beyond the reach is not this cycle's")
  I.clearCreditsRenewal(inside)
})

test("a card that failed to parse keeps the end; the names are read case-insensitively but exactly", () => {
  const a = account(uniq("names"))
  const at1 = secAligned(Date.now() + 8 * HOUR)
  const at2 = secAligned(Date.now() + 6 * HOUR)
  const at3 = secAligned(Date.now() + 4 * HOUR)
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(at1))])

  // "? / 100": the plan's numbers could not be read, which is not a top-up
  I.noteCreditsRenewal(a, [{ name: "Total credits", display: "? / 100", limit: 100, unit: "credits", usedKnown: false, aside: true }])
  assert.equal(I.creditsRenewalAt(a), at1, "a failed parse is not credits again")

  // CREDITS is the plan's window, read case-insensitively
  I.noteCreditsRenewal(a, [{ name: "CREDITS", unit: "credits", used: 100, amount: 100, limit: 100, resetsAt: iso(at2) }])
  assert.equal(I.creditsRenewalAt(a), at2)

  // "Total Credits" and " Credits" are neither name: the read says nothing
  for (const name of ["Total Credits", " Credits", "Total credits "]) {
    I.noteCreditsRenewal(a, [{ name, used: 100, amount: 100, limit: 100, unit: "credits", resetsAt: iso(at3) }])
    assert.equal(I.creditsRenewalAt(a), at2, `name=${JSON.stringify(name)} is not recognised, so nothing moves`)
  }
  I.clearCreditsRenewal(a)
})

// ---- explained()'s edges ---------------------------------------------------

test("429 + 14018 + a known end: Retry-After is exactly the cap, and header, body and words name one instant", async () => {
  const a = account(uniq("cap"))
  const at = secAligned(Date.now() + 5 * HOUR)
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(at))])

  let invalidations = 0
  const res = await I.explained(exhausted(), "", () => invalidations++, a)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), String(I.CREDITS_WAIT_MOST), "five hours away is still capped at 1800")
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(at))
  assert.equal(res.headers.get("X-Magpie-Credits-Exhausted"), "1")
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")

  const body = await res.json()
  assert.equal(body.error.reset_at, iso(at))
  assert.equal(body.error.code, 14018)
  assert.equal(body.error.type, "insufficient_quota")
  const said = ` (its credits renew at ${I.wbTime(at)})`
  assert.match(I.wbTime(at), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} UTC\+8$/, "WorkBuddy's own spelling carries the zone")
  assert.ok(body.error.message.includes(said), body.error.message)
  assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT), body.error.message)
  assert.equal(body.error.message.split(I.EXHAUSTED_HINT).length, 2, "the hint ends the message, once")
  assert.equal(invalidations, 1, "the cached card is dropped exactly once")
})

test("an instant the vendor named is never capped, on 6004 and on 14018 alike", async () => {
  const a = account(uniq("vendor"))
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(secAligned(Date.now() + 8 * HOUR)))])
  const seconds = Math.floor((Date.now() + 5400_000) / 1000)

  let res = await I.explained(
    json({ code: 6004, msg: "usage exceeds frequency limit", resetAt: seconds }, { status: 429 }),
    "",
    () => {},
    a,
  )
  const wait = Number(res.headers.get("Retry-After"))
  assert.ok(wait > I.CREDITS_WAIT_MOST, `Retry-After ${wait} was capped although the vendor named it`)
  assert.ok(wait >= 5390 && wait <= 5402, `Retry-After ${wait}`)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(seconds * 1000))

  res = await I.explained(
    json({ error: { data: { code: 14018, msg: "Credits exhausted." }, resetAt: seconds } }, { status: 429 }),
    "",
    () => {},
    a,
  )
  const body = await res.json()
  assert.ok(Number(res.headers.get("Retry-After")) > I.CREDITS_WAIT_MOST, "14018 with its own reset is not capped either")
  assert.equal(body.error.reset_at, iso(seconds * 1000))
  assert.ok(!/its credits renew at/.test(body.error.message), "the cycle end is not also said when the vendor named one")
  assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT), body.error.message)
})

test("a 14018 on 400, 403 or 500 carries no wait and no instant, but still says the balance is out", async () => {
  for (const status of [400, 403, 500]) {
    const a = account(uniq(`status${status}`))
    I.clearCreditsRenewal(a)
    I.noteCreditsRenewal(a, [spentCard(iso(secAligned(Date.now() + 8 * HOUR)))])
    let invalidations = 0
    const res = await I.explained(exhausted(status), "", () => invalidations++, a)
    assert.equal(res.status, status, `a ${status} is answered ${status}`)
    assert.equal(res.headers.get("Retry-After"), null, `a ${status} names no wait`)
    assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), null)
    assert.equal(res.headers.get("X-Magpie-Credits-Exhausted"), "1")
    const body = await res.json()
    assert.equal(body.error.reset_at, undefined)
    assert.equal(body.error.code, 14018)
    assert.ok(!/its credits renew at/.test(body.error.message))
    assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT), body.error.message)
    assert.equal(invalidations, 1)
  }
})

test("a body that cannot say 14018 gets no wait and drops no card: empty, non-JSON, beyond 64 KiB", async () => {
  const a = account(uniq("bodies"))
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(secAligned(Date.now() + 8 * HOUR)))])
  const huge = `{"error":{"data":{"code":14018,"msg":"Credits exhausted.","pad":"${"x".repeat(70000)}"}}}`

  for (const [label, body] of [["empty", ""], ["non-JSON", "not json at all"], ["beyond 64 KiB", huge]]) {
    let invalidations = 0
    const res = await I.explained(new Response(body, { status: 429, headers: { "content-type": "application/json" } }), "", () => invalidations++, a)
    assert.equal(res.status, 429, label)
    assert.equal(res.headers.get("Retry-After"), null, `${label} names no refusal to rest on`)
    assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), null, label)
    assert.equal(invalidations, 0, `${label} is not an exhausted refusal, so the card stays`)
  }
})

test("a body with a NUL in it still reads as Credits exhausted; the string code \"14018\" does too", async () => {
  const a = account(uniq("nul"))
  I.clearCreditsRenewal(a)
  const at = secAligned(Date.now() + 5 * HOUR)
  I.noteCreditsRenewal(a, [spentCard(iso(at))])

  const nul = `{"error":{"data":{"code":14018,"msg":"Credits exhausted.${String.fromCharCode(0)}"}}}`
  let invalidations = 0
  let res = await I.explained(new Response(nul, { status: 429, headers: { "content-type": "application/json" } }), "", () => invalidations++, a)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), String(I.CREDITS_WAIT_MOST))
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(at))
  assert.equal(invalidations, 1)

  invalidations = 0
  res = await I.explained(json({ error: { data: { code: "14018", msg: "Credits exhausted." } } }, { status: 429 }), "", () => invalidations++, a)
  const body = await res.json()
  assert.equal(body.error.code, 14018)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(at))
  assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT))
  assert.equal(invalidations, 1)
})

test("140185 is another error: no wait, no restart, no hint", async () => {
  const a = account(uniq("140185"))
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(secAligned(Date.now() + 8 * HOUR)))])
  const body = { error: { data: { code: 140185, msg: "the package list could not be read" } } }
  let invalidations = 0
  const res = await I.explained(json(body, { status: 429 }), "", () => invalidations++, a)
  const said = await res.json()
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), null)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), null)
  assert.equal(invalidations, 0)
  assert.deepEqual(said, body, "an error the plugin does not know goes as it came")
})

test("an end one second away is at least one second: Retry-After is never 0 or negative, and a passed end is no wait", async () => {
  const a = account(uniq("near"))
  const at = Date.now() + 2500
  I.clearCreditsRenewal(a)
  I.noteCreditsRenewal(a, [spentCard(iso(at))])

  let res = await I.explained(exhausted(), "", () => {}, a)
  const raw = res.headers.get("Retry-After")
  const wait = Number(raw)
  assert.match(String(raw), /^\d+$/, `Retry-After ${raw} is a whole number of seconds`)
  assert.ok(wait >= 1, `Retry-After ${raw} must not be 0 or negative`)
  assert.ok(wait <= I.CREDITS_WAIT_MOST, `Retry-After ${raw}`)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(at))

  await sleep(2900)
  assert.ok(Number.isNaN(I.creditsRenewalAt(a)), "a passed end is forgotten by the read")
  res = await I.explained(exhausted(), "", () => {}, a)
  assert.equal(res.headers.get("Retry-After"), null, "a passed end rests nobody")
})

// ---- the plugin itself: usage() reads it, the loader's refusal carries it ---
// Built here from scratch: no import of tests/credits-reset.test.mjs.

function harness({ cycleEndFor = () => secAligned(Date.now() + 8 * HOUR), chat = () => exhausted() } = {}) {
  const state = { auth: null, summaryReads: 0, urls: [] }
  const fetchImpl = async (input, init) => {
    const url = String(input?.url ?? input)
    const bearer = String(new Headers(init?.headers ?? {}).get("authorization") ?? "").replace(/^Bearer\s+/i, "")
    state.urls.push(url)
    if (url.includes("/v3/config")) {
      return json({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", credits: "0.11" }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } })
    }
    if (url.includes("get-user-resource-summary")) {
      state.summaryReads++
      // both kinds spent: totalOf()'s "Total credits" card reads 120 / 120
      return json({
        code: 0,
        data: {
          SubscriptionPackageCode: "",
          Packages: [],
          CreditGroups: [
            { Kind: "plan_base", CycleTotalCapacity: "100", CycleUsedCapacity: "100" },
            { Kind: "benefit", CycleTotalCapacity: "20", CycleUsedCapacity: "20" },
          ],
        },
      })
    }
    if (url.includes("get-user-resource-paid-packages")) return json({ code: 0, data: { Accounts: [], TotalCount: 0 } })
    if (url.includes("get-user-resource-free-packages")) {
      const end = cycleEndFor(bearer)
      return json({
        code: 0,
        data: {
          Accounts: [{ PackageCode: `pkg-${bearer}`, CapacityType: "4", CycleStartTime: beijing(end - 30 * 24 * HOUR), CycleEndTime: beijing(end) }],
          TotalCount: 1,
        },
      })
    }
    if (url.includes("/v2/chat/completions")) return chat(bearer)
    return json({ code: 0, data: {} })
  }
  const client = { auth: { get: async () => state.auth, set: async () => {}, remove: async () => {}, lock: async (_key, fn) => fn() } }
  return { state, client, fetchImpl }
}

const chatRequest = (loader, stream = false) =>
  loader.fetch(`${site.endpoint}/v2/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }], stream }),
  })

const sseAnswer = () =>
  new Response('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  })

test("through the plugin: a spent Total credits card is kept, the 14018 carries it, an answer at last forgets it", async () => {
  const auth = { type: "oauth", uid: uniq("plugin"), access: uniq("access"), refresh: uniq("refresh"), source: "browser", domain: HOST }
  const end = secAligned(Date.now() + 8 * HOUR)
  let answering = false
  const { state, client, fetchImpl } = harness({
    cycleEndFor: () => end,
    chat: () => (answering ? sseAnswer() : exhausted()),
  })
  state.auth = auth
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => false }, fetch: fetchImpl })

  const usage = await plugin.auth.usage(async () => auth)
  assert.ok(!(usage instanceof Response), "usage answers a card")
  const total = usage.windows.find((w) => w.name === "Total credits")
  assert.ok(total, "the card names its whole balance")
  assert.equal(Number(total.limit) - Number(total.amount), 0, "the card is spent")
  const kept = Math.floor(end / 1000) * 1000
  assert.equal(total.resetsAt, iso(kept), "the cycle end is read in whole seconds")
  assert.equal(I.creditsRenewalAt(auth), kept)
  assert.equal(state.summaryReads, 1)

  const loader = await plugin.auth.loader(async () => auth)
  let res = await chatRequest(loader)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), String(I.CREDITS_WAIT_MOST))
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(kept))
  let body = await res.json()
  assert.equal(body.error.reset_at, iso(kept))
  assert.ok(body.error.message.includes(`its credits renew at ${I.wbTime(kept)}`), body.error.message)
  assert.ok(body.error.message.endsWith(I.EXHAUSTED_HINT), body.error.message)
  assert.equal(I.creditsRenewalAt(auth), kept, "the refusal does not spend what was read")

  // the refusal dropped the cached card: routing re-reads instead of resting on it
  await plugin.auth.usage(async () => auth)
  assert.equal(state.summaryReads, 2, "the cached card was dropped by the refusal")

  answering = true
  res = await chatRequest(loader, true)
  assert.equal(res.status, 200)
  await res.body?.cancel().catch(() => {})
  assert.ok(Number.isNaN(I.creditsRenewalAt(auth)), "an answer means the account has credits again")

  // and the memory being gone, the next refusal invents nothing
  answering = false
  res = await chatRequest(loader)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), null)
  body = await res.json()
  assert.equal(body.error.reset_at, undefined)
  assert.ok(!/its credits renew at/.test(body.error.message))
})

test("through the plugin: accounts with no uid are still told apart by accountId, each with its own end", async () => {
  const one = { type: "oauth", access: uniq("accA"), refresh: uniq("refA"), source: "browser", domain: HOST, accountId: uniq("onlyA") }
  const two = { type: "oauth", access: uniq("accB"), refresh: uniq("refB"), source: "browser", domain: HOST, accountId: uniq("onlyB") }
  const endOf = new Map([
    [one.access, secAligned(Date.now() + 8 * HOUR)],
    [two.access, secAligned(Date.now() + 2 * HOUR)],
  ])
  const { state, client, fetchImpl } = harness({ cycleEndFor: (bearer) => endOf.get(bearer) ?? secAligned(Date.now() + 8 * HOUR) })
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => false }, fetch: fetchImpl })

  state.auth = one
  await plugin.auth.usage(async () => one)
  state.auth = two
  await plugin.auth.usage(async () => two)

  const keptOne = Math.floor(endOf.get(one.access) / 1000) * 1000
  const keptTwo = Math.floor(endOf.get(two.access) / 1000) * 1000
  assert.equal(I.creditsRenewalAt(one), keptOne)
  assert.equal(I.creditsRenewalAt(two), keptTwo)
  assert.notEqual(keptOne, keptTwo, "the two cards name different ends")

  // the refusal of one names that one's end, not the other's
  state.auth = two
  const loader = await plugin.auth.loader(async () => two)
  const res = await chatRequest(loader)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("X-WorkBuddy-Reset-At"), iso(keptTwo))
  assert.equal(I.creditsRenewalAt(one), keptOne, "one account's refusal leaves the other's memory alone")
})

test("a refusal on one account without a uid must not drop another such account's cached card", async () => {
  // Two accounts that reach the plugin without a uid share the empty-uid slot
  // of usageKey, and invalidateUsage() sweeps by "site|uid": the sweep of one
  // takes the other's card with it. Cache only, no wrong words, but it is a
  // cross-account deletion all the same.
  const one = { type: "oauth", access: uniq("sweepA"), refresh: uniq("sweepAr"), source: "browser", domain: HOST, accountId: uniq("sweepA-acct") }
  const two = { type: "oauth", access: uniq("sweepB"), refresh: uniq("sweepBr"), source: "browser", domain: HOST, accountId: uniq("sweepB-acct") }
  const { state, client, fetchImpl } = harness()
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => false }, fetch: fetchImpl })

  state.auth = one
  await plugin.auth.usage(async () => one)
  state.auth = two
  await plugin.auth.usage(async () => two)
  assert.equal(state.summaryReads, 2)

  // two's refusal invalidates two's card -- and, as it is written, one's too
  const loader = await plugin.auth.loader(async () => two)
  const refused = await chatRequest(loader)
  assert.equal(refused.status, 429)

  state.auth = one
  await plugin.auth.usage(async () => one)
  assert.equal(state.summaryReads, 2, "the other account's card is still cached: no third read")
})

test("a refusal on one account must not drop a different account's cached card when both have a uid", async () => {
  const one = { type: "oauth", uid: uniq("keep1"), access: uniq("keep1a"), refresh: uniq("keep1r"), source: "browser", domain: HOST }
  const two = { type: "oauth", uid: uniq("keep2"), access: uniq("keep2a"), refresh: uniq("keep2r"), source: "browser", domain: HOST }
  const { state, client, fetchImpl } = harness()
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => false }, fetch: fetchImpl })

  state.auth = one
  await plugin.auth.usage(async () => one)
  state.auth = two
  await plugin.auth.usage(async () => two)
  assert.equal(state.summaryReads, 2)

  const loader = await plugin.auth.loader(async () => two)
  const refused = await chatRequest(loader)
  assert.equal(refused.status, 429)

  state.auth = one
  await plugin.auth.usage(async () => one)
  assert.equal(state.summaryReads, 2, "a named uid's card survives another account's refusal")
})
