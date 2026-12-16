import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))

test("provider ids stay compatible with installed magpie accounts", () => {
  assert.deepEqual(Object.keys(pkg.magpie.providers), ["workbuddy", "workbuddy-ai"])
  assert.equal(pkg.magpie.providers.workbuddy.id, "workbuddy")
  assert.equal(pkg.magpie.providers["workbuddy-ai"].id, "workbuddy-ai")
})

test("no MCP tools are declared", () => {
  assert.equal(pkg.magpie.mcp, undefined)
  assert.equal(pkg.magpie.capabilities?.mcp, undefined)
  assert.ok(!JSON.stringify(pkg).includes("mcp"))
})

test("plugin source keeps the two mature provider factories", async () => {
  const mod = await import("../index.mjs")
  assert.equal(typeof mod.WorkBuddyAuthPlugin, "function")
  assert.equal(typeof mod.WorkBuddyAIAuthPlugin, "function")
  assert.ok(mod._internal && typeof mod._internal === "object")
})

test("red-team contract forbids error swallowing into plain 200", () => {
  const doc = readFileSync(resolve(root, "ERROR-CODES.md"), "utf8")
  assert.match(doc, /never swallowed into HTTP 200/)
  assert.match(doc, /Retry-After/)
  assert.match(doc, /options\.redteam/)
  assert.match(doc, /hide_dsh/)
  assert.match(doc, /11128/)
  assert.match(doc, /11140/)
})

test("README documents the default-on hide_dsh switch", () => {
  const readme = readFileSync(resolve(root, "README.md"), "utf8")
  assert.match(readme, /hide_dsh/)
  assert.match(readme, /default on/)
})
