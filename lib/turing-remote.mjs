// Remote X-Device-Token signing client for NAS / Linux hosts without a local
// WorkBuddy Turing Shield SDK.
//
// Opt-in only: nothing here runs until WORKBUDDY_TURING_URL is configured.
// The client talks to scripts/turing-server.mjs (POST /token), keeps the token
// in memory for a 4-minute cache with a 5-minute hard cap, deduplicates
// concurrent mints (single-flight), backs off after failures, and never logs
// or persists a token. Errors are typed (TuringRemoteError) so the caller can
// turn them into a fail-closed 503 or a fail-open legacy request.
//
// Env:
//   WORKBUDDY_TURING_URL         signing endpoint; /token appended if missing
//   WORKBUDDY_TURING_KEY         optional; sent as Authorization: Bearer <key>
//   WORKBUDDY_TURING_TIMEOUT_MS  optional; 15s client / 12s signer defaults
//   WORKBUDDY_TURING_PER_ACCOUNT=1  opt-in per-account cache slots

export const REMOTE_TOKEN_TTL_MS = 4 * 60 * 1000
export const REMOTE_TOKEN_HARD_MS = 5 * 60 * 1000
export const REMOTE_TIMEOUT_MS = 15 * 1000
export const SIGNER_TIMEOUT_MS = 12 * 1000
export const BACKOFF_BASE_MS = 5 * 1000
export const BACKOFF_MAX_MS = 60 * 1000
export const MAX_RESPONSE_BYTES = 64 * 1024
export const TOKEN_MIN = 64
export const TOKEN_MAX = 65536

const TRUTHY = /^(?:1|on|true|yes)$/i

// sanitize strips anything that looks like a token or a bearer credential out
// of error text before it can reach a log or a response body.
export function sanitize(value) {
  return String(value == null ? "" : value)
    .replace(/v3:[A-Za-z0-9+/=._~:-]{8,}/g, "v3:<redacted>")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1<redacted>")
    .replace(/\s+/g, " ")
    .slice(0, 300)
}

export class TuringRemoteError extends Error {
  constructor(message, code = "mint_failed", extra = {}) {
    super(sanitize(message))
    this.name = "TuringRemoteError"
    this.code = code
    if (extra.status) this.status = extra.status
    if (extra.retryInMs !== undefined) this.retryInMs = extra.retryInMs
  }
}

// remoteTuringUrl normalizes WORKBUDDY_TURING_URL, appending /token when the
// value only names the host or another path. "" means not configured.
export function remoteTuringUrl(env = process.env) {
  const raw = String(env?.WORKBUDDY_TURING_URL ?? "").trim()
  if (!raw) return ""
  const base = raw.replace(/\/+$/, "")
  const url = /\/token$/i.test(base) ? base : `${base}/token`
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new TuringRemoteError(`invalid WORKBUDDY_TURING_URL protocol: ${parsed.protocol}`, "invalid_url")
    }
  } catch (e) {
    if (e instanceof TuringRemoteError) throw e
    throw new TuringRemoteError("invalid WORKBUDDY_TURING_URL", "invalid_url")
  }
  return url
}

export function remoteTuringKey(env = process.env) {
  return String(env?.WORKBUDDY_TURING_KEY ?? "").trim()
}

export function clientTimeoutMs(env = process.env) {
  const asked = Number.parseInt(String(env?.WORKBUDDY_TURING_TIMEOUT_MS ?? ""), 10)
  return Number.isFinite(asked) ? Math.min(60_000, Math.max(1000, asked)) : REMOTE_TIMEOUT_MS
}

export function signerTimeoutMs(env = process.env) {
  return Math.min(SIGNER_TIMEOUT_MS, clientTimeoutMs(env))
}

export function perAccountEnabled(env = process.env) {
  return TRUTHY.test(String(env?.WORKBUDDY_TURING_PER_ACCOUNT ?? "").trim())
}

export function accountKeyOf(value) {
  return value == null ? "" : String(value).trim()
}

export function validRemoteToken(value) {
  if (typeof value !== "string") return ""
  const token = value.trim()
  if (token.length < TOKEN_MIN || token.length > TOKEN_MAX) return ""
  return /^v3:\S+$/.test(token) ? token : ""
}

// state is purely in memory: { cached: { token, at, expiresAt } | null,
// inflight, backoffUntil, failures }.
const states = new Map()
function stateFor(key) {
  let st = states.get(key)
  if (!st) states.set(key, (st = { cached: null, inflight: null, backoffUntil: 0, failures: 0 }))
  return st
}

export function resetRemoteTokenState() {
  states.clear()
}

function fail(st, message, code, extra = {}) {
  st.failures += 1
  const wait = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(st.failures - 1, 4))
  st.backoffUntil = (extra.now ?? Date.now()) + wait
  return new TuringRemoteError(message, code, { ...extra, retryInMs: wait })
}

// readBounded reads a response body without letting a hostile server make the
// plugin hold an unbounded string. Both web streams and text() mocks work.
async function readBounded(res, limit = MAX_RESPONSE_BYTES) {
  const body = res?.body
  if (body && typeof body.getReader === "function") {
    const reader = body.getReader()
    const pieces = []
    let size = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value)
        size += chunk.length
        if (size > limit) throw new TuringRemoteError(`remote response exceeded ${limit} bytes`, "response_too_large")
        pieces.push(chunk)
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    return Buffer.concat(pieces).toString("utf8")
  }
  const text = await res.text()
  if (String(text).length > limit) throw new TuringRemoteError(`remote response exceeded ${limit} bytes`, "response_too_large")
  return String(text)
}

async function remoteMint(url, key, timeout, account, fetchImpl) {
  const headers = { "content-type": "application/json" }
  if (key) headers.Authorization = `Bearer ${key}`
  const body = account ? JSON.stringify({ account }) : "{}"
  const opts = { method: "POST", headers, body }
  if (typeof AbortSignal?.timeout === "function") opts.signal = AbortSignal.timeout(timeout)
  let res
  try {
    res = await fetchImpl(url, opts)
  } catch (e) {
    const why = e?.name === "TimeoutError" || e?.name === "AbortError" ? `timed out after ${timeout}ms` : e?.message || e
    throw new TuringRemoteError(`remote token request failed: ${sanitize(why)}`, "network_error")
  }
  let text
  try {
    text = await readBounded(res)
  } catch (e) {
    if (e instanceof TuringRemoteError) throw e
    throw new TuringRemoteError(`remote token response unreadable: ${sanitize(e?.message || e)}`, "read_failed")
  }
  if (!res.ok) {
    throw new TuringRemoteError(`remote token server HTTP ${res.status}: ${sanitize(text)}`, "http_error", { status: res.status })
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new TuringRemoteError("remote token server returned invalid JSON", "invalid_json")
  }
  if (parsed?.ok === false) {
    throw new TuringRemoteError(`remote token server refused: ${sanitize(parsed?.error ?? parsed?.message ?? "")}`, "refused")
  }
  const token = validRemoteToken(parsed?.token ?? parsed?.value)
  if (!token) throw new TuringRemoteError("remote token server returned an invalid token shape", "invalid_token")
  return token
}

// fetchImplCall is a separate binding so tests can inject a fake fetch without
// mutating globalThis.fetch.
let fetchImplCall = (...args) => globalThis.fetch(...args)

// __setRemoteFetch replaces the fetch implementation (tests only); pass no
// argument to restore the global fetch.
export function __setRemoteFetch(impl) {
  fetchImplCall = typeof impl === "function" ? impl : (...args) => globalThis.fetch(...args)
}

// getRemoteToken returns { token, expiresAt } or throws TuringRemoteError.
// { env, fetchImpl, now, account } are injectable for tests.
export async function getRemoteToken({
  env = process.env,
  fetchImpl,
  now = Date.now,
  account = "",
} = {}) {
  const url = remoteTuringUrl(env)
  if (!url) throw new TuringRemoteError("remote token URL is not configured", "not_configured")
  const key = remoteTuringKey(env)
  const timeout = clientTimeoutMs(env)
  const impl = typeof fetchImpl === "function" ? fetchImpl : fetchImplCall
  const keyOf = perAccountEnabled(env) ? accountKeyOf(account) : ""
  const st = stateFor(keyOf)
  const t = now()

  if (st.cached) {
    const age = t - st.cached.at
    if (age >= REMOTE_TOKEN_HARD_MS || t >= st.cached.expiresAt) st.cached = null
    else if (age < REMOTE_TOKEN_TTL_MS) return { token: st.cached.token, expiresAt: st.cached.expiresAt }
  }
  if (t < st.backoffUntil) {
    // A token still inside its five-minute hard cap remains usable while a
    // renewal is backed off; otherwise surface the failure to the caller.
    if (st.cached) return { token: st.cached.token, expiresAt: st.cached.expiresAt }
    throw new TuringRemoteError("remote token signing is backed off", "backoff", { retryInMs: st.backoffUntil - t })
  }
  if (!st.inflight) {
    const work = (async () => {
      try {
        const token = await remoteMint(url, key, timeout, keyOf, impl)
        const stamped = now()
        const expiresAt = Math.min(stamped + REMOTE_TOKEN_HARD_MS, stamped + REMOTE_TOKEN_TTL_MS)
        st.cached = { token, at: stamped, expiresAt }
        st.failures = 0
        st.backoffUntil = 0
        return { token, expiresAt }
      } catch (e) {
        if (e instanceof TuringRemoteError) throw fail(st, e.message, e.code, { now: now(), status: e.status })
        throw fail(st, e?.message || e, "mint_failed", { now: now() })
      } finally {
        st.inflight = null
      }
    })()
    st.inflight = work
  }
  return st.inflight
}
