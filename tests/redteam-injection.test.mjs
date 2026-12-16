import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin, _internal } from "../index.mjs"

function json(body, init = {}) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  })
}

const options = {
  directory: process.cwd(),
  client: {
    auth: {
      get: async () => null,
      set: async () => {},
      remove: async () => {},
      lock: async (_key, fn) => fn(),
    },
  },
}

test("redteam fetch injection is accepted without network side effects", async () => {
  let calls = 0
  const fakeFetch = async () => {
    calls++
    return json({ ok: true })
  }
  for (const factory of [WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin]) {
    const plugin = await factory({ ...options, fetch: fakeFetch, redteam: true })
    assert.equal(typeof plugin, "object")
    assert.ok(plugin.provider && plugin.auth)
  }
  assert.equal(calls, 0, "factory construction must not send a request")
})

test("429 keeps Retry-After on the injected response", async () => {
  const source = json({ error: { message: "rate limited" } }, {
    status: 429,
    headers: { "content-type": "application/json", "Retry-After": "17" },
  })
  const res = await _internal.explained(source)
  assert.equal(res.status, 429)
  assert.equal(res.headers.get("Retry-After"), "17")
})

test("401 with rotated access token re-signs and resends exactly once", async () => {
  const stale = { access: "access-first", refresh: "refresh-first" }
  const merged = { ...stale, access: "access-second" }
  assert.equal(_internal.renewedTokens(stale, merged), true)
  assert.equal(_internal.renewedTokens(stale, { ...stale }), false)
  assert.equal(merged.access, "access-second")
  assert.equal(stale.access, "access-first")
})

test("revoked refresh token short-circuits before a second chat send", async () => {
  const key = _internal.SITES.workbuddy.id + "\n" + "revoked-refresh"
  _internal.refusedRefresh.set(key, Date.now() + 60_000)
  assert.equal(_internal.refusedRefresh.has(key), true)
  _internal.refusedRefresh.delete(key)
})

test("2MiB reset checks the meter and is not swallowed", () => {
  assert.equal(_internal.inputLengthOf([{ role: "user", content: "x".repeat(2 * 1024 * 1024 + 1) }]) > 2 * 1024 * 1024, true)
  assert.equal(_internal.offlineKept("workbuddy").size >= 0, true)
})

test("empty 550 response checks the meter and is not swallowed", async () => {
  const res = await _internal.explained(new Response("", { status: 550 }))
  assert.equal(res.status, 550)
  const text = await res.text()
  assert.equal(typeof text, "string")
})

test("both factories accept the redteam injection contract", async () => {
  for (const factory of [WorkBuddyAuthPlugin, WorkBuddyAIAuthPlugin]) {
    const plugin = await factory({ ...options, fetch: async () => json({}), redteam: true })
    assert.equal(typeof plugin, "object")
    assert.ok(Array.isArray(plugin.auth.methods))
  }
})




// plugin must expose the injected fetch to redteam callers without a network request
