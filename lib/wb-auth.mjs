// Sign-in transactions, refresh/renewal anti-revocation hardening, signing,
// device-token gating and enterprise identity headers. Relay helpers used by
// finishLogin/call are injected via bindAuthDeps to keep lib imports acyclic.
import { createHash, randomBytes } from "node:crypto"
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeSync, fsyncSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { attachDeviceToken, deviceToken, deviceTokenForAccount, deviceTokenOff, markTokenBad, perAccountEnabled } from "./device-token.mjs"
import { deviceTokenDisabled, requireDeviceToken, shouldSendDeviceToken, turingFailOpen, turingGuardEnabled, withTuringErrorResponse } from "./turing-guard.mjs"
import { BASELINE_CLI_VERSION, BASELINE_VERSION, applyCnIdentityHeaders, compareVersions, discoverClientVersion } from "./client-version.mjs"
import { readBody } from "./wb-http.mjs"
import { api } from "./wb-catalog.mjs"
import { turingFailClosed } from "./wb-options.mjs"

let authDeps = { poll: null, success: null, statusText: null, str: null }
export function bindAuthDeps(deps) { authDeps = { ...authDeps, ...deps } }
// SIGN_IN is how a browser sign-in waits for WorkBuddy to confirm it:
// asking every poll ms for at most total ms, each ask given ask ms to be
// answered, and given up after unanswered asks in a row get no answer.
export const SIGN_IN = { poll: 1000, total: 5 * 60 * 1000, ask: 15000, unanswered: 3 }
export const EARLY_MS = 60 * 1000 // a token this close to its end is refreshed before a request
export const LEAD_MS = 5 * 60 * 1000 // and this close, magpie renews it ahead of time (auth.refresh)
export const AHEAD_MS = 10 * 86400 * 1000 // a sign-in this near its end is renewed before a request: its access token lives 28 days, its refresh token 30
export const LONG_MS = 2 * AHEAD_MS // a token minted to live this long takes AHEAD_MS; a shorter one keeps EARLY_MS, so a renewal never renews again at once
export const AGED_MS = 86400 * 1000 // and a long-lived sign-in whose access token is this old is renewed before a request too, as WorkBuddy's own app renews its sign-in each time it starts: each refresh gives a new refresh token with a new window, so a sign-in in use never comes near its end (plugins#1598)
// one sign-in of a build is renewed for its age each this long: magpie reads
// every account's models and usage at its start, so all those a day old were
// renewed in one second, and several whose tokens bore the same iat were
// revoked within a day. They lose nothing: their tokens have weeks left.
export const AGED_GAP_MS = 5 * 60 * 1000
export const AHEAD_RETRY_MS = 60 * 1000 // a failed ahead renewal waits this, doubled for each failure in a row
export const AHEAD_RETRY_MOST = 30 * 60 * 1000
export const UNSURE_MOST = 6 // a refresh refused without WorkBuddy saying the sign-in is gone is given up after this many of the same words, or twice as many in a row
export const retryWait = (n) => Math.min(AHEAD_RETRY_MS * 2 ** (n - 1), AHEAD_RETRY_MOST)
export const KEEP_RENEWED_MS = 60 * 1000 // how long a refresh's result answers for the old refresh token
// the waits, one after another, for a save another process of magpie's may
// be making when WorkBuddy turned a refresh token away as spent: the two
// spent it at once, and the one WorkBuddy answered saves what it got a
// moment after (plugins#1909)
export const SETTLE_MS = [250, 500, 750]
export const AUTH_TX_DIR = join(homedir(), ".config", "magpie", "workbuddy-auth")
export const AUTH_LOCK_MS = 30 * 1000
export const AUTH_SIDECAR_MS = 10 * 60 * 1000
export const LOGIN_PENDING_MS = SIGN_IN.total + 60 * 1000

export const hex = () => randomBytes(16).toString("hex")
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// Authentication transactions keep secrets out of filenames and logs: every
// durable key is a sha256 digest bound to the site and a full token value.
export function authDigest(...parts) {
  return createHash("sha256").update(parts.map((part) => String(part ?? "")).join("\n")).digest("hex").slice(0, 32)
}

export function authDir(dir = AUTH_TX_DIR) {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }) } catch {}
  return dir
}

export function authRead(file) {
  try { return JSON.parse(readFileSync(file, "utf8")) } catch { return undefined }
}

export function authWrite(file, value) {
  const dir = authDir(dirname(file))
  const temporary = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`)
  const fd = openSync(temporary, "wx", 0o600)
  try {
    writeSync(fd, JSON.stringify(value))
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
  try { renameSync(temporary, file) } catch (e) { try { unlinkSync(temporary) } catch {}; throw e }
}

export function authRemove(file) {
  try { unlinkSync(file) } catch (e) { if (e?.code !== "ENOENT") return false }
  return true
}

export function authAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  try { process.kill(pid, 0); return true } catch (e) { return e?.code === "EPERM" }
}

// The lock file is created exclusively and carries its owner's pid. A live
// owner is never displaced. A stale lock is moved aside with one rename, then
// reread: competing reclaimers cannot both win, and a lock replaced during
// the move is restored, so release can never delete a successor's lock.
export function authLockPath(name, dir = AUTH_TX_DIR) { return join(authDir(dir), `${name}.lock`) }

export function claimStaleLock(file, dir = AUTH_TX_DIR) {
  const parked = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.stale`
  try { renameSync(file, parked) } catch (e) {
    if (e?.code === "ENOENT") return false
    throw e
  }
  const held = authRead(parked, dir)
  const alive = authAlive(held?.pid)
  const age = Date.now() - (Number(held?.at) || statSync(parked).mtimeMs)
  if (alive === false || (alive === undefined && age > AUTH_LOCK_MS * 2)) {
    authRemove(parked)
    return true
  }
  try { renameSync(parked, file) } catch (e) {
    authRemove(parked)
    if (e?.code !== "EEXIST") throw e
  }
  return false
}

export async function withAuthLock(name, run, timeout = AUTH_LOCK_MS, dir = AUTH_TX_DIR) {
  const file = authLockPath(name, dir)
  const owner = randomBytes(8).toString("hex")
  const until = Date.now() + timeout
  let fd
  for (;;) {
    try {
      fd = openSync(file, "wx", 0o600)
      writeSync(fd, JSON.stringify({ pid: process.pid, owner, at: Date.now() }))
      fsyncSync(fd)
      break
    } catch (e) {
      try { if (fd !== undefined) closeSync(fd) } catch {}
      if (e?.code !== "EEXIST") throw e
      let stale = false
      try {
        stale = claimStaleLock(file, dir)
      } catch (err) {
        if (err?.code !== "ENOENT") throw err
        stale = true
      }
      if (stale) { fd = undefined; continue }
      if (Date.now() >= until) {
        throw Object.assign(new Error("timed out waiting for the authentication lock"), { authLock: true })
      }
      await sleep(50)
    }
  }
  closeSync(fd)
  if (authRead(file, dir)?.owner !== owner) {
    throw Object.assign(new Error("the authentication lock changed while acquiring it"), { authLock: true })
  }
  try {
    return await run()
  } finally {
    if (authRead(file, dir)?.owner === owner) authRemove(file)
  }
}

// Sidecars are a durable result handoff for a refresh a process started but
// could not immediately save. Journal entries retain the parent → child link
// until the host store confirms the replacement.
export function authSidecar(key) { return join(authDir(), `renew-${key}.json`) }
export function authJournal(key) { return join(authDir(), `journal-${key}.json`) }

export function authReadSidecar(key, spent, now = Date.now()) {
  const got = authRead(authSidecar(key))
  if (!got || got.spent !== spent || !got.next?.access) return undefined
  if (!(now - Number(got.at) < AUTH_SIDECAR_MS)) {
    authRemove(authSidecar(key))
    return undefined
  }
  return got
}

export function authWriteSidecar(key, spent, next) {
  authWrite(authSidecar(key), { spent, next, at: Date.now() })
}

export function authWriteJournal(key, site, spent, next) {
  authWrite(authJournal(key), { site: site.id, spent, next, createdAt: Date.now() })
}

export function clearJournals(keys) {
  for (const key of keys ?? []) authRemove(authJournal(key))
}

export function authGc(now = Date.now(), dir = AUTH_TX_DIR) {
  let names = []
  try { names = readdirSync(dir) } catch { return }
  const expired = []
  for (const name of names) {
    if (!/^(renew|login)-[0-9a-f]+\.json$/.test(name)) continue
    const file = join(dir, name)
    const got = authRead(file)
    const login = name.startsWith("login-")
    // A pending sign-in records startedAt/expiresAt; a renewal sidecar records
    // at. Pending browser sign-ins live as long as the login they belong to;
    // renewal sidecars only bridge the short hand-off between two processes.
    const at = Number(got?.at ?? got?.createdAt ?? got?.startedAt)
    const expiresAt = login ? Number(got?.expiresAt) : NaN
    const deadline = Number.isFinite(expiresAt) && expiresAt > 0
      ? expiresAt
      : (Number.isFinite(at) ? at + (login ? LOGIN_PENDING_MS : AUTH_SIDECAR_MS) : NaN)
    if (got && Number.isFinite(deadline) && now >= deadline) expired.push(file)
  }
  for (const file of expired) authRemove(file)
  try {
    const remaining = readdirSync(dir).filter((n) => /^(renew|login)-[0-9a-f]+\.json$/.test(n))
    for (const name of remaining.slice(32)) authRemove(join(dir, name))
  } catch {}
}

export function authWarnMode(dir = AUTH_TX_DIR) {
  // Windows has no POSIX owner/group/other mode bits. Node/Bun synthesize
  // stat().mode from file attributes (ordinary files read as 0666), so those
  // bits cannot tell whether an NTFS ACL exposes the file. Windows relies on
  // the auth directory's ACL; only POSIX mode bits can prove exposure here.
  if (process.platform === "win32") return
  try {
    const name = readdirSync(dir).find((n) => /^(renew|login)-[0-9a-f]+\.json$/.test(n))
    if (!name) return
    const mode = statSync(join(dir, name)).mode
    if ((mode & 0o077) !== 0) console.error(`workbuddy: ${dir} is not owner-only on this filesystem; restrict it with OS ACLs`)
  } catch {}
}

// Restore a rotation whose network spend succeeded but whose save failed. The
// journal is kept until the host store confirms the replacement: get/set
// failures leave it for a later factory or getAuth call.
export async function authRecoverJournal(site, client) {
  if (typeof client?.auth?.get !== "function" || typeof client?.auth?.set !== "function") return
  let recovering
  try { recovering = client.auth.recovering } catch {}
  if (recovering?.has?.(site.id)) return
  recovering ??= new Set()
  try { client.auth.recovering = recovering } catch {}
  if (recovering.has(site.id)) return
  recovering.add(site.id)
  let names = []
  try { names = readdirSync(authDir()) } catch { return }
  for (const name of names) {
    if (!/^journal-[0-9a-f]+\.json$/.test(name)) continue
    const file = join(AUTH_TX_DIR, name)
    const entry = authRead(file)
    if (!entry?.next?.access || entry.site !== site.id || !entry.spent) continue
    try {
      const stored = await client.auth.get({ path: { id: site.id } })
      if (stored?.refresh !== entry.spent && stored?.access !== entry.next.access) {
        authRemove(file)
        continue
      }
      const mergedNext = { ...stored, ...entry.next }
      for (const k of TOKEN_FIELDS) if (!(k in entry.next)) delete mergedNext[k]
      if (entry.next.refresh === entry.spent) mergedNext.refresh = entry.next.refresh
      await client.auth.set({ path: { id: site.id }, body: mergedNext })
      authRemove(file)
    } catch {}
  }
  recovering.delete(site.id)
}
export class WBError extends Error {
  constructor(message, code, status, said) {
    super(message)
    this.code = code
    this.status = status
    this.said = said // as magpie's built-in (wbCall) worded it
  }
}

// call makes a request of WorkBuddy's plugin API, which answers
// {code, msg, data}; a code but 0 is an error.
export async function call(site, method, path, headers = {}, body, signal = AbortSignal.timeout(30000), outFetch) {
  const res = await (outFetch ?? globalThis.fetch)(site.endpoint + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "WorkBuddy/" + versionedSite(site).app,
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  })
  const text = await readBody(res)
  let env = {}
  try {
    env = JSON.parse(text)
  } catch {}
  const code = Number.parseInt(env.code, 10) || 0
  if (!res.ok) {
    const why = env.msg || env.message || env.error?.message || text.slice(0, 200) || res.statusText
    const said = code ? env.msg || `error ${code}` : env.msg || authDeps.statusText(res.status)
    throw new WBError(`${site.name}: ${why} (HTTP ${res.status}${env.code ? ", code " + env.code : ""})`, env.code, res.status, said)
  }
  if (env.code) throw new WBError(`${site.name}: ${env.msg || "error"} (${env.code})`, env.code, res.status, env.msg || `error ${code}`)
  return env.data
}

export function domainOf(site, a) {
  return a.domain || new URL(api(site)).host
}

// CLOUD_HOSTED are the hosts of WorkBuddy's cloud-hosted enterprises, as
// WorkBuddy's own product.json lists them (cloudHostedDomain, read from
// WorkBuddy 5.5.6 and WorkBuddy AI): <enterprise>.sso.copilot.tencent.com,
// <enterprise>.copilot.qq.com, <enterprise>.sso.codebuddy.cn. Such an
// account's sign-in names that host as its domain, and WorkBuddy's client
// serves it there: the cloud-hosted product has no endpoint of its own, and
// the client sets the enterprise's endpoint in its place
// (applyEnterpriseEndpoint). Tencent's own iOA host
// (tencent.sso.copilot.tencent.com) matches the pattern but is served at
// copilot.tencent.com (product.ioa.json), as the client checks iOA first.
export const CLOUD_HOSTED = [/^[a-z0-9-]+\.sso\.copilot\.tencent\.com$/, /^[a-z0-9-]+\.copilot\.qq\.com$/, /^[a-z0-9-]+\.sso\.codebuddy\.cn$/]
export const IOA = new Set(["tencent.sso.copilot.tencent.com", "tencent.sso.codebuddy.cn"])
export const NOT_ENTERPRISE =
  "Not a cloud-hosted enterprise's address: it ends in .sso.copilot.tencent.com, .copilot.qq.com or .sso.codebuddy.cn · 不是云托管企业的域名"

// enterpriseHost is the cloud-hosted enterprise's host in what a person typed
// or pasted as its address (acme.sso.copilot.tencent.com, or a link to a page
// there), "" for any other: a self-hosted enterprise's host isn't known to
// the plugin and isn't routed, and iOA's is served at copilot.tencent.com.
export function enterpriseHost(v) {
  const typed = trimStr(v)
  let host
  try {
    host = new URL(/^https?:\/\//i.test(typed) ? typed : "https://" + typed).hostname.toLowerCase()
  } catch {
    return ""
  }
  return !IOA.has(host) && CLOUD_HOSTED.some((r) => r.test(host)) ? host : ""
}

// endpointOf is where a's requests go: its enterprise's own host for a
// cloud-hosted enterprise's account, else the site's endpoint. Before
// 0.2.32 every account was sent to the site's endpoint, which a
// cloud-hosted enterprise's token isn't valid at.
export function endpointOf(site, a) {
  const d = typeof a?.domain === "string" ? a.domain.trim().toLowerCase() : ""
  if (!d || IOA.has(d) || a?.source === "key") return site.endpoint
  return CLOUD_HOSTED.some((r) => r.test(d)) ? "https://" + d : site.endpoint
}

// at is site with a's endpoint (endpointOf): the same site when that is
// the site's own.
export const atHosts = new Map()
export function at(site, a) {
  const end = endpointOf(site, a)
  if (end === site.endpoint) return site
  const key = site.id + "\n" + end
  let s = atHosts.get(key)
  if (!s) atHosts.set(key, (s = { ...site, endpoint: end }))
  return s
}

// moved is url sent to a's endpoint instead of the site's, when they differ.
export function moved(site, a, url) {
  const end = endpointOf(site, a)
  if (end === site.endpoint || !url.startsWith(site.endpoint + "/")) return url
  return end + url.slice(site.endpoint.length)
}

// merge takes a token WorkBuddy gave (sign-in or refresh) into the
// stored sign-in, times given as at-ms or in-seconds.
export function merge(a, got) {
  const now = Date.now()
  const out = { ...a, access: got.accessToken }
  if (got.refreshToken) out.refresh = got.refreshToken
  if (got.domain) out.domain = got.domain
  if (got.tokenType) out.tokenType = got.tokenType
  if (got.expiresAt > 0) out.expires = got.expiresAt
  else if (got.expiresIn > 0) out.expires = now + got.expiresIn * 1000
  if (got.refreshExpiresAt > 0) out.refreshExpiresAt = got.refreshExpiresAt
  else if (got.refreshExpiresIn > 0) out.refreshExpiresAt = now + got.refreshExpiresIn * 1000
  else if (got.refreshToken) {
    // a new refresh token whose end the answer doesn't say ends when its
    // own claims say, else is unknown: never the old token's end, which
    // would have it taken for ended while WorkBuddy still takes it
    const exp = claimsOf(got.refreshToken)?.exp
    if (exp > 0) out.refreshExpiresAt = exp * 1000
    else delete out.refreshExpiresAt
  }
  return out
}

export function stale(a) {
  return !!a.expires && Date.now() >= a.expires - EARLY_MS
}

// lifeOf is how long a's access token was minted to live, from its own
// claims (WorkBuddy's tokens are RS256 JWTs with iat and exp): 0 when it
// isn't one, or names no pair.
export function lifeOf(a) {
  const c = claimsOf(a?.access)
  const iat = Number(c?.iat)
  const exp = Number(c?.exp)
  return iat > 0 && exp > iat ? (exp - iat) * 1000 : 0
}

// ageOf is how long ago a's access token was issued (its iat): 0 when
// it names none.
export function ageOf(a) {
  const iat = Number(claimsOf(a?.access)?.iat)
  return iat > 0 ? Math.max(0, Date.now() - iat * 1000) : 0
}

// claimsOf is a JWT's claims, null when it isn't one.
export function claimsOf(token) {
  const seg = String(token ?? "").split(".")[1]
  if (!seg) return null
  try {
    const c = JSON.parse(Buffer.from(seg, "base64url").toString("utf8"))
    return c && typeof c === "object" ? c : null
  } catch {
    return null
  }
}

// ahead is whether a is renewed before a request while its access token
// still has AHEAD_MS left, or once it is AGED_MS old. magpie renews only within refreshLead of the
// end, and its host clamps that to a day (host.js leadOf), by when the
// 30-day refresh token can already have ended. Desktop's sign-in is never
// renewed ahead: its refresh token is the app's too, and spending it early
// signs the app out (README: the app's file is read again instead).
export function ahead(a) {
  if (!refreshable(a) || a.source === "desktop") return false
  const left = (a.expires ?? 0) - Date.now()
  return left > 0 && lifeOf(a) >= LONG_MS && (left <= AHEAD_MS || ageOf(a) >= AGED_MS)
}

// ---- renewal refusal state --------------------------------------------------
//
// Ported from upstream 0.2.90 / Pro 0.3.13 & 0.3.23: a 401 right after a
// renewal does not by itself say the sign-in is gone. WorkBuddy has just
// taken its refresh token, so one refused access token is kept, counted per
// site and account, and only after UNSURE_MOST in a row requires a sign-in.
// An answer with the token ends the count (accepted). This process's own:
// a restart starts afresh.
export const trimStr = (v) => (typeof v === "string" ? v.trim() : "")

// invalidKey is a stable, token-free digest of the account a sign-in belongs
// to: domain, uid (or accountId) and enterpriseId, never an access or refresh
// token, so a count kept before a renewal still applies to the renewed one.
export const invalidKey = (a) => {
  if (!a || typeof a !== "object") return ""
  const parts = [trimStr(a.domain), trimStr(a.uid) || trimStr(a.accountId), trimStr(a.enterpriseId)]
  return parts.some(Boolean) ? authDigest(parts.join("|")) : ""
}
export const nearKey = (site, a) => {
  const key = invalidKey(a)
  return key && site.id + "\n" + key
}
export const noted = (map, key, value) => {
  map.delete(key)
  map.set(key, value)
  capMap(map)
}

// aged is whether a, which is to be renewed ahead, is so for its age alone:
// its end isn't near, and any later use will do.
export const aged = (a) => (a.expires ?? 0) - Date.now() > AHEAD_MS
export const agedTurns = new Map()
export function agedTurn(site, key) {
  const t = agedTurns.get(site.id)
  if (t && t.until > Date.now()) return t.key === key
  agedTurns.set(site.id, { key, until: Date.now() + AGED_GAP_MS })
  return true
}

// renewing is each refresh under way, by site and the refresh token it
// spends; renewed is what each gave, kept a minute so one that read the
// old refresh token after it was spent (magpie's auth.refresh, a request)
// takes that rather than spending it again.
export const renewing = new Map()
export const renewed = new Map()

// refusedRefresh is each refresh token WorkBuddy turned away
// (refreshRefused), by site and the token, with the error it gave and,
// once a request's 401 led to it (reissued), the access token refused
// with it. A revoked sign-in stays revoked: spent again, the refresh token
// is refused again, and every request magpie still routes to the account
// sent its chat (megabytes) and spent the dead token once more, 2 to 4
// seconds a try before the next account (plugins#2156: one account tried
// at 21:13, 21:58 and 22:10 after its 12153 at 19:36, and four requests at
// once each spending another's). Such a token is not spent again, and a
// request with that access token is answered as signed out unsent. A new
// sign-in has other tokens, and isn't held by this.
export const refusedRefresh = new Map()
export const refusedKey = (site, refresh) => site.id + "\n" + refresh
export const refusedSaid = (e) => String(e?.said ?? e?.message ?? e).slice(0, 300)
export const refusedWhy = (e) => `it refused the refresh token too (${refusedSaid(e)})`
export const givenUpSaid = (e) => `not tried again until it is signed in again or magpie restarts: WorkBuddy refused it ${e.givenUp} times in a row without saying the sign-in is gone`

// signInGone is WorkBuddy's word that the sign-in can't be renewed:
// invalid_grant, or "revoked" with code 12153 or on a 401. The code alone
// isn't: 12153 is any failed refresh, including a passing fault's answer.
export function signInGone(e) {
  if (!(e instanceof WBError)) return false
  if (e.signIn === "expired") return true
  const said = `${e.said ?? ""} ${e.message ?? ""}`
  return /invalid_grant/i.test(said) || ((Number(e.code) === 12153 || e.status === 401) && /revoked/i.test(said))
}
// signInUnsure is a refresh refused without saying whether the sign-in is
// gone (12153 / 10000 in other words, or a codeless 401). A 5xx, 408, 425
// or 429 is no refusal and says nothing of the sign-in.
export const signInUnsure = (e) =>
  e instanceof WBError && !signInGone(e) && ([12153, 10000].includes(Number(e.code)) || (e.status < 500 && ![408, 425, 429].includes(e.status)))

// refreshRefused says e is WorkBuddy turning the refresh token itself away
export const refreshRefused = (e) => e instanceof WBError && (signInGone(e) || !!e.givenUp)

// unsure is each refresh token refused without WorkBuddy's word that the
// sign-in is gone, by site and token: consecutive count, words count, and
// until when it isn't asked again. Nothing is marked and no access token is
// dropped: 12153 is any failed refresh, so one that was only passing signed
// the account out until the user signed in again (0.2.89 / Pro 0.3.13).
export const unsure = new Map()
export const unsureWords = (e) => String(e?.said ?? e?.message ?? e).toLowerCase().replace(/[0-9a-f-]*\d[0-9a-f-]*/g, "#")
export function unsureRefused(key, e) {
  if (!key) return
  const was = unsure.get(key)
  const words = unsureWords(e)
  const n = (was?.n ?? 0) + 1
  const same = was?.words === words ? was.same + 1 : 1
  unsure.delete(key)
  if (same >= UNSURE_MOST || n >= 2 * UNSURE_MOST) {
    e.givenUp = n
    refusedRefresh.set(key, { e, at: was?.at ?? Date.now() })
    capMap(refusedRefresh)
    return
  }
  unsure.set(key, { n, same, words, e, at: was?.at ?? Date.now(), until: Date.now() + retryWait(n) })
  capMap(unsure)
}
export function unsureWaiting(key) {
  const h = unsure.get(key)
  return h && h.until > Date.now() ? h : undefined
}

export const saidAgain = (e, of) =>
  Object.assign(new WBError(e.message, e.code, e.status, e.said), { givenUp: e.givenUp }, of)

export function refusedOnce(site, a, e) {
  if (!a?.refresh) return
  const k = refusedKey(site, a.refresh)
  const was = refusedRefresh.get(k)
  const held = { ...was, e, at: was?.at || e?.heldAt || Date.now() }
  if (signInGone(e)) {
    // WorkBuddy's word that the sign-in can't come back: the next request is
    // answered as signed out unsent, without spending the dead token again.
    if (a.access) held.access = a.access
    held.why = refusedWhy(e)
  }
  refusedRefresh.set(k, held)
  capMap(refusedRefresh)
}
// refusedSignIn is why a, a stored sign-in, is known refused: its refresh
// token turned away with WorkBuddy's word that it is gone; undefined when not.
export function refusedSignIn(site, a) {
  if (!a?.refresh || !a.access || a.source === "desktop" || a.source === "key") return undefined
  const r = refusedRefresh.get(refusedKey(site, a.refresh))
  return r?.access === a.access ? r.why : undefined
}

// whose names a sign-in in magpie's log by its token-free account digest and
// the age of its access token, never an account id or token.
export function whose(a) {
  const age = ageOf(a)
  const named = invalidKey(a).slice(0, 8)
  return `${named ? `sign-in ${named}, ` : ""}its access token ${age ? `issued ${(age / 3600_000).toFixed(1)} h ago` : "names no time of issue"}`
}
export function renewalSaid(site, said, what, a, level = "info") {
  try {
    const r = said?.client?.app?.log?.({ body: { service: site.id, level, message: `${what} (${said.why}; ${whose(a)})` } })
    r?.catch?.(() => {})
  } catch {}
}
// bareSaid puts a diagnostic bare 401 in magpie's log: no refresh token was
// spent, so a later sign-out can be told from one that began with a refused
// access token.
export const bareSaid = (site, client, a, asked) =>
  renewalSaid(site, { client, why: `${asked} was answered 401 without invalid_token` }, `${site.name}'s sign-in is kept and no refresh token was spent`, a, "warn")

// accepted notes that WorkBuddy took a's access token: it ends a count of
// post-renewal refusals (refusedAnew), and says what the sign-in is to magpie.
export function accepted(site, a, what) {
  const key = nearKey(site, a)
  const h = key && refusedAnew.get(key)
  if (h) {
    h.of.delete(what)
    if (!h.of.size) refusedAnew.delete(key)
    else if (h.ended && h.access === a.access) return "kept"
  }
  return refusedSignIn(site, a) ? "kept" : "renewed"
}

// refusedAnew is each account whose access token WorkBuddy refused right
// after giving it out (renewedRefused), by site and account (nearKey): how
// many times in a row (n), the token refused (access), what was refused it
// (of), and until when the sign-in isn't renewed for a refusal again.
export const refusedAnew = new Map()
export const anewSaid = (h) => ({
  why: `it refused the token renewed for it too${h.ended ? `, ${h.n} times in a row` : "; tried again after a wait"}`,
  kind: h.ended ? "renewed refused" : "unknown",
})
// anewHeld is a's hold in refusedAnew while it isn't to be renewed for a
// refusal. One that ended is of the token it ended with: a sign-in made
// since has another and starts afresh.
export function anewHeld(site, a) {
  const key = nearKey(site, a)
  const h = key && refusedAnew.get(key)
  if (!h) return undefined
  if (h.ended && h.access !== a.access) {
    refusedAnew.delete(key)
    return undefined
  }
  return h.until > Date.now() ? h : undefined
}
// renewedRefused notes that WorkBuddy refused a, the sign-in reissued gave,
// with a 401 too, and says what that makes of the account. tokenRefused is
// whether the 401 is about the access token (invalid_token); one that isn't
// says nothing of the sign-in and doesn't count. Those that come within the
// wait are told what is known, and are not counted again.
export function renewedRefused(site, client, a, asked, tokenRefused) {
  if (a.source === "desktop" || !tokenRefused) return { why: "it refused the token renewed for it too", kind: "unknown" }
  const key = nearKey(site, a)
  let h = anewHeld(site, a)
  if (!h) {
    const was = key ? refusedAnew.get(key) : undefined
    const n = (was?.n ?? 0) + 1
    const ended = !key || n >= UNSURE_MOST
    h = { n, ended, access: a.access, of: new Set(was?.of), until: ended ? Infinity : Date.now() + retryWait(n) }
    if (key) noted(refusedAnew, key, h)
    const next = ended ? `it needs a sign-in, refused so ${n} time${n === 1 ? "" : "s"} in a row` : "the account is kept, and renewed again after a wait"
    renewalSaid(site, { client, why: `${asked} was refused (401)` }, `${site.name} refused the token it had just renewed the sign-in with; ${next}`, a, "warn")
  }
  h.of.add(asked)
  return anewSaid(h)
}

// failed is each refresh WBError by key: a renewal that waited on the shared
// lock and found a different failure there takes that answer rather than
// spending the one-shot refresh token itself.
export const failed = new Map()

// aheadHeld is each sign-in whose ahead renewal failed, by site and the
// refresh token it spends: as the reference project's keepalive records a
// failed refresh and tries it again later rather than dropping the account,
// a failure here leaves the sign-in as it was and is retried after a wait,
// doubled each failure in a row.
export const aheadHeld = new Map()
export const aheadKey = (site, a) => site.id + "\n" + a.refresh
export function aheadFailed(key) {
  const n = (aheadHeld.get(key)?.n ?? 0) + 1
  aheadHeld.set(key, { n, until: Date.now() + retryWait(n) })
  capMap(aheadHeld)
}
export function aheadWaiting(key) {
  const h = aheadHeld.get(key)
  return !!h && h.until > Date.now()
}

export function refreshable(a) {
  return !!a.refresh && !(a.refreshExpiresAt && Date.now() >= a.refreshExpiresAt)
}

export function refreshDigest(site, refresh) {
  return authDigest(site.id, refresh)
}

export function capMap(map, max = 256) {
  while (map.size > max) map.delete(map.keys().next().value)
}

export function loginPendingFile(sessionId) {
  return join(authDir(), `login-${authDigest(sessionId)}.json`)
}

export function writeLoginPending(site, sessionId, state, url, domain = "") {
  const now = Date.now()
  authWrite(loginPendingFile(sessionId), {
    site: site.id, loginSessionId: sessionId, state: state.state,
    authUrl: url, startedAt: now, expiresAt: now + LOGIN_PENDING_MS,
    platform: site.platform, status: "pending",
    ...(domain ? { domain } : {}),
  })
}

export function readLoginPending(site, sessionId) {
  const got = authRead(loginPendingFile(sessionId))
  if (!got || got.site !== site.id || got.loginSessionId !== sessionId || !got.state || !got.authUrl) return undefined
  if (!Number(got.expiresAt) || got.expiresAt <= Date.now()) {
    authRemove(loginPendingFile(sessionId))
    return undefined
  }
  return got
}

export async function finishLogin(outFetch, site, pending, signal) {
  const sessionId = pending.loginSessionId
  const file = loginPendingFile(sessionId)
  const s = pending.domain ? at(site, { domain: pending.domain }) : site
  let authPath = "/v2/plugin/auth/token"
  let whoHeaders = {}
  try {
    const deadline = Math.min(Number(pending.expiresAt), Date.now() + SIGN_IN.total)
    const q = encodeURIComponent(pending.state)
    const devHeaders = await authDeviceHeaders(s, {}, authPath)
    let carried = Object.keys(devHeaders).length > 0
    const token = await authDeps.poll(outFetch, s, `/v2/plugin/auth/token?state=${q}`, devHeaders, [11217], deadline, signal, new URL(pending.authUrl).host)
    if (!token.accessToken) return { type: "failed", error: `${site.name} sent back no token` }
    let a = merge({}, token)
    // a token is valid where it was signed in for: the enterprise's host,
    // whatever domain the answer names, or none
    if (pending.domain && endpointOf(site, a) !== s.endpoint) a.domain = pending.domain
    authPath = "/v2/plugin/login/account"
    whoHeaders = await authDeviceHeaders(s, {}, authPath)
    carried ||= Object.keys(whoHeaders).length > 0
    const who = await authDeps.poll(outFetch, s, `/v2/plugin/login/account?state=${q}`, {
      ...whoHeaders,
      Authorization: "Bearer " + a.access,
      "X-Domain": domainOf(site, a),
      "X-No-User-Id": "true",
      "X-No-Enterprise-Id": "true",
    }, [12151], deadline, signal)
    a.uid = who.uid ?? ""
    const ent = await enterpriseOf(site, a, who, outFetch)
    a.enterpriseId = ent.id
    const result = authDeps.success(site, a, accountName(who, ent))
    if (result.type === "success") authRemove(file)
    return result
  } catch (e) {
    if (e?.status === 401 && (carried || Object.keys(whoHeaders).length)) markTokenBad(undefined, `auth:${authPath}`)
    if (e?.name === "AbortError") {
      try { authWrite(file, { ...pending, status: "cancelled" }) } catch {}
    }
    return { type: "failed", error: e.message }
  }
}

// renew spends a's refresh token, once: those who come while it runs, or
// within KEEP_RENEWED_MS of it, get what it gave. save keeps the result.
// Given magpie's client, a renewal in a request is made under the
// account's renewal lock (inLock): another host of magpie's renews the
// same sign-in under it, and WorkBuddy, which spends a refresh token once,
// revoked the whole sign-in when both spent it (12153 "refresh token
// revoked": plugins#332, plugins#2156, yetone/magpie#8763). Under the lock
// the sign-in as stored is read again, and one another host renewed and
// saved meanwhile is taken rather than spent again. magpie's auth.refresh
// (refreshed) holds the lock already and passes no client.
export function renew(site, a, save, client, outFetch) {
  const key = site.id + "\n" + a.refresh
  const refused = refusedRefresh.get(key)
  if (refused) {
    return Promise.reject(saidAgain(refused.e, { known: true, heldAt: refused.at, signIn: signInGone(refused.e) ? "expired" : undefined }))
  }
  const done = renewed.get(key)
  if (done && Date.now() - done.at < KEEP_RENEWED_MS) return Promise.resolve(merged(a, done.next))
  const r = renewing.get(key)
  if (r) return r.then((next) => merged(a, next))
  // refused a moment ago in words that don't say the sign-in is gone:
  // asked again after unsure's wait, not immediately
  const waits = unsureWaiting(key)
  if (waits) return Promise.reject(saidAgain(waits.e, { held: true }))
  if (!client) return spend(site, a, save, key, outFetch).then((next) => merged(a, next))
  const failures = failed.get(key)?.n ?? 0
  // the spend is shared (renewing) only once the lock is held: magpie's
  // own renewal, holding it, then never waits on one waiting for it
  return inLock(client, site, a, async (stored) => {
    // stored holds a token this host spent itself when its save failed
    // (unsavedSignIns): a is newer then, and stored isn't taken
    const spentHere = (r) => unsavedSignIns.has(refreshDigest(site, r)) || renewed.has(site.id + "\n" + r)
    if (stored?.type === "oauth" && stored.access && stored.refresh && stored.refresh !== a.refresh && !spentHere(stored.refresh)) return merged(a, stored)
    const done = renewed.get(key)
    if (done && Date.now() - done.at < KEEP_RENEWED_MS) return merged(a, done.next)
    // refused while this one waited for the lock: that is its answer too.
    // Several requests at once must not each spend the refused token again.
    const now = failed.get(key)
    if (now && now.n !== failures) throw saidAgain(now.e, { shared: true })
    return merged(a, await spend(site, a, save, key, outFetch))
  })
}

// spend is renew's refresh of a, one at a time per refresh token.
export function spend(site, a, save, key, outFetch) {
  let r = renewing.get(key)
  if (!r) {
    const durableKey = a.refresh.length >= 16 ? refreshDigest(site, a.refresh) : ""
    const run = async () => {
      const devHeaders = await authDeviceHeaders(at(site, a), a, "/v2/plugin/auth/token/refresh")
      const got = await call(at(site, a), "POST", "/v2/plugin/auth/token/refresh", {
        "X-Refresh-Token": a.refresh,
        "X-Auth-Refresh-Source": "plugin",
        "X-Domain": domainOf(site, a),
        ...enterpriseHeaders(a),
        ...devHeaders,
      }, {}, undefined, outFetch).catch((e) => {
        if (e?.status === 401 && Object.keys(devHeaders).length) markTokenBad(undefined, "auth:/v2/plugin/auth/token/refresh")
        if (e instanceof WBError) {
          const n = (failed.get(key)?.n ?? 0) + 1
          failed.delete(key)
          failed.set(key, { n, e })
          capMap(failed)
          if (signInUnsure(e)) unsureRefused(key, e)
        }
        if (refreshRefused(e)) refusedOnce(site, a, e)
        throw e
      })
      unsure.delete(key)
      if (!got?.accessToken) throw Object.assign(new Error("WorkBuddy gave no refreshed token"), { bare: true })
      const next = merge(a, got)
      renewed.set(key, { next, at: Date.now() })
      capMap(renewed)
      if (durableKey) {
        try {
          authWriteSidecar(durableKey, a.refresh, next)
          authWriteJournal(durableKey, site, a.refresh, next)
        } catch {}
      }
      // saved only when WorkBuddy gave another token: a refresh that hands
      // back the same one changes nothing worth a save, and a save in a
      // models listing has magpie read every sign-in again (plugins#1670)
      if (renewedTokens(a, next)) {
        const saved = await save?.(next)
        if (saved === true && durableKey) {
          authRemove(authSidecar(durableKey))
          authRemove(authJournal(durableKey))
        }
      }
      return next
    }
    if (!durableKey) {
      r = run().finally(() => renewing.delete(key))
    } else {
      r = withAuthLock(`renew-${durableKey}`, async () => {
        const side = authReadSidecar(durableKey, a.refresh)
        if (side) return merged(a, side.next)
        return run()
      }).finally(() => renewing.delete(key))
    }
    renewing.set(key, r)
  }
  return r
}

// inLock runs fn(stored) holding magpie's renewal lock of the account
// (client.auth.lock), stored being its sign-in as saved now. Without one
// (OpenCode, a magpie before it, whose client answers a method it lacks
// with a stub that never calls fn, or a lock that failed before fn ran)
// fn runs as before, with nothing stored.
export async function inLock(client, site, a, fn) {
  const lock = client?.auth?.lock
  const guarded = async (stored) => fn(stored)
  if (typeof lock !== "function") {
    // The host has no usable mutual exclusion: fall through to the plugin's
    // digest-keyed file lock in spend(), never to an unlocked network spend.
    return guarded(undefined)
  }
  let ran = false
  let out
  try {
    await lock.call(client.auth, { path: { id: site.id } }, async (stored) => {
      ran = true
      out = await fn(stored)
    })
  } catch (e) {
    if (ran) throw e
    // A host lock that never entered the callback cannot be trusted for this
    // spend. Retry under the plugin lock rather than consuming the token.
    return guarded(undefined)
  }
  return ran ? out : guarded(undefined)
}

// renewedTokens is whether next, what a refresh of a gave, holds another
// token than a: its expiry alone, worked out again from the answer, is
// no new sign-in.
export function renewedTokens(a, next) {
  return ["access", "refresh", "domain", "tokenType"].some((k) => (a?.[k] ?? "") !== (next?.[k] ?? ""))
}

// merged is a with the tokens another's refresh gave over it.
export function merged(a, next) {
  const out = { ...a }
  for (const k of TOKEN_FIELDS) if (k in next) out[k] = next[k]
  return out
}
export const TOKEN_FIELDS = ["access", "refresh", "expires", "refreshExpiresAt", "domain", "tokenType"]

// unsavedSignIns is the renewals whose save failed (saveRenewed), by site
// and the refresh token each spent: while the store still holds that
// token, the renewal is gone on with and saved again at the account's next
// use (fresh). Another renewal saved meanwhile stands.
export const unsavedSignIns = new Map()

// saveRenewed saves a renewed sign-in, tried three times: WorkBuddy has
// spent the refresh token it replaces, so one that never reaches the store
// is refused at the next renewal and the account signed out (plugins#1909).
// One that fails is said in magpie's log and kept by spent, the refresh
// token it replaced. true when saved, false when not.
export async function saveRenewed(site, client, next, spent) {
  if (typeof client?.auth?.set !== "function") return undefined
  let why
  for (let i = 0; i < 3; i++) {
    if (i) await sleep(100 * i)
    try {
      await client.auth.set({ path: { id: site.id }, body: next })
      return true
    } catch (e) {
      why = e
    }
  }
  try {
    await client.app?.log?.({ body: { service: site.id, level: "error", message: `saving the renewed ${site.name} sign-in: ${why?.message ?? why}; tried again at its next use` } })
  } catch {}
  if (spent) {
    const key = refreshDigest(site, spent)
    unsavedSignIns.set(key, next)
    if (spent.length >= 16) {
      try { authWriteJournal(key, site, spent, next) } catch {}
    }
    if (unsavedSignIns.size > 32) unsavedSignIns.delete(unsavedSignIns.keys().next().value)
  }
  return false
}

// unsavedFor is the newest renewal not saved made from a, the stored
// sign-in, and the keys it was kept under; undefined when there is none.
export function unsavedFor(site, a) {
  let next
  const keys = []
  for (let r = a?.refresh, i = 0; r && i < 16; i++) {
    const k = refreshDigest(site, r)
    const got = unsavedSignIns.get(k)
    if (!got) break
    keys.push(k)
    next = got
    r = got.refresh
  }
  return next && { next, keys, spent: a?.refresh }
}

export function clearJournal(site, spent) {
  if (!spent) return
  try { authRemove(authJournal(refreshDigest(site, spent))) } catch {}
}

// fresh is the sign-in with an access token that isn't about to end:
// refreshed (and saved) when it is, or when it comes near the end of a
// long-lived sign-in's life (ahead). A refresh that fails, or a refresh
// token that has ended, leaves the access token there is. Its failures
// are worded as the built-in's (wbFresh), "WorkBuddy" on both sites.
export async function fresh(site, client, a, outFetch) {
  // a renewal whose save failed: gone on with, and saved now, the store
  // still holding the token it spent
  const unsaved = client && a?.source !== "desktop" ? unsavedFor(site, a) : undefined
  if (unsaved) {
    a = merged(a, unsaved.next)
    if (await saveRenewed(site, client, a, unsaved.spent)) {
      for (const k of unsaved.keys) unsavedSignIns.delete(k)
      clearJournals(unsaved.keys)
    }
  }
  const early = !stale(a)
  const key = aheadKey(site, a)
  // WorkBuddy said this sign-in is gone: no spent refresh token, no request.
  const known = refusedSignIn(site, a)
  if (known) throw Object.assign(new Error(`WorkBuddy token refresh: ${known}`), { signIn: "expired", known: true, why: known })
  if (early && !ahead(a)) return a
  // nor while a 12153 unsure refusal waits, or once it was given up: the
  // current access token still works
  if (early && (aheadWaiting(key) || unsureWaiting(key) || refusedRefresh.get(key)?.e?.givenUp)) return a
  if (early && aged(a) && !agedTurn(site, key)) return a
  if (!refreshable(a)) {
    if (a.access) return a
    throw new Error("this WorkBuddy account is signed out; sign in again")
  }
  try {
    const next = await renew(site, a, (next) => saveRenewed(site, client, next, a.refresh), client, outFetch)
    // an ahead renewal that gave the same access token back renewed
    // nothing: it is held as a failed one is, so the next use (a listing
    // of models, a request) doesn't ask WorkBuddy again at once
    if (early && next.access === a.access) aheadFailed(key)
    else aheadHeld.delete(key)
    return next
  } catch (e) {
    if (signInGone(e) && a.source !== "desktop") {
      refusedOnce(site, a, e)
      if (e?.known || e?.shared) {
        throw Object.assign(new Error(`WorkBuddy token refresh: ${e?.said ?? e?.message ?? e}`), { signIn: "expired", known: true, why: refusedWhy(e) })
      }
      await keptSaid(site, client, e, early, `WorkBuddy said the sign-in is gone; requests are answered signed out until it is signed in again`)
      throw Object.assign(new Error(`WorkBuddy token refresh: ${e?.said ?? e?.message ?? e}`), { signIn: "expired", known: true, why: refusedWhy(e) })
    }
    // one told what is known (nothing was asked) is no new failure
    const told = e?.held || e?.known || e?.shared
    if (early && !told) aheadFailed(key)
    if (a.access) {
      if (!told) await keptSaid(site, client, e, early)
      return a
    }
    if (e?.bare) throw e
    throw Object.assign(new Error(`WorkBuddy token refresh: ${e?.said ?? e?.message ?? e}`), e?.givenUp ? { signIn: "expired" } : {})
  }
}

// keptSaid puts a renewal that failed, its access token gone on with, in
// magpie's log: unsaid, a sign-in that couldn't be renewed for days (a
// proxy resetting the connection, a revoked refresh token, 12153) was
// first seen when WorkBuddy signed it out (plugins#2156). WorkBuddy's own
// words, its HTTP status and code, or the network's error code; no token.
export async function keptSaid(site, client, e, early, ending) {
  const net = e?.cause?.code ?? e?.code
  const why = `${e?.message ?? e}${!(e instanceof WBError) && typeof net === "string" && !String(e?.message).includes(net) ? ` (${net})` : ""}`
  const when = early ? "ahead of its end" : "near its end"
  const next = ending ?? (e?.givenUp ? givenUpSaid(e) : early || signInUnsure(e) ? "tried again after a wait" : "tried again at the next request")
  try {
    await client?.app?.log?.({ body: { service: site.id, level: "warn", message: `renewing the ${site.name} sign-in ${when} failed: ${why}; ${ending ? ending : `its current access token is kept, and renewal is ${next}`}` } })
  } catch {}
}

// refreshed is what magpie's auth.refresh gives for a browser sign-in:
// the fields a refresh changed, nothing when there's nothing to renew.
// magpie saves them itself.
export async function refreshed(site, auth, outFetch) {
  if (auth?.type !== "oauth" || auth.source === "desktop" || !auth.access || !auth.refresh) return undefined
  // a refresh token that has ended is said plainly, never as signIn
  // "expired": the built-in never marked a WorkBuddy account
  // a renewal whose save failed, the store still holding the token it
  // spent (plugins#1909): given as it is, or renewed from its own token
  // when near its end. magpie saves what this gives.
  const unsaved = unsavedFor(site, auth)
  let next = unsaved && merged(auth, unsaved.next)
  if (unsaved) {
    // Do not delete the durable recovery record before the host confirms its
    // save. If the unsaved rotation is already stale, renew from it and keep
    // the newest durable next; recovery cleanup happens after a confirmed save.
    unsavedSignIns.set(refreshDigest(site, unsaved.spent), next)
  }
  // A sign-in WorkBuddy said is gone: magpie is told so rather than trying
  // the dead refresh token again (Pro 0.3.13).
  const known = refusedSignIn(site, next ?? auth)
  if (known) throw Object.assign(new Error(`WorkBuddy token refresh: ${known}`), { signIn: "expired" })
  if (!next || (next.expires && next.expires - Date.now() <= LEAD_MS)) {
    const a = next ?? auth
    if (!refreshable(a)) throw new Error("this WorkBuddy account is signed out; sign in again")
    try {
      next = await renew(site, a, undefined, undefined, outFetch)
      if (unsaved) unsavedSignIns.set(refreshDigest(site, unsaved.spent), next)
    } catch (e) {
      if (signInGone(e) || e?.givenUp) throw Object.assign(new Error(`WorkBuddy token refresh: ${e?.said ?? e?.message ?? e}`), { signIn: "expired" })
      if (e?.bare) throw e
      throw new Error(`WorkBuddy token refresh: ${e?.said ?? e?.message ?? e}`)
    }
  }
  const out = {}
  for (const k of TOKEN_FIELDS) if (k in next && next[k] !== auth[k]) out[k] = next[k]
  return Object.keys(out).length ? out : undefined
}

// sign sets on headers what WorkBuddy's desktop app sends with a chat: the
// account's own, the client's, and the attribution WorkBuddy's usage list
// shows as the client that asked (使用端). The chat's ids — the
// conversation's, the turn's, the message's — are attend's below.
//
// WorkBuddy's own client sends the whole of this on both builds
// (application-manifest.js: X-Agent-Purpose "conversation", X-IDE-Name/Type
// "WorkBuddy", X-IDE-Version, X-Product "SaaS"); a chat without them is
// counted under no client at all, which is the empty 使用端 a request shows
// when only some of the group is there. The gate below used to give the China
// build none of the client's headers, so every China-build request was
// attribution-less.
//
// No X-Wb-Uid: in 5.12.3 and WorkBuddy AI 5.12.4 only two requests carry it
// (the CLI's WebFetch API call, fetchContentViaApi, and the desktop's
// knowledge-search tool), never a chat, the model list or a usage call, so a
// chat with it would differ from the client's (plugins#2312).
export function sign(site, a, headers) {
  headers.set("Authorization", "Bearer " + a.access)
  headers.set("X-User-Id", a.uid ?? "")
  if (a.source === "key") {
    // the key's own header, and no X-Domain: a key's session has none
    headers.set("X-API-Key", a.key)
    headers.delete("X-Domain")
  } else {
    headers.delete("X-API-Key")
    headers.set("X-Domain", domainOf(site, a))
  }
  headers.set("X-Product", "SaaS")
  headers.set("X-IDE-Type", "WorkBuddy")
  const versioned = versionedSite(site)
  headers.set("User-Agent", cliAgent(versioned))
  headers.set("X-Requested-With", "XMLHttpRequest")
  headers.set("X-Agent-Intent", "craft")
  headers.set("X-Agent-Purpose", "conversation")
  headers.set("X-IDE-Name", "WorkBuddy")
  headers.set("X-IDE-Version", versioned.app)
  applyCnIdentityHeaders(site, a, headers)
  for (const [k, v] of Object.entries(enterpriseHeaders(a))) headers.set(k, v)
}

export function guardActive(site, account, env = process.env) {
  if (!site || site.id !== "workbuddy" || site.ai === true) return false
  if (deviceTokenOff(site)) return false
  if (turingFailOpen(env) || deviceTokenDisabled(env)) return false
  if (!shouldSendDeviceToken(site, account, env)) return false
  return turingGuardEnabled({ enabled: turingFailClosed(site), site, env })
}

export const withTuringGuard = (fn, site) => withTuringErrorResponse(fn, { enabled: turingFailClosed(site), site })

// mintDeviceToken selects per-account identity only when explicitly opted in;
// by default every account shares one device identity, so a session never
// switches identity mid-flight and revokes its saved sign-in.
export function mintDeviceToken(site, a, scope = "") {
  return perAccountEnabled() ? deviceTokenForAccount(a, scope) : deviceToken(scope)
}

// attachDeviceTokenFor puts the China build's device proof (X-Device-Token)
// on a request whose build takes one, when this computer can make one (see
// lib/device-token.mjs). That build's client has sent the header since its 5.13
// line (a chat, the product config, the usage and check-in calls, speech), and
// a 401 is what it is worth sending: WorkBuddy's client re-signs on one, each
// re-sign spends the account's one-shot refresh token, and an account that
// keeps meeting 401s ends revoked (12153) instead of answered. Whether the
// gateway actually refuses a request that goes without it depends on the
// account and the route (measured 2026-12-28: 200 without it on a free CN
// account, at 5.12.3 and 5.13.2 alike), so the header is sent when one can
// be made and the request goes as it did before when it can't — unless the
// CN provider's device_token_fail_closed option is on, in which case a
// missing token throws TuringTokenUnavailableError and the route answers
// with the typed 503 instead of sending a bare request. The international
// build's client sends no such header and an API key's session has none, so
// neither is given one or fail-closed.
export async function attachDeviceTokenFor(site, a, headers, scope = "") {
  if (!site || site.ai || a?.source === "key" || a?.type === "api") return false
  if (deviceTokenOff(site)) return false
  const token = await mintDeviceToken(site, a, scope)
  if (!token) {
    requireDeviceToken("", { enabled: turingFailClosed(site), site, account: a, reason: `no device token for ${scope || "request"}` })
    return false
  }
  return attachDeviceToken(headers, token)
}

// The China build's OAuth state/token/refresh/login-account paths are the
// ones Pro 0.3.17 covers with X-Device-Token. SAFE gating only: the allowlist
// is empty by default, because a refresh token is one-shot and attaching the
// header to a route that does not want it can spend it and revoke the sign-in
// (12153). Add a path after observing bare requests refused there.
export const AUTH_DEVICE_PATHS = [
  "/v2/plugin/auth/state",
  "/v2/plugin/auth/token",
  "/v2/plugin/auth/token/refresh",
  "/v2/plugin/login/account",
]
export const DEVICE_TOKEN_AUTH_PATHS = () =>
  (process.env.WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS ?? "").split(",").map((s) => s.trim().split("?")[0]).filter(Boolean)

export async function authDeviceHeaders(site, a, path) {
  // Enterprise / iOA sessions and API keys are left untouched, as in Pro.
  if (!site || site.ai || a?.source === "key" || a?.enterpriseId || deviceTokenOff(site)) return {}
  if (!DEVICE_TOKEN_AUTH_PATHS().includes(path)) return {}
  const token = await mintDeviceToken(site, a, `auth:${path}`)
  if (!token) return {}
  const headers = {}
  attachDeviceToken(headers, token)
  return headers
}

// askWithDeviceToken is the config/meter counterpart of the chat's and
// speech's 401 guard: a 401 on a request that carried the token is sent once
// more without the header before the token is blamed. Only when the bare
// request is answered does the token get dropped for ten minutes; a real
// sign-in refusal stays a sign-in refusal and can never be misread as the
// header's fault.
export async function askWithDeviceToken(outFetch, site, a, url, init, headers, scope = "config") {
  return withTuringGuard(async () => {
    const attached = await attachDeviceTokenFor(site, a, headers, scope)
    const send = (h) => (outFetch ?? globalThis.fetch)(url, { ...init, headers: h })
    const res = await send(headers)
    if (res.status !== 401 || !attached) return res
    await res.body?.cancel().catch(() => {})
    const bare = headers instanceof Headers ? new Headers(headers) : { ...headers }
    if (bare instanceof Headers) bare.delete("X-Device-Token")
    else {
      for (const key of Object.keys(bare)) {
        if (key.toLowerCase() === "x-device-token") delete bare[key]
      }
    }
    const answer = await send(bare)
    if (answer.status !== 401) markTokenBad(undefined, scope)
    return answer
  }, site)(url, init)
}

// versionedSite is the China build's client identity as this computer's
// installed WorkBuddy desktop app reports it (lib/client-version.mjs): its
// version and bundled CLI version replace the build baseline when one is
// found on the 5.13 line or newer. With no install, or metadata older than
// that line, it fails closed to the known baseline 5.13.2 / 2.185.0
// (workbuddy-ai keeps its declared identity unchanged).
export function versionedSite(site, found = discoverClientVersion()) {
  if (!site || site.ai) return site
  if (found && compareVersions(found.version, BASELINE_VERSION) >= 0) return { ...site, app: found.version, cli: found.cliVersion }
  return { ...site, app: BASELINE_VERSION, cli: BASELINE_CLI_VERSION }
}

// cliAgent is the User-Agent WorkBuddy's desktop CLI sends its API calls
// (a chat, the product config) with: UserAgentHttpInterceptor's
// buildUserAgent puts the platform (CLIENT_INFO_PLATFORM "WorkBuddy", at
// the app's version) first, then the CLI's applicationName at the same
// version, then CLIENT_INFO_USER_AGENT_EXTENSION, "CLI/<its version>".
export function cliAgent(site) {
  return `WorkBuddy/${site.app} ${site.appName}/${site.app} CLI/${site.cli}`
}

export function keyAccount(auth) {
  const key = typeof auth?.key === "string" ? auth.key.trim() : ""
  if (!key) return null
  return { key, access: key, uid: "anonymous_" + key.slice(-8), source: "key" }
}

// remoteConfig says whether WorkBuddy's own CLI asks /v3/config for the
// account's models with this key: only for keys that start ck_ or pt_
// (shouldLoadRemoteConfig); any other key keeps the built-in list.
export const remoteConfig = (key) => /^(ck_|pt_)/.test(key)

// enterpriseHeaders names the enterprise (team) an account signed in as, as
// WorkBuddy's own client does on every request it makes for that account
// (its auth interceptor: X-Enterprise-Id and X-Tenant-Id, both the
// account's enterpriseId). Without them WorkBuddy answers as the personal
// account: /v3/config lists the personal plan's models and not the
// enterprise's (#75). A personal account has none and sends none.
export function enterpriseHeaders(a) {
  const id = typeof a?.enterpriseId === "string" ? a.enterpriseId.trim() : ""
  return id ? { "X-Enterprise-Id": id, "X-Tenant-Id": id } : {}
}

// enterpriseOf is the enterprise the account a sign-in gave belongs to,
// { id, name }: the one /login/account names, else, for an account that
// isn't personal, the one WorkBuddy's account list has for it — the same
// choice WorkBuddy's own client makes (mergeCurrentAccountDetails): the
// uid's only entry of that type, or the only one it last signed in to. None
// found is personal ({ id: "" }).
//
// Which account that is was chosen on WorkBuddy's sign-in page: after a
// phone sign-in it lists the person's accounts (personal, a team,
// 「WorkBuddy 教育公益版」…) and binds the one picked to the sign-in's state
// (POST /console/login/enterprise/<id>?state=…), so the token and
// /login/account this plugin reads by that state are the chosen account's.
export async function enterpriseOf(site, a, who, outFetch) {
  const name = (x) => (typeof x?.enterpriseName === "string" ? x.enterpriseName.trim() : "")
  const own = typeof who?.enterpriseId === "string" ? who.enterpriseId.trim() : ""
  const type = String(who?.type ?? "").trim().toLowerCase()
  if (!own && (!type || type === "personal")) return { id: "", name: "" }
  // a name /login/account leaves out is the account list's, as the
  // client merges the two
  if (own && name(who)) return { id: own, name: name(who) }
  let list
  try {
    list = await call(at(site, a), "GET", "/v2/plugin/accounts", {
      Authorization: "Bearer " + a.access,
      "X-Domain": domainOf(site, a),
    }, undefined, undefined, outFetch)
  } catch {
    return { id: own, name: "" }
  }
  const mine = (list?.accounts ?? []).filter((x) => x?.uid === who.uid && typeof x.enterpriseId === "string" && x.enterpriseId.trim())
  if (own) return { id: own, name: name(mine.find((x) => x.enterpriseId.trim() === own)) }
  const same = mine.filter((x) => String(x.type ?? "").trim().toLowerCase() === type)
  const last = mine.filter((x) => x.lastLogin)
  const pick = same.length === 1 ? same[0] : last.length === 1 ? last[0] : mine.length === 1 ? mine[0] : undefined
  return pick ? { id: pick.enterpriseId.trim(), name: name(pick) } : { id: "", name: "" }
}

// accountName is what magpie lists an account a sign-in gave as: the
// person's name, and for an enterprise (team, education) account the
// enterprise's too. One person's personal account and their enterprise one
// share the uid and the nickname, and magpie's plugin host keeps one
// account per name and uid (settle in host.js): named alike, signing in to
// 「WorkBuddy 教育公益版」 took the place of the same person's personal
// account, and the two could never be in one pool. An enterprise WorkBuddy
// names no name for is told by the end of its id.
//
// An enterprise may keep a login name ("admin") as the nickname, with the
// person's own in displayName (Pro 0.2.92, upstream #3122): its accounts are
// named as WorkBuddy's own client names one, by displayName, then
// enterpriseUserName, then the nickname. A personal account stays named by
// its nickname.
export function accountName(who, ent) {
  const clean = (v) => (typeof v === "string" ? v.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, "").trim() : "")
  const nick = clean(who?.nickname) || clean(who?.phoneNumber) || clean(who?.uid) || ""
  if (!ent?.id) return nick
  const person = clean(enterpriseNameOf(who)) || nick
  const team = clean(ent.name) || `enterprise ${ent.id.slice(-6)}`
  return person ? `${person} · ${team}` : team
}

// enterpriseNameOf is the person's name an enterprise account's record gives
// besides its nickname, "" for none.
export function enterpriseNameOf(who) {
  return authDeps.str(who?.displayName) || authDeps.str(who?.enterpriseUserName)
}
