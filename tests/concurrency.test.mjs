import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve, dirname } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const source = readFileSync(resolve(root, "index.mjs"), "utf8")

test("plugin declares no local concurrency cap", () => {
  assert.equal(pkg.magpie.maxConcurrency, 0)
})

test("429 keeps its status and Retry-After without a second chat or leaked auth", async () => {
  const token = "fixture-access-token-0123456789"
  const requests = []
  const fakeFetch = async (input, init) => {
    requests.push({ url: String(input), headers: new Headers(init?.headers) })
    if (String(input).endsWith("/v2/report")) return new Response("{}", { status: 200 })
    return new Response(JSON.stringify({ code: 429, msg: "usage exceeds frequency limit" }), {
      status: 429,
      headers: { "content-type": "application/json", "Retry-After": "93" },
    })
  }
  const originalFetch = globalThis.fetch
  globalThis.fetch = () => { throw new Error("global fetch must not be used") }
  try {
    const plugin = await (await import("../index.mjs")).WorkBuddyAuthPlugin({
      client: { auth: { get: async () => null, set: async () => {} } },
      fetch: fakeFetch,
    })
    const loader = await plugin.auth.loader(async () => ({
      type: "oauth",
      source: "browser",
      access: token,
      refresh: "fixture-refresh-token-9876543210",
      uid: "fixture-user",
      expires: Date.now() + 3600000,
    }))
    const res = await loader.fetch("https://copilot.tencent.com/v2/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer agent-token" },
      body: JSON.stringify({ model: "kimi-k3.2-flash", messages: [{ role: "user", content: "hello" }] }),
    })
    assert.equal(res.status, 429)
    assert.equal(res.headers.get("Retry-After"), "93")
    const chats = requests.filter((r) => r.url.endsWith("/v2/chat/completions"))
    assert.equal(chats.length, 1)
    assert.match(chats[0].headers.get("Authorization") ?? "", new RegExp(token))
    const body = await res.text()
    assert.match(body, /usage exceeds frequency limit/)
    assert.ok(!body.includes(token))
  } finally {
    globalThis.fetch = originalFetch
  }
})
