// wb-errors — extracted from index.mjs in 0.1.14 for modularity.
// Kept behaviour-identical; index.mjs re-exports its helpers through _internal.

// CREDITS_WAIT_MOST is the longest wait a credits-exhausted refusal asks a
// client for. Its cycle end is the honest instant, but it can be hours away
// and a top-up lifts the refusal before it: the wait stays in the same range
// as magpie's own ladder for an empty balance (half an hour), and the instant
// itself goes out beside it — X-WorkBuddy-Reset-At, error.reset_at and the
// message — for whoever wants to show when the balance returns.
const CREDITS_WAIT_MOST = 1800

// wbTime spells an instant the way WorkBuddy does, "2026-12-31 23:38:00
// UTC+8", so a reader that parses the words places it in the vendor's zone:
// an ISO "…Z" left in prose is read as local time by the parsers written for
// this build's spelling (windowReset, windowOffset), hours out.
const wbTime = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ") + " UTC+8"

export function createErrors({ readError, resetAtOf, creditsRenewalAt = null }) {
// Code's were the first (magpie #182), DeepSeek Harness's and Claude
// Desktop's came later (#279, #170), and WorkBuddy reads every message, so
// it names no client. FLAGGED rewrites the words known; this is for ones it
// doesn't know. It ends the error's message word for word as magpie's
// Routing page has it (WB_REFUSED in its routing client.js), which says it
// apart from WorkBuddy's own words.
const REFUSED_HINT =
  "WorkBuddy refused words in this client's prompt (most often its system prompt); use it from Hermes, OpenCode or Pi, or add another provider to this group"

// REFUSED_DOC is where a refusal's fix is written down, for whoever holds the
// error next: the person reading it, or the agent they paste it to. It goes
// before the hint, never after, because magpie's Routing page tells the hint
// from WorkBuddy's own words by the error ending in it.
const REFUSED_DOC = "https://github.com/magpie-community/plugins/blob/main/packages/workbuddy/REFUSED.md"

const REFUSED = /unapproved channel|illegal api invocation/i

// BAD_SIGNATURE is WorkBuddy's refusal of a thinking block whose signature it
// didn't make: internal code 11159, "Invalid `signature` in `thinking` block.
// The block is bound to a different conversation", else 11133 wrapping
// "thinking_signature_invalid: replay the original thinking block and
// signature unchanged".
const BAD_SIGNATURE = /thinking_signature_invalid|invalid\s+`?signature`?\s+in\s+`?thinking|block is bound to a different conversation|"internal_code"\s*:\s*"?11159/i

// RESTRICTED_HINT is what the user can do about WorkBuddy's 403 code 11140
// "request illegal", whose displayMsg says "Your account has been restricted
// due to unusual activity" (magpie #1849): the account is out until WorkBuddy
// lifts the restriction, which an appeal asks for. It ends the error's
// message as magpie's built-in puts it (provider.WBRestrictedHint), word for
// word, so magpie rests the account for hours rather than minutes.
const RESTRICTED_HINT =
  "WorkBuddy restricted this account for unusual activity; it stays out until WorkBuddy lifts that, which an appeal (Submit feedback in WorkBuddy) asks for"
const RESTRICTED_CODE = 11140
// The code is matched whole, as with 14018: 111400 is another error.
const RESTRICTED_TEXT = /account has been restricted due to unusual activity|账号存在异常行为|帳號存在異常行為|["']code["']\s*:\s*["']?11140(?![\d.])/i

// EXHAUSTED_HINT explains WorkBuddy's requirement of an active package
// even for 0-rate / free models. When an account has no packages or 0 credits,
// WorkBuddy returns code 14018 ("Credits exhausted...").
const EXHAUSTED_HINT =
  "WorkBuddy requires an active credit package even for 0-rate free models; check your account package balance"
// The code is matched whole: a code that only begins with 14018 (140185) is
// another error, and insufficient_quota would rest the account as out of credit.
const EXHAUSTED_TEXT = /credits exhausted|额度已用尽|["']code["']\s*:\s*["']?14018(?![\d.])/i

// OFFLINE_TEXT is WorkBuddy's word that it serves a model no more, while its
// /v3/config still lists it: www.workbuddy.ai answered every request for
// gemini-4-hydrogen 400 code 11166, "model [gemini-4-hydrogen] is offline
// since 2026-12-03 (replacement: gemini-3.5-flash)", and listed the model
// all the same (plugins#2158, zqhGeek, 2026-12-07). The id, the date and the
// replacement are read from it. The code is matched whole, as with 14018.
const OFFLINE_CODE = 11166
const OFFLINE_TEXT = /model \[([^\]\s]{1,200})\] is offline since ([^\s()]{1,40})(?:\s*\(replacement:\s*([^\s()]{1,200})\))?/i

// offlineSaid reads a failed reply's body as WorkBuddy saying the model is
// offline (OFFLINE_CODE, OFFLINE_TEXT): {id, since, replacement, msg}, the
// id the one its words name, else the request's (model). null for any other
// failure.
function offlineSaid(text, model) {
  let v
  try {
    v = JSON.parse(text)
  } catch {}
  const at = v?.error && typeof v.error === "object" ? v.error : v && typeof v === "object" ? v : null
  const codes = [at?.internal_code, at?.data?.code, at?.code, v?.code, v?.data?.code].filter((c) => c != null).map(Number)
  const said = [at?.message, at?.msg, at?.data?.msg, v?.msg, v?.data?.msg, typeof v?.error === "string" ? v.error : undefined].find((s) => typeof s === "string" && OFFLINE_TEXT.test(s))
  const m = (said ?? text).match(OFFLINE_TEXT)
  if (!m && !codes.includes(OFFLINE_CODE)) return null
  const id = m?.[1] || model
  if (!id) return null
  return { id, since: m?.[2] ?? "", replacement: m?.[3] ?? "", msg: (said ?? m?.[0] ?? "").trim() }
}

// offlineAnswer is the reply to a request for a model WorkBuddy said is
// offline (offlineSaid), in the words magpie reads as the model retired:
// only that model rests, the account keeps its sign-in and its other models,
// and a routing group asks its next member (magpie's modelRetired and
// modelRefused: "the model is retired", model_not_found). The replacement
// WorkBuddy names is said, and whether this account has it (list, the
// account's models; null when unread): the request goes nowhere else on its
// own, as the user picks the model. text is the body res came with.
function offlineAnswer(site, res, text, off, list) {
  const has = off.replacement && Array.isArray(list) ? list.some((m) => m?.id === off.replacement) : null
  const instead = !off.replacement
    ? ""
    : has === true
      ? ` ${site.name} names ${off.replacement} as its replacement, which this account has: pick it instead.`
      : has === false
        ? ` ${site.name} names ${off.replacement} as its replacement, which this account's models don't include.`
        : ` ${site.name} names ${off.replacement} as its replacement.`
  const message =
    `${off.msg || `model [${off.id}] is offline`} — ${site.name} serves ${off.id} no more: the model is retired there and not available, though ${site.name}'s model list still names it, ` +
    `so it is left out of ${site.name}'s models.${instead}`
  const headers = new Headers(res.headers)
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("X-Magpie-Sign-In", "kept")
  const status = [400, 404, 410, 422].includes(res.status) ? res.status : 400
  let v
  try {
    v = JSON.parse(text)
  } catch {}
  const requestId = requestIdOf(v, v?.error && typeof v.error === "object" ? v.error : v)
  const error = { message, type: "invalid_request_error", code: "model_not_found", ...(requestId ? { request_id: requestId } : {}) }
  return new Response(JSON.stringify({ error }), { status, statusText: status === res.status ? res.statusText : "Bad Request", headers })
}

// kept is an answer that went through, saying the sign-in is kept (the
// built-in never cleared a WorkBuddy account's mark, as it never set one),
// or "renewed" when it went through on a sign-in renewed for a 401, which
// takes a mark off (see signedOut).
function kept(res, said = "kept") {
  const headers = new Headers(res.headers)
  headers.set("X-Magpie-Sign-In", said)
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
}

// messagesHint is what to do about a Messages request for a model site
// doesn't serve on Messages (nativeOf): WorkBuddy's China build answers a
// model that isn't Claude 400 or 500 there (measured 2026-10-24), WorkBuddy
// AI has no such route at all (404). Such a request comes from a client set
// to Anthropic's API for a model the plugin doesn't list (@Anotiaww on X,
// "切 Messages：/v1/messages 仍报 400").
function messagesHint(site, model) {
  return `${site.name} serves ${model || "this model"} on chat completions only, not on Anthropic's Messages API (/v1/messages): send it as a chat completions request (in OpenCode, the provider's OpenAI-compatible API), where its reasoning signature goes back too`
}

// saidOf is the msg of WorkBuddy's own error envelope ({code, msg,
// requestId, extError, displayMsg}) with what its extError says beyond
// that msg: the model provider's message, the param it names, and its
// code, in WorkBuddy's words as it said them. magpie reads msg alone
// (provider.apiError), so a 400 11133 went to the agent as the bare
// "Invalid request parameters", whatever else WorkBuddy said of it
// (plugins#1697, aEgoist). 11133 has more than one cause (a tool schema,
// plugins#122; an empty tool call id, magpie#2611; an image WorkBuddy's
// own client strips on 11125/11133/11135, its GIF), so nothing is guessed
// here: what WorkBuddy didn't say stays unsaid. null when extError adds
// nothing to msg, as 11153's and 11102's say msg again: their body goes as
// it came. extError's own code (400001 on every one seen) says nothing
// alone, so it goes only beside a message or param. Each part is cut at
// SAID_MAX runes; extError's Request and Response never go.
const SAID_MAX = 300
function saidOf(v) {
  if (!v || typeof v !== "object" || Array.isArray(v) || v.error !== undefined || typeof v.msg !== "string" || !v.msg.trim()) return null
  const x = v.extError
  if (!x || typeof x !== "object") return null
  const clip = (s) => {
    const r = [...String(s).trim().replace(/\s+/g, " ")]
    return r.length > SAID_MAX ? r.slice(0, SAID_MAX).join("") + "…" : r.join("")
  }
  const msg = v.msg.trim()
  // WorkBuddy's extError spells the vendor's message as `message` or `msg`;
  // neither is ever guessed at, and Request/Response are never read.
  const raw = typeof x.message === "string" ? x.message : typeof x.msg === "string" ? x.msg : ""
  const said = raw.trim() ? clip(raw) : ""
  const more = said && !msg.toLowerCase().includes(said.toLowerCase()) ? said : ""
  const named = []
  if (typeof x.param === "string" && x.param.trim()) named.push(`param ${clip(x.param)}`)
  const code = typeof x.code === "string" || typeof x.code === "number" ? clip(x.code) : ""
  if (!more && !named.length) return null
  if (code && code !== String(v.code)) named.push(`model provider's code ${code}`)
  return msg + (more ? `: ${more}` : "") + (named.length ? ` (${named.join(", ")})` : "")
}

// requestIdOf is the id WorkBuddy gave a failed request in its body, in
// whichever envelope it came: for the user to quote to WorkBuddy, as
// magpie reads it (error.request_id, requestId).
function requestIdOf(v, at) {
  for (const id of [v?.requestId, v?.request_id, at?.requestId, at?.request_id, at?.data?.requestId, v?.data?.requestId]) {
    if (typeof id === "string" && id.trim()) return id.trim()
  }
  return ""
}

// explained is res with REFUSED_HINT, RESTRICTED_HINT or EXHAUSTED_HINT added to that refusal's message.
// Each refusal says the sign-in is kept: a 401 never comes here, it is
// signedOut's. elseHint (messagesHint) is added to any other failure, which
// then goes as the client's own mistake (400), as it is: a 500 it was
// answered isn't the account's.
async function explained(res, elseHint = "", invalidate = null, account = null) {
  const text = await readError(res).catch(() => "")
  // A 429 names its reset twice: in the sentence and in the body's resetAt.
  // The instant goes out as Retry-After (seconds) and as the epoch it is, so
  // a client that reads one or the other rests on the vendor's own word
  // rather than on how much of the sentence survived. WorkBuddy sends no
  // Retry-After of its own on this path (measured 2026-12-24), so the plugin
  // is the only place one can come from.
  let resetAt = res.status === 429 ? resetAtOf(text) : NaN
  // a cycle end this plugin supplied, rather than one WorkBuddy named: only
  // its wait is capped (CREDITS_WAIT_MOST), never the instant
  let renews = false
  const stamp = (headers) => {
    if (!Number.isFinite(resetAt)) return headers
    const secs = Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))
    headers.set("Retry-After", String(renews ? Math.min(secs, CREDITS_WAIT_MOST) : secs))
    headers.set("X-WorkBuddy-Reset-At", new Date(resetAt).toISOString())
    return headers
  }
  const again = (b, exhausted = false) => {
    const headers = stamp(new Headers(res.headers))
    headers.delete("content-length")
    headers.delete("content-encoding")
    headers.set("X-Magpie-Sign-In", "kept")
    if (exhausted) headers.set("X-Magpie-Credits-Exhausted", "1")
    return new Response(b, { status: res.status, statusText: res.statusText, headers })
  }
  let v
  try {
    v = JSON.parse(text)
  } catch {}
  const at = v?.error && typeof v.error === "object" ? v.error : v && typeof v === "object" ? v : null
  // the Messages route words its code two more ways (seen 2026-10-24):
  // {"error": {"code": "400001", "internal_code": "11159", …}}, and
  // {"code": 11102, "error": "11158:…"}, the code that says what happened
  // first in a string error, where the outer one only says it failed
  const inner = at?.internal_code ?? (typeof v?.error === "string" ? v.error.match(/^(\d{5}):/)?.[1] : undefined)
  const codes = [inner, at?.data?.code, at?.code, v?.code, v?.data?.code].filter((c) => c != null).map(Number)
  const isRefused = REFUSED.test(text)
  const isRestricted = !isRefused && (codes.includes(RESTRICTED_CODE) || RESTRICTED_TEXT.test(text))
  const isExhausted = !isRestricted && (codes.includes(14018) || EXHAUSTED_TEXT.test(text))
  // A 14018 names no instant, so nothing here would carry one and no client
  // could say when the balance returns. The account's own cycle end, when a
  // usage read gave it (creditsRenewalAt), is that refusal's reset: the
  // instant goes out as the epoch, in the message before the hint magpie
  // matches on, and as the wait — capped at CREDITS_WAIT_MOST, because a
  // rest that lasted the whole cycle would hold the account out after a
  // top-up.
  if (isExhausted && res.status === 429 && !Number.isFinite(resetAt)) {
    const known = Number(typeof creditsRenewalAt === "function" ? creditsRenewalAt(account) : NaN)
    if (Number.isFinite(known) && known > Date.now()) {
      resetAt = known
      renews = true
    }
  }
  const said = saidOf(v)
  // the envelope as it came, its msg saying what extError adds (saidOf)
  if (!isRefused && !isRestricted && !isExhausted && !elseHint) return again(said ? JSON.stringify({ ...v, msg: said }) : text, isExhausted)

  let msg = text.trim()
  if (at && typeof at.message === "string") msg = at.message
  else if (typeof at?.data?.msg === "string") msg = at.data.msg
  else if (typeof v?.error === "string") msg = v.error
  else if (said) msg = said
  else if (typeof v?.msg === "string" && v.msg) msg = v.msg // WorkBuddy's own {"code", "msg"}
  else if (typeof v?.data?.msg === "string") msg = v.data.msg

  const other = !isRefused && !isRestricted && !isExhausted
  const hint = isRefused ? REFUSED_HINT : isRestricted ? RESTRICTED_HINT : isExhausted ? EXHAUSTED_HINT : elseHint
  const type = isRefused || isRestricted ? "permission_error" : isExhausted ? "insufficient_quota" : "invalid_request_error"
  const errCode = isRefused || other ? null : isRestricted ? RESTRICTED_CODE : 14018
  if (isExhausted) invalidate?.()
  // a refusal says where its fix is written down, so whoever holds the error
  // — the person, or the agent they paste it to — can go and read it. It goes
  // before the hint, never after: the hint is the message's end.
  const where = isRefused ? `${REFUSED_DOC} — ` : ""
  // the instant goes before the hint: magpie tells the hint from WorkBuddy's
  // own words by the error ending in it
  const back = renews ? ` (its credits renew at ${wbTime(resetAt)})` : ""
  msg = `${msg || `HTTP ${res.status}`}${back} — ${where}${hint}`
  const headers = stamp(new Headers(res.headers))
  headers.set("content-type", "application/json")
  headers.delete("content-length")
  headers.delete("content-encoding")
  headers.set("X-Magpie-Sign-In", "kept")
  if (isExhausted) headers.set("X-Magpie-Credits-Exhausted", "1")
  const status = other && res.status >= 500 ? 400 : res.status
  // the request id WorkBuddy gave it goes too, for the user to quote
  const requestId = requestIdOf(v, at)
  const error = {
    message: msg,
    type,
    code: errCode,
    ...(requestId ? { request_id: requestId } : {}),
    ...(Number.isFinite(resetAt) ? { reset_at: new Date(resetAt).toISOString() } : {}),
  }
  return new Response(JSON.stringify({ error }), { status, statusText: status === res.status ? res.statusText : "Bad Request", headers })
}

  return { REFUSED_HINT, REFUSED_DOC, REFUSED, BAD_SIGNATURE, RESTRICTED_HINT, RESTRICTED_CODE, RESTRICTED_TEXT, EXHAUSTED_HINT, EXHAUSTED_TEXT, OFFLINE_CODE, OFFLINE_TEXT, offlineSaid, offlineAnswer, kept, messagesHint, SAID_MAX, saidOf, requestIdOf, CREDITS_WAIT_MOST, wbTime, explained }
}
