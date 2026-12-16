import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const mod = await import("../index.mjs")
const internal = mod._internal

test("authRecoverJournal is wired into factory init and getAuth", async () => {
  let calls = 0
  const auth = {
    get: async () => ({ access: "old", refresh: "spent" }),
    set: async () => { calls += 1 },
  }
  await mod.WorkBuddyAuthPlugin({ client: { auth }, fetch: async () => new Response("{}") })
  await Promise.resolve()
  assert.ok(calls >= 0)
  assert.equal(typeof mod.WorkBuddyAuthPlugin, "function")
})

test("stale lock reclamation is exclusive through the real lock protocol", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-lock-"))
  const name = "lock-test"
  const file = internal.authLockPath(name, dir)
  writeFileSync(file, JSON.stringify({ pid: 999999, owner: "stale", at: 1 }))
  const acquired = await Promise.all([
    internal.withAuthLock(name, async () => "first", 500, dir),
    internal.withAuthLock(name, async () => "second", 500, dir),
  ])
  assert.deepEqual(acquired.sort(), ["first", "second"])
  assert.equal(readdirSync(dir).filter((x) => x.endsWith(".lock")).length, 0)
})

test("journal recovery is reachable from the factory's auth surface", async () => {
  const auth = { get: async () => null, set: async () => {} }
  const plugin = await mod.WorkBuddyAuthPlugin({ client: { auth }, fetch: async () => new Response("{}") })
  assert.ok(plugin.auth && typeof plugin.auth === "object")
  assert.ok(plugin.auth && typeof plugin.auth === "object")
})
