// Upstream baseline alignment for this fork.
//
// The fork was cut from @magpie-community/opencode-workbuddy-auth 0.2.70 and
// carries local cherry-picks (device token, credits reset, no paid fallback,
// dynamic alignment). Hardcoding "0.2.70" as a live fact in docs or code
// silently goes stale. This module resolves the upstream release line at
// runtime with a bounded timeout, a 6-hour on-disk cache, and a fail-closed
// fallback to the known local baseline when GitHub is offline, rate-limited
// or unavailable. It is read-only with respect to the installed plugin:
// only its own cache file under the magpie config directory is ever written.
//
// No credentials, provider config or installed plugin source is touched.

import { spawn } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

export const UPSTREAM_REPO = "magpie-community/opencode-workbuddy-auth"
export const LOCAL_BASELINE = "0.2.70"
export const CACHE_TTL_MS = 6 * 60 * 60 * 1000
export const REQUEST_TIMEOUT_MS = 8000
const VERSION_RE = /^v?(\d+\.\d+\.\d+)$/
const REPO_RE = /^[\w.-]+\/[\w.-]+$/

// Local patches that are cherry-picked on top of the upstream baseline.
// Used only to report what a sync could conflict with, never to apply it.
export const LOCAL_CHERRY_PICKS = [
  "no-paid-fallback: removed paid_fallback option, 429 paid-id retry and aside card",
  "credits-reset: 14018 reset carried from the usage cycle end",
  "device-token: CN Turing Shield X-Device-Token with 401 bare retry",
  "hide_dsh / free_only / cn_flash_estimate: provider options",
  "cn-flash-cap: free deepseek-v4.1-flash daily estimate at 5e7",
  "ci-release-gate: tag-triggered CI and remote tag verification",
  "dynamic-alignment: upstream baseline and client version discovery",
]

export const LOCAL_PATCH_FILES = [
  "index.mjs",
  "lib/device-token.mjs",
  "lib/client-version.mjs",
  "lib/upstream-baseline.mjs",
  "tests/no-paid-fallback.test.mjs",
  "tests/credits-reset.test.mjs",
  "tests/device-token.test.mjs",
]

const envOf = (env) => env ?? process.env
const truthy = (value) => /^(1|true|on|yes)$/i.test(String(value ?? "").trim())

export function parseVersion(tag) {
  if (typeof tag !== "string") return ""
  const m = VERSION_RE.exec(tag.trim())
  return m ? m[1] : ""
}

export function compareVersions(a, b) {
  const x = parseVersion(a)
  const y = parseVersion(b)
  if (!x || !y) return 0
  const left = x.split(".").map(Number)
  const right = y.split(".").map(Number)
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1
  }
  return 0
}

export function normalizeVersions(values) {
  const out = []
  for (const value of values ?? []) {
    const version = parseVersion(value)
    if (version && !out.includes(version)) out.push(version)
  }
  return out.sort((a, b) => compareVersions(b, a))
}

// Default cache path is derived from the home directory, never hardcoded.
export function defaultCachePath({ env = process.env, home = homedir() } = {}) {
  const xdg = env.XDG_CACHE_HOME?.trim()
  const base = xdg || join(home, ".config", "magpie")
  return join(env.WORKBUDDY_UPSTREAM_CACHE?.trim() || join(base, "workbuddy-auth"), "upstream-baseline.json")
}

export function readCache(path) {
  if (!path || !existsSync(path)) return null
  try {
    const data = JSON.parse(readFileSync(path, "utf8"))
    if (!data || typeof data !== "object" || !Array.isArray(data.versions)) return null
    const versions = normalizeVersions(data.versions)
    const fetchedAt = Number(data.fetchedAt)
    if (!versions.length || !Number.isFinite(fetchedAt)) return null
    return { versions, fetchedAt, repo: typeof data.repo === "string" ? data.repo : UPSTREAM_REPO }
  } catch {
    return null
  }
}

export function writeCache(path, data) {
  if (!path) return false
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, JSON.stringify({ ...data, versions: normalizeVersions(data.versions) }, null, 2) + "\n", "utf8")
    return true
  } catch {
    return false
  }
}

function ghLines(repo, path, timeoutMs) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn("gh", ["api", `repos/${repo}/${path}`, "--jq", ".[].tag_name // .[].name"], { stdio: ["ignore", "pipe", "pipe"] })
    } catch (e) {
      return resolve({ ok: false, reason: String(e?.message ?? e) })
    }
    let out = ""
    let err = ""
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      try { child.kill() } catch {}
      resolve({ ok: false, reason: "gh timed out" })
    }, timeoutMs)
    child.stdout?.on("data", (chunk) => { out += chunk.toString("utf8").slice(0, 256 * 1024) })
    child.stderr?.on("data", (chunk) => { err += chunk.toString("utf8").slice(0, 4096) })
    child.on("error", (e) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ ok: false, reason: String(e?.message ?? e) })
    })
    child.on("close", (code) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (code !== 0) return resolve({ ok: false, reason: err.trim().slice(0, 200) || `gh exit ${code}` })
      resolve({ ok: true, lines: out.split(/\r?\n/).filter(Boolean) })
    })
  })
}

// fetchVersions reads the upstream release line with a bounded timeout.
// Host-injected fetch takes priority; gh is the read-only fallback.
export async function fetchVersions({ repo = UPSTREAM_REPO, fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS, useGh = true } = {}) {
  if (!REPO_RE.test(repo)) return { versions: [], reason: "invalid upstream repo name" }
  const fetcher = fetchImpl ?? globalThis.fetch
  const errors = []
  if (typeof fetcher === "function") {
    for (const endpoint of ["releases?per_page=100", "tags?per_page=100"]) {
      try {
        const res = await fetcher(`https://api.github.com/repos/${repo}/${endpoint}`, {
          headers: { Accept: "application/vnd.github+json" },
          signal: AbortSignal.timeout(timeoutMs),
        })
        if (!res?.ok) {
          errors.push(`fetch ${endpoint}: HTTP ${res?.status ?? 0}`)
          continue
        }
        const body = await res.json()
        if (!Array.isArray(body)) {
          errors.push(`fetch ${endpoint}: unexpected payload`)
          continue
        }
        const versions = normalizeVersions(body.map((x) => x?.tag_name ?? x?.name))
        if (versions.length) return { versions, transport: "fetch", fetchedAt: Date.now() }
      } catch (e) {
        errors.push(`fetch ${endpoint}: ${String(e?.message ?? e)}`)
      }
    }
  } else errors.push("no fetch available")

  if (useGh) {
    for (const endpoint of ["releases?per_page=100", "tags?per_page=100"]) {
      const result = await ghLines(repo, endpoint, timeoutMs)
      if (result.ok) {
        const versions = normalizeVersions(result.lines)
        if (versions.length) return { versions, transport: "gh", fetchedAt: Date.now() }
      } else errors.push(`gh ${endpoint}: ${result.reason}`)
    }
  }
  return { versions: [], reason: errors.join("; ").slice(0, 500) }
}

function statusFrom(versions, meta) {
  const latest = versions[0] ?? null
  const cmp = latest ? compareVersions(LOCAL_BASELINE, latest) : 0
  const delta = latest ? (cmp > 0 ? "ahead" : cmp < 0 ? "behind" : "same") : "unknown"
  return {
    localBaseline: LOCAL_BASELINE,
    upstreamLatest: latest,
    delta,
    newerTags: latest ? versions.filter((v) => compareVersions(v, LOCAL_BASELINE) > 0) : [],
    localCherryPicks: [...LOCAL_CHERRY_PICKS],
    localPatchFiles: [...LOCAL_PATCH_FILES],
    upstreamRepo: meta.repo,
    source: meta.source,
    transport: meta.transport ?? "",
    cached: meta.cached ?? false,
    stale: meta.stale ?? false,
    fetchedAt: meta.fetchedAt ?? null,
    reason: meta.reason ?? "",
    safe: true,
  }
}

// resolveBaseline is fail-closed: any network, gh or cache error answers with
// the known local baseline and delta "unknown", never with a guess.
export async function resolveBaseline({
  env = process.env,
  now = Date.now(),
  repo,
  cachePath,
  ttlMs = CACHE_TTL_MS,
  timeoutMs = REQUEST_TIMEOUT_MS,
  fetchImpl,
  refresh = false,
  offline = false,
  useGh = true,
} = {}) {
  const e = envOf(env)
  const upstreamRepo = repo || e.WORKBUDDY_UPSTREAM_REPO?.trim() || UPSTREAM_REPO
  const path = cachePath ?? defaultCachePath({ env: e })
  const isOffline = offline || truthy(e.WORKBUDDY_UPSTREAM_OFFLINE)
  const injected = e.WORKBUDDY_UPSTREAM_TAGS?.trim()
  const cached = readCache(path)
  const fresh = cached && cached.repo === upstreamRepo && now - cached.fetchedAt >= 0 && now - cached.fetchedAt < ttlMs
  if (fresh && !refresh && !injected) {
    return statusFrom(cached.versions, { repo: upstreamRepo, source: "cache", cached: true, fetchedAt: cached.fetchedAt })
  }
  if (injected) {
    const versions = normalizeVersions(injected.split(/[\s,]+/))
    if (versions.length) return statusFrom(versions, { repo: upstreamRepo, source: "env", fetchedAt: now })
  }
  if (isOffline) {
    return statusFrom(cached?.versions ?? [], {
      repo: upstreamRepo,
      source: cached ? "cache" : "fallback",
      cached: !!cached,
      stale: !!cached,
      fetchedAt: cached?.fetchedAt ?? null,
      reason: "offline: fail-closed to local baseline",
    })
  }
  const found = await fetchVersions({ repo: upstreamRepo, fetchImpl, timeoutMs, useGh })
  if (found.versions.length) {
    writeCache(path, { versions: found.versions, fetchedAt: found.fetchedAt, repo: upstreamRepo })
    return statusFrom(found.versions, {
      repo: upstreamRepo,
      source: "network",
      transport: found.transport,
      fetchedAt: found.fetchedAt,
    })
  }
  return statusFrom(cached?.versions ?? [], {
    repo: upstreamRepo,
    source: cached ? "cache" : "fallback",
    cached: !!cached,
    stale: !!cached,
    fetchedAt: cached?.fetchedAt ?? null,
    reason: found.reason || "upstream unavailable: fail-closed to local baseline",
  })
}

// status is a synchronous, network-free snapshot for diagnostics.
export function status({ env = process.env, cachePath, now = Date.now(), ttlMs = CACHE_TTL_MS } = {}) {
  const e = envOf(env)
  const upstreamRepo = e.WORKBUDDY_UPSTREAM_REPO?.trim() || UPSTREAM_REPO
  const cached = readCache(cachePath ?? defaultCachePath({ env: e }))
  const fresh = cached && cached.repo === upstreamRepo && now - cached.fetchedAt < ttlMs
  return statusFrom(fresh ? cached.versions : [], {
    repo: upstreamRepo,
    source: fresh ? "cache" : "fallback",
    cached: !!fresh,
    stale: !!cached && !fresh,
    fetchedAt: cached?.fetchedAt ?? null,
    reason: fresh ? "" : "no fresh cache; call resolveBaseline() to refresh",
  })
}

// conflictReport describes the likely overlap areas without touching code.
export function conflictReport(status) {
  const conflicts = status.newerTags.length
    ? LOCAL_PATCH_FILES.map((file) => ({
        file,
        reason: "modified by a local cherry-pick; review before merging upstream",
      }))
    : []
  return {
    localBaseline: status.localBaseline,
    upstreamLatest: status.upstreamLatest,
    delta: status.delta,
    newerTags: status.newerTags,
    localCherryPicks: status.localCherryPicks,
    conflicts,
    safety: "read-only report; no installed code, credentials or config files are modified",
  }
}

export function buildMarkdownReport(status) {
  const lines = [
    "# Upstream baseline alignment",
    "",
    `- Local upstream baseline: \`${status.localBaseline}\``,
    `- Upstream latest: \`${status.upstreamLatest ?? "unknown"}\``,
    `- Delta: \`${status.delta}\` (behind = upstream has newer releases than this fork's baseline)`,
    `- Resolution: \`${status.source}\`${status.transport ? ` via ${status.transport}` : ""}${status.stale ? " (stale cache)" : ""}`,
    `- Upstream repo: \`${status.upstreamRepo}\``,
    `- Newer upstream tags: ${status.newerTags.length ? status.newerTags.map((v) => `\`${v}\``).join(", ") : "none/unknown"}`,
    "",
    "## Local cherry-picks to review before syncing",
    "",
    ...LOCAL_CHERRY_PICKS.map((p) => `- ${p}`),
    "",
    "## Safety boundaries",
    "",
    "- `--check`, `--report` and `--diff` are read-only against the installed plugin.",
    "- Only the small cache file under the magpie config directory is written.",
    "- Sync never auto-patches credentials (`plugin-auth.json`), `providers.json`, `plugins.json`, `limit-notices.json` or installed plugin source; it only reports what changed upstream and which local patches could conflict.",
    `- Offline, rate-limited or unreachable upstream fails closed to the known local baseline \`${status.localBaseline}\` with \`delta: unknown\`.`,
  ]
  if (status.reason) lines.push("", `Resolution note: ${status.reason}`)
  return lines.join("\n") + "\n"
}

// buildDiff is an optional read-only GitHub compare summary; never applies it.
export async function buildDiff({ status, fetchImpl, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const base = status.localBaseline
  const head = status.upstreamLatest
  if (!head) return { status, files: [], overlap: [], reason: "upstream latest unknown; fail-closed" }
  const url = `https://api.github.com/repos/${status.upstreamRepo}/compare/v${base}...v${head}`
  const fetcher = fetchImpl ?? globalThis.fetch
  try {
    const res = await fetcher(url, { headers: { Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(timeoutMs) })
    if (!res?.ok) return { status, files: [], overlap: [], reason: `compare HTTP ${res?.status ?? 0}` }
    const body = await res.json()
    const files = Array.isArray(body?.files) ? body.files.map((f) => ({ filename: f.filename, status: f.status, changes: f.changes })) : []
    const overlap = files.filter((f) => LOCAL_PATCH_FILES.includes(f.filename)).map((f) => f.filename)
    return { status, files, overlap, reason: "" }
  } catch (e) {
    return { status, files: [], overlap: [], reason: String(e?.message ?? e) }
  }
}
