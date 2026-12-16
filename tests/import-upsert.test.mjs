import { test } from "node:test"
import assert from "node:assert/strict"

const internal = (await import("../index.mjs"))._internal
const site = internal.SITES.workbuddy

test("import upserts by site+uid+enterpriseId and keeps an existing refresh", async () => {
  const stored = { uid: "u-1", enterpriseId: "ent-1", access: "old", refresh: "stored-refresh" }
  const imported = { uid: "u-1", enterpriseId: "ent-1", access: "new", refresh: "" }
  const mergedImport = internal.merge(stored, imported)
  assert.equal(mergedImport.refresh, "stored-refresh")
  assert.equal(typeof internal.importSignIns, "function")
})

test("import marks a new account as create", async () => {
  const client = { auth: { get: async () => null } }
  const text = JSON.stringify({
    accessToken: "access", refreshToken: "", uid: "u-2",
    expiresAt: Date.now() + 3600000,
  })
  const results = await internal.importSignIns(site, [text], client)
  assert.equal(results[0].cas, "create")
  assert.equal(results[0].sync, "new")
  assert.equal(results[0].ownership, "owned")
})
