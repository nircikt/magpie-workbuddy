// device-token mints the China build's device proof (X-Device-Token) on this
// computer, for the requests WorkBuddy's own desktop app puts it on since its
// 5.13 line: a chat, the product config, the usage/check-in meter calls and
// the speech routes. Whether the gateway refuses a request without it depends
// on the account and the route (measured 2026-12-28: a free CN account's
// chats answered 200 without it, at 5.12.3 and 5.13.2 alike); a 401 is what
// makes it worth sending, because WorkBuddy's client re-signs on one, each
// re-sign spends the account's one-shot refresh token, and an account that
// keeps meeting them ends revoked (12153) rather than answered.
//
// The token is made by Tencent's Turing Shield native module, which ships
// inside the WorkBuddy desktop app (native/turing-sdk/build/Release/
// turing_sdk.node). Nothing is reimplemented here and no binary is bundled:
// this module only finds the app's own module on this computer and asks it,
// in a short-lived child process, so a native crash or a hang can't take the
// plugin host with it. No token is written to disk and none is logged.
//
// Platform notes:
//   - win32/linux: a plain Node process can load the module and call it.
//   - darwin: the module dispatches its answer onto the main CFRunLoop,
//     which a plain Node process never runs, so the call only returns when
//     something pumps that loop. When lib/turing-pump.node was built here
//     (scripts/build-turing-pump.sh), the worker pumps it while waiting;
//     without it the feature stays off on macOS.
//
// Everything here fails closed: no module, a module that isn't the China
// build's, an unsupported platform or a failed call all leave the request
// exactly as it was before.

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { compareVersions, deviceTokenIdentity, normalizeVersion, registryRows } from "./client-version.mjs"
import { getRemoteToken, validRemoteToken } from "./turing-remote.mjs"

const WORKER = fileURLToPath(new URL("./device-token-worker.cjs", import.meta.url))
export const PUMP = fileURLToPath(new URL("./turing-pump.node", import.meta.url))

// The token the app's module hands out lives about five minutes, and the
// worker may hand back an already cached one (usingCachedMessage). Three
// minutes is the safe ceiling for reusing it without sending an old token.
export const REFRESH_MS = 3 * 60 * 1000
export const FRESH_MS = 5 * 60 * 1000
export const RETRY_MS = 60 * 1000
export const STRUCTURAL_MS = 10 * 60 * 1000
export const TIMEOUT_MS = 15 * 1000
// A missing app is cached only briefly, and a found one only for ten minutes:
// installing, updating or replacing the desktop app while magpie runs must let
// the layer wake up without a plugin reload.
export const SDK_MISS_MS = 60 * 1000
export const SDK_FOUND_MS = 10 * 60 * 1000
// A refused token stops all routes briefly, and the refusing route for the
// structural window, so one route's refusal doesn't blind the other routes for
// ten minutes while still never spending the one-shot refresh token.
export const TOKEN_BAD_MS = 2 * 60 * 1000

const TOKEN_MIN = 64
const TOKEN_MAX = 8192
const HEADER = "X-Device-Token"
// The headers the app stopped sending when it started sending the token.
const REPLACED = ["X-Machine-ID", "X-Session-ID"]
// Read-only system variables the native module may use for its device
// fingerprint; no proxy, auth or token variables are ever forwarded.
const SYSTEM_ENV = /^(PATH|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|PROGRAMDATA|SystemRoot|SystemDrive|TEMP|TMP|ComSpec|PATHEXT|NUMBER_OF_PROCESSORS|OS|PROCESSOR_[A-Z_]+|USERDOMAIN(?:_ROAMINGPROFILE)?|USERNAME|COMPUTERNAME|ALLUSERSPROFILE|COMMONPROGRAMFILES(?:\(X86\))?|PROGRAMFILES(?:\(X86\))?|PUBLIC)$/i

const env = (name) => (process.env[name] ?? "").trim()
const debug = () => /^(1|true|on|yes)$/i.test(env("WORKBUDDY_DEVICE_TOKEN_DEBUG"))
const TRUTHY = /^(?:1|true|on|yes)$/i
const DOMESTIC_MIN_VERSION = "5.13.0"

// log is where a failure is said: nowhere unless the user asked to see it,
// since a machine without the app would otherwise say so on every request.
let log = (message) => {
  if (debug()) console.warn(`[workbuddy] device token: ${message}`)
}

// cache is the token in use: { token, at, ms }; err the last failure and
// retryAt when the next attempt may be made.
let cache = null
let lastError = ""
let lastMessage = ""
let retryAt = 0
let structural = false
let inflight = null
let testMint = null
// Token-free counters for diagnostics: how many mints succeeded, and how many
// times each failure reason was seen. No token value is ever counted or logged.
let mintCount = 0
const failureCounts = Object.create(null)
let resolved = null
let resolvedAt = 0

// gates are the provider switches, registered by the plugin factory: a
// provider whose "device_token" option is off never mints.
const gates = new Map()

export function gateDeviceToken(siteId, off) {
  if (typeof siteId === "string" && typeof off === "function") gates.set(siteId, off)
}

export function deviceTokenOff(site) {
  const gate = gates.get(site?.id)
  if (!gate) return false
  try {
    return gate() === true
  } catch {
    return true
  }
}

// disabled is the kill switch: MAGPIE_WORKBUDDY_DEVICE_TOKEN=0 (or false,
// off, no) turns the whole feature off without touching any option.
export function disabled() {
  return /^(0|false|off|no)$/i.test(env("MAGPIE_WORKBUDDY_DEVICE_TOKEN"))
}

export function timeoutMs() {
  const asked = Number.parseInt(env("WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS"), 10)
  return Number.isFinite(asked) && asked >= 1000 && asked <= 60_000 ? asked : TIMEOUT_MS
}

// Per-account identity is opt-in (WORKBUDDY_TURING_PER_ACCOUNT=1). By default
// every account shares one device identity, so a session never switches
// identity mid-flight and revokes its saved sign-in.
export function perAccountEnabled(e = process.env) {
  return TRUTHY.test(String(e?.WORKBUDDY_TURING_PER_ACCOUNT ?? "").trim())
}

export function identityKeyForAccount(account, e = process.env) {
  if (!perAccountEnabled(e)) return ""
  const key = account && typeof account === "object"
    ? (account.uid || account.accountId || account.name || "")
    : account
  return String(key ?? "").trim()
}

function remoteMint(accountKey) {
  const started = Date.now()
  return getRemoteToken({ env: process.env, account: accountKey }).then(
    (got) => ({ ok: true, token: validRemoteToken(got?.token), ms: Date.now() - started }),
    (e) => ({ ok: false, reason: e?.code || "remote", message: e?.message || String(e) }),
  )
}

// validToken is what the module's answer must look like to be sent: one
// printable run, long enough to be a token and short enough not to be a
// reply of something else.
export function validToken(value) {
  if (typeof value !== "string") return ""
  const token = value.trim()
  if (token.length < TOKEN_MIN || token.length > TOKEN_MAX) return ""
  for (let i = 0; i < token.length; i++) {
    const code = token.charCodeAt(i)
    if (code <= 0x20 || code >= 0x7f) return ""
  }
  return token
}

// staticToken is a token handed in from outside (WORKBUDDY_DEVICE_TOKEN_VALUE),
// for a machine whose module this plugin hasn't found, or for testing. It is
// used as it is, never kept past the request it was put on: a hand-copied
// token is already old by the time it is typed.
function staticToken() {
  return validToken(env("WORKBUDDY_DEVICE_TOKEN_VALUE"))
}

// appRoots are the places a WorkBuddy desktop app is installed, most
// explicit first: the environment's own, then the platform's defaults.
// On Windows, read-only uninstall-key discovery also finds installs on a
// custom drive or folder (InstallLocation / DisplayVersion, preferring the
// domestic 5.13+ build). An explicit app path pins the search and skips it.
function appRoots() {
  const roots = []
  const asked = env("WORKBUDDY_DEVICE_TOKEN_APP") || env("WORKBUDDY_APP_PATH")
  if (asked) roots.push(asked)
  if (process.platform === "darwin") {
    roots.push("/Applications/WorkBuddy.app", join(homedir(), "Applications", "WorkBuddy.app"))
  } else if (process.platform === "win32") {
    if (!asked) roots.push(...windowsUninstallRoots())
    const bases = [
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"),
      process.env.LOCALAPPDATA,
      process.env.ProgramFiles,
      process.env["ProgramFiles(x86)"],
    ]
    for (const base of bases) {
      if (!base) continue
      roots.push(join(base, "WorkBuddy"), join(base, "workbuddy"))
    }
  } else {
    for (const base of ["/opt", "/usr/local", join(homedir(), ".local", "share")]) {
      roots.push(join(base, "WorkBuddy"), join(base, "workbuddy"))
    }
  }
  return roots.filter((root) => typeof root === "string" && root)
}

// parseWindowsUninstallRows turns reg.exe uninstall rows into app install
// roots, preferring a domestic WorkBuddy CN install of 5.13 or newer.
export function parseWindowsUninstallRows(rows) {
  const found = []
  for (const row of Array.isArray(rows) ? rows : []) {
    const name = String(row?.displayName ?? "").trim()
    if (!/workbuddy/i.test(name)) continue
    if (/workbuddy[\s_-]*ai|international|oversea|\bglobal\b/i.test(name)) continue
    const version = normalizeVersion(row?.displayVersion)
    let root = String(row?.installLocation ?? "").trim().replace(/^"|"$/g, "")
    if (!root) {
      const fromExe = /^"?(.+?)[\\/][^\\/"]+\.exe"?/i.exec(String(row?.uninstallString ?? ""))
      root = fromExe ? fromExe[1].trim() : ""
    }
    if (!root || /[\\/](?:turing-sdk|native)$/i.test(root)) continue
    const preferred = !!version && compareVersions(version, DOMESTIC_MIN_VERSION) >= 0
    found.push({ root, version, displayName: name, preferred })
  }
  found.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1
    const byVersion = compareVersions(b.version, a.version)
    if (byVersion) return byVersion
    return a.root.localeCompare(b.root)
  })
  return found
}

// windowsUninstallRoots queries the Windows uninstall keys read-only through
// reg.exe (via client-version.mjs's registryRows) and returns candidate roots
// in preference order. No registry value is ever written.
export function windowsUninstallRoots(io) {
  if (process.platform !== "win32") return []
  try {
    return parseWindowsUninstallRows(registryRows(io)).map((entry) => entry.root)
  } catch {
    return []
  }
}

// versionDirs lists the <root>/versions/<semver> installs newest first.
function versionDirs(root) {
  try {
    return readdirSync(join(root, "versions"), { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^\d+\.\d+\.\d+$/.test(d.name))
      .sort((a, b) => compareVersions(b.name, a.name))
      .slice(0, 5)
      .map((d) => join(root, "versions", d.name))
  } catch {
    return []
  }
}

// sdkDirs are the module directories to look at: the app's own unpacked
// native directory on each platform, and a directory given outright.
function sdkDirs() {
  const dirs = []
  const asked = env("WORKBUDDY_DEVICE_TOKEN_SDK")
  if (asked) dirs.push(asked)
  for (const root of appRoots()) {
    if (/(^|[\\/])turing-sdk$/.test(root)) {
      dirs.push(root)
      continue
    }
    for (const versionRoot of versionDirs(root)) {
      dirs.push(
        join(versionRoot, "Contents", "Resources", "app.asar.unpacked", "native", "turing-sdk"),
        join(versionRoot, "resources", "app.asar.unpacked", "native", "turing-sdk"),
      )
    }
    dirs.push(
      join(root, "Contents", "Resources", "app.asar.unpacked", "native", "turing-sdk"),
      join(root, "resources", "app.asar.unpacked", "native", "turing-sdk"),
      join(root, "app.asar.unpacked", "native", "turing-sdk"),
    )
  }
  return [...new Set(dirs)]
}

// variantOf reads the marker the app's directory carries when it belongs to
// one of the two builds: {"variant":"domestic"} is the China build's. A
// directory without the marker is taken as the China build's (the app's own
// native module was seen only there), and one marked otherwise is refused.
function variantOf(dir) {
  for (const path of [join(dir, "build", "Release", "turing-sdk-variant.json"), join(dir, "turing-sdk-variant.json")]) {
    if (!existsSync(path)) continue
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"))
      const variant = typeof parsed?.variant === "string" ? parsed.variant.trim().toLowerCase() : ""
      if (variant) return variant
    } catch {
      return "unreadable"
    }
  }
  return ""
}

// moduleOf is the loadable thing in dir: the native module itself, or a
// directory a require() resolves (a package.json's main, an index.js).
function moduleOf(dir) {
  if (!existsSync(dir)) return null
  const native = join(dir, "build", "Release", "turing_sdk.node")
  if (existsSync(native)) return native
  if (existsSync(join(dir, "package.json"))) return dir
  if (existsSync(join(dir, "index.js"))) return join(dir, "index.js")
  if (existsSync(join(dir, "index.cjs"))) return join(dir, "index.cjs")
  return null
}

// resolveSdk is the module this computer has, { dir, module, variant }, or
// false when there is none. A found module is kept for SDK_FOUND_MS and a
// missing one for SDK_MISS_MS, so installing the app while magpie runs
// activates the layer without a reload. When several installs exist, the
// China build's (variant "domestic") wins over an unmarked or foreign one.
// With { peek: true } the disk is inspected without touching that cache:
// diagnostics must not re-arm a TTL on a module a refusal just invalidated.
export function pumpPath() {
  return env("WORKBUDDY_DEVICE_TOKEN_PUMP") || PUMP
}

export function resolveSdk({ peek = false } = {}) {
  if (!peek && resolved !== null) {
    const ttl = resolved === false ? SDK_MISS_MS : SDK_FOUND_MS
    if (Date.now() - resolvedAt < ttl) return resolved
  }
  let best = null
  let rank = Infinity
  for (const dir of sdkDirs()) {
    const module = moduleOf(dir)
    if (!module) continue
    const variant = variantOf(dir)
    const here = variant === "domestic" ? 0 : variant === "" ? 1 : 2
    if (here < rank) {
      rank = here
      best = { dir, module, variant }
    }
  }
  const found = best || false
  if (!peek) {
    resolved = found
    resolvedAt = Date.now()
  }
  return found
}

// resolveNode is the executable the worker runs on: a real node, not this
// host (magpie's host may be Bun, which can load a native module but whose
// Node compatibility isn't what the app's own module was built for).
export function resolveNode() {
  const asked = env("WORKBUDDY_DEVICE_TOKEN_NODE") || env("MAGPIE_NODE_PATH")
  if (asked) return asked
  const base = process.execPath.split(/[\\/]/).pop() ?? ""
  if (/^node(\.exe)?$/i.test(base)) return process.execPath
  // magpie's host may be Bun with no node on PATH; try the usual locations
  // before falling back to "node" (and a spawn-failed structural backoff).
  const candidates = [
    join(env("ProgramFiles") || "C:\\Program Files", "nodejs", "node.exe"),
    join(env("LOCALAPPDATA") || "", "Programs", "node", "node.exe"),
    "/usr/local/bin/node",
    "/opt/homebrew/bin/node",
    "/usr/bin/node",
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return "node"
}

export function status() {
  const sdk = resolveSdk({ peek: true })
  return {
    disabled: disabled(),
    sdkDir: sdk ? sdk.dir : "",
    variant: sdk ? sdk.variant : "",
    pump: existsSync(pumpPath()),
    node: resolveNode(),
    cached: cache ? true : false,
    ageMs: cache ? Date.now() - cache.at : 0,
    lastMs: cache ? cache.ms : 0,
    lastError,
    lastMessage,
    retryInMs: retryAt > Date.now() ? retryAt - Date.now() : 0,
    badRoutes: [...badScopes.keys()],
    mintCount,
    failureCounts: { ...failureCounts },
  }
}

// reset forgets the token, the failure and the module found (tests, and the
// app being installed or removed while magpie runs).
export function reset() {
  cache = null
  lastError = ""
  lastMessage = ""
  retryAt = 0
  structural = false
  inflight = null
  resolved = null
  resolvedAt = 0
  badScopes.clear()
  mintCount = 0
  for (const key of Object.keys(failureCounts)) delete failureCounts[key]
}

// __setDeviceTokenHooks installs an optional test minter and resets state;
// passing null restores the real local SDK / remote minting paths.
export function __setDeviceTokenHooks(hooks = null) {
  testMint = typeof hooks?.mint === "function" ? hooks.mint : null
  reset()
}

// badScopes holds the routes that refused a token, each for STRUCTURAL_MS,
// while retryAt holds the brief global pause for every other route.
const badScopes = new Map()

function badScope(scope) {
  const now = Date.now()
  for (const [key, until] of badScopes) {
    if (until <= now) badScopes.delete(key)
  }
  const wildcard = badScopes.get("*") ?? 0
  return wildcard > now || (scope ? (badScopes.get(scope) ?? 0) > now : false)
}

// markTokenBad is said when a request that carried the token came back
// refused and the same request without it was answered: the token in hand
// isn't one this gateway takes. Every route pauses for TOKEN_BAD_MS, and the
// refusing route (or all routes when none is given) for STRUCTURAL_MS, so a
// header this plugin added can never be what a sign-in is refused for.
export function markTokenBad(reason = "the gateway refused a request that carried it", scope = "") {
  cache = null
  badScopes.set(scope || "*", Date.now() + STRUCTURAL_MS)
  failed("refused", reason, false)
  retryAt = Date.now() + TOKEN_BAD_MS
  return ""
}

function failed(reason, message, isStructural) {
  lastError = reason
  lastMessage = String(message ?? "").slice(0, 300)
  failureCounts[reason] = (failureCounts[reason] || 0) + 1
  structural = isStructural
  retryAt = Date.now() + (isStructural ? STRUCTURAL_MS : RETRY_MS)
  log(`no device token (${reason}): ${lastMessage}`)
  return ""
}

// appRootOf walks a resolved module directory back to the app install root,
// so the module's own app version (not an unrelated install) configures the
// Turing Shield call.
export function appRootOf(sdkDir) {
  let root = typeof sdkDir === "string" ? sdkDir : ""
  for (let i = 0; i < 4 && root; i++) {
    const next = root.replace(/[\\/](?:native[\\/]turing-sdk|resources[\\/]app\.asar\.unpacked|Contents[\\/]Resources[\\/]app\.asar\.unpacked)$/i, "")
    if (next === root) break
    root = next
  }
  return root
}

// spawnWorker asks the module for a token in a child process and answers its
// answer, { ok, token, reason, message, ms }.
function spawnWorker(sdk) {
  return new Promise((resolve) => {
    const limit = timeoutMs()
    const identity = deviceTokenIdentity({ root: appRootOf(sdk.dir) })
    const vars = {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? homedir(),
      USERPROFILE: process.env.USERPROFILE ?? "",
      APPDATA: process.env.APPDATA ?? "",
      LOCALAPPDATA: process.env.LOCALAPPDATA ?? "",
      PROGRAMDATA: process.env.PROGRAMDATA ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      TEMP: process.env.TEMP ?? "",
      TMP: process.env.TMP ?? "",
      WORKBUDDY_DEVICE_TOKEN_SDK_MODULE: sdk.module,
      WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS: String(limit),
      WORKBUDDY_DEVICE_TOKEN_PRODUCT: env("WORKBUDDY_DEVICE_TOKEN_PRODUCT") || "WorkBuddy",
      WORKBUDDY_DEVICE_TOKEN_VERSION: identity.version,
      WORKBUDDY_DEVICE_TOKEN_CHANNEL: identity.channel,
      WORKBUDDY_DEVICE_TOKEN_KEYCHAIN: env("WORKBUDDY_DEVICE_TOKEN_KEYCHAIN") === "1" ? "1" : "0",
      WORKBUDDY_DEVICE_TOKEN_PUMP: pumpPath(),
    }
    for (const key of Object.keys(process.env)) {
      if (SYSTEM_ENV.test(key) && !(key in vars)) vars[key] = process.env[key]
    }
    let done = false
    let settled = null
    const answer = (value) => {
      if (done) return
      done = true
      clearTimeout(kill)
      resolve(value)
    }
    let child
    try {
      child = spawn(resolveNode(), [WORKER], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, env: vars })
    } catch (e) {
      return answer({ ok: false, reason: "spawn-failed", message: e?.message ?? String(e) })
    }
    let out = ""
    let err = ""
    const kill = setTimeout(() => {
      try {
        child.kill("SIGKILL")
      } catch {}
      answer({ ok: false, reason: "timeout", message: `no answer within ${limit}ms` })
    }, limit + 3000)
    if (typeof kill.unref === "function") kill.unref()
    child.stdout?.on("data", (chunk) => {
      if (out.length < 64 * 1024) out += String(chunk)
    })
    child.stderr?.on("data", (chunk) => {
      if (err.length < 4096) err += String(chunk)
    })
    child.on?.("error", (e) => answer({ ok: false, reason: "spawn-failed", message: e?.message ?? String(e) }))
    child.on?.("close", (code) => {
      const line = out.trim().split("\n").filter(Boolean).at(-1) ?? ""
      try {
        settled = JSON.parse(line)
      } catch {
        settled = null
      }
      if (settled && settled.ok === true) return answer(settled)
      const reason = settled?.reason || (settled ? `exit-${code}` : "no-answer")
      answer({
        ok: false,
        reason,
        message:
          settled?.message ||
          err.trim().slice(0, 300) ||
          (reason === "no-answer" ? `the worker ended without answering (exit ${code})` : `worker exited ${code}`),
      })
    })
  })
}

// deviceToken is a token to send now, or "" when none can be had. It never
// throws and never waits past timeoutMs + a moment. It uses the shared device
// identity; deviceTokenForAccount opts into per-account identity when enabled.
export async function deviceToken(scope = "") {
  return mintDeviceToken(scope, "")
}

export async function deviceTokenForAccount(account, scope = "") {
  return mintDeviceToken(scope, identityKeyForAccount(account))
}

async function mintDeviceToken(scope = "", accountKey = "") {
  if (disabled()) return ""
  const fixed = staticToken()
  if (fixed) return fixed
  const now = Date.now()
  if (badScope(scope)) return ""
  if (cache && now - cache.at < REFRESH_MS) return cache.token
  const sdk = resolveSdk()
  // Remote signing is strictly opt-in: WORKBUDDY_TURING_URL must be set, and
  // the local domestic SDK is preferred whenever one is present.
  const remoteUrl = env("WORKBUDDY_TURING_URL")
  const canLocal = process.platform === "win32" || process.platform === "darwin"
  const useRemote = !!remoteUrl && (!sdk || !canLocal)
  if (now < retryAt) {
    // A newly configured remote signer is a different mint source: do not
    // block it behind a local SDK's structural backoff.
    if (!useRemote) return cache && now - cache.at < FRESH_MS ? cache.token : ""
  }
  if (testMint) {
    if (!inflight) {
      inflight = Promise.resolve().then(() => testMint(scope)).then(
        (token) => ({ ok: true, token, ms: 0 }),
        (e) => ({ ok: false, reason: "test-mint-failed", message: e?.message || String(e) }),
      ).finally(() => { inflight = null })
    }
    const got = await inflight
    if (got.ok) {
      const token = validToken(got.token)
      if (token) {
        cache = { token, at: Date.now(), ms: 0 }
        lastError = ""
        lastMessage = ""
        retryAt = 0
        structural = false
        mintCount++
        return token
      }
    }
    return failed(got.reason || "failed", got.message || "test mint returned no usable token", false)
  }
  if (!sdk) {
    // A directory named out and without a module is said so, rather than
    // quietly falling back to whatever the search finds elsewhere: a
    // misconfigured path must be the mistake it is, not an invisible
    // change of what is being used.
    if (env("WORKBUDDY_DEVICE_TOKEN_SDK")) {
      return failed("missing-sdk", `${env("WORKBUDDY_DEVICE_TOKEN_SDK")} has no turing module to load`, true)
    }
    if (useRemote) {
      if (!inflight) {
        inflight = remoteMint(accountKey).finally(() => {
          inflight = null
        })
      }
      const got = await inflight
      if (got.ok) {
        const token = validToken(got.token)
        if (token) {
          cache = { token, at: Date.now(), ms: Number(got.ms) || 0 }
          lastError = ""
          lastMessage = ""
          retryAt = 0
          structural = false
          mintCount++
          log(`minted a remote device token (${token.length} chars) in ${cache.ms}ms`)
          return token
        }
      }
      return failed(got.reason || "remote", got.message || "remote signing returned no usable token", false)
    }
    return failed("missing-sdk", `no WorkBuddy desktop app's turing module found (looked in ${sdkDirs().length} place(s))`, true)
  }
  if (sdk.variant === "unreadable") {
    // the path is dropped before the refusal is recorded, so an app install
    // or a corrected build marker is seen on the next attempt
    resolved = null
    resolvedAt = 0
    return failed("variant-unreadable", "the module's build marker couldn't be read, so it may not be the China build's", true)
  }
  if (sdk.variant && sdk.variant !== "domestic") {
    resolved = null
    resolvedAt = 0
    return failed("non-domestic", `the module found is the ${sdk.variant} build's, not the China build's`, true)
  }
  if (!inflight) {
    inflight = (useRemote ? remoteMint(accountKey) : spawnWorker(sdk)).finally(() => {
      inflight = null
    })
  }
  const got = await inflight
  if (got.ok) {
    const token = validToken(got.token)
    if (token) {
      cache = { token, at: Date.now(), ms: Number(got.ms) || 0 }
      lastError = ""
      lastMessage = ""
      retryAt = 0
      structural = false
      mintCount++
      log(`minted a device token (${token.length} chars) in ${cache.ms}ms`)
      return token
    }
    // a token still inside its five minutes answers for a mint that came
    // back unusable, rather than leaving the request without one
    if (cache && Date.now() - cache.at < FRESH_MS) {
      failed("empty", "the module answered no usable token", false)
      return cache.token
    }
    return failed("empty", "the module answered no usable token", false)
  }
  const isStructural = [
    "missing-sdk",
    "non-domestic",
    "variant-unreadable",
    "load-failed",
    "unsupported",
    "spawn-failed",
    "no-answer",
    "crash",
  ].includes(got.reason)
  // A module that failed to load or changed ABI can be fixed by an app update
  // while magpie runs: forget the path so the next attempt finds the new one.
  if (["load-failed", "no-api", "unsupported", "crash", "non-domestic", "variant-unreadable"].includes(got.reason)) {
    resolved = null
    resolvedAt = 0
  }
  failed(got.reason || "failed", got.message || "", isStructural)
  // the token in hand is still good for the rest of its five minutes: a
  // failed renewal doesn't take the header off the next request
  return cache && Date.now() - cache.at < FRESH_MS ? cache.token : ""
}

// attachDeviceToken puts the token on a request's headers and takes off the
// two headers it replaced. Both a Headers and a plain object are taken, as
// the plugin builds its requests both ways.
export function attachDeviceToken(headers, token) {
  const value = validToken(token)
  if (!value) return false
  if (headers instanceof Headers) {
    for (const name of REPLACED) headers.delete(name)
    headers.set(HEADER, value)
    return true
  }
  if (headers && typeof headers === "object") {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === HEADER.toLowerCase() || REPLACED.some((r) => r.toLowerCase() === name.toLowerCase())) delete headers[name]
    }
    headers[HEADER] = value
    return true
  }
  return false
}

// setDeviceTokenLog takes the sink the failures are said into (the plugin
// host's console by default, silently).
export function setDeviceTokenLog(sink) {
  log = typeof sink === "function" ? sink : () => {}
}

export const _test = {
  sdkDirs,
  variantOf,
  moduleOf,
  appRoots,
  staticToken,
  debug,
  structural: () => structural,
  parseWindowsUninstallRows,
  windowsUninstallRoots,
  identityKeyForAccount,
  perAccountEnabled,
}
