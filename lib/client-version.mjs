// Client version alignment for this fork.
//
// The upstream baseline this fork knows is WorkBuddy CN 5.13.2, its bundled
// CLI 2.185.0 and Turing Shield channel 109144. Those are safe defaults, not
// live facts: when the desktop app is installed or updated on this machine,
// its own metadata is the better source for the CLI/device-token versions and
// the desktop-aligned headers. Discovery is strictly read-only, prefers the
// CN domestic build over the international one, caches with a TTL, and fails
// closed to the baseline whenever nothing usable is found.
//
// No absolute local paths and no credentials are embedded here.

import { spawnSync } from "node:child_process"
import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const BASELINE_PRODUCT = "WorkBuddy"
export const BASELINE_VERSION = "5.13.2"
export const BASELINE_CLI_VERSION = "2.185.0"
export const BASELINE_CHANNEL = "109144"
export const CACHE_TTL_MS = 10 * 60 * 1000
export const CN_IDENTITY_HEADERS = "cn_identity_headers"
const VERSION_RE = /(\d+\.\d+\.\d+)/

const defaultIo = {
  existsSync,
  readFileSync,
  readdirSync,
  spawnSync,
  homedir,
  openSync,
  readSync,
  closeSync,
}

let cache = null
let cacheAt = 0
let cacheRoot = ""

export function reset() {
  cache = null
  cacheAt = 0
  cacheRoot = ""
}

const envOf = (env) => env ?? process.env
const trimmed = (v) => (typeof v === "string" ? v.trim() : "")

export function normalizeVersion(value) {
  const m = VERSION_RE.exec(String(value ?? ""))
  return m ? m[1] : ""
}

export function compareVersions(a, b) {
  const x = normalizeVersion(a)
  const y = normalizeVersion(b)
  if (!x || !y) return 0
  const left = x.split(".").map(Number)
  const right = y.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  }
  return 0
}

function parseJson(io, path) {
  if (!path || !io.existsSync(path)) return null
  try {
    const text = io.readFileSync(path, "utf8")
    if (typeof text !== "string" || text.length > 2 * 1024 * 1024) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

function parseText(io, path) {
  if (!path || !io.existsSync(path)) return ""
  try {
    const text = io.readFileSync(path, "utf8")
    return typeof text === "string" ? text.trim().slice(0, 200) : ""
  } catch {
    return ""
  }
}

const isCliPackage = (data) => /@genie\/agent-cli|@tencent-ai\/codebuddy-code/.test(trimmed(data?.name))
const cliVersionOf = (data) => (isCliPackage(data) ? normalizeVersion(data.version) : "")

// versionedRoots covers the launcher layout WorkBuddy uses on Windows:
// <install>/versions/<app version>/resources/... The highest installed
// version is the one its launcher runs, so it is considered first.
function versionedRoots(io, root) {
  const versionsDir = join(root, "versions")
  if (!io.existsSync(versionsDir)) return []
  let names
  try { names = io.readdirSync(versionsDir) } catch { return [] }
  return names
    .filter((name) => /^\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => compareVersions(b, a))
    .slice(0, 5)
    .map((name) => join(versionsDir, name))
}

// readAsarJson reads one small JSON member out of Electron's app.asar header
// without unpacking the archive. Asar starts with a fixed-length pickle
// header whose JSON describes the contained files and their offsets.
export function readAsarJson(io, asarPath, wanted = []) {
  if (!asarPath || !io.existsSync(asarPath)) return null
  const canSeek = typeof io.openSync === "function" && typeof io.readSync === "function" && typeof io.closeSync === "function"
  let fd = null
  const readRange = (begin, end) => {
    if (canSeek) {
      if (fd === null) fd = io.openSync(asarPath, "r")
      const buf = Buffer.alloc(Math.max(0, end - begin))
      if (buf.length) io.readSync(fd, buf, 0, buf.length, begin)
      return buf
    }
    return io.readFileSync(asarPath).subarray(begin, end)
  }
  try {
    const head = readRange(0, 16)
    if (head.length < 16) return null
    const headerSize = head.readUInt32LE(4)
    if (headerSize <= 4) return null
    // header pickle: [payload size][header size][json length][json][padding]
    const header = JSON.parse(readRange(12, 8 + headerSize).toString("utf8"))
    const files = header?.files
    if (!files || typeof files !== "object") return null
    const dataStart = 8 + headerSize
    const walk = (node, prefix) => {
      if (!node || typeof node !== "object") return null
      for (const [name, entry] of Object.entries(node.files ?? {})) {
        const path = prefix ? `${prefix}/${name}` : name
        if (entry?.files) {
          const hit = walk(entry, path)
          if (hit) return hit
        } else if (entry?.size > 0 && Number.isFinite(entry.offset)) {
          const simple = path.replace(/\\/g, "/")
          if (wanted.some((w) => simple === w || simple.endsWith("/" + w))) {
            const begin = dataStart + entry.offset
            if (begin >= 0) {
              try {
                return JSON.parse(readRange(begin, begin + entry.size).toString("utf8"))
              } catch {
                // keep looking
              }
            }
          }
        }
      }
      return null
    }
    return walk(header, "")
  } catch {
    return null
  } finally {
    if (fd !== null) {
      try { io.closeSync(fd) } catch {}
    }
  }
}

// registryRows runs reg.exe read-only against the uninstall keys and returns
// parsed { key, displayName, displayVersion, installLocation, publisher }.
export function registryRows(io, { timeout = 3000 } = {}) {
  const rows = []
  if (typeof io.spawnSync !== "function") return rows
  for (const hive of ["HKLM", "HKCU"]) {
    let result
    try {
      result = io.spawnSync("reg.exe", ["query", `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, "/s"], {
        encoding: "utf8",
        timeout,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      })
    } catch {
      continue
    }
    const text = result?.stdout
    if (typeof text !== "string" || !text) continue
    let current = null
    for (const line of text.split(/\r?\n/)) {
      if (/^HKEY_/i.test(line)) {
        if (current) rows.push(current)
        current = { hive, key: line.trim(), displayName: "", displayVersion: "", installLocation: "", publisher: "" }
        continue
      }
      if (!current) continue
      const m = /^\s*(DisplayName|DisplayVersion|InstallLocation|Publisher|UninstallString)\s+REG_[A-Z_]+\s+(.*)$/.exec(line)
      if (!m) continue
      const value = m[2].trim()
      const field = m[1][0].toLowerCase() + m[1].slice(1)
      current[field] = value
    }
    if (current) rows.push(current)
  }
  return rows
}

function desktopEntries(io, env, platform) {
  if (platform !== "linux") return []
  const bases = [join(envOf(env).XDG_DATA_HOME || join(io.homedir(), ".local", "share"), "applications"), "/usr/share/applications"]
  const out = []
  for (const base of bases) {
    let names
    try { names = io.readdirSync(base) } catch { continue }
    for (const name of names) {
      if (!name.endsWith(".desktop")) continue
      let text
      try { text = io.readFileSync(join(base, name), "utf8") } catch { continue }
      if (!/^Name\s*=\s*WorkBuddy(\s|$)/im.test(text)) continue
      const exec = /^Exec\s*=\s*(.+)$/im.exec(text)?.[1] ?? ""
      const bin = exec.trim().split(/\s+/)[0]?.replace(/^["']|["']$/g, "")
      if (bin && /[\\/]/.test(bin)) out.push(bin.replace(/[\\/]+(?:bin|resources).*$/i, ""))
    }
  }
  return out
}

function appRoots({ env, platform, io, extraRoots = [] }) {
  const e = envOf(env)
  const roots = []
  const asked = trimmed(e.WORKBUDDY_APP_PATH) || trimmed(e.WORKBUDDY_DEVICE_TOKEN_APP)
  if (asked) roots.push(asked)
  for (const root of extraRoots) if (root) roots.push(root)
  if (platform === "darwin") {
    roots.push("/Applications/WorkBuddy.app", join(io.homedir(), "Applications", "WorkBuddy.app"))
  } else if (platform === "win32") {
    const bases = [
      e.LOCALAPPDATA && join(e.LOCALAPPDATA, "Programs"),
      e.LOCALAPPDATA,
      e.ProgramFiles,
      e["ProgramFiles(x86)"],
    ]
    for (const base of bases) if (base) roots.push(join(base, "WorkBuddy"), join(base, "workbuddy"))
  } else {
    for (const base of ["/opt", "/usr/local", join(io.homedir(), ".local", "share")]) {
      roots.push(join(base, "WorkBuddy"), join(base, "workbuddy"))
    }
  }
  return [...new Set(roots.filter((r) => typeof r === "string" && r))]
}

function variantOf(io, root) {
  for (const path of [
    join(root, "resources", "app.asar.unpacked", "native", "turing-sdk", "build", "Release", "turing-sdk-variant.json"),
    join(root, "resources", "app.asar.unpacked", "native", "turing-sdk", "turing-sdk-variant.json"),
    join(root, "native", "turing-sdk", "build", "Release", "turing-sdk-variant.json"),
    join(root, "turing-sdk-variant.json"),
  ]) {
    const json = parseJson(io, path)
    const variant = trimmed(json?.variant).toLowerCase()
    if (variant) return variant
  }
  return ""
}

function isForeign(name, variant, appName) {
  if (/ai\b|international|oversea|global/i.test(String(variant ?? ""))) return true
  if (/international|oversea|\bglobal\b/i.test(String(name ?? ""))) return true
  if (/workbuddy[\s_-]*ai/i.test(String(name ?? "")) || /workbuddy[\s_-]*ai/i.test(String(appName ?? ""))) return true
  return false
}

function candidateFrom(root, io, platform, registry = null, asarFiles = [], explicitRoot = false) {
  const places = [
    join(root, "resources", "app", "product.json"),
    join(root, "resources", "app", "product.ioa.json"),
    join(root, "resources", "app", "package.json"),
    join(root, "resources", "install-manifest.json"),
    join(root, "resources", "product.json"),
    join(root, "package.json"),
    join(root, "Contents", "Resources", "app", "product.json"),
    join(root, "Contents", "Resources", "app", "package.json"),
    join(root, "Contents", "Resources", "product.json"),
  ]
  let best = null
  let cliFromAsar = ""
  const rootVariant = variantOf(io, root)
  // On-disk metadata beats the uninstall registry, which is often stale: a
  // "WorkBuddy 5.13.2" row can sit next to a 5.14.2 launcher install.
  const rank = (variant, source) => (source === "registry" ? 2 : variant === "domestic" ? 0 : variant === "" ? 1 : 3)
  const consider = (data, source, extra = {}) => {
    if (!data || typeof data !== "object") return
    // a bundled CLI's package.json names the CLI, not the desktop app
    if (isCliPackage(data)) {
      if (!cliFromAsar) cliFromAsar = normalizeVersion(data.version)
      return
    }
    // install-manifest.json names the app version in appVersion (its own
    // "version" is the manifest schema), so appVersion is read first.
    const version = normalizeVersion(data.appVersion ?? data.version ?? data.CFBundleShortVersionString)
    // the app's own variant wins over the directory marker; the marker is
    // used only when the metadata names none
    const variant = trimmed(data.variant || extra.variant).toLowerCase()
    const appName = trimmed(data.applicationName ?? data.productName ?? data.name)
    const display = trimmed(extra.displayName || appName)
    if (isForeign(`${display} ${extra.displayName ?? ""}`, variant, appName)) return
    const cliVersion =
      normalizeVersion(data.cliVersion ?? data.agentCliVersion) ||
      normalizeVersion(data.dependencies?.["@genie/agent-cli"] ?? data.devDependencies?.["@genie/agent-cli"]) ||
      ""
    const channel = String(data.channel ?? extra.channel ?? "").trim()
    const candidate = {
      product: BASELINE_PRODUCT,
      version,
      channel: /^\d+$/.test(channel) ? channel : "",
      cliVersion,
      source,
      variant,
      appName,
      displayName: display,
      rank: rank(variant, source),
      explicit: !!extra.explicit || explicitRoot,
      discoveredAt: new Date(extra.now ?? Date.now()).toISOString(),
    }
    if (!version) return
    if (!best || candidate.rank < best.rank || (candidate.rank === best.rank && candidate.explicit && !best.explicit)) best = candidate
  }

  for (const path of places) {
    const json = parseJson(io, path)
    consider(json, path.endsWith("install-manifest.json") ? "install-manifest" : path.split(/[\\/]/).pop(), { variant: rootVariant })
  }
  const buildId = parseText(io, join(root, "resources", "build-id.txt"))
  if (buildId) consider({ version: buildId, applicationName: BASELINE_PRODUCT }, "build-id", { variant: rootVariant })
  const asar = join(root, "Contents", "Resources", "app.asar")
  const asarAlt = join(root, "resources", "app.asar")
  for (const path of [asar, asarAlt]) {
    if (!io.existsSync(path)) continue
    for (const json of asarFiles(io, path)) consider(json, "app.asar", { variant: rootVariant })
  }
  if (platform === "darwin") {
    const plistPath = join(root, "Contents", "Info.plist")
    if (io.existsSync(plistPath)) {
      try {
        const text = io.readFileSync(plistPath, "utf8")
        const version = normalizeVersion(/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1])
        const name = /<key>CFBundleDisplayName<\/key>\s*<string>([^<]+)<\/string>/.exec(text)?.[1] ?? ""
        if (version && !isForeign(name, "", "")) consider({ version, applicationName: name }, "Info.plist")
      } catch {}
    }
  }
  if (registry) {
    consider(
      {
        version: registry.displayVersion,
        applicationName: registry.displayName,
        installLocation: registry.installLocation,
      },
      "registry",
      { displayName: registry.displayName, variant: variantOf(io, root) },
    )
  }
  if (best && !best.cliVersion) {
    // the bundled CLI's own package.json is the authoritative CLI version
    best.cliVersion = cliFromAsar || cliVersionOf(parseJson(io, join(root, "resources", "app.asar.unpacked", "cli", "package.json")))
  }
  return best
}

// discoverClientVersion returns { product, version, channel, cliVersion,
// source, discoveredAt } or null when no CN desktop install is usable.
export function discoverClientVersion({
  env = process.env,
  platform = process.platform,
  now = Date.now(),
  ttlMs = CACHE_TTL_MS,
  io = defaultIo,
  registry = true,
  cacheable = true,
  onlyRoot = "",
} = {}) {
  const useCache = cacheable && cache && now - cacheAt < ttlMs && cacheRoot === onlyRoot && io === defaultIo && platform === process.platform
  if (useCache) return cache
  const e = envOf(env)
  const asked = trimmed(e.WORKBUDDY_DEVICE_TOKEN_SDK)
  const extraRoots = []
  if (asked) {
    // Walk up from an explicit SDK directory to the app root when possible.
    let root = asked
    for (let i = 0; i < 6 && root; i++) {
      if (/[\\/](native[\\/]turing-sdk|Contents[\\/]Resources[\\/]app\.asar\.unpacked|resources[\\/]app\.asar\.unpacked)$/.test(root)) {
        root = root.replace(/[\\/](native[\\/]turing-sdk|Contents[\\/]Resources[\\/]app\.asar\.unpacked|resources[\\/]app\.asar\.unpacked)$/, "")
      } else break
    }
    extraRoots.push(root)
  }

  const rows = registry && platform === "win32" && !onlyRoot ? registryRows(io) : []
  const cnRows = rows.filter((r) => /workbuddy/i.test(r.displayName) && !/workbuddy[\s_-]*ai/i.test(r.displayName) && !/international|oversea|global/i.test(r.displayName))
  const installRootOf = (row) => {
    if (row.installLocation) return row.installLocation
    const m = /^"?(.+?)[\\/][^\\/"]+\.exe"?/i.exec(row.uninstallString ?? "")
    return m ? m[1] : ""
  }
  const regRoots = cnRows.map(installRootOf).filter(Boolean)
  const asarFiles = (reader, path) => {
    const out = []
    for (const wanted of [
      "resources/app/package.json",
      "resources/app/product.json",
      "product.json",
      "package.json",
      "node_modules/@genie/agent-cli/package.json",
    ]) {
      const json = readAsarJson(reader, path, [wanted])
      if (json) out.push(json)
    }
    return out
  }

  let best = null
  const explicitRoot = onlyRoot || trimmed(e.WORKBUDDY_APP_PATH) || trimmed(e.WORKBUDDY_DEVICE_TOKEN_APP)
  const bases = onlyRoot
    ? [onlyRoot]
    : appRoots({ env: e, platform, io, extraRoots: [...regRoots, ...desktopEntries(io, e, platform)] })
  const roots = []
  for (const base of bases) {
    roots.push(base)
    roots.push(...versionedRoots(io, base))
  }
  for (const root of [...new Set(roots)]) {
    const matching = cnRows.find((r) => {
      const here = installRootOf(r)
      return here && (here.toLowerCase() === root.toLowerCase() || root.toLowerCase().startsWith(here.toLowerCase() + "\\") || root.toLowerCase().startsWith(here.toLowerCase() + "/"))
    }) ?? null
    const found = candidateFrom(root, io, platform, matching, asarFiles, root === explicitRoot)
    if (!found) continue
    if (!best || found.rank < best.rank || (found.rank === best.rank && found.explicit && !best.explicit)) best = found
  }
  // A registry row without a matching on-disk root still names the version.
  if (!best && cnRows.length) {
    const row = cnRows.find((r) => normalizeVersion(r.displayVersion)) ?? cnRows[0]
    const version = normalizeVersion(row.displayVersion)
    if (version) {
      best = {
        product: BASELINE_PRODUCT,
        version,
        channel: "",
        cliVersion: "",
        source: "registry",
        variant: "",
        appName: row.displayName,
        displayName: row.displayName,
        rank: 1,
        explicit: false,
        discoveredAt: new Date(now).toISOString(),
      }
    }
  }
  if (!best) return null
  const result = {
    product: BASELINE_PRODUCT,
    version: best.version,
    channel: best.channel || String(BASELINE_CHANNEL),
    cliVersion: best.cliVersion || BASELINE_CLI_VERSION,
    source: best.source,
    discoveredAt: best.discoveredAt,
  }
  if (cacheable && io === defaultIo && platform === process.platform) {
    cache = result
    cacheAt = now
    cacheRoot = onlyRoot
  }
  return result
}

// deviceTokenVersion / deviceTokenChannel apply the discovery result to the
// Turing Shield worker configuration, failing closed to the known baseline.
export function deviceTokenVersion({ env = process.env, ...opts } = {}) {
  const asked = trimmed(envOf(env).WORKBUDDY_DEVICE_TOKEN_VERSION)
  if (asked) return asked
  const found = discoverClientVersion({ env, ...opts, ...(opts.root ? { onlyRoot: opts.root } : {}) })
  return found && compareVersions(found.version, BASELINE_VERSION) >= 0 ? found.version : BASELINE_VERSION
}

export function deviceTokenChannel({ env = process.env, ...opts } = {}) {
  const asked = trimmed(envOf(env).WORKBUDDY_DEVICE_TOKEN_CHANNEL)
  if (asked) return asked
  const found = discoverClientVersion({ env, ...opts, ...(opts.root ? { onlyRoot: opts.root } : {}) })
  return found?.channel || String(BASELINE_CHANNEL)
}

// deviceTokenIdentity answers both worker values from one discovery pass.
export function deviceTokenIdentity({ env = process.env, root = "" } = {}) {
  const e = envOf(env)
  const versionAsked = trimmed(e.WORKBUDDY_DEVICE_TOKEN_VERSION)
  const channelAsked = trimmed(e.WORKBUDDY_DEVICE_TOKEN_CHANNEL)
  if (versionAsked && channelAsked) return { version: versionAsked, channel: channelAsked }
  const found = discoverClientVersion({ env: e, ...(root ? { onlyRoot: root } : {}) })
  const version = versionAsked || (found && compareVersions(found.version, BASELINE_VERSION) >= 0 ? found.version : BASELINE_VERSION)
  const channel = channelAsked || found?.channel || String(BASELINE_CHANNEL)
  return { version, channel }
}

// The 5.13.2-aligned first-party headers from the Pro reference are opt-in
// (default off) until measured safe on CN; they never change workbuddy-ai or
// API-key requests.
const gates = new Map()
export function gateCnIdentityHeaders(siteId, off) {
  if (typeof siteId === "string" && typeof off === "function") gates.set(siteId, off)
}
export function cnIdentityHeadersEnabled(site) {
  const gate = gates.get(site?.id)
  if (!gate) return false
  try { return gate() === true } catch { return false }
}

const headerSet = (headers, name, value) => {
  if (typeof headers?.set === "function") {
    if (value === undefined) headers.delete(name)
    else headers.set(name, value)
  } else if (headers && typeof headers === "object") {
    if (value === undefined) delete headers[name]
    else headers[name] = value
  }
}
const headerGet = (headers, name) => {
  if (typeof headers?.get === "function") return headers.get(name) ?? ""
  return headers?.[name] ?? ""
}

export function cnChatBaggage(conv, turn, sendTimeMs, version = BASELINE_VERSION) {
  const parts = ["buddyId=", "buddyName="]
  if (/^[0-9a-f]{32}$/i.test(turn)) parts.push("workbuddy.prompt_request_id=" + turn)
  parts.push("workbuddy.client_send_time=" + sendTimeMs)
  if (conv) parts.push("codebuddy.session_id=" + encodeURIComponent(conv))
  parts.push("workbuddy.client_platform=pc", "workbuddy.client_version=" + version, "x-agent-intent=craft")
  return parts.join(",")
}

export function applyCnIdentityHeaders(site, account, headers, { now = Date.now(), env = process.env } = {}) {
  if (!cnIdentityHeadersEnabled(site) || site?.id !== "workbuddy" || !account || account.source === "desktop") return false
  const found = discoverClientVersion({ env })
  const version = found && compareVersions(found.version, BASELINE_VERSION) >= 0 ? found.version : BASELINE_VERSION
  const platform = process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : String(process.platform || "linux").toLowerCase()
  headerSet(headers, "X-Client-Version", version)
  headerSet(headers, "X-Client-Platform", platform)
  headerSet(headers, "X-Client-Product", "WorkBuddy")
  headerSet(headers, "X-Agent-Core", "agent-cli")
  headerSet(headers, "X-Feature-Module", "local-task")
  const keyed = account.source === "key" || /^(?:ck_|pt_)/.test(String(account.access ?? account.key ?? ""))
  if (keyed) {
    headerSet(headers, "X-Auth-Method", "api_key")
    headerSet(headers, "X-Userinfo", undefined)
    return true
  }
  headerSet(headers, "X-Auth-Method", "bearer")
  if (account.uid) {
    const ui = { uin: String(account.uid) }
    if (account.enterpriseId) ui.owner_uin = String(account.enterpriseId)
    ui.token_source = "bearer"
    headerSet(headers, "X-Userinfo", Buffer.from(JSON.stringify(ui), "utf8").toString("base64"))
  } else headerSet(headers, "X-Userinfo", undefined)
  return true
}

export function applyCnChatExtras(site, account, headers, model, { now = Date.now() } = {}) {
  if (!cnIdentityHeadersEnabled(site) || site?.id !== "workbuddy") return false
  if (typeof model === "string" && /^custom(-local)?:/.test(model)) {
    headerSet(headers, "X-Feature-Module", undefined)
    headerSet(headers, "X-Agent-Intent", undefined)
  } else headerSet(headers, "X-Feature-Module", "local-task")
  const turn = headerGet(headers, "X-Conversation-Request-ID")
  const conv = headerGet(headers, "X-Conversation-ID")
  if (turn) {
    headerSet(headers, "X-Root-Request-ID", turn)
    const found = discoverClientVersion()
    const version = found && compareVersions(found.version, BASELINE_VERSION) >= 0 ? found.version : BASELINE_VERSION
    const bag = cnChatBaggage(conv, turn, now, version)
    if (bag) headerSet(headers, "baggage", bag)
    else headerSet(headers, "baggage", undefined)
  }
  return true
}
