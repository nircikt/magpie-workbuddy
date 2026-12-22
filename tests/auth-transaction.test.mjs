import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkBuddyAuthPlugin, _internal as I } from "../index.mjs"

const site = I.SITES.workbuddy

test("stale lock reclamation is exclusive through the real lock protocol", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-lock-"))
  const name = "lock-test"
  const file = I.authLockPath(name, dir)
  writeFileSync(file, JSON.stringify({ pid: 999999, owner: "stale", at: 1 }))
  const acquired = await Promise.all([
    I.withAuthLock(name, async () => "first", 500, dir),
    I.withAuthLock(name, async () => "second", 500, dir),
  ])
  assert.deepEqual(acquired.sort(), ["first", "second"])
  assert.equal(readdirSync(dir).filter((x) => x.endsWith(".lock")).length, 0)
})

test("renewedTokens distinguishes token rotation from an expiry-only refresh", () => {
  const a = { access: "a", refresh: "r", expires: 1, domain: "d", tokenType: "Bearer" }
  assert.equal(I.renewedTokens(a, { ...a, expires: 2 }), false)
  assert.equal(I.renewedTokens(a, { ...a, access: "b" }), true)
  assert.equal(I.renewedTokens(a, { ...a, refresh: "s" }), true)
  const merged = I.merge({ ...a, uid: "u", enterpriseId: "e" }, { accessToken: "b", expiresIn: 3600 })
  assert.equal(merged.uid, "u")
  assert.equal(merged.enterpriseId, "e")
  assert.equal(merged.access, "b")
})

test("a failed save is retried from the durable unsaved rotation and then cleared", async () => {
  const spent = "spent-rotation-unique-0001"
  const next = { type: "oauth", source: "browser", uid: "u", access: "saved-access", refresh: "saved-refresh-unique-0001", expires: Date.now() + 3600_000 }
  const key = I.refreshDigest(site, spent)
  I.unsavedSignIns.set(key, next)
  let saved = null
  const client = { auth: { set: async ({ body }) => { saved = body } } }
  const a = { type: "oauth", source: "browser", uid: "u", access: "old-access", refresh: spent, expires: Date.now() + 3600_000 }
  const out = await I.fresh(site, client, a, async () => { throw new Error("no network expected") })
  assert.equal(out.access, "saved-access")
  assert.equal(saved.access, "saved-access")
  assert.equal(I.unsavedSignIns.has(key), false)
})

test("auth.refresh keeps the durable rotation until the host confirms its save", async () => {
  const spent = "spent-refresh-unique-0002"
  const next = { type: "oauth", source: "browser", uid: "u", access: "unsaved-access", refresh: "unsaved-refresh-unique-0002", expires: Date.now() + 3600_000 }
  const key = I.refreshDigest(site, spent)
  I.unsavedSignIns.set(key, next)
  const auth = { type: "oauth", source: "browser", uid: "u", access: "old-access", refresh: spent, expires: Date.now() + 3600_000 }
  const fields = await I.refreshed(site, auth, async () => { throw new Error("no network expected") })
  assert.equal(fields.access, "unsaved-access")
  assert.equal(I.unsavedSignIns.has(key), true, "durable recovery must survive until the host save is confirmed")
  I.unsavedSignIns.delete(key)
})

test("factory init exposes the real auth surface and recovery hook", async () => {
  const plugin = await WorkBuddyAuthPlugin({ client: { auth: { get: async () => null, set: async () => {} } }, fetch: async () => new Response("{}") })
  assert.equal(plugin.auth.provider, "workbuddy")
  assert.equal(typeof plugin.auth.loader, "function")
  assert.equal(typeof plugin.auth.refresh, "function")
  assert.ok(Array.isArray(plugin.auth.methods) && plugin.auth.methods.length >= 3)
})
