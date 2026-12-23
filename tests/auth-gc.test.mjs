import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { execFileSync } from "node:child_process"
import { fileURLToPath, pathToFileURL } from "node:url"
import { WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin, _internal as I } from "../index.mjs"

const ENTRY = pathToFileURL(resolve(fileURLToPath(new URL(".", import.meta.url)), "../index.mjs")).href

test("authGc expires pending logins and renewal sidecars by their own TTL", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-gc-"))
  const now = 2_000_000_000_000
  const loginTtl = I.SIGN_IN.total + 60_000
  const renewTtl = 10 * 60_000
  assert.ok(loginTtl < renewTtl, "fixture must distinguish the two TTLs")
  const write = (name, at) => writeFileSync(join(dir, name), JSON.stringify({ at }))

  write("login-aaaa.json", now - loginTtl)          // expired login with only `at`, even though inside the renew TTL
  write("login-bbbb.json", now - loginTtl + 1)      // fresh login
  write("renew-aaaa.json", now - renewTtl)          // expired renewal sidecar
  write("renew-bbbb.json", now - renewTtl + 1)      // fresh renewal sidecar
  writeFileSync(join(dir, "login-cccc.json"), JSON.stringify({ startedAt: now - loginTtl + 1000, expiresAt: now + 1000 })) // real pending-login shape, fresh
  writeFileSync(join(dir, "login-dddd.json"), JSON.stringify({ startedAt: now - 1000, expiresAt: now - 1, status: "cancelled" })) // cancelled sign-in past expiresAt
  writeFileSync(join(dir, "renew-dddd.json"), JSON.stringify({ createdAt: now - renewTtl - 1 }))
  write("journal-eeee.json", now - 10 * renewTtl)   // journals are recovered separately, never GC'd here
  write("login-not-hex.json", now - 10 * renewTtl)  // unrelated files are left alone

  I.authGc(now, dir)
  assert.deepEqual(readdirSync(dir).sort(), ["journal-eeee.json", "login-bbbb.json", "login-cccc.json", "login-not-hex.json", "renew-bbbb.json"])
})

test("authGc survives a missing auth directory", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "wb-gc-missing-")), "absent")
  assert.equal(I.authGc(Date.now(), dir), undefined)
})

test("both provider factories load with a real pending-login sidecar present", async () => {
  const home = mkdtempSync(join(tmpdir(), "wb-home-"))
  const tx = join(home, ".config", "magpie", "workbuddy-auth")
  mkdirSync(tx, { recursive: true })
  writeFileSync(join(tx, "login-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.json"), JSON.stringify({ at: Date.now() }))
  const script = [
    `const m = await import(${JSON.stringify(ENTRY)});`,
    `const client = { auth: { get: async () => null, set: async () => {}, remove: async () => {} } };`,
    `const magpie = { option: () => false };`,
    `const fetch = async () => new Response("{}");`,
    `const cn = await m.WorkBuddyAuthPlugin({ client, magpie, fetch });`,
    `const ai = await m.WorkBuddyAIAuthPlugin({ client, magpie, fetch });`,
    `console.log(JSON.stringify([cn.auth.provider, ai.auth.provider]));`,
  ].join("\n")
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, USERPROFILE: home },
    stdio: ["ignore", "pipe", "pipe"],
  })
  assert.deepEqual(JSON.parse(out.trim()), ["workbuddy", "workbuddy-ai"])
})

test("direct factories still expose the auth surface", async () => {
  const client = { auth: { get: async () => null, set: async () => {} } }
  const opts = { client, magpie: { option: () => false }, fetch: async () => new Response("{}") }
  assert.equal((await WorkBuddyAuthPlugin(opts)).auth.provider, "workbuddy")
  assert.equal((await WorkBuddyAIAuthPlugin(opts)).auth.provider, "workbuddy-ai")
})
