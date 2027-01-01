#!/usr/bin/env node
// Windows-side Turing Shield signing service for remote NAS/Linux plugins.
//
// The domestic WorkBuddy desktop app (5.13+) bundles the Turing Shield native
// SDK. On a NAS/Linux host with no SDK, run this Node-only service on a Windows
// machine that has the app installed, and configure the plugin with:
//
//   WORKBUDDY_TURING_URL=http://<host>:4618/token
//   WORKBUDDY_TURING_KEY=<same key>
//
//   TURING_REMOTE_KEY=<random-secret> PORT=4618 node scripts/turing-server.mjs
//   node scripts/turing-server.mjs --key-file <path> --port 4618 --host 0.0.0.0
//
// GET  /health -> { ok:true, backend:"turing-sdk", ... } (no auth)
// POST /token  -> { ok:true, token, expiresAt }         (Bearer key required)
//
// A key is mandatory: TURING_REMOTE_KEY, --key-file <path>, or
// TURING_REMOTE_KEY_FILE, in that order. The service refuses to start without
// one. No bundled binaries: the domestic SDK is loaded from the local
// WorkBuddy install through lib/device-token.mjs. Tokens are returned only in
// the HTTP response and are never logged or written to disk.

import { spawn } from "node:child_process"
import { timingSafeEqual } from "node:crypto"
import { readFileSync } from "node:fs"
import http from "node:http"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { compareVersions, deviceTokenIdentity } from "../lib/client-version.mjs"
import { appRootOf, resolveSdk } from "../lib/device-token.mjs"
import { REMOTE_TOKEN_TTL_MS, sanitize, signerTimeoutMs } from "../lib/turing-remote.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKER = fileURLToPath(new URL("../lib/device-token-worker.cjs", import.meta.url))
const MAX_BODY = 65_536
const MIN_DOMESTIC_VERSION = "5.13.0"

const USAGE = [
  "Usage: node scripts/turing-server.mjs [--port <port>] [--host <host>] [--key-file <path>]",
  "Env: TURING_REMOTE_KEY, TURING_REMOTE_KEY_FILE, PORT (default 4618), HOST (default 0.0.0.0), WORKBUDDY_TURING_TIMEOUT_MS (default 12000)",
].join("\n")

export function parseArgs(argv) {
  const opts = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === "--help" || a === "-h") opts.help = true
    else if (a === "--port") opts.port = argv[++i]
    else if (a.startsWith("--port=")) opts.port = a.slice("--port=".length)
    else if (a === "--host") opts.host = argv[++i]
    else if (a.startsWith("--host=")) opts.host = a.slice("--host=".length)
    else if (a === "--key-file") opts.keyFile = argv[++i]
    else if (a.startsWith("--key-file=")) opts.keyFile = a.slice("--key-file=".length)
    else throw new Error(`unknown argument: ${a}`)
  }
  return opts
}

export function readKey(opts = {}, env = process.env) {
  const fromEnv = String(env.TURING_REMOTE_KEY ?? "").trim()
  if (fromEnv) return { key: fromEnv, source: "TURING_REMOTE_KEY" }
  const file = opts.keyFile || String(env.TURING_REMOTE_KEY_FILE ?? "").trim()
  if (!file) return { key: "", source: "TURING_REMOTE_KEY or TURING_REMOTE_KEY_FILE" }
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "")
    const key = raw.split(/\r?\n/).map((s) => s.trim()).find(Boolean) || ""
    if (key) return { key, source: "key file" }
  } catch (e) {
    if (e?.code !== "ENOENT") console.error(`[turing-server] cannot read key file: ${sanitize(e?.message || e)}`)
  }
  return { key: "", source: "TURING_REMOTE_KEY or key file" }
}

export function authorized(req, key) {
  const header = req.headers?.authorization
  if (typeof header !== "string") return false
  const m = /^Bearer\s+(.+)$/i.exec(header.trim())
  if (!m) return false
  const got = Buffer.from(m[1].trim(), "utf8")
  const want = Buffer.from(key, "utf8")
  return got.length === want.length && timingSafeEqual(got, want)
}

function drainBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0
    let tooBig = false
    req.on("data", (chunk) => {
      size += chunk.length
      if (size > limit) tooBig = true
    })
    req.on("end", () => {
      if (tooBig) {
        const e = new Error("request body too large")
        e.statusCode = 413
        reject(e)
      } else resolve()
    })
    req.on("error", reject)
  })
}

function domesticSdk() {
  const found = resolveSdk({ peek: true })
  if (!found) throw new Error(found?.why || "no domestic WorkBuddy turing-sdk found")
  if (found.variant && found.variant !== "domestic") {
    throw new Error(`the module found is the ${found.variant} build's, not the China build's`)
  }
  const identity = deviceTokenIdentity({ root: appRootOf(found.dir) })
  if (!identity.version || compareVersions(identity.version, MIN_DOMESTIC_VERSION) < 0) {
    throw new Error("local WorkBuddy is older than 5.13 and has no domestic turing-sdk")
  }
  return { ...found, identity }
}

let activeChild = null

function mintViaWorker() {
  return new Promise((resolvePromise, reject) => {
    let sdk
    try {
      sdk = domesticSdk()
    } catch (e) {
      reject(e)
      return
    }
    const limit = signerTimeoutMs(process.env)
    const vars = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      USERPROFILE: process.env.USERPROFILE ?? "",
      APPDATA: process.env.APPDATA ?? "",
      LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
      PROGRAMDATA: process.env.PROGRAMDATA ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      TEMP: process.env.TEMP ?? "",
      TMP: process.env.TMP ?? "",
      WORKBUDDY_DEVICE_TOKEN_SDK_MODULE: sdk.module,
      WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS: String(limit),
      WORKBUDDY_DEVICE_TOKEN_PRODUCT: process.env.WORKBUDDY_DEVICE_TOKEN_PRODUCT || "WorkBuddy",
      WORKBUDDY_DEVICE_TOKEN_VERSION: sdk.identity.version,
      WORKBUDDY_DEVICE_TOKEN_CHANNEL: sdk.identity.channel,
      WORKBUDDY_DEVICE_TOKEN_KEYCHAIN: "0",
    }
    let child
    try {
      child = spawn(process.execPath, [WORKER], { env: vars, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    } catch (e) {
      reject(new Error(`worker spawn failed: ${sanitize(e?.code || e?.message || e)}`))
      return
    }
    activeChild = child
    let out = ""
    let err = ""
    let settled = false
    let timer = null
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (activeChild === child) activeChild = null
      fn(value)
    }
    timer = setTimeout(() => {
      try { child.kill() } catch {}
      finish(reject, new Error(`worker timed out after ${limit}ms`))
    }, limit + 1000)
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (d) => { if (out.length < 65536) out += d })
    child.stderr.on("data", (d) => { if (err.length < 4096) err += d })
    child.on("error", (e) => finish(reject, new Error(`worker spawn failed: ${sanitize(e?.code || e?.message || e)}`)))
    child.on("close", (code) => {
      if (settled) return
      const lines = out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
      let parsed = null
      for (let i = lines.length - 1; i >= 0; i--) {
        try { parsed = JSON.parse(lines[i]); break } catch {}
      }
      if (parsed?.ok === true && typeof parsed.token === "string") {
        return finish(resolvePromise, parsed.token.trim())
      }
      const why = parsed?.reason || parsed?.message || err || "no output"
      finish(reject, new Error(`worker failed (exit ${code}): ${sanitize(why)}`))
    })
  })
}

let inflightMint = null
export function mintToken() {
  if (inflightMint) return inflightMint
  inflightMint = mintViaWorker().finally(() => { inflightMint = null })
  return inflightMint
}

export function createServer({ key, env = process.env } = {}) {
  if (!key) throw new Error("missing signing key")
  const startedAt = Date.now()
  let requests = 0
  return http.createServer(async (req, res) => {
    const started = Date.now()
    let path = "/"
    try { path = new URL(req.url || "/", "http://localhost").pathname } catch {}
    const send = (status, body, headers = {}) => {
      if (res.headersSent) return
      const data = JSON.stringify(body)
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "content-length": Buffer.byteLength(data),
        ...headers,
      })
      res.end(data)
      requests++
      console.log(`[turing-server] ${new Date().toISOString()} ${req.method} ${path} ${status} ${Date.now() - started}ms total=${requests}`)
    }
    try {
      if (req.method === "GET" && path === "/health") {
        return send(200, { ok: true, backend: "turing-sdk", uptimeMs: Date.now() - startedAt, requests })
      }
      if (path !== "/token") return send(404, { ok: false, error: "not found" })
      if (req.method !== "POST") return send(405, { ok: false, error: "method not allowed" }, { Allow: "POST" })
      if (!authorized(req, key)) return send(401, { ok: false, error: "unauthorized" })
      await drainBody(req)
      const token = await mintToken()
      const expiresAt = Date.now() + REMOTE_TOKEN_TTL_MS
      return send(200, { ok: true, token, expiresAt })
    } catch (e) {
      const status = e?.statusCode === 413 ? 413 : 502
      const message = sanitize(e?.message || e)
      console.error(`[turing-server] ${new Date().toISOString()} ${req.method} ${path} failed: ${message}`)
      return send(status, { ok: false, error: status === 413 ? "payload too large" : "mint failed", message })
    }
  })
}

export function main(argv = process.argv.slice(2), env = process.env) {
  let opts
  try {
    opts = parseArgs(argv)
  } catch (e) {
    console.error(`[turing-server] ${e.message}\n${USAGE}`)
    return 1
  }
  if (opts.help) {
    console.log(USAGE)
    return 0
  }
  const rawPort = opts.port ?? env.PORT ?? env.TURING_REMOTE_PORT ?? "4618"
  const port = Number.parseInt(String(rawPort), 10)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[turing-server] invalid port: ${rawPort}`)
    return 1
  }
  const host = String(opts.host ?? env.HOST ?? env.TURING_REMOTE_HOST ?? "0.0.0.0")
  const { key, source } = readKey(opts, env)
  if (!key) {
    console.error(`[turing-server] refusing to start without a key: set TURING_REMOTE_KEY, TURING_REMOTE_KEY_FILE or pass --key-file`)
    return 1
  }
  const server = createServer({ key, env })
  server.on("error", (e) => {
    console.error(`[turing-server] listen failed: ${sanitize(e?.message || e)}`)
    process.exitCode = 1
  })
  server.listen(port, host, () => {
    console.log(`[turing-server] listening on http://${host}:${port} backend=turing-sdk key-source=${source}`)
  })
  const shutdown = (sig) => {
    console.log(`[turing-server] ${sig}, shutting down`)
    if (activeChild) {
      try { activeChild.kill() } catch {}
    }
    server.close(() => process.exit(0))
    setTimeout(() => process.exit(0), 2000).unref()
  }
  process.on("SIGINT", () => shutdown("SIGINT"))
  process.on("SIGTERM", () => shutdown("SIGTERM"))
  return 0
}

const invoked = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invoked) {
  const code = main()
  if (code !== 0) process.exit(code)
}
