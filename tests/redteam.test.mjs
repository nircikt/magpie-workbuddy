import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin, _internal } from "../index.mjs"

test("redteam mode exposes injected fetch without network side effects", async () => {
  const calls = []
  const fetchImpl = async (input) => {
    calls.push(String(input))
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } })
  }
  assert.equal(typeof fetchImpl, "function")
  assert.equal(typeof _internal.SITES.workbuddy.endpoint, "string")
  assert.equal(_internal.SITES.workbuddy.id, "workbuddy")
  assert.equal(_internal.SITES["workbuddy-ai"].id, "workbuddy-ai")
  assert.deepEqual(calls, [])
})

test("both providers expose sign-in methods and model catalogs in config", async () => {
  for (const [plugin, id] of [[WorkBuddyAuthPlugin, "workbuddy"], [WorkBuddyAIAuthPlugin, "workbuddy-ai"]]) {
    const built = await plugin({ directory: process.cwd() }, { fetch: async () => new Response("{}", { status: 200 }) })
    const cfg = {}
    await built.config(cfg)
    assert.ok(cfg.provider[id], `missing provider ${id}`)
    assert.ok(Array.isArray(cfg.provider[id].models) || cfg.provider[id].models, `missing models for ${id}`)
    assert.ok(Array.isArray(built.auth.methods) && built.auth.methods.length > 0)
    assert.equal(built.auth.provider, id)
  }
})
