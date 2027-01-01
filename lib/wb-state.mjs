// Run-local and on-disk state: the salt ids are derived from, the per-site
// kept lists, offline model marks, and the request/conversation signing ids.
// STATE_FILE is resolved at import time and the salt is saved once, exactly as
// before; NODE_ENV=test keeps no file unless OPENCODE_WORKBUDDY_STATE names one.
import { createHash, randomBytes } from "node:crypto"
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

// WorkBuddy's own client names each chat to its gateway four ways: the
// conversation it belongs to, the user send (turn) it answers, the message
// itself, and the request that carried it. Its backend counts a user send as
// one request by X-Conversation-Request-ID: a chat carrying a new one every
// time is counted on its own, so one send that takes several steps — a tool
// call answered and sent again, a retry — shows up
// in the usage detail as many requests. The ids below are made from what
// names the conversation and the turn, so every step of one send carries the
// same turn id and the user's next message carries another, as WorkBuddy's
// own client does.

// SESSION carries the conversation magpie (or OpenCode) names a request by,
// from the chat.headers hook to the loader's fetch. It goes no further.
export const SESSION = "x-magpie-workbuddy-session"

// STATE_FILE keeps what one run learned that shapes a chat's bytes, for the
// next: the salt the ids are made with, and per site the system prompts
// sent moved (refusedSystems) or with a comma (commaSystems) and the models
// given a reply after tool results (endsAfterTools). A conversation goes on
// after magpie restarts (an update, a quit and a start) as the cache holds
// it: unscientific-9 on Discord, magpie v0.1.5810, one account and one
// DeepSeek Harness conversation, 387,584 cached tokens before an update and
// 640 after. A system prompt is kept as its digest, not its words. The
// file is the user's alone (0600). OPENCODE_WORKBUDDY_STATE names another
// file; a test run (NODE_ENV=test) keeps none unless it names one, so no
// test reads or writes the user's.
export const STATE_KEEP = 256
export const STATE_FILE = stateFile()

export function stateFile(env = process.env, home = homedir()) {
  if (env.OPENCODE_WORKBUDDY_STATE) return env.OPENCODE_WORKBUDDY_STATE
  if (env.NODE_ENV === "test") return ""
  const data = env.XDG_DATA_HOME || (process.platform === "win32" ? env.LOCALAPPDATA || join(home, "AppData", "Local") : join(home, ".local", "share"))
  return join(data, "opencode-workbuddy-auth", "state.json")
}

// readState is the state file as written, or an empty one when it can't be
// read or isn't one (a broken file is started over)
export function readState(file) {
  let s
  try {
    s = file ? JSON.parse(readFileSync(file, "utf8")) : null
  } catch {}
  if (!s || typeof s !== "object" || Array.isArray(s)) s = {}
  if (typeof s.salt !== "string" || !/^[0-9a-f]{32}$/.test(s.salt)) s.salt = ""
  if (!s.sites || typeof s.sites !== "object" || Array.isArray(s.sites)) s.sites = {}
  return s
}

const STATE = readState(STATE_FILE)

// keptOf is a site's kept list of kind, as a Set in the order it was kept
export function keptOf(site, kind) {
  const l = STATE.sites[site]?.[kind]
  return new Set(Array.isArray(l) ? l.filter((x) => typeof x === "string").slice(-STATE_KEEP) : [])
}

// keep adds value to a site's kind in set (the run's) and in the file,
// the oldest going past STATE_KEEP. What another run kept meanwhile stays:
// the file is read again and the two put together.
export function keep(set, site, kind, value) {
  set.delete(value)
  set.add(value)
  if (set.size > STATE_KEEP) set.delete(set.values().next().value)
  saveState((s) => {
    const own = (s.sites[site] ??= {})
    const l = (Array.isArray(own[kind]) ? own[kind] : []).filter((x) => x !== value)
    l.push(value)
    own[kind] = l.slice(-STATE_KEEP)
  })
}

// saveState writes the file with change made to what it holds now,
// through a temp file renamed over it, so a reader never sees half of it
export function saveState(change) {
  if (!STATE_FILE) return
  try {
    const s = readState(STATE_FILE)
    s.salt ||= SALT
    change?.(s)
    mkdirSync(dirname(STATE_FILE), { recursive: true, mode: 0o700 })
    const tmp = `${STATE_FILE}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 })
    renameSync(tmp, STATE_FILE)
  } catch {}
}

// The models a site said are offline (OFFLINE_TEXT), kept per site in the
// state file as {id: when it said so}: left out of the site's models for
// OFFLINE_FOR, though its /v3/config still names them. A week on, a model
// is listed again, and the next request for it that is refused so takes
// it out again; one answered before then comes back at once (dropOffline).
export const OFFLINE_FOR = 7 * 24 * 3600 * 1000

// offlineKept is a site's offline models as kept, those still within
// OFFLINE_FOR, as a Map of id → when
export function offlineKept(site, now = Date.now()) {
  const o = STATE.sites[site]?.offline
  const out = new Map()
  if (!o || typeof o !== "object" || Array.isArray(o)) return out
  for (const [id, at] of Object.entries(o)) {
    if (typeof at === "number" && now - at < OFFLINE_FOR) out.set(id, at)
  }
  return out
}

// isOffline says id is one of map's (offlineKept) within OFFLINE_FOR
export function isOffline(map, id, now = Date.now()) {
  const at = map.get(id)
  return at !== undefined && now - at < OFFLINE_FOR
}

// keepOffline marks id offline in map (the run's) and in the file, which
// keeps those other runs marked meanwhile, without the ones past
// OFFLINE_FOR, and STATE_KEEP at most
export function keepOffline(map, site, id, at = Date.now()) {
  map.delete(id)
  map.set(id, at)
  if (map.size > STATE_KEEP) map.delete(map.keys().next().value)
  saveState((s) => {
    const own = (s.sites[site] ??= {})
    const was = own.offline && typeof own.offline === "object" && !Array.isArray(own.offline) ? own.offline : {}
    const l = Object.entries(was).filter(([k, t]) => k !== id && typeof t === "number" && at - t < OFFLINE_FOR)
    l.push([id, at])
    own.offline = Object.fromEntries(l.slice(-STATE_KEEP))
  })
}

// dropOffline takes id off map and the file: the site answered a request
// for it
export function dropOffline(map, site, id) {
  if (!map.delete(id)) return
  saveState((s) => {
    const o = s.sites[site]?.offline
    if (o && typeof o === "object" && !Array.isArray(o)) delete o[id]
  })
}

// digestOf is a system prompt as the state file keeps it
export function digestOf(text) {
  return text ? createHash("sha256").update(text).digest("hex") : ""
}

// SALT is what the ids are derived with, so an id says nothing of the words
// it was made from. It is the machine's own, kept in STATE_FILE: a new one
// each run gave a conversation another X-Conversation-ID after every
// restart (plugins#2102), where WorkBuddy's own client goes on with a
// conversation under the id it began with. With no file to keep it in, it
// is the run's.
const SALT = STATE.salt || randomBytes(16).toString("hex")
if (!STATE.salt) saveState()

// idFor is the 32 hex digits WorkBuddy's own ids are made of, made of a
// name of the thing the id is for (a turn, a conversation) and what names it.
// key is a string, or the pieces it is made of: the digest is the same
// either way, and a key made of a 45 MiB message is never joined into one
// string to be hashed (plugins#461). Each piece goes to the hash whole:
// Bun reads a one-byte string's bytes in place, where a piece cut into
// slices was measured costing a copy of each slice.
export function idFor(kind, key) {
  const h = createHash("sha256").update(`${SALT}|${kind}|`)
  // a surrogate pair's first half ending one piece waits for the next, as
  // the joined key would hold the pair together
  let held = ""
  for (let piece of typeof key === "string" ? [key] : key) {
    if (held) piece = held + piece
    held = ""
    const c = piece.charCodeAt(piece.length - 1)
    if (c >= 0xd800 && c <= 0xdbff) {
      held = piece.slice(-1)
      piece = piece.slice(0, -1)
    }
    h.update(piece)
  }
  if (held) h.update(held)
  return h.digest("hex").slice(0, 32)
}

// signatureOf is a message content's signature: its text, and a digest of
// every part that isn't text (an image, a file), so a turn of images alone is
// a turn of its own too. A tool result's part — carried in a user message by
// clients of Anthropic's shape — is left out: it is not what the user said,
// and it changes with every step of the send.
export function signatureOf(content) {
  return signatureParts(content).join("")
}

// signatureParts is signatureOf in the pieces it is joined from, none empty
export function signatureParts(content) {
  if (typeof content === "string") return content ? [content] : []
  if (!Array.isArray(content)) return []
  const out = []
  for (const part of content) {
    const type = part?.type ?? ""
    if (type === "" || type === "text") {
      if (typeof part?.text === "string" && part.text) out.push(part.text)
    } else if (type !== "tool_result" && type !== "tool-result") {
      out.push(`[${type}:${createHash("sha256").update(JSON.stringify(part)).digest("hex").slice(0, 8)}]`)
    }
  }
  return out
}
