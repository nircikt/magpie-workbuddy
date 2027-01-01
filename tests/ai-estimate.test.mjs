import { after, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { WorkBuddyAIAuthPlugin, WorkBuddyAuthPlugin, _internal as I } from "../index.mjs"

const aiWin = I["ai" + "Windows"]
const savedXdg = process.env.XDG_CONFIG_HOME
const dirs = []
after(() => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME
  else process.env.XDG_CONFIG_HOME = savedXdg
  for (const d of dirs) rmSync(d, { recursive: true, force: true })
})

const configDir = (rows) => {
  const dir = mkdtempSync(join(tmpdir(), "wb-ai-est-"))
  dirs.push(dir)
  const config = join(dir, "magpie")
  mkdirSync(config, { recursive: true })
  if (rows) {
    const file = join(config, "usage.jsonl")
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n")
    const future = new Date(Date.now() + 60_000)
    utimesSync(file, future, future)
  }
  process.env.XDG_CONFIG_HOME = dir
  return dir
}

const client = {
  auth: {
    get: async () => undefined,
    set: async () => {},
    remove: async () => {},
    lock: async (_k, fn) => await fn(undefined),
    recovering: new Set(),
  },
  app: { log: async () => {} },
}
const json = (v) => new Response(JSON.stringify(v), { status: 200, headers: { "content-type": "application/json" } })
const meterFetch = async (input) => {
  const url = String(input)
  if (url.includes("/v3/config")) return json({ code: 0, data: { models: [{ id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", credits: "0.00" }], agents: [{ name: "cli", models: ["deepseek-v4.1-flash"] }] } })
  if (url.includes("get-user-resource-summary")) return json({ code: 0, data: { Packages: [], CreditGroups: [{ Kind: "plan_base", CycleTotalCapacity: "100", CycleUsedCapacity: "10" }] } })
  if (url.includes("get-user-resource-paid-packages") || url.includes("get-user-resource-free-packages")) return json({ code: 0, data: { Accounts: [], TotalCount: 0 } })
  return json({ code: 0, data: {} })
}
const authFor = (accountId) => ({
  type: "oauth", access: "acc-" + accountId, refresh: "ref-" + accountId, uid: accountId,
  accountId, source: "browser", domain: "www.workbuddy.ai", expires: Date.now() + 3600_000,
})
const usageWith = async (options, accountId = "tester") => {
  const plugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: (_id, key) => options[key] }, fetch: meterFetch })
  return await plugin.auth.usage(async () => authFor(accountId))
}

test("ai_flash_estimate is declared only on WorkBuddy AI, default off, with multilingual copy", async () => {
  const aiPlugin = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => undefined }, fetch: meterFetch })
  const cn = await WorkBuddyAuthPlugin({ client, magpie: { option: () => undefined }, fetch: meterFetch })
  const opt = aiPlugin.auth.options.find((o) => o.key === I.AI_ESTIMATE)
  assert.equal(I.AI_ESTIMATE, "ai_flash_estimate")
  assert.equal(opt.default, false)
  assert.ok(opt.label && opt.description)
  for (const lang of ["zh", "zh-TW", "ja", "de"]) {
    assert.ok(opt.labels?.[lang], `labels.${lang}`)
    assert.ok(opt.descriptions?.[lang], `descriptions.${lang}`)
  }
  assert.match(opt.description, /usage\.jsonl|ledger/)
  assert.ok(!aiPlugin.auth.options.some((o) => o.key === I.AI_LIVE_ASR) === false, "AI declares ai_live_asr")
  assert.ok(!cn.auth.options.some((o) => o.key === I.AI_ESTIMATE), "CN does not declare the AI option")
  assert.ok(cn.auth.options.some((o) => o.key === I.CN_ESTIMATE), "CN keeps cn_flash_estimate")
})

test("aiWin exposes FREE_WINDOW_AI as set-aside off and routed on", () => {
  const off = aiWin(false)
  const on = aiWin(true)
  assert.equal(off.length, 1)
  assert.equal(off[0], I.FREE_WINDOW_AI)
  assert.equal(on[0].routed, true)
  assert.equal(on[0].model, "deepseek-v4.1-flash")
  assert.deepEqual(on[0].aliases, ["deepseek-v4.1-flash-sg"])
  assert.notEqual(on[0], I.FREE_WINDOW_AI, "does not mutate the shared constant")
  const now = Date.now()
  const rows = [{ t: new Date(now - 1000).toISOString(), provider: "workbuddy-ai", providerAccount: "tester", model: "deepseek-v4.1-flash", status: 200, in: 25_000_000, cache_read: 0, out: 0 }]
  const card = I.freeWindowOf(rows, "tester", now, on[0])
  assert.equal(card.used, 50)
  assert.ok(card.resetsAt)
  assert.equal(card.aside, undefined)
  const aside = I.freeWindowOf(rows, "tester", now, off[0])
  assert.equal(aside.aside, true)
})

test("AI_ESTIMATE off keeps the estimate card set aside; on exposes used/resetsAt to routing", async () => {
  const now = Date.now()
  const start = new Date(now - 3600_000).toISOString()
  configDir([{
    t: start, provider: "workbuddy-ai", providerAccount: "tester",
    model: "deepseek-v4.1-flash", status: 200, in: 10_000_000, cache_read: 10_000_000, out: 5_000_000,
  }])
  const off = await usageWith({})
  const cardOff = off.windows.find((w) => w.name === I.FREE_WINDOW_AI.name)
  assert.ok(cardOff, "window card is still shown when off")
  assert.equal(cardOff.aside, true)
  assert.equal(cardOff.used, 50)

  const on = await usageWith({ [I.AI_ESTIMATE]: true })
  const cardOn = on.windows.find((w) => w.name === I.FREE_WINDOW_AI.name)
  assert.ok(cardOn, "window card is shown when on")
  assert.equal(cardOn.aside, undefined)
  assert.equal(cardOn.used, 50)
  assert.equal(cardOn.amount, 25_000_000)
  assert.equal(cardOn.resetsAt, new Date(Date.parse(start) + I.FREE_WINDOW_SPAN).toISOString())
  assert.deepEqual(cardOn.models, ["deepseek-v4.1-flash", "deepseek-v4.1-flash-sg"])
})

test("a WorkBuddy refusal always wins over the ledger estimate", async () => {
  const now = Date.now()
  const start = new Date(now - 3600_000).toISOString()
  const reset = now + 2 * 3600_000
  const resetSec = Math.floor(reset / 1000)
  configDir([
    {
      t: start, provider: "workbuddy-ai", providerAccount: "tester",
      model: "deepseek-v4.1-flash", status: 200, in: 1000, cache_read: 1000, out: 1000,
    },
    {
      t: new Date(now - 60_000).toISOString(), provider: "workbuddy-ai", providerAccount: "tester",
      model: "deepseek-v4.1-flash-sg", status: 429, resetAt: resetSec,
      err: JSON.stringify({ code: 6004, msg: "usage exceeds frequency limit", resetAt: resetSec }),
    },
  ])
  const usage = await usageWith({ [I.AI_ESTIMATE]: true })
  const card = usage.windows.find((w) => w.name === I.FREE_WINDOW_AI.refusedName)
  assert.ok(card, "refusal card replaces the estimate card")
  assert.equal(card.refused, true)
  assert.equal(card.used, 100)
  assert.equal(card.amount, undefined)
  assert.equal(card.resetsAt, new Date(resetSec * 1000).toISOString())
})

test("an unreadable ledger with AI_ESTIMATE on reports unknown, never 0 used", () => {
  const card = I.routedWindowOf(null, "tester", Date.now(), aiWin(true)[0])
  assert.equal(card.aside, true)
  assert.equal(card.display, "?")
  assert.equal(card.used, undefined)
})
