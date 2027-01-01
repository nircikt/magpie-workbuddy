import test from "node:test"
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SERVER = fileURLToPath(new URL("../scripts/turing-server.mjs", import.meta.url))
const TOKEN = "v3:" + "SERVER-FAKE-TOKEN-".repeat(5) + "END"
const KEY = "server-" + "test-key-123"
const dir = mkdtempSync(join(tmpdir(), "magpie-turing-server-test-"))

function makeFakeSdk(root) {
  const sdk = join(root, "resources", "app.asar.unpacked", "native", "turing-sdk")
  mkdirSync(join(sdk, "build", "Release"), { recursive: true })
  writeFileSync(join(sdk, "package.json"), JSON.stringify({ name: "fake-turing-sdk", main: "index.js" }))
  writeFileSync(join(sdk, "build", "Release", "turing-sdk-variant.json"), JSON.stringify({ variant: "domestic" }))
  writeFileSync(join(sdk, "index.js"), [
    '"use strict"',
    `const TOKEN = ${JSON.stringify(TOKEN)}`,
    'module.exports = { isSupported() { return true }, configure() {}, fetchDeviceToken() { return TOKEN } }',
    "",
  ].join("\n"))
  return sdk
}

const SDK = makeFakeSdk(dir)

test.after(() => rmSync(dir, { recursive: true, force: true }))

async function freePort() {
  const s = net.createServer()
  await new Promise((r) => s.listen(0, "127.0.0.1", r))
  const { port } = s.address()
  await new Promise((r) => s.close(r))
  return port
}

async function waitHealth(base, child, state) {
  const start = Date.now()
  while (Date.now() - start < 8000) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}: ${state.stderr}`)
    try {
      const r = await fetch(base + "/health")
      if (r.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error(`server did not become ready: ${state.stderr}`)
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve()
    const timer = setTimeout(() => { try { child.kill("SIGKILL") } catch {} }, 2000)
    child.once("exit", () => { clearTimeout(timer); resolve() })
    try { child.kill() } catch { resolve() }
  })
}

function launchServer(port, extraEnv = {}, extraArgs = []) {
  const state = { stdout: "", stderr: "" }
  const child = spawn(process.execPath, [SERVER, ...extraArgs], {
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      TURING_REMOTE_KEY: "",
      TURING_REMOTE_KEY_FILE: "",
      WORKBUDDY_DEVICE_TOKEN_SDK: SDK,
      WORKBUDDY_DEVICE_TOKEN_VERSION: "5.13.2",
      WORKBUDDY_DEVICE_TOKEN_CHANNEL: "109144",
      WORKBUDDY_DEVICE_TOKEN_APP: join(dir, "WorkBuddy"),
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  })
  child.stdout.on("data", (d) => { state.stdout += d })
  child.stderr.on("data", (d) => { state.stderr += d })
  return { child, state }
}

test("signing server refuses to start without a key", async () => {
  const port = await freePort()
  const { child, state } = launchServer(port, {
    TURING_REMOTE_KEY: "",
    TURING_REMOTE_KEY_FILE: join(dir, "missing-key.txt"),
  })
  const code = await new Promise((r) => child.once("exit", r))
  assert.notEqual(code, 0)
  assert.match(state.stderr, /refusing to start without a key/)
})

test("signing server: /health unauthenticated, /token requires Bearer, returns token, no token in logs", async () => {
  const port = await freePort()
  const { child, state } = launchServer(port, { TURING_REMOTE_KEY: KEY })
  const base = `http://127.0.0.1:${port}`
  try {
    await waitHealth(base, child, state)
    const health = await (await fetch(base + "/health")).json()
    assert.equal(health.ok, true)
    assert.equal(health.backend, "turing-sdk")

    const unauth = await fetch(base + "/token", { method: "POST", body: "{}" })
    assert.equal(unauth.status, 401)
    const wrong = await fetch(base + "/token", {
      method: "POST", headers: { authorization: "Bearer wrong-key" }, body: "{}",
    })
    assert.equal(wrong.status, 401)
    const getToken = await fetch(base + "/token")
    assert.equal(getToken.status, 405)

    const before = Date.now()
    const res = await fetch(base + "/token", {
      method: "POST", headers: { authorization: `Bearer ${KEY}` }, body: "{}",
    })
    const after = Date.now()
    assert.equal(res.status, 200)
    const j = await res.json()
    assert.equal(j.ok, true)
    assert.equal(j.token, TOKEN)
    assert.ok(j.expiresAt >= before + 3 * 60 * 1000)
    assert.ok(j.expiresAt <= after + 4 * 60 * 1000 + 1000)

    await new Promise((r) => setTimeout(r, 100))
    assert.ok(!state.stdout.includes(TOKEN), "token is not written to server logs")
    assert.ok(!state.stderr.includes(TOKEN), "token is not written to server errors")
    assert.ok(!state.stdout.includes(KEY), "key is not written to server logs")
  } finally {
    await stopChild(child)
  }
})

test("signing server reads a key from --key-file and TURING_REMOTE_KEY_FILE", async () => {
  const keyFile = join(dir, "turing-key.txt")
  writeFileSync(keyFile, "\uFEFFfile-key-789\r\n")
  const port = await freePort()
  const { child, state } = launchServer(port, {}, ["--key-file", keyFile])
  const base = `http://127.0.0.1:${port}`
  try {
    await waitHealth(base, child, state)
    const res = await fetch(base + "/token", {
      method: "POST", headers: { authorization: "Bearer file-key-789" }, body: "{}",
    })
    assert.equal(res.status, 200)
    assert.equal((await res.json()).token, TOKEN)
  } finally {
    await stopChild(child)
  }

  const port2 = await freePort()
  const envChild = launchServer(port2, { TURING_REMOTE_KEY_FILE: keyFile })
  const base2 = `http://127.0.0.1:${port2}`
  try {
    await waitHealth(base2, envChild.child, envChild.state)
    const res = await fetch(base2 + "/token", {
      method: "POST", headers: { authorization: "Bearer file-key-789" }, body: "{}",
    })
    assert.equal(res.status, 200)
  } finally {
    await stopChild(envChild.child)
  }
})

test("signing server bounds request bodies (413)", async () => {
  const port = await freePort()
  const { child, state } = launchServer(port, { TURING_REMOTE_KEY: KEY })
  const base = `http://127.0.0.1:${port}`
  try {
    await waitHealth(base, child, state)
    const res = await fetch(base + "/token", {
      method: "POST",
      headers: { authorization: `Bearer ${KEY}` },
      body: "x".repeat(70_000),
    })
    assert.equal(res.status, 413)
  } finally {
    await stopChild(child)
  }
})
