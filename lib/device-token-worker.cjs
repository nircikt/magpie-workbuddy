"use strict"

// device-token-worker is the short-lived child process that asks the
// WorkBuddy desktop app's own Turing Shield module for a device token and
// answers it as one JSON line on stdout. It is spawned by lib/device-token.mjs
// and never runs for long: the module is loaded, configured the way the app
// configures it, asked once, and the process ends.
//
// Its answer is {"ok":true,"token":"…","ms":n} or
// {"ok":false,"reason":"…","message":"…"}. The token is one line and nothing
// else is written, so a caller can read the last line and ignore the rest.

const { existsSync } = require("node:fs")
const { join } = require("node:path")

const env = (name) => String(process.env[name] ?? "").trim()

let done = false
let watchdog = null
let pump = null
let keepAlive = null

function finish(code, payload) {
  if (done) return
  done = true
  if (watchdog) clearTimeout(watchdog)
  if (pump) clearInterval(pump)
  if (keepAlive) clearInterval(keepAlive)
  process.stdout.write(`${JSON.stringify(payload)}\n`, () => process.exit(code))
}

const limit = (() => {
  const asked = Number.parseInt(env("WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS"), 10)
  return Number.isFinite(asked) && asked >= 1000 && asked <= 60_000 ? asked : 15_000
})()

watchdog = setTimeout(() => {
  finish(3, { ok: false, reason: "timeout", message: `no answer within ${limit}ms` })
}, limit)
if (typeof watchdog.unref === "function") watchdog.unref()

// A module that never answers must not let this process fall out of the
// event loop and exit with nothing said: as long as it is here, the loop
// stays alive and the watchdog above is what ends the wait.
keepAlive = setInterval(() => {}, 1000)

process.on("uncaughtException", (error) => finish(2, { ok: false, reason: "crash", message: String((error && error.message) || error) }))
process.on("unhandledRejection", (error) => finish(2, { ok: false, reason: "crash", message: String((error && error.message) || error) }))

const target = env("WORKBUDDY_DEVICE_TOKEN_SDK_MODULE")
if (!target) finish(2, { ok: false, reason: "missing-sdk", message: "WORKBUDDY_DEVICE_TOKEN_SDK_MODULE is not set" })

let sdk = null
try {
  sdk = require(target)
} catch (error) {
  finish(2, { ok: false, reason: "load-failed", message: String((error && error.message) || error) })
}

if (!sdk || typeof sdk.fetchDeviceToken !== "function") {
  finish(2, { ok: false, reason: "no-api", message: "the module has no fetchDeviceToken" })
}

let supported = true
try {
  if (typeof sdk.isSupported === "function") supported = sdk.isSupported() !== false
} catch (error) {
  finish(2, { ok: false, reason: "unsupported", message: String((error && error.message) || error) })
}
if (!supported) {
  let why = ""
  try {
    why = typeof sdk.getLoadError === "function" ? String(sdk.getLoadError() || "") : ""
  } catch {}
  finish(2, { ok: false, reason: "unsupported", message: why || `the module doesn't support ${process.platform}/${process.arch}` })
}

// On macOS the module sends its answer onto the main CFRunLoop, which a
// plain Node process never runs. A pump built beside this file (see
// scripts/build-turing-pump.sh) turns that loop while the answer is waited
// for; without it the call is still tried, and its own timeout reports.
if (process.platform === "darwin") {
  const built = env("WORKBUDDY_DEVICE_TOKEN_PUMP") || join(__dirname, "turing-pump.node")
  if (existsSync(built)) {
    try {
      const cf = require(built)
      if (cf && typeof cf.pump === "function") {
        pump = setInterval(() => {
          try {
            cf.pump()
          } catch {}
        }, 15)
        if (typeof pump.unref === "function") pump.unref()
      }
    } catch {}
  }
}

const channel = Number.parseInt(env("WORKBUDDY_DEVICE_TOKEN_CHANNEL") || "109144", 10)
const product = env("WORKBUDDY_DEVICE_TOKEN_PRODUCT") || "WorkBuddy"
const version = env("WORKBUDDY_DEVICE_TOKEN_VERSION") || "5.13.2"
const keychain = /^(1|true|on|yes)$/i.test(env("WORKBUDDY_DEVICE_TOKEN_KEYCHAIN"))
const startedAt = Date.now()

try {
  sdk.configure(Number.isFinite(channel) ? channel : 109144, product, version, keychain)
} catch (error) {
  finish(2, { ok: false, reason: "configure-failed", message: String((error && error.message) || error), ms: Date.now() - startedAt })
}

Promise.resolve(
  sdk.fetchDeviceToken({
    usingCachedMessage: true,
    includesOutdatedMessage: true,
    includesDeviceInfo: true,
    timeoutMs: Math.max(1000, limit - 2000),
  }),
).then(
  (value) => {
    const token = String(value == null ? "" : value).trim()
    if (!token) return finish(2, { ok: false, reason: "empty", message: "the module answered nothing", ms: Date.now() - startedAt })
    finish(0, { ok: true, token, ms: Date.now() - startedAt })
  },
  (error) => finish(2, { ok: false, reason: "fetch-failed", message: String((error && error.message) || error), ms: Date.now() - startedAt }),
)
