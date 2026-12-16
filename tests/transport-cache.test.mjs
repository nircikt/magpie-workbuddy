import { test } from "node:test"
import assert from "node:assert/strict"
import { WorkBuddyAuthPlugin, _internal } from "../index.mjs"

const site = _internal.SITES.workbuddy
const auth = { type: "oauth", uid: "cache-user", access: "access-cache", source: "browser" }
const client = { auth: { get: async () => auth, set: async () => {}, remove: async () => {}, lock: async (_key, fn) => fn() } }

function configBody(models = [{ id: "m1", name: "M1", credits: 0 }]) {
  return {
    data: {
      models,
      agents: [{ name: "cli", models: models.map((m) => m.id) }],
    },
  }
}

function configResponse(body = configBody(), init = {}) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init })
}

test("liveModels uses host-injected fetch and caps body reads", async () => {
  const seen = []
  const injected = async (input) => {
    seen.push(String(input))
    return configResponse()
  }
  const original = globalThis.fetch
  globalThis.fetch = async () => { throw new Error("global fetch must not be used") }
  try {
    const models = await _internal.liveModels(injected, site, { ...auth })
    assert.deepEqual(models.map((m) => m.id), ["m1"])
    assert.equal(seen.length, 1)
    assert.match(seen[0], /\/v3\/config$/)
  } finally {
    globalThis.fetch = original
  }

  const slow = new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("x".repeat(1024)))
    },
  }), { status: 502 })
  const started = Date.now()
  const text = await _internal.explained(slow)
  assert.equal(text.status, 502)
  assert.ok(Date.now() - started < 10_000, "idle body read must time out")
})

test("catalog reads are single-flight and cache success for ten minutes", async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const injected = async () => {
    calls++
    await gate
    return configResponse()
  }
  const plugin = await WorkBuddyAuthPlugin({ client, magpie: { option: () => false }, fetch: injected })
  const first = plugin.provider.models({ models: {} }, { auth })
  const second = plugin.provider.models({ models: {} }, { auth })
  await Promise.resolve()
  release()
  const [one, two] = await Promise.all([first, second])
  assert.equal(calls, 1, "concurrent model reads share one request")
  assert.deepEqual(Object.keys(one).filter((k) => k === "m1"), Object.keys(two).filter((k) => k === "m1"))
  await plugin.provider.models({ models: {} }, { auth })
  assert.equal(calls, 1, "successful catalog is cached")
})

test("catalog cache deduplicates reads and keeps last result", async () => {
  let calls = 0
  const injected = async () => {
    calls++
    return configResponse()
  }
  const plugin = await WorkBuddyAuthPlugin({ client, magpie: { option: () => false }, fetch: injected })
  const result = await plugin.provider.models({ models: {} }, { auth })
  assert.ok(result.m1)
  await plugin.provider.models({ models: {} }, { auth })
  await plugin.provider.models({ models: {} }, { auth })
  assert.equal(calls, 1, "successful catalog is cached")
})

test("usage caches success, deduplicates flights and preserves 429", async () => {
  let calls = 0
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const injected = async (input) => {
    calls++
    await gate
    if (String(input).includes("/billing/meter/get-user-resource-summary")) {
      return new Response(JSON.stringify({ error: { message: "slow down" } }), {
        status: 429,
        headers: { "content-type": "application/json", "Retry-After": "17" },
      })
    }
    return configResponse()
  }
  const plugin = await WorkBuddyAuthPlugin({ client, magpie: { option: () => false }, fetch: injected })
  const first = plugin.auth.usage(async () => auth)
  const second = plugin.auth.usage(async () => auth)
  await new Promise((resolve) => setTimeout(resolve, 10))
  release()
  const [one, two] = await Promise.all([first, second])
  assert.equal(calls, 1, "concurrent usage reads share one flight")
  assert.equal(one.status, 429)
  assert.equal(one.headers.get("Retry-After"), "17")
  assert.equal(one.headers.get("X-Magpie-Sign-In"), "kept")
  assert.equal(two.status, 429)
  const third = await plugin.auth.usage(async () => auth)
  assert.equal(third.status, 429)
  assert.equal(calls, 1, "failed usage is cached for five seconds")
})
