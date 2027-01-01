import { after, before, beforeEach, test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin, _internal as I } from "../index.mjs"
import { reset as resetDeviceToken } from "../lib/device-token.mjs"

// Renewal / anti-revocation hardening ported from Pro 0.3.13 + 0.3.23
// (upstream 0.2.89 / 0.2.90 / 0.2.92 / 0.2.95 / 0.2.100), plus safe auth-path
// device-token gating. All tests drive real source through _internal or the
// plugin's own fetch hook; no network calls are made.

const site = I.SITES.workbuddy
const aiSite = I.SITES["workbuddy-ai"]
const json = (body, init = {}) =>
  new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  })
const invalidToken401 = () =>
  new Response(JSON.stringify({ error: { message: "invalid token" } }), {
    status: 401,
    headers: { "content-type": "application/json", "www-authenticate": 'Bearer realm="copilot", error="invalid_token"' },
  })
const bare401 = () => new Response("<html>401</html>", { status: 401, headers: { "content-type": "text/html" } })
const jwt = (iat, exp) => {
  const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
  return `${part({ alg: "RS256" })}.${part({ iat, exp })}.sig`
}
const nowSec = () => Math.floor(Date.now() / 1000)
const authOf = (uid, refresh, access = "acc-" + uid) => ({
  type: "oauth", uid, access, refresh, source: "browser",
  domain: "copilot.tencent.com", expires: Date.now() + 3600_000,
})
const CHAT_URL = "https://copilot.tencent.com/v2/chat/completions"
const REFRESH_URL = "https://copilot.tencent.com" + "/v2/" + "plugin/auth/token/refresh"
const SUMMARY_URL = "https://copilot.tencent.com" + "/billing/meter/get-user-resource-summary"
const ENTERPRISE_METER_URL = "https://copilot.tencent.com" + "/billing/meter/get-enterprise-user-usage"

async function harness(auth, fakeFetch, logs = []) {
  const client = {
    auth: {
      get: async () => auth,
      set: async () => {},
      remove: async () => {},
      lock: async (_key, fn) => fn(undefined),
    },
    app: { log: ({ body }) => { logs.push(body); return Promise.resolve() } },
  }
  return {
    logs,
    client,
    plugin: await WorkBuddyAuthPlugin({ client, magpie: { option: () => undefined }, fetch: fakeFetch }),
    loader: async () => {
      const p = await WorkBuddyAuthPlugin({ client, magpie: { option: () => undefined }, fetch: fakeFetch })
      return p.auth.loader(async () => auth)
    },
  }
}

const clearHolds = () => {
  I.refusedAnew.clear()
  I.refusedRefresh.clear()
  I.unsure.clear()
  I.failed.clear()
  I.aheadHeld.clear()
  I.agedTurns.clear()
}

// expire an anewHeld wait and the one-minute renewal replay, without losing
// the consecutive count, so a deterministic test can walk to the sixth refusal
const expireHold = (a, uid = a.uid) => {
  const key = I.nearKey(site, { ...a, uid })
  const h = I.refusedAnew.get(key)
  if (h) h.until = 0
  for (const done of I.renewed.values()) done.at = 0
}

before(clearHolds)
after(clearHolds)

test("renewedRefused keeps the sign-in below six consecutive refusals and requires sign-in at six", async () => {
  const a = authOf("hold-uid-1", "ref-hold-1", "acc-hold-0")
  let access = a.access
  let refreshes = 0
  let chats = 0
  const seen = []
  const fetchImpl = async (url, init) => {
    const u = String(url)
    seen.push(u)
    if (u === REFRESH_URL) {
      refreshes++
      access = "acc-hold-" + refreshes
      return json({ data: { accessToken: access, refreshToken: "ref-hold-" + (refreshes + 1), expiresIn: 3600 } })
    }
    if (u === CHAT_URL) {
      chats++
      // every refreshed token is refused with invalid_token
      return invalidToken401()
    }
    return json({ data: {} })
  }
  const { loader, logs } = await harness(a, fetchImpl)
  const send = async () => {
    const l = await loader()
    return l.fetch(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })
  }
  const statuses = []
  for (let round = 1; round <= 6; round++) {
    const res = await send()
    statuses.push({ status: res.status, signIn: res.headers.get("X-Magpie-Sign-In") })
    if (round < 6) expireHold({ ...a, access })
  }
  // 1..5 are kept with a 401 (never a 200); the sixth requires a sign-in
  for (let i = 0; i < 5; i++) {
    assert.equal(statuses[i].status, 401)
    assert.equal(statuses[i].signIn, "kept")
  }
  assert.equal(statuses[5].status, 401)
  assert.equal(statuses[5].signIn, "expired")
  assert.equal(I.refusedAnew.get(I.nearKey(site, a))?.n, 6)
  assert.equal(I.anewSaid(I.refusedAnew.get(I.nearKey(site, a))).kind, "renewed refused")
  assert.equal(refreshes, 6)
  assert.equal(chats, 12)
  assert.ok(logs.some((l) => l.level === "warn" && /6 times in a row/.test(l.message)))
  // a sign-in made since has another account digest and starts afresh
  assert.equal(I.anewHeld(site, authOf("fresh-uid", "ref-fresh", "acc-fresh")), undefined)
})

test("anewHeld stops a second request inside the wait from spending another refresh token", async () => {
  clearHolds()
  const a = authOf("hold-uid-2", "ref-hold-2", "acc-hold-2-0")
  let refreshes = 0
  const fetchImpl = async (url) => {
    if (String(url) === REFRESH_URL) {
      refreshes++
      return json({ data: { accessToken: "acc-hold2-" + refreshes, refreshToken: "ref-hold2-next", expiresIn: 3600 } })
    }
    return invalidToken401()
  }
  const { loader } = await harness(a, fetchImpl, [])
  const send = async () => {
    const l = await loader()
    return l.fetch(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })
  }
  const first = await send()
  assert.equal(first.status, 401)
  assert.equal(first.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(refreshes, 1)
  const h = I.anewHeld(site, a)
  assert.ok(h && h.n === 1 && h.kind === undefined)
  // inside the wait: reissued returns anewSaid(held) without calling renew
  const second = await send()
  assert.equal(second.status, 401)
  assert.equal(second.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(refreshes, 1, "no second refresh token may be spent inside the hold")
  // WorkBuddy accepting the token ends the count
  assert.equal(I.accepted(site, a, "a chat"), "renewed")
  assert.equal(I.refusedAnew.size, 0)
})

test("bare 401 on chat and usage read logs a warning and spends no refresh token", async () => {
  clearHolds()
  const a = authOf("bare-uid", "ref-bare-1", "acc-bare-secret-token")
  const seen = []
  const logs = []
  const fakeFetch = async (url, init) => {
    const u = String(url)
    seen.push(u)
    if (u === CHAT_URL || u === SUMMARY_URL) return bare401()
    throw new Error("unexpected request: " + u)
  }
  const { plugin, loader } = await harness(a, fakeFetch, logs)
  const l = await loader()
  const res = await l.fetch(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 401)
  assert.equal(res.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(seen.filter((u) => u === REFRESH_URL).length, 0)
  assert.equal(seen.filter((u) => u === CHAT_URL).length, 1)
  assert.ok(logs.some((x) => x.level === "warn" && /without invalid_token/.test(x.message) && /no refresh token was spent/.test(x.message)))
  assert.ok(logs.every((x) => !x.message.includes(a.access)))

  const usage = await plugin.auth.usage(async () => a, { fetch: fakeFetch })
  assert.equal(usage.signIn, "kept")
  assert.ok(usage.error || usage.message)
  assert.equal(seen.filter((u) => u === REFRESH_URL).length, 0)
  assert.ok(logs.filter((x) => /no refresh token was spent/.test(x.message)).length >= 2)
  assert.ok(logs.every((x) => !x.message.includes(a.refresh)))
  // bareSaid is directly testable with a pure stub client
  const direct = []
  I.bareSaid(site, { app: { log: ({ body }) => direct.push(body) } }, a, "a chat")
  assert.equal(direct.length, 1)
  assert.equal(direct[0].level, "warn")
})

test("12153 unsure refreshes back off and give up without marking the account on a transient fault", async () => {
  clearHolds()
  const key = site.id + "\n" + "ref-unsure-1"
  const unsureWB = () => new I.WBError("WorkBuddy: 12153: backend temporarily unavailable", 12153, 401, "12153: backend temporarily unavailable")
  assert.equal(I.signInGone(unsureWB()), false)
  assert.equal(I.signInUnsure(unsureWB()), true)
  assert.equal(I.signInUnsure(new I.WBError("x", 12153, 502, "bad gateway")), true)
  assert.equal(I.signInUnsure(new I.WBError("x", 0, 500, "server error")), false)
  assert.equal(I.signInUnsure(new I.WBError("x", 0, 429, "429")), false)
  assert.equal(I.signInGone(new I.WBError("invalid_grant", 12153, 401, "invalid_grant")), true)
  assert.equal(I.signInGone(new I.WBError("revoked", 12153, 401, "refresh token revoked")), true)
  assert.equal(I.refreshRefused(unsureWB()), false)

  // real spend()/fresh() records the unsure refusal and waits before asking again
  const a = authOf("unsure-uid", "ref-unsure-1", "acc-unsure-1")
  let spends = 0
  const logs = []
  const fetchImpl = async (url) => {
    if (String(url) === REFRESH_URL) {
      spends++
      throw unsureWB()
    }
    return json({ data: {} })
  }
  const { client } = await harness(a, fetchImpl, logs)
  const stale = { ...a, expires: Date.now() + 1000 }
  const first = await I.fresh(site, client, stale, fetchImpl)
  assert.equal(first.access, a.access, "current access token is kept")
  assert.equal(spends, 1)
  assert.ok(I.unsureWaiting(key))
  assert.ok(logs.some((l) => /tried again after a wait/.test(l.message)))
  const second = await I.fresh(site, client, stale, fetchImpl)
  assert.equal(spends, 1, "the wait must stop a second spend of the one-shot refresh token")
  assert.equal(second.access, a.access)

  // six refusals in the same words give up; the refresh token is held, and
  // fresh() never turns a transient 12153 into an "expired" sign-in
  I.unsure.clear()
  I.refusedRefresh.clear()
  const same = []
  for (let i = 1; i <= I.UNSURE_MOST; i++) {
    const e = unsureWB()
    I.unsureRefused(key, e)
    same.push(e)
    if (i < I.UNSURE_MOST) {
      assert.equal(e.givenUp, undefined)
      assert.ok(I.unsureWaiting(key))
      const h = I.unsure.get(key)
      h.until = 0
      assert.equal(h.n, i)
    }
  }
  const last = same.at(-1)
  assert.equal(last.givenUp, I.UNSURE_MOST)
  assert.ok(I.refusedRefresh.has(key))
  assert.match(I.givenUpSaid(last), /6 times in a row/)
  assert.equal(I.refreshRefused(last), true)
})

test("aged renewal is staggered so multiple accounts do not renew in lockstep", async () => {
  clearHolds()
  const now = nowSec()
  const longAccess = jwt(now - 2 * 86400, now + 29 * 86400)
  const mk = (uid) => ({ ...authOf(uid, "ref-" + uid, longAccess), expires: (now + 29 * 86400) * 1000 })
  const a1 = mk("aged-1")
  const a2 = mk("aged-2")
  assert.equal(I.aged(a1), true)
  const k1 = I.aheadKey(site, a1)
  const k2 = I.aheadKey(site, a2)
  assert.equal(I.agedTurn(site, k1), true)
  assert.equal(I.agedTurn(site, k2), false)
  assert.equal(I.agedTurns.get(site.id).until - Date.now(), I.AGED_GAP_MS)
  I.agedTurns.get(site.id).until = 0
  assert.equal(I.agedTurn(site, k2), true)

  I.agedTurns.clear()
  let refreshes = []
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u === REFRESH_URL) {
      refreshes.push(u)
      return json({ data: { accessToken: longAccess, refreshToken: "ref-next", expiresIn: 29 * 86400 } })
    }
    return json({ data: {} })
  }
  const { client } = await harness(a1, fetchImpl, [])
  await I.fresh(site, client, a1, fetchImpl)
  assert.equal(refreshes.length, 1)
  await I.fresh(site, client, a2, fetchImpl)
  assert.equal(refreshes.length, 1, "the second aged account waits for its turn")
})

test("transient and diagnostic errors stay errors and are never swallowed into 200", async () => {
  clearHolds()
  const a = authOf("error-uid", "ref-error", "acc-error")
  const cases = [
    new Response("busy", { status: 429, headers: { "Retry-After": "17" } }),
    new Response("down", { status: 503 }),
    new Response("gateway", { status: 502 }),
  ]
  for (const src of cases) {
    const res = await I.explained(src)
    assert.equal(res.status, src.status)
  }
  const fakeFetch = async (url) => {
    if (String(url) === CHAT_URL) return new Response("temporarily unavailable", { status: 503 })
    return json({ data: {} })
  }
  const { loader } = await harness(a, fakeFetch)
  const l = await loader()
  const res = await l.fetch(CHAT_URL, { method: "POST", body: JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] }) })
  assert.equal(res.status, 503)
  assert.notEqual(res.status, 200)
})

test("cloud-hosted enterprise hosts, displayName naming, and mixed-backup import stay build-scoped", async () => {
  for (const d of ["acme.sso.copilot.tencent.com", "acme.copilot.qq.com", "acme.sso.codebuddy.cn"]) {
    assert.equal(I.enterpriseHost(d), d)
    assert.equal(I.enterpriseHost("https://" + d + "/login"), d)
    assert.equal(I.endpointOf(site, { domain: d }), "https://" + d)
    assert.equal(I.domainBuild(d), "workbuddy")
  }
  for (const d of ["tencent.sso.copilot.tencent.com", "tencent.sso.codebuddy.cn", "copilot.tencent.com", "selfhost.example.internal", "acme.workbuddy.ai"]) {
    assert.equal(I.enterpriseHost(d), "")
    assert.equal(I.endpointOf(site, { domain: d }), site.endpoint)
  }
  assert.equal(I.domainBuild("acme.workbuddy.ai"), "workbuddy-ai")
  assert.equal(I.otherSite(aiSite, { domain: "acme.sso.copilot.tencent.com" }), I.SITES.workbuddy.name)
  assert.equal(I.otherSite(site, { domain: "acme.workbuddy.ai" }), I.SITES["workbuddy-ai"].name)

  const person = { nickname: "admin", displayName: "Alice", enterpriseUserName: "Alice E", uid: "u-1" }
  assert.equal(I.enterpriseNameOf(person), "Alice")
  assert.equal(I.accountName(person, { id: "ent-123456", name: "Acme" }), "Alice · Acme")
  assert.equal(I.accountName({ nickname: "Bob", uid: "u-2" }, null), "Bob")

  const mixed = JSON.stringify({
    workbuddy: { access: "acc-cn", refresh: "", uid: "u-cn", expiresAt: Date.now() + 3600_000 },
    "workbuddy-ai-1": { access: "acc-ai", refresh: "", uid: "u-ai", expiresAt: Date.now() + 3600_000 },
  })
  const cnEntries = I.signInsIn(mixed, site)
  assert.equal(cnEntries.length, 1)
  assert.equal(cnEntries[0].a.access, "acc-cn")
  const aiEntries = I.signInsIn(mixed, aiSite)
  assert.equal(aiEntries.length, 1)
  assert.equal(aiEntries[0].a.access, "acc-ai")
  // a sign-in's own domain beats the build name it is filed under
  const byDomain = I.signInsIn(JSON.stringify({ workbuddy: { access: "acc-ai", domain: "www.workbuddy.ai" } }), site)
  assert.equal(byDomain.length, 1)
  assert.match(byDomain[0].error, /WorkBuddy AI/)
  // mixed backup import must not spend the other build's one-shot refresh token
  const seen = []
  const client = { auth: { get: async () => null, set: async () => {} } }
  const results = await I.importSignIns(site, [JSON.stringify({
    workbuddy: { access: "acc-cn", refresh: "", uid: "u-cn", expiresAt: Date.now() + 3600_000 },
    "workbuddy-ai": { access: "acc-ai", refresh: "ref-ai-spend", uid: "u-ai", expiresAt: Date.now() + 3600_000 },
  })], client, async (url) => {
    seen.push(String(url))
    return json({ data: { uid: "u-cn" } })
  })
  assert.equal(results.length, 1)
  assert.equal(results[0].type, "success")
  assert.equal(seen.some((u) => /auth\/token\/refresh/.test(u)), false)

  // CN provider exposes the enterprise browser sign-in method and validates its host
  const probe = await WorkBuddyAuthPlugin({ client, magpie: { option: () => undefined }, fetch: async () => json({ data: {} }) })
  const entMethod = probe.auth.methods.find((m) => /enterprise account/.test(m.label))
  assert.ok(entMethod)
  assert.equal(entMethod.prompts[0].validate("selfhost.example.internal"), I.NOT_ENTERPRISE)
  assert.equal(entMethod.prompts[0].validate("acme.sso.copilot.tencent.com"), undefined)
  const aiProbe = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => undefined }, fetch: async () => json({ data: {} }) })
  assert.equal(aiProbe.auth.methods.some((m) => /enterprise account/.test(m.label)), false)
})

test("enterprise billing meter supplies credits when the resource summary lists no packages", async () => {
  const a = { ...authOf("ent-meter-uid", "ref-ent-meter", "acc-ent-meter"), enterpriseId: "ent-abcdef", domain: "acme.sso.copilot.tencent.com" }
  const seen = []
  const fakeFetch = async (url) => {
    const u = String(url)
    seen.push(u)
    if (u.includes("/billing/meter/get-user-resource-summary")) return json({ data: { Packages: [], CreditGroups: [] } })
    if (u.includes("/billing/meter/get-enterprise-user-usage")) {
      return json({ data: { credit: 120, limitNum: 500, cycleStartTime: "2026-12-01 00:00:00", cycleResetTime: "2027-01-01 00:00:00" } })
    }
    return json({ data: { models: [] } })
  }
  const { plugin } = await harness(a, fakeFetch)
  const usage = await plugin.auth.usage(async () => a, { fetch: fakeFetch })
  assert.equal(usage.signIn, "kept")
  assert.equal(usage.plan, "Enterprise")
  assert.equal(usage.windows?.[0]?.name, "Credits")
  assert.equal(usage.windows?.[0]?.amount, 120)
  assert.equal(usage.windows?.[0]?.limit, 500)
  assert.ok(seen.some((u) => u.includes("/billing/meter/get-enterprise-user-usage")))
})

// ---- safe auth-path device token gating (Pro 0.3.17, default OFF) ------------

const TOKEN = "v3:" + "f".repeat(140)
const SET = ["WORKBUDDY_DEVICE_TOKEN_SDK", "WORKBUDDY_DEVICE_TOKEN_NODE", "WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS", "WORKBUDDY_DEVICE_TOKEN_VALUE", "MAGPIE_WORKBUDDY_DEVICE_TOKEN"]
const savedEnv = {}
let sdkRoot = ""

function fakeSdk(root) {
  const dir = join(root, "sdk")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fake-turing", version: "1.0.0", main: "index.js" }))
  writeFileSync(join(dir, "index.js"), [
    '"use strict"',
    "module.exports = { isSupported: () => true, configure: () => {}, fetchDeviceToken: () => Promise.resolve(" + JSON.stringify(TOKEN) + ") }",
    "",
  ].join("\n"))
  return dir
}

before(() => {
  sdkRoot = mkdtempSync(join(tmpdir(), "wb-renewal-hold-"))
  for (const name of SET) savedEnv[name] = process.env[name]
  process.env.WORKBUDDY_DEVICE_TOKEN_SDK = fakeSdk(sdkRoot)
  process.env.WORKBUDDY_DEVICE_TOKEN_NODE = process.execPath
  delete process.env.WORKBUDDY_DEVICE_TOKEN_VALUE
  delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
  process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "0"
  resetDeviceToken()
})

beforeEach(() => {
  process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "0"
  delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
  resetDeviceToken()
})

after(() => {
  for (const name of SET) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
  resetDeviceToken()
  rmSync(sdkRoot, { recursive: true, force: true })
})

test("auth-path device token allowlist is empty by default across all four CN OAuth paths", async () => {
  delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
  resetDeviceToken()
  assert.deepEqual(I.AUTH_DEVICE_PATHS, [
    "/v2/plugin/auth/state",
    "/v2/plugin/auth/token",
    "/v2/plugin/auth/token/refresh",
    "/v2/plugin/login/account",
  ])
  assert.deepEqual(I.DEVICE_TOKEN_AUTH_PATHS(), [])
  const a = authOf("auth-path-uid", "ref-auth-path")
  for (const path of I.AUTH_DEVICE_PATHS) {
    assert.deepEqual(await I.authDeviceHeaders(site, a, path), {})
  }
  // real browser sign-in state request carries no token by default
  const seen = []
  const { plugin } = await harness(a, async (url, init) => {
    seen.push({ url: String(url), headers: new Headers(init?.headers ?? {}) })
    return json({ data: { state: "st-1", authUrl: "https://copilot.tencent.com/login?x=1" } })
  })
  await plugin.auth.methods[0].authorize()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].headers.get("x-device-token"), null)
})

test("explicit allowlist attaches the token only to listed CN OAuth paths, never AI, key, enterprise or unlisted", async () => {
  delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
  resetDeviceToken()
  const allow = ["/v2/plugin/auth/state", "/v2/plugin/login/account"]
  process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS = allow.join(",")
  try {
    assert.deepEqual(I.DEVICE_TOKEN_AUTH_PATHS(), allow)
    const a = authOf("allow-uid", "ref-allow")
    const keyed = { ...a, key: "ck_1234567890", source: "key" }
    const ent = { ...a, enterpriseId: "ent-123" }
    for (const path of allow) {
      const h = await I.authDeviceHeaders(site, a, path)
      assert.equal(h["X-Device-Token"], TOKEN)
      assert.deepEqual(await I.authDeviceHeaders(aiSite, a, path), {})
      assert.deepEqual(await I.authDeviceHeaders(site, keyed, path), {})
      assert.deepEqual(await I.authDeviceHeaders(site, ent, path), {})
    }
    for (const path of ["/v2/plugin/auth/token", "/v2/plugin/auth/token/refresh", "/v2/other"]) {
      assert.deepEqual(await I.authDeviceHeaders(site, a, path), {})
    }
    // a real state request now carries the header on the CN sign-in path
    const seen = []
    const { plugin } = await harness(a, async (url, init) => {
      seen.push(new Headers(init?.headers ?? {}))
      return json({ data: { state: "st-2", authUrl: "https://copilot.tencent.com/login?x=2" } })
    })
    await plugin.auth.methods[0].authorize()
    assert.equal(seen[0].get("x-device-token"), TOKEN)
  } finally {
    delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
    resetDeviceToken()
    process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "0"
  }
})

test("refresh auth path is gated too, and a gated refresh failure is never swallowed into 200", async () => {
  delete process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN
  resetDeviceToken()
  process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS = "/v2/" + "plugin/auth/token/refresh"
  try {
    const a = authOf("refresh-gate-uid", "ref-refresh-gate")
    const stale = { ...a, expires: Date.now() + 1000 }
    const seen = []
    const fetchImpl = async (url, init) => {
      seen.push({ url: String(url), headers: new Headers(init?.headers ?? {}) })
      if (String(url) === REFRESH_URL) return json({ data: { accessToken: "acc-next", refreshToken: "ref-next", expiresIn: 3600 } })
      return json({ data: {} })
    }
    const { client } = await harness(a, fetchImpl)
    const next = await I.fresh(site, client, stale, fetchImpl)
    assert.equal(next.access, "acc-next")
    assert.equal(seen.length, 1)
    assert.equal(seen[0].headers.get("x-device-token"), TOKEN)

    // the international build and API keys never get the header on refresh
    seen.length = 0
    const ai = { ...a, refresh: "ref-refresh-gate-ai", domain: "www.workbuddy.ai" }
    await I.fresh(aiSite, client, { ...ai, expires: Date.now() + 1000 }, fetchImpl)
    assert.equal(seen[0].headers.get("x-device-token"), null)
    seen.length = 0
    const keyed = { ...a, refresh: "ref-refresh-gate-key", key: "ck_1234567890", source: "key" }
    await I.fresh(site, client, { ...keyed, expires: Date.now() + 1000 }, fetchImpl)
    assert.equal(seen[0].headers.get("x-device-token"), null)
  } finally {
    delete process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS
    resetDeviceToken()
    process.env.MAGPIE_WORKBUDDY_DEVICE_TOKEN = "0"
  }
})
