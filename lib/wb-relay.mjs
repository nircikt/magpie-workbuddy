// Request/response normalization, conversation ids, prompt rewrites, reporting,
// DSML/tool-call cleanup, extra_fields, streaming coalescing and sign-in helpers.
import { createHash, randomBytes } from "node:crypto"
import { arch, cpus, hostname, release, totalmem, userInfo } from "node:os"
import { join } from "node:path"
import { gzipSync } from "node:zlib"
import { readError } from "./wb-http.mjs"
import { hex, endpointOf, at, moved, whose, failed, versionedSite, authRecoverJournal, accountName, domainOf, enterpriseHost, fresh, enterpriseHeaders, WBError, askWithDeviceToken, refreshable, anewHeld, authDeviceHeaders, refusedSignIn, call, renew, renewalSaid, stale, enterpriseOf, refreshRefused, saveRenewed, writeLoginPending, anewSaid } from "./wb-auth.mjs"
import { running, SITES } from "./wb-catalog.mjs"
import { SESSION, idFor, signatureParts } from "./wb-state.mjs"
import { textOfContent } from "./wb-options.mjs"
import { fitted } from "./wb-schema.mjs"
// answeredBefore is whether msgs[i] answers the message before it — a tool's
// result, or an assistant's calls — rather than carrying the user's own
// words. A client that sends a tool result's images in a user message (pi's
// "Attached image(s) from tool result:") puts that message right after the
// result, and a turn keyed on it would be a turn of its own on every step.
//
// Anthropic's Messages shape says the same another way: a tool's result is a
// tool_result block in a user message, after an assistant message of
// tool_use blocks. Such a user message answers too, whatever text sits
// beside the results (Claude Code puts a reminder there, a user's words typed
// mid-task go there as well), and so does one right after it, as a chat's
// does after role "tool". Messages that are neither the user's nor the
// assistant's (Claude Code's role "system" ones, which carry a turn's
// effort, its environment and its token count between the steps) stand
// between them without changing which message answers.
export function answeredBefore(msgs, i) {
  if (hasBlock(msgs[i], "tool_result")) return true
  let j = i - 1
  while (j >= 0 && msgs[j]?.role === "system") j--
  const prev = msgs[j]
  if (prev === null || typeof prev !== "object") return false
  if (prev.role === "tool") return true
  if (prev.role === "user" && hasBlock(prev, "tool_result")) return true
  if (prev.role !== "assistant") return false
  if (Array.isArray(prev.tool_calls) && prev.tool_calls.length > 0) return true
  return hasBlock(prev, "tool_use")
}

// hasBlock is whether message m's content holds a block of type.
export function hasBlock(m, type) {
  return Array.isArray(m?.content) && m.content.some((p) => p?.type === type)
}

// turnKey names the user send a chat answers: the body's last user message
// that is the user's own, by its place and its signature. Every step of one
// send repeats it; the user's next message changes it. "" for a chat whose
// last such message has nothing signable in it (an empty message) or which
// has none at all: the caller then makes a fresh id for that request, as
// before these were derived at all.
export function turnKey(chat) {
  return turnParts(chat).join("")
}

// turnParts is turnKey in pieces (idFor takes them): [] for ""
export function turnParts(chat) {
  const msgs = Array.isArray(chat?.messages) ? chat.messages : []
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user" || answeredBefore(msgs, i)) continue
    const sig = signatureParts(msgs[i].content)
    return sig.length ? [`u${i}:`, ...sig] : []
  }
  return []
}

// conversationKey names the conversation a chat belongs to: the session
// magpie or OpenCode names (its chat.headers hook), else the chat's first
// user message, which every later turn of it repeats. "" when neither names
// one — a body that isn't a chat, or one with no user message in it — and no
// conversation id is sent then: a made-up one would be a conversation of the
// request's own, which is what fragments the usage detail in the first place.
export function conversationKey(chat, session) {
  return conversationParts(chat, session).join("")
}

// conversationParts is conversationKey in pieces (idFor takes them): [] for ""
export function conversationParts(chat, session) {
  if (session) return [`session:${session}`]
  const msgs = Array.isArray(chat?.messages) ? chat.messages : []
  for (const m of msgs) {
    if (m?.role !== "user") continue
    const sig = signatureParts(m.content)
    if (sig.length) return ["first:", ...sig]
  }
  return []
}

// isMessages says whether a request is an Anthropic Messages one, which
// site serves the Claude models natively: its URL ends at /messages or at
// the counting endpoint beside it (/v1/messages/count_tokens, which the
// chat route's rewrites would otherwise turn into a chat), or (a body is
// all there is to go on) its system is Anthropic's blocks rather than a
// chat's string, and its tools carry input_schema where a chat's carry a
// function's parameters. A chat's own tools can look either way, so the URL
// decides when there is one.
export function isMessages(url, body) {
  const path = (() => {
    try {
      return new URL(String(url ?? "")).pathname
    } catch {
      return ""
    }
  })()
  if (path) return /\/messages(\/count_tokens)?$/.test(path)
  const b = chatOf(body)
  if (!b) return false
  if (Array.isArray(b.system)) return true
  const tools = Array.isArray(b.tools) ? b.tools : []
  return tools.some((t) => t && typeof t === "object" && "input_schema" in t && !t.function)
}

// withoutUnsigned is a Messages body without the thinking blocks that carry
// no signature, or whose signature WorkBuddy doesn't take.
//
// A conversation that began elsewhere — on WorkBuddy's chat route, whose
// thinking comes back unsigned, or on any other provider — and goes on here
// carries such blocks in its history, and WorkBuddy refuses the whole request
// for one of them when another assistant message holds a signed block:
// 11159 "Invalid `signature` in `thinking` block. The block is bound to a
// different conversation" (or the same wrapped in 11133). Seen 2026-10-24 in
// real Claude Code sessions moved onto this route mid-way: every request of
// two of them refused, each attempt alike, until the session ended. Replayed
// the same day, with a real account (20+ runs each):
//
//   unsigned thinking alone, no signed block anywhere ....... 200
//   one unsigned-only assistant message + a signed one ...... 11159
//   that message with the unsigned block taken out .......... 200
//   unsigned and signed blocks in the SAME message .......... 200
//   thinking.block_binding.prefix_mismatch_behavior=drop_block ... 11159
//
// So what binds a signed block is the history it sits in, and a message that
// is thinking alone can't be part of it; whether that thinking is signed
// makes no difference (a signed block alone is accepted too). The signature
// itself isn't checked for where it came from: a block keeping a signature
// of an unrelated turn, of another model (sonnet-5.5's on opus-5.5), or
// another account's answers 200, while a truncated or altered one is 11159.
// What WorkBuddy checks is that it reads as a signature.
//
// A block with no signature can't be verified by the model anyway, so
// nothing it could use is lost. A message whose only block that was gets an
// empty text block: measured the same day, that history still answers 200
// with a signed turn after it (three runs), where the unsigned block itself
// answers 11159 (three runs), and Anthropic's API refuses an empty text
// block — 200 here means WorkBuddy takes it. The signed blocks, this
// route's own, go back as they came, as Anthropic asks. A body without
// unsigned thinking is body itself, byte for byte.
export function withoutUnsigned(body) {
  const b = chatOf(body)
  return unsignedOn(b) ? JSON.stringify(b) : body
}

// unsignedOn makes withoutUnsigned's change to a body's object; true when it made one
export function unsignedOn(b) {
  const msgs = b?.messages
  if (!Array.isArray(msgs)) return false
  let changed = false
  for (const m of msgs) {
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue
    const kept = m.content.filter((p) => !(p?.type === "thinking" && !p.signature))
    if (kept.length === m.content.length) continue
    changed = true
    m.content = kept.length ? kept : [{ type: "text", text: "" }]
  }
  return changed
}

// withoutSignedThinking is a Messages body without any thinking block at
// all, for a refusal saying a signature is not one WorkBuddy made (see the
// retry in the loader). An assistant message left with nothing gets an
// empty text block, as withoutUnsigned leaves it. null for a body with no
// thinking block to drop: the retry would send the same request again.
export function withoutSignedThinking(body) {
  const b = chatOf(body)
  const msgs = b?.messages
  if (!Array.isArray(msgs)) return null
  let dropped = 0
  for (const m of msgs) {
    if (m?.role !== "assistant" || !Array.isArray(m.content)) continue
    const kept = m.content.filter((p) => p?.type !== "thinking")
    if (kept.length === m.content.length) continue
    dropped += m.content.length - kept.length
    m.content = kept.length ? kept : [{ type: "text", text: "" }]
  }
  return dropped ? JSON.stringify(b) : null
}

// chatOf is a chat's body as the object it is, null for one that isn't: a
// body that isn't text (bytes), or isn't JSON at all.
// bodyString is a body given as bytes, as text; anything else is null.
export function bodyString(body) {
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new TextDecoder().decode(body)
  return null
}

export function chatOf(body) {
  if (typeof body !== "string") return null
  try {
    const b = JSON.parse(body)
    return b !== null && typeof b === "object" ? b : null
  } catch {
    return null
  }
}

// sessionOf takes the session a chat.headers hook named off the headers,
// with the header: it goes no further than here. Its length is capped as
// magpie's own session ids are, the id below being derived from it anyway.
export function sessionOf(headers) {
  const s = String(headers.get(SESSION) ?? "").trim()
  headers.delete(SESSION)
  return s.slice(0, 128)
}

// attend sets a chat's ids on the headers its request goes to WorkBuddy
// with: the message's (each request its own, as the client makes them), the
// turn's (one user send, whatever it takes), and the conversation's. A header
// already there — the caller's own, or another plugin's — is kept, and the
// message and request ids are the same one, as WorkBuddy's client has them.
//
// who is the account the chat goes as (scopeOf). The ids are that account's
// own: WorkBuddy's client runs as one account, so one conversation or turn
// never shows up under two. Without it, one magpie session spread over a
// group of accounts sent the same X-Conversation-ID and
// X-Conversation-Request-ID under every account's X-User-Id.
export function attend(headers, body, session, who = "") {
  return attendChat(headers, chatOf(body), session, who)
}

// attendChat is attend with the chat read already. It returns what reattend
// needs to set the ids again for another account once the chat itself is
// let go: the ids it set itself (not the caller's), and the digests of what
// names the turn and the conversation, which are never sent as they are.
export function attendChat(headers, chat, session, who = "") {
  const conv = conversationParts(chat, session)
  const turn = turnParts(chat)
  const ids = {
    set: [],
    // a turn is a conversation's own: two conversations whose user message
    // reads the same are still two sends, not one
    turn: turn.length ? idFor("turn", [...conv, "|", ...turn]) : "",
    conv: conv.length ? idFor("conversation", conv) : "",
  }
  return setIds(headers, ids, who)
}

// setIds sets the message's id, and the turn's and conversation's for the
// account who, where the caller set none.
export function setIds(headers, ids, who) {
  const msg = hex()
  headers.set("X-Conversation-Message-ID", msg)
  headers.set("X-Request-ID", msg)
  const set = []
  const own = (kind, base) => (who ? idFor(kind, [`account:${who}`, "|", base]) : base)
  if (!headers.has("X-Conversation-Request-ID")) {
    headers.set("X-Conversation-Request-ID", ids.turn ? own("turn", ids.turn) : hex())
    set.push("X-Conversation-Request-ID")
  }
  if (ids.conv && !headers.has("X-Conversation-ID")) {
    headers.set("X-Conversation-ID", own("conversation", ids.conv))
    set.push("X-Conversation-ID")
  }
  return { ...ids, set }
}

// scopeOf names the account a chat goes as for attend: its uid, its
// enterprise, and for a key account the key (only ever hashed).
export function scopeOf(a) {
  return `${a?.uid ?? ""}|${a?.enterpriseId ?? ""}|${a?.source === "key" ? a.key ?? "" : ""}`
}

// reattend sets a chat's ids again for the account it is now sent as, when
// that is another account than the one they were set for.
export function reattend(headers, ids, was, now) {
  if (was === now) return ids
  for (const h of ids.set) headers.delete(h)
  return setIds(headers, ids, now)
}

// FLAGGED are the words WorkBuddy refuses a chat for, "Illegal API
// invocation from an unapproved channel" (magpie #182), each with words
// that say the same and pass: tried one by one against both builds with
// the requests Claude Code 2.1.280 and Codex 0.159.2 send. WorkBuddy reads
// every message, not only the system prompt (Claude Code puts its main
// branch in the first user message), and pays no mind to case. Claude
// Code's billing header means nothing to WorkBuddy's models and goes.
export const FLAGGED = [
  [/x-anthropic-billing-header:[^\n]*\n?/gi, ""],
  [/You are Claude Code, Anthropic['’]s official CLI for Claude/gi, "You are Claude Code, Anthropic's CLI for Claude"],
  [/Main branch \(you will usually use this for PRs\)/gi, "Main branch (usually the base for PRs)"],
  [/(?<!the )Codex CLI is an open source project led by OpenAI\./gi, "The Codex CLI is an open source project led by OpenAI."],
  // DeepSeek Harness (DSH) opens its system prompt with this line, which
  // WorkBuddy refuses as 11128 (magpie-community/plugins#279; the same
  // refusal traced in smart-open/TraeWorkAssistant#125). WorkBuddy matches
  // the line whole and exactly, so a comma is enough to pass: measured on
  // 2026-10-30 against copilot.tencent.com, one account, streamed, the line
  // as DSH writes it answered 400 code 11128 and the same line with the
  // comma answered 200. Saying it in another agent's terms passed too, but
  // took the harness's own name out of the only line that says which agent
  // runs here, and that name is what the rest of the prompt refers back to.
  [/You are an AI agent powered by DeepSeek Harness\.?/gi, "You are an AI agent, powered by DeepSeek Harness."],
  // A line WorkBuddy refuses in a long DeepSeek Harness chat, measured 400
  // then 200 with this wording by tearslee (magpie-community/plugins#291). The
  // model can quote it back into an assistant message, which the move to
  // the user's instructions can't reach, so it is reworded in every message.
  [/Web GUI whose URL the runtime context names\.\s+When the user refers/gi, "Web GUI whose URL the runtime context names. The interface, when the user refers"],
]

export function unflagged(text) {
  for (const [re, to] of FLAGGED) text = text.replace(re, to)
  return text
}

// unflag puts FLAGGED's words in place in every message of a chat, and
// leaves out a text that had nothing else (the billing header's system
// block). It says whether it changed anything.
export function unflag(messages) {
  let changed = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (typeof m?.content === "string") {
      const t = unflagged(m.content)
      if (t === m.content) continue
      changed = true
      if (t.trim() || m.role !== "system") m.content = t
      else messages.splice(i, 1)
    } else if (Array.isArray(m?.content)) {
      const parts = []
      let here = false
      for (const p of m.content) {
        const t = typeof p?.text === "string" ? unflagged(p.text) : null
        if (t === null || t === p.text) {
          parts.push(p)
          continue
        }
        here = true
        if (t.trim()) parts.push({ ...p, text: t })
      }
      if (!here) continue
      changed = true
      if (parts.length) m.content = parts
      else if (m.role !== "system") m.content = ""
      else messages.splice(i, 1)
    }
  }
  return changed
}

// withSystem gives a chat that doesn't open with a system message
// WorkBuddy's default one, as its app does, takes FLAGGED's words out of it,
// and applies the request spellings WorkBuddy's chat endpoint accepts. The
// OpenAI-compatible client normally uses max_completion_tokens and may call a
// reasoning prompt developer; WorkBuddy's endpoint takes max_tokens and
// system instead.
// An earlier turn's thinking goes back as `reasoning`, the field WorkBuddy's
// own client (CodeBuddy's agents converter) sets on an assistant message.
// WorkBuddy drops `reasoning_content`, which Grok Build, DeepSeek-style
// clients and magpie's own replies use: measured 2026-10-27 on
// www.workbuddy.ai, a codeword in reasoning_content reached none of
// kimi-k2.6, kimi-k3, glm-5.3, deepseek-v4.1-flash and minimax-m3, while
// the same words as `reasoning` reached kimi-k2.6 and minimax-m3.
// OpenRouter-style reasoning_details are read for their text the same way.
export function reasoningOf(m) {
  if (typeof m.reasoning_content === "string" && m.reasoning_content) return m.reasoning_content
  if (Array.isArray(m.reasoning_details)) {
    const text = m.reasoning_details.map((d) => (typeof d?.text === "string" ? d.text : typeof d?.summary === "string" ? d.summary : "")).join("")
    if (text) return text
  }
  return ""
}

export function asReasoning(messages) {
  let changed = false
  for (const m of messages) {
    if (m?.role !== "assistant" || (m.reasoning_content === undefined && m.reasoning_details === undefined)) continue
    const text = reasoningOf(m)
    if (text && !(typeof m.reasoning === "string" && m.reasoning)) m.reasoning = text
    delete m.reasoning_content
    delete m.reasoning_details
    changed = true
  }
  return changed
}

export function withSystem(body) {
  // a body magpie or OpenCode hands over as bytes is read as the text it is
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) body = new TextDecoder().decode(body)
  if (typeof body !== "string") return body
  try {
    const b = JSON.parse(body)
    return systemOn(b) ? JSON.stringify(b) : body
  } catch {
    return body
  }
}

// systemOn makes withSystem's changes to a chat's object; true when it made any
export function systemOn(b) {
  if (!Array.isArray(b?.messages) || !b.messages.length) return false
  let changed = unflag(b.messages)
  if (b.max_completion_tokens !== undefined) {
    if (b.max_tokens === undefined) b.max_tokens = b.max_completion_tokens
    delete b.max_completion_tokens
    changed = true
  }
  for (const m of b.messages) {
    if (m?.role !== "developer") continue
    m.role = "system"
    changed = true
  }
  if (asReasoning(b.messages)) changed = true
  if (callText(b)) changed = true
  if (b.messages[0]?.role !== "system") {
    b.messages.unshift({ role: "system", content: "You are a helpful assistant." })
    changed = true
  }
  return changed
}

// Kimi K3.1 Pro refuses an assistant turn with tool_calls and no text,
// which is how every OpenAI client records a call-only turn (dsh sends
// "content": null), so an agent fails from its second request on, once the
// model has called a tool. WorkBuddy answers it 400 "Invalid request
// parameters" (Gloria335056 on X: only kimi-k3.1-pro, every other model
// fine, from dsh). The same model on QwenWork refused null and "" and took
// one space, with DeepSeek, GLM and Qwen on the same account taking the
// empty turn (nanfei892, plugins #1213, measured). Measured 2026-11-19 on
// www.workbuddy.ai, kimi-k3 took the null turn. So a kimi-k3.1-pro (and
// -highspeed) call-only turn goes with one space; a turn with text, and
// every other model, go as they came.
export const CALL_TEXT = " "
export function callTextModel(id) {
  return /^kimi-k3\.1-pro(?:-|$)/i.test(String(id ?? ""))
}

export function emptyContent(c) {
  if (c === null || c === undefined || c === "") return true
  return Array.isArray(c) && c.every((p) => p?.type === "text" && !p.text)
}

// callText gives b's call-only assistant turns CALL_TEXT for a model that
// needs it; true when it changed any
export function callText(b) {
  if (!callTextModel(b?.model)) return false
  let changed = false
  for (const m of b.messages) {
    if (m?.role !== "assistant" || !Array.isArray(m.tool_calls) || !m.tool_calls.length || !emptyContent(m.content)) continue
    m.content = CALL_TEXT
    changed = true
  }
  return changed
}

// WorkBuddy's channel check reads the system and assistant messages only:
// tried on 2026-10-21 with real accounts on both builds (glm-5.3,
// deepseek-v4.1-flash, gpt-5.5), each refused line was served in the user's
// message, a tool's result and a user message's parts, and refused again in
// the system or an assistant message. It matches a known line whole and
// exactly (one extra space lets it through), so FLAGGED only ever knows the
// lines met so far, and another agent's opening line is refused until one is
// added (Wing on Discord, 10-21, with an agent we couldn't name).
//
// systemAsUser is body with its system prompt read to the model as the
// first thing the user says, in INSTRUCTIONS' tags, and WorkBuddy's default
// system prompt first, as both builds want a system message there (11128
// "first message is not system prompt"). A system message later in the chat
// becomes the user's where it stands. null when there's nothing to move.
export const DEFAULT_SYSTEM = "You are a helpful assistant."
export const INSTRUCTIONS = ["<instructions>\n", "\n</instructions>"]

export function textOf(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  return content.map((p) => (typeof p?.text === "string" ? p.text : "")).filter(Boolean).join("\n")
}

// systemKey is the text of a chat's system messages, which a chat refused
// once is known by: the same agent's next chat goes with systemAsUser at once
export function systemKey(body) {
  return systemKeyOf(chatOf(body))
}

export function systemKeyOf(chat) {
  const msgs = chat?.messages
  if (!Array.isArray(msgs)) return ""
  const key = msgs.filter((m) => m?.role === "system").map((m) => textOf(m.content)).join("\n")
  return key.trim() === DEFAULT_SYSTEM ? "" : key
}

export function systemAsUser(body) {
  const b = chatOf(body)
  return systemAsUserOn(b) ? JSON.stringify(b) : null
}

// systemAsUserOn makes systemAsUser's move on a chat's object; false when
// there's nothing to move
export function systemAsUserOn(b) {
  const msgs = b?.messages
  if (!Array.isArray(msgs)) return false
  let i = 0
  const lead = []
  for (; i < msgs.length && msgs[i]?.role === "system"; i++) lead.push(textOf(msgs[i].content))
  const said = lead.join("\n\n").trim()
  const rest = msgs.slice(i).map((m) => (m?.role === "system" ? { ...m, role: "user" } : m))
  const moved = said && said !== DEFAULT_SYSTEM
  if (!moved && rest.every((m, k) => m === msgs[i + k])) return false
  if (moved) {
    const text = INSTRUCTIONS[0] + said + INSTRUCTIONS[1]
    const u = rest.findIndex((m) => m?.role === "user")
    if (u < 0) rest.unshift({ role: "user", content: text })
    else if (typeof rest[u].content === "string") rest[u] = { ...rest[u], content: text + "\n\n" + rest[u].content }
    else if (Array.isArray(rest[u].content)) rest[u] = { ...rest[u], content: [{ type: "text", text }, ...rest[u].content] }
    else rest[u] = { ...rest[u], content: text }
  }
  b.messages = [{ role: "system", content: DEFAULT_SYSTEM }, ...rest]
  return true
}

// OPENERS are the shapes in which an agent's opening says which harness it
// runs in, as a vendor may have fingerprinted one. A vendor matches a refused
// line whole and exactly — one extra space passes it, as FLAGGED's note above
// has it — so the same line with one more comma passes while still saying
// what it said. Measured 2026-10-30 against copilot.tencent.com, one account,
// streamed, deepseek-v4.1-flash at max: DeepSeek Harness's opener answered
// 400 code 11128 as written, and 200 with the comma, the harness's name still
// in it; a suffix in its place (…Harness Desktop., …Harness CLI.) changed
// nothing, so it is the line's shape the vendor knows, not the product alone.
export const OPENERS = [
  [/(\bYou are (?:an?|the)\s[^\n.,]{0,60}?\b(?:agent|assistant))\s+(powered by|running on|running in|built on|based on)\b/gi, "$1, $2"],
]

export function opened(text) {
  for (const [re, to] of OPENERS) text = text.replace(re, to)
  return text
}

// commaPaused is body with OPENERS' comma set in its system and assistant
// messages — the two WorkBuddy reads (REFUSED.md). The user's messages and
// tools' results are not among them: a comma in a message the vendor never
// matches changes what someone said without changing what was refused, and
// the user's own words come back altered. It is tried before systemAsUser,
// which takes the system prompt out of the slot an agent's instructions are
// read in. null when there was nothing to set a comma in.
//
// The two roles are read off the message's own role: a message with no role,
// or one of another kind, is left as it is. roles, when given, collects the
// roles the comma went into — the caller uses it to tell a comma that made a
// chat pass in its system prompt from one that only set an assistant
// message's (commaSystems).
export const PAUSED_ROLES = new Set(["system", "assistant"])

export function commaPaused(body, roles) {
  const b = chatOf(body)
  return commaPausedOn(b, roles) ? JSON.stringify(b) : null
}

// commaPausedOn makes commaPaused's change on a chat's object, in place; false
// when there was nothing to set a comma in. commaPaused is this on a body, and
// the first send of a system prompt whose comma passed is this too
// (commaSystems), so the two can never drift apart.
export function commaPausedOn(b, roles) {
  const msgs = b?.messages
  if (!Array.isArray(msgs)) return false
  let changed = false
  for (const m of msgs) {
    if (!PAUSED_ROLES.has(m?.role)) continue
    let mine = false
    if (typeof m.content === "string") {
      const t = opened(m.content)
      if (t !== m.content) {
        m.content = t
        mine = true
      }
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (typeof p?.text !== "string") continue
        const t = opened(p.text)
        if (t === p.text) continue
        p.text = t
        mine = true
      }
    }
    // a message whose parts held no opening of their own is not changed, and
    // is not reported as one that was
    if (!mine) continue
    changed = true
    roles?.add(m.role)
  }
  return changed
}

// normalizeToolChoice converts the object form emitted by OpenAI clients to
// WorkBuddy's string form. It runs after fitted(), so a named choice follows a
// tool name that was made safe for WorkBuddy.
export function normalizeToolChoice(body) {
  if (typeof body !== "string") return body
  try {
    const b = JSON.parse(body)
    return toolChoiceOn(b) ? JSON.stringify(b) : body
  } catch {
    return body
  }
}

// toolChoiceOn makes normalizeToolChoice's change to a chat's object; true
// when it made one (a string choice other than none is WorkBuddy's already)
export function toolChoiceOn(b) {
  if (!b || typeof b !== "object" || Array.isArray(b) || !("tool_choice" in b)) return false
  const choice = b.tool_choice
  if (typeof choice === "string") {
    if (choice.trim().toLowerCase() !== "none") return false
    delete b.tool_choice
    delete b.tools
    delete b.functions
    return true
  }
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) {
    delete b.tool_choice
    return true
  }
  const type = typeof choice.type === "string" ? choice.type.trim().toLowerCase() : ""
  if (type === "none") {
    delete b.tool_choice
    delete b.tools
    delete b.functions
  } else if (type === "auto" || type === "required") {
    b.tool_choice = type
  } else if (type === "function") {
    const fn = choice.function && typeof choice.function === "object" && !Array.isArray(choice.function)
      ? choice.function
      : undefined
    const name = typeof fn?.name === "string" ? fn.name.trim() : ""
    b.tool_choice = name || "auto"
  } else {
    delete b.tool_choice
  }
  return true
}

// GROWTH_SEND is the growth event WorkBuddy's client puts in a chat's own
// body for the user's send (Events.ChatRequestSend).
export const GROWTH_SEND = "chat_request_send"

// withGrowth gives a WorkBuddy AI chat the extra_vars its own client sends
// (magpie-community/plugins#691): `growthEvent`, a JSON string holding an
// array of growth events, and `initiator: "user"`. WorkBuddy AI 5.6.2's CLI
// (codebuddy-lite-wb.mjs, reportChatRequestSendTelemetry) builds the
// chat_request_send event as {eventCode, id: the conversation's id, extra:
// {inputLength, requestModelId, requestModelName, mode, command, expertId}}
// and, when its growth flag is on, sends it in the chat body
// (appendGrowthEvent into providerData.extra_vars) instead of reporting it
// on /v2/report; a 5.9.4 capture (#691) carries it there, with initiator
// "user". Nothing proves WorkBuddy reads it for the daily credit; it is the
// only per-chat activity mark the client sends with the chat itself.
//
// Built from the chat alone: inputLength is the length of the user's last
// own message (its text, as the CLI's getInputLength counts it), the model
// is the chat's, its name the site's table's (else the id), mode "craft"
// (the X-Agent-Intent it is sent with) and no command. conv is the chat's
// X-Conversation-ID; with none, nothing is added. An event the caller put
// there is kept; was is the conversation id an earlier call gave the event
// for, whose event this one replaces (the chat sent as another account).
// true when the chat changed.
export function withGrowth(site, chat, conv, was = "") {
  if (!site.ai || !conv || !chat || typeof chat !== "object" || !Array.isArray(chat.messages)) return false
  const vars = chat.extra_vars !== null && typeof chat.extra_vars === "object" && !Array.isArray(chat.extra_vars) ? chat.extra_vars : {}
  let events = []
  if (typeof vars.growthEvent === "string" && vars.growthEvent.trim()) {
    try {
      const v = JSON.parse(vars.growthEvent)
      events = Array.isArray(v) ? v : [v]
    } catch {}
  }
  if (was) events = events.filter((e) => !(e?.eventCode === GROWTH_SEND && e?.id === was))
  const model = typeof chat.model === "string" ? chat.model : ""
  const event = {
    eventCode: GROWTH_SEND,
    id: conv,
    extra: {
      inputLength: inputLengthOf(chat.messages),
      requestModelId: model,
      requestModelName: site.models.find((m) => m[0] === model)?.[1] ?? model,
      mode: "craft",
      command: "",
    },
  }
  if (!events.some((e) => e?.eventCode === GROWTH_SEND && e?.id === conv)) events.push(event)
  chat.extra_vars = { ...vars, growthEvent: JSON.stringify(events), initiator: vars.initiator ?? "user" }
  return true
}

// ---- activity reports (magpie-community/plugins#691) ----
//
// WorkBuddy AI's desktop client reports each chat on POST /v2/report, an
// array of events, and xxhhlk's capture of WorkBuddy AI 5.9.4 shows three
// such calls around one user send: chat_message_send; then
// chat_request_send, chat_message_response, chat_message_status and
// chat_request_response; then agent_task_completed and
// chat_response_complete. Each answered 200 {"code":0,"msg":"OK"}. On the
// same day the client's account was granted its daily credit and three
// accounts chatting through the plugin, which sent the growth event in the
// chat body alone (withGrowth), were not. Whether the credit reads these
// reports isn't known; they are what the official client sends for the
// user's own chat, so the plugin sends them for the user's own chats too,
// and never a chat of its own.
//
// Sent once the reply has been read to its end (reporting), with the token
// counts and the finish reason the reply gave. A step that ends in tool
// calls reports its message only; the request's events (chat_request_*,
// agent_task_completed, chat_response_complete) go with the step that
// ends the turn. chat_request_send goes with the step the user's own
// message opened. Best effort: a report that fails is dropped, and the
// chat's answer never waits on it.

// reportSession is this process's session id, as the client's is its own
// run's.
export const reportSession = randomBytes(16).toString("hex")

// machineOf is a stable id for this computer, as the client sends one: a
// hash, so neither the host's name nor the user's is sent.
export let machine
export function machineOf() {
  if (machine) return machine
  let user = ""
  try {
    user = userInfo().username
  } catch {}
  return (machine = createHash("sha256").update(`magpie-workbuddy|${hostname()}|${user}`).digest("hex"))
}

// reportBase is the fields every event carries (the capture's common set).
export function reportBase(site, a, code) {
  const cpu = cpus()
  const versioned = versionedSite(site)
  return {
    eventCode: code,
    buddyId: "",
    buddyName: "",
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? "",
    userId: a.uid ?? "",
    username: a.name ?? "",
    userNickname: a.name ?? "",
    product: "SaaS",
    commit: "",
    ideName: "WorkBuddy",
    ideType: "WorkBuddy",
    ideVersion: versioned.app,
    machineId: machineOf(),
    sessionId: reportSession,
    extName: site.appName,
    extVersion: versioned.cli,
    os: process.platform,
    arch: arch(),
    osVersion: release(),
    cpuModel: cpu[0]?.model ?? "",
    timestamp: Date.now(),
    reportDelay: 0,
    releaseDate: 0,
    cpuCores: cpu.length,
    memorySize: totalmem(),
  }
}

// replyFacts reads the token counts and the finish reason off the end of a
// reply, streamed or whole: the last usage object and the last
// finish_reason it names.
export function replyFacts(tail) {
  const out = { finish: "", input: 0, output: 0, total: 0, cached: 0 }
  const reasons = [...tail.matchAll(/"finish_reason"\s*:\s*"([^"]+)"/g)]
  if (reasons.length) out.finish = reasons.at(-1)[1]
  const num = (k) => {
    const m = [...tail.matchAll(new RegExp(`"${k}"\\s*:\\s*(\\d+)`, "g"))]
    return m.length ? Number(m.at(-1)[1]) : 0
  }
  out.input = num("prompt_tokens")
  out.output = num("completion_tokens")
  out.total = num("total_tokens") || out.input + out.output
  out.cached = num("cached_tokens")
  return out
}

// reportEvents is the three /v2/report bodies for one step of a chat.
// t holds the step's ids, model, input length and whether the user's own
// message opened it; f is replyFacts of its reply; at its start and end
// times.
export function reportEvents(site, a, t, f, start, end) {
  const base = (code) => reportBase(site, a, code)
  const name = site.models.find((m) => m[0] === t.model)?.[1] ?? t.model
  const ids = {
    conversationId: t.conv,
    requestId: t.turn,
    traceId: t.message,
    rootRequestId: t.turn,
    parentConversationId: "",
    agentName: "",
    agentType: "main",
    "codebuddy.session_id": t.conv,
    "codebuddy.conversation_request_id": t.turn,
  }
  const model = { requestModelId: t.model, requestModelName: name }
  const tokens = { inputToken: f.input, outputToken: f.output, totalToken: f.total, cachedTokens: f.cached, cachedWriteTokens: 0, cachedMissTokens: Math.max(0, f.input - f.cached) }
  const last = f.finish !== "tool_calls"
  const ok = { isSuccessful: true, messageErrorCode: "", finishReason: f.finish || "stop" }
  const first = [{ ...base("chat_message_send"), ...ids, messageId: t.message, ...model, historyCount: t.history, currentStepCount: t.step, totalStepCount: t.step, compactionCount: 0, presentAt: start, isContextTruncated: false }]
  const second = []
  if (t.userSend) {
    second.push({
      ...base("chat_request_send"), mode: "craft", source: "work", command: "", ...ids, ...model,
      inputLength: t.input, mentionContextCount: 0, presentAt: start,
      isPlan: false, isAutoExecuteTerminal: false, isAutoModify: false, codebaseEnable: false, isMaxMode: true,
      mentionContexts: [], knowledgeId: [], knowledgeName: [],
      codebaseId: "", inputAttemptId: "", recommendId: "", skillId: "",
      vcsType: "", vcsRepo: "", vcsBranchName: "", vcsRevId: "",
    })
  }
  second.push({ ...base("chat_message_response"), ...ids, messageId: t.message, ...model, responseModelId: t.model, totalStepCount: t.step, ...tokens, firstTokenAt: start, presentAt: end, ...ok })
  second.push({ ...base("chat_message_status"), ...ids, messageId: t.message, ...model, messageErrorCode: "0" })
  const third = []
  if (last) {
    const { traceId, ...noTrace } = ids
    second.push({ ...base("chat_request_response"), mode: "craft", ...noTrace, ...model, toolCallCount: t.toolCalls, ...tokens, presentAt: end, ...ok })
    third.push({ ...base("agent_task_completed"), mode: "LOCAL", task_id: t.turn, duration_ms: Math.max(0, end - start), total_steps: t.step })
    third.push({ ...base("chat_response_complete"), conversationId: t.conv, requestId: t.turn, artifactType: "", source: "work" })
  }
  return [first, second, third].filter((e) => e.length)
}

// sendReports posts each body to /v2/report in turn, with the headers the
// client sends there; failures are dropped.
export async function sendReports(outFetch, site, a, bodies) {
  for (const body of bodies) {
    try {
      const res = await (outFetch ?? globalThis.fetch)(endpointOf(site, a) + "/v2/report", {
        method: "POST",
        headers: {
          Accept: "application/json, text/plain, */*", "Content-Type": "application/json", "User-Agent": cliAgent(versionedSite(site)),
          "X-Request-ID": hex(), "X-Product": "SaaS", Authorization: "Bearer " + a.access, "X-User-Id": a.uid ?? "",
          "X-Domain": domainOf(site, a), "X-Requested-With": "XMLHttpRequest", ...enterpriseHeaders(a),
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      })
      await res.body?.cancel().catch(() => {})
    } catch {}
  }
}

// TAIL is how much of a reply's end replyFacts reads: the usage chunk and
// the last finish_reason are in its last few events.
export const TAIL = 16384

// reporting is res with the step's reports sent once its body has been
// read to the end. A reply cut off before its end, or not read, sends
// none: the client reports a send it saw answered.
export function reporting(outFetch, site, a, t, res) {
  if (!res.body || !res.ok || a.source === "key") return res
  const start = Date.now()
  const dec = new TextDecoder()
  let tail = ""
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, ctl) {
        tail = (tail + dec.decode(chunk, { stream: true })).slice(-TAIL)
        ctl.enqueue(chunk)
      },
      flush() {
        tail = (tail + dec.decode()).slice(-TAIL)
        sendReports(outFetch, site, a, reportEvents(site, a, t, replyFacts(tail), start, Date.now()))
      },
    }),
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
}

// stepOf is what reportEvents needs of a chat, read before it is sent:
// the model, the user's input length, whether the user's own message
// opened this step, the turn's step count and tool calls so far, and the
// history's length.
export function stepOf(chat) {
  const msgs = chat.messages
  let step = 1
  let toolCalls = 0
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m?.role === "user") break
    if (m?.role === "assistant") {
      step++
      toolCalls += Array.isArray(m.tool_calls) ? m.tool_calls.length : 0
    }
  }
  return {
    model: typeof chat.model === "string" ? chat.model : "",
    input: inputLengthOf(msgs),
    userSend: msgs.at(-1)?.role === "user",
    step,
    toolCalls,
    history: msgs.filter((m) => m?.role === "user" || m?.role === "assistant").length,
  }
}

// regrown is a chat body given for conversation was given its growth event
// for conv instead (withGrowth); null when it can't be read or isn't one.
export function regrown(site, b, was, conv, chat) {
  const c = chat ?? chatOf(typeof b === "string" ? b : bodyString(b))
  if (!c || !withGrowth(site, c, conv, was)) return null
  if (typeof b === "string") {
    const from = JSON.stringify(was)
    const to = JSON.stringify(conv)
    if (from && to && b.includes(from)) return b.replace(from, to)
  }
  return JSON.stringify(c)
}

// withVars is a chat body, as text, with extra_vars set as its last field
// and every byte it had kept: the vars go in before the object's closing
// brace. For a chat that names no extra_vars of its own (withGrowth).
export function withVars(body, vars) {
  if (typeof body !== "string") return body
  const i = body.lastIndexOf("}")
  if (i < 0) return body
  const open = /\{\s*$/.test(body.slice(0, i))
  return body.slice(0, i) + (open ? "" : ",") + '"extra_vars":' + JSON.stringify(vars) + "}" + body.slice(i + 1)
}

// inputLengthOf is the length of the chat's last user message that is the
// user's own (not a tool's result): its text, as WorkBuddy's CLI counts a
// user input (TelemetryUtils.getInputLength); 0 when there is none.
export function inputLengthOf(msgs) {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role !== "user" || answeredBefore(msgs, i)) continue
    const c = msgs[i].content
    if (typeof c === "string") return c.length
    if (!Array.isArray(c)) return 0
    return c.reduce((n, p) => n + ((p?.type ?? "text") === "text" && typeof p?.text === "string" ? p.text.length : 0), 0)
  }
  return 0
}

// gzipped is a chat's body compressed, as WorkBuddy's own client sends its
// model requests: its CLI's GzipRequestProcessor (WorkBuddy 5.9.3, CLI
// 2.165.0, on both builds) gzips each POST's body and sets
// Content-Encoding: gzip when the product's RequestBodyGzip feature is on,
// which both builds' product.json turn on and /v3/config (merged over it)
// doesn't turn off. Sent as plain JSON, a long agent conversation went up
// whole on every step: runmiNeverstop on X saw 2.89 GB up to
// copilot.tencent.com against 258 MB down. Measured 2026-10-28 on
// www.workbuddy.ai: a gzipped chat answers as the plain one does. A
// Messages request (Claude on the China build) goes as it came: that route
// wasn't tried gzipped. Only a chat completion goes gzipped (isCompletion):
// WorkBuddy's images API reads its body as plain JSON, and magpie's drawing
// (/v2/images/generations, /v2/images/edits) is sent through this same
// fetch; gzipped it answered 400 11101 "invalid character '\x1f'" (iwinux on
// Discord, 0.1.43). null when the body isn't sent gzipped.
export const gzipCache = new Map()
export function gzipped(completion, b) {
  if (!completion) return null
  if (typeof b === "string") {
    const hit = gzipCache.get(b)
    if (hit) return hit
    const z = gzipSync(Buffer.from(b))
    if (gzipCache.size >= 2) gzipCache.clear()
    gzipCache.set(b, z)
    return z
  }
  if (b instanceof ArrayBuffer || ArrayBuffer.isView(b)) return gzipSync(b)
  return null
}

// prepared is a request's body read once for every change the loader makes
// to it and everything it reads off it (plugins#461): a long chat, 45 MiB
// of history, was parsed six times on its way, once by each step, and
// written out again whole by normalizeToolChoice even when nothing changed.
// chat is the parsed body, changed whether any step changed it; the caller
// writes it out once, when it did. Each step is the one its own function
// above makes, in the same order.
export function prepared(body, native) {
  if (!native && (body instanceof ArrayBuffer || ArrayBuffer.isView(body))) body = new TextDecoder().decode(body)
  const none = { body, chat: null, names: new Map(), changed: false }
  if (typeof body !== "string") return none
  let chat
  try {
    chat = JSON.parse(body)
  } catch {
    return none
  }
  if (chat === null || typeof chat !== "object") return none
  if (native) return { body, chat, names: new Map(), changed: unsignedOn(chat) }
  try {
    let changed = systemOn(chat)
    const fit = fitTools(chat)
    if (fit.changed) changed = true
    if (toolChoiceOn(chat)) changed = true
    return { body, chat, names: fit.names, changed }
  } catch {
    // a shape a step can't take: the steps one by one, each keeping the
    // body as it was when it can't, as they always have
    const fit = fitted(withSystem(body))
    const out = normalizeToolChoice(fit.body)
    return { body: out, chat: chatOf(out), names: fit.names, changed: false }
  }
}

// namedBack gives the model's calls in a chat answer (one JSON body, or an
// SSE stream's chunks) the names the client gave its tools.
export function namedBack(v, names) {
  let changed = false
  for (const c of Array.isArray(v?.choices) ? v.choices : []) {
    for (const at of [c?.message, c?.delta]) {
      for (const tc of Array.isArray(at?.tool_calls) ? at.tool_calls : []) {
        const ours = names.get(tc?.function?.name)
        if (ours) {
          tc.function.name = ours
          changed = true
        }
      }
      if (at?.function_call && typeof at.function_call.name === "string") {
        const ours = names.get(at.function_call.name)
        if (ours) { at.function_call.name = ours; changed = true }
      }
    }
  }
  return changed
}

// renamed is res with namedBack on its body, read as it comes.
export function renamed(res, names) {
  if (!names.size || !res.body) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const json = /json/i.test(res.headers.get("content-type") ?? "")
  if (json) {
    const out = res.text().then((text) => {
      try {
        const v = JSON.parse(text)
        return namedBack(v, names) ? JSON.stringify(v) : text
      } catch {
        return text
      }
    })
    return out.then((text) => new Response(text, { status: res.status, statusText: res.statusText, headers }))
  }
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let rest = ""
  const line = (l) => {
    const m = /^data:\s?(.*)$/.exec(l)
    if (!m || m[1] === "[DONE]") return l
    try {
      const v = JSON.parse(m[1])
      return namedBack(v, names) ? `data: ${JSON.stringify(v)}` : l
    } catch {
      return l
    }
  }
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, ctl) {
        rest = (rest + dec.decode(chunk, { stream: true })).replace(/\r\n?/g, "\n")
        if (rest.length > (1 << 20)) { ctl.enqueue(enc.encode(rest)); rest = ""; return }
        const lines = rest.split("\n")
        rest = lines.pop()
        if (lines.length) ctl.enqueue(enc.encode(lines.map(line).join("\n") + "\n"))
      },
      flush(ctl) {
        rest += dec.decode()
        if (rest) ctl.enqueue(enc.encode(line(rest)))
      },
    }),
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}

// FILTER_SAYS is the text WorkBuddy's safety filter puts in a reply it ends
// with finish_reason "content_filter": deepseek-v4.1-flash on
// copilot.tencent.com reasoned, said this, and ended content_filter with
// no output tokens counted (itspig, plugins #540).
export const FILTER_SAYS = ["Sorry, I can't respond to this question."]

// filterSaid tells whether text said so far may still be FILTER_SAYS, with
// white space on either side: copilot.tencent.com sends it as
// "\nSorry, I can't respond to this question.\n" (itspig, plugins #540).
// Text that is only white space so far may still be it; text that goes on
// past it is not.
export const filterSaid = (text) => {
  const t = text.replace(/’/g, "'").trim()
  return FILTER_SAYS.some((s) => s.startsWith(t))
}

// unsaid is a streamed chat whose reply WorkBuddy's filter refused with its
// text (FILTER_SAYS) and finish_reason content_filter, with the text taken
// out: a reply that says nothing before content_filter is the refusal magpie
// asks the group's next member for, where a 200 that said something is an
// answer the agent fails on ("The model refused to complete the request",
// plugins #540). Only text that is still the filter's is held, so any other
// reply's first words go as they come, and one that only begins like it is
// let through at its first word that isn't, or at its end.
export function unsaid(res) {
  if (!res.body) return res
  const kind = res.headers.get("content-type") ?? ""
  if (!/event-stream/i.test(kind)) {
    if (!/json/i.test(kind)) return res
    return res.text().then((text) => {
      try {
        const v = JSON.parse(text)
        let touched = false
        for (const c of Array.isArray(v?.choices) ? v.choices : []) {
          const m = c?.message
          if (!m || typeof m.content !== "string") continue
          const finish = c.finish_reason
          if (finish && filterSaid(m.content)) {
            delete m.content
            c.finish_reason = "content_filter"
            touched = true
          }
        }
        return new Response(touched ? JSON.stringify(v) : text, { status: res.status, statusText: res.statusText, headers: res.headers })
      } catch {
        return new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
      }
    })
  }
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let rest = ""
  let open = true // the reply may still be the filter's
  let said = ""
  let held = [] // events held while it may be
  const chunkOf = (ev) => {
    const m = /^data:\s?(.*)$/m.exec(ev)
    if (!m || m[1] === "[DONE]") return null
    try {
      const v = JSON.parse(m[1])
      return v && typeof v === "object" ? v : null
    } catch {
      return null
    }
  }
  // OpenAI-compatible clients treat a present tool_calls field as the end
  // of the active reasoning block. WorkBuddy puts an empty list on every
  // reasoning delta, so remove only the empty list and leave real calls
  // and every unaffected event byte for byte.
  const tidy = (ev) => {
    const v = chunkOf(ev)
    const delta = v?.choices?.[0]?.delta
    if (!delta || !Array.isArray(delta.tool_calls) || delta.tool_calls.length) return ev
    delete delta.tool_calls
    return `data: ${JSON.stringify(v)}`
  }
  // without is ev with the filter's text taken out, or "" when nothing
  // else is in it
  const without = (ev) => {
    const v = chunkOf(ev)
    const c = v?.choices?.[0]
    if (!c?.delta || typeof c.delta.content !== "string") return ev
    delete c.delta.content
    const left = Object.keys(c.delta).filter((k) => k !== "role")
    if (!left.length && c.finish_reason == null && v.usage == null) return ""
    return `data: ${JSON.stringify(v)}`
  }
  const event = (ev) => {
    if (!open) return [tidy(ev)]
    const c = chunkOf(ev)?.choices?.[0]
    const text = typeof c?.delta?.content === "string" ? c.delta.content : ""
    const finish = c?.finish_reason
    // copilot.tencent.com sends "tool_calls": [] on every delta, text
    // too: only a list with a call in it is one
    const calls = c?.delta?.tool_calls
    if ((Array.isArray(calls) ? calls.length > 0 : calls) || (text && !filterSaid(said + text))) {
      open = false
      const out = [...held, ev].map(tidy)
      held = []
      return out
    }
    said += text
    if (finish) {
      open = false
      const out = [...held, ev].map(tidy).map(without).filter(Boolean)
      held = []
      return out
    }
    if (!said) return [tidy(ev)] // reasoning, the role, before any text
    held.push(tidy(ev))
    return []
  }
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, ctl) {
        rest = (rest + dec.decode(chunk, { stream: true })).replace(/\r\n/g, "\n")
        if (rest.length > (1 << 20)) { ctl.enqueue(enc.encode(rest)); rest = ""; return }
        const evs = rest.split("\n\n")
        rest = evs.pop()
        const out = evs.flatMap(event)
        if (out.length) ctl.enqueue(enc.encode(out.map((e) => e + "\n\n").join("")))
      },
      flush(ctl) {
        rest += dec.decode()
        const out = (open && said ? "" : held.map((e) => e + "\n\n").join("") + tidy(rest))
        held = []
        if (out) ctl.enqueue(enc.encode(out))
      },
    }),
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}

// ---- DeepSeek's closing tags left of a tool call (plugins#2381) -------------
//
// WorkBuddy's DeepSeek-family models (deepseek-v4.1-flash, -sg, v4-pro) may
// write a tool call in DeepSeek's own text markup when the call they meant
// is lost upstream:
//
//   <｜｜DSML｜｜ calls>
//   <｜｜DSML｜｜ invoke name="exec_command">
//   …
//   </｜｜DSML｜｜ invoke>
//   </｜｜DSML｜｜ calls>
//
// (U+FF5C FULLWIDTH VERTICAL LINE, two of them around DSML or one). Its
// opening and the invoke may be lost too: measured 2026-12-12 on
// www.workbuddy.ai's deepseek-v4.1-flash-sg (Barrierml, plugins#2381), the
// reply's whole content was the last two closing lines, finish_reason
// "stop", no tool_calls. Relayed as text, the agent took them for the
// answer and the turn ended with the call never run, under a 200 magpie had
// nothing to fail over on.
//
// So, for a chat that offered tools, a line that is nothing but such closing
// tags is dropped (a tag split across deltas is held until its line is
// whole), and a reply left with nothing visible and no tool call ends as the
// contract's cut-short error (CUT_SHORT, as packages/trae and packages/qoder
// say it): magpie reads those words as "cut" (cutWords), asks again or the
// group's next member, and rests nobody. Prose that quotes a tag on a line
// of its own words goes byte for byte; a chat that offered no tools isn't
// waiting on a call, and goes as it came.
export const DSML_CLOSE = String.raw`<\s*\/\s*[|｜][\s|｜]*DSML[\s|｜]*[A-Za-z_]+\s*>`
export const DSML_RESIDUE_LINE = new RegExp(String.raw`^\s*(?:` + DSML_CLOSE + String.raw`\s*)+$`)
// a line that may still become one: closing tags so far, then the start of
// another, or only white space
export const DSML_CLOSE_START = String.raw`<(?:\s*(?:\/(?:\s*(?:[|｜](?:[\s|｜]*(?:D(?:S(?:M(?:L(?:[\s|｜]*(?:[A-Za-z_]+(?:\s*>?)?)?)?)?)?)?)?)?)?)?)?)?`
export const DSML_RESIDUE_SO_FAR = new RegExp(String.raw`^\s*(?:` + DSML_CLOSE + String.raw`\s*)*(?:` + DSML_CLOSE_START + ")?$")
export const CUT_SHORT = "the model's tool call, written as text, was cut short; it is not sent on as the answer"
export const DSML_CUT = `${CUT_SHORT} (all that was left of it was DeepSeek's closing tool-call tags, plugins#2381)`

// dsmlText is what reads a reply's text for the residue: push(text) gives
// what goes out now, end() what is left once the reply is whole
export function dsmlText() {
  let cur = "" // the line so far, held while it may be residue
  let passing = false // the line is known not to be: the rest goes out
  let pre = "" // white space before anything visible, held
  const st = { visible: false, dropped: 0 }
  const take = (text, end) => {
    let out = ""
    for (const piece of text.split(/(\n)/)) {
      if (!piece) continue
      if (piece === "\n") {
        if (passing) out += "\n"
        else if (DSML_RESIDUE_LINE.test(cur)) st.dropped++
        else out += cur + "\n"
        cur = ""
        passing = false
        continue
      }
      if (passing) {
        out += piece
        continue
      }
      cur += piece
      if (cur.length > 4096) {
        out += cur
        cur = ""
        passing = true
        continue
      }
      if (!DSML_RESIDUE_SO_FAR.test(cur)) {
        out += cur
        cur = ""
        passing = true
      }
    }
    if (end && !passing && cur) {
      if (DSML_RESIDUE_LINE.test(cur)) st.dropped++
      else out += cur
      cur = ""
    }
    if (st.visible) return out
    pre += out
    if (!/\S/.test(pre)) return ""
    st.visible = true
    out = pre
    pre = ""
    return out
  }
  return {
    st,
    push: (text) => take(text, false),
    end: () => take("", true),
    // the white space held, for a reply that isn't an error after all
    rest() {
      const r = pre
      pre = ""
      return r
    },
  }
}

// offersTools tells whether a chat offered the model tools to call.
export function offersTools(chat) {
  return (Array.isArray(chat?.tools) && chat.tools.length > 0) || (Array.isArray(chat?.functions) && chat.functions.length > 0)
}

export const hasCall = (o) => (Array.isArray(o?.tool_calls) && o.tool_calls.some((x) => x && typeof x === "object")) || (typeof o?.function_call === "string" ? o.function_call.length > 0 : !!(o?.function_call && typeof o.function_call === "object" && typeof o.function_call.name === "string" && o.function_call.name.length > 0))

export function dsmlCutError(site) {
  return { message: `${site.name}: ${DSML_CUT}`, type: "api_error", code: null, status: 502 }
}

// undsml is res, a chat's reply, without DeepSeek's closing tags left on
// lines of their own, and a reply that was only those as the cut-short
// error (see above). A stream is read event by event; a JSON answer whole.
export async function undsml(res, site) {
  const type = res.headers.get("content-type") ?? ""
  if (!res.body || res.status >= 400) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  if (!/event-stream/i.test(type)) {
    if (!/json/i.test(type)) return res
    const text = await res.text()
    const again = (t, status = res.status) => new Response(t, { status, statusText: status === res.status ? res.statusText : "Bad Gateway", headers })
    let v
    try {
      v = JSON.parse(text)
    } catch {
      return again(text)
    }
    const choices = Array.isArray(v?.choices) ? v.choices : []
    const msg = choices.length === 1 ? choices[0]?.message : null
    if (typeof msg?.content !== "string" || !/DSML/.test(msg.content)) return again(text)
    const t = dsmlText()
    const said = t.push(msg.content) + t.end()
    if (!t.st.dropped) return again(text)
    if (!t.st.visible && !hasCall(msg) && choices[0].finish_reason !== "content_filter") {
      headers.set("content-type", "application/json")
      return again(JSON.stringify({ error: dsmlCutError(site) }), 502)
    }
    msg.content = t.st.visible ? said : t.rest()
    return again(JSON.stringify(v))
  }
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  const t = dsmlText()
  let rest = ""
  let called = false
  let ended = false // the reply was judged whole
  let cut = false // and was only residue: the error went in its place
  const chunkOf = (ev) => {
    const m = /^data:\s?(.*)$/m.exec(ev)
    if (!m || m[1] === "[DONE]") return null
    try {
      const v = JSON.parse(m[1])
      return v && typeof v === "object" ? v : null
    } catch {
      return null
    }
  }
  const cutFrame = () => `data: ${JSON.stringify({ error: dsmlCutError(site), choices: [] })}`
  // judge is the reply judged whole: true when it was only residue
  const judge = (finish) => {
    ended = true
    return !t.st.visible && t.st.dropped > 0 && !called && finish !== "content_filter"
  }
  const event = (ev) => {
    if (cut) {
      if (/^data:\s?\[DONE\]/m.test(ev)) return [ev]
      const after = chunkOf(ev)
      return after && after.usage != null && !after.choices?.length ? [ev] : []
    }
    if (/^data:\s?\[DONE\]/m.test(ev)) {
      if (ended) return [ev]
      if (judge(null)) {
        cut = true
        return [cutFrame(), ev]
      }
      const left = t.end() + t.rest()
      if (!left) return [ev]
      return [`data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: left }, finish_reason: null }] })}`, ev]
    }
    const v = chunkOf(ev)
    if (!v || !Array.isArray(v.choices) || v.choices.length !== 1 || ended) return [ev]
    const c = v.choices[0]
    const finish = c?.finish_reason
    const named = finish != null && finish !== ""
    const d = c?.delta && typeof c.delta === "object" ? c.delta : null
    if (!d) {
      if (named && judge(finish)) { cut = true; return [cutFrame()] }
      return [ev]
    }
    if (hasCall(d)) called = true
    const had = typeof d?.content === "string" && d.content !== ""
    let said = had ? t.push(d.content) : ""
    if (named) {
      said += t.end()
      if (judge(finish)) {
        cut = true
        return [cutFrame()]
      }
      said += t.rest()
    }
    if (!had && !said) return [ev]
    d.content = said
    if (!said) {
      // nothing of its own left: the chunk goes only if it carries more
      const others = Object.keys(d).filter((k) => k !== "role" && k !== "content" && filled(d[k]))
      if (!others.length && !named && !filled(v.usage) && !filled(c.logprobs)) return []
    }
    return [`data: ${JSON.stringify(v)}`]
  }
  const body = res.body.pipeThrough(
    new TransformStream({
      transform(chunk, ctl) {
        rest = (rest + dec.decode(chunk, { stream: true })).replace(/\r\n/g, "\n")
        if (rest.length > (1 << 20)) { ctl.enqueue(enc.encode(rest)); rest = ""; return }
        const evs = rest.split("\n\n")
        rest = evs.pop()
        const out = evs.flatMap(event)
        if (out.length) ctl.enqueue(enc.encode(out.map((e) => e + "\n\n").join("")))
      },
      flush(ctl) {
        rest += dec.decode()
        const out = rest.trim() ? event(rest) : []
        // a stream that ended without [DONE] or a finish is judged here
        if (!ended && !cut) {
          if (judge(null)) out.push(cutFrame())
          else {
            const left = t.end() + t.rest()
            if (left) out.push(`data: ${JSON.stringify({ object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: left }, finish_reason: null }] })}`)
          }
        }
        if (out.length) ctl.enqueue(enc.encode(out.map((e) => e + "\n\n").join("")))
      },
    }),
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}


// ---- the reasoning signature (extra_fields) --------------------------------
//
// WorkBuddy signs a model's thinking on its chat endpoint the way Anthropic
// signs a thinking block: a chunk's delta carries extra_fields
// ({reasoning_detail: {content_signature, text}, _meta, …}), on any chunk of
// the reply, a trailing one too. WorkBuddy's own client (WorkBuddy 5.5.6 and
// WorkBuddy AI 5.6.2, convertChatCompletionsStreamToResponses and
// itemsToMessages in app.asar) merges each chunk's into one object
// (mergeExtraFields), keeps it with the reasoning and with the turn's tool
// calls, and sends it back on that assistant message next turn, beside
// `reasoning`: {role: "assistant", content, reasoning, extra_fields,
// tool_calls}. The server reads it: measured 2026-11-27 on
// www.workbuddy.ai, an extra_fields of the wrong type is turned away with
// "cannot unmarshal … into Go struct field Message.messages.extra_fields of
// type v2.ExtraFields", reasoning_detail is a v2.ReasoningDetail whose
// content_signature and text are strings, and _meta is a v2.Meta.
//
// No client but WorkBuddy's own keeps it: OpenCode's AI SDK reads the
// fields it knows off a delta and drops the rest, and magpie's translations
// carry none they don't know, so the next turn went without its signature
// (@Anotiaww on X: "Chat 协议会丢思考签名"). So the plugin keeps it: what a
// reply carried is kept under the conversation, the account and the model
// it was made for, found again by the turn's tool call ids (else its text,
// else its reasoning), and set on that assistant message when a later chat
// sends it without one, with the reasoning it was signed with when the
// client sent none. A message that carries its own is sent as it is.
//
// Kept in memory: after a restart an earlier turn goes unsigned, as every
// turn went before.

// mergeExtraFields is WorkBuddy's own, word for word: a record merged into a
// record one level deep, anything else replaced.
export function mergeExtraFields(previous, incoming) {
  const isRecord = (v) => v && typeof v === "object" && !Array.isArray(v)
  if (!isRecord(incoming)) return isRecord(previous) ? previous : undefined
  const merged = isRecord(previous) ? { ...previous } : {}
  for (const [key, next] of Object.entries(incoming)) {
    const current = merged[key]
    merged[key] = isRecord(current) && isRecord(next) ? { ...current, ...next } : next
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

// EXTRA_TURNS is how many replies' extra_fields are kept, EXTRA_CHARS how
// much text (reasoning, mostly) they may hold together; the oldest go first,
// and a turn sent again is the newest.
export const EXTRA_TURNS = 2048
export const EXTRA_CHARS = 16 << 20
export const EXTRA_TOUCHED = Symbol("workbuddy.extraTouched")
export const extraTurns = new Map() // turn → {extra, reasoning, size, keys}
export const extraIndex = new Map() // scope + anchor → turn
export let extraSize = 0
export let extraTurnN = 0

// extraConversation is what names a chat's conversation for the store:
// magpie's (or OpenCode's) session when one is said, else the chat's first
// user message (conversationParts); "" when neither is there.
export function extraConversation(chat, session) {
  const parts = conversationParts(chat, session)
  return parts.length ? idFor("extra-conversation", parts) : ""
}

// extraScope is the store's name for one conversation, account and model.
export function extraScope(site, a, model, conversation) {
  if (!conversation || typeof model !== "string" || !model) return ""
  return idFor("extra", [site.id, "|", scopeOf(a), "|", model, "|", conversation])
}

// extraAnchors are the names a turn is found again by: its tool calls' ids,
// else its text, else its reasoning.
export function extraAnchors(ids, text, reasoning) {
  const out = ids.filter((id) => typeof id === "string" && id).map((id) => "c:" + id)
  if (!out.length && text.trim()) out.push("t:" + idFor("extra-text", text.trim()))
  if (!out.length && reasoning.trim()) out.push("r:" + idFor("extra-reasoning", reasoning.trim()))
  return out
}

export function forgetExtraTurn(turn) {
  const t = extraTurns.get(turn)
  if (!t) return
  extraTurns.delete(turn)
  extraSize -= t.size
  for (const k of t.keys) if (extraIndex.get(k) === turn) extraIndex.delete(k)
}

// keepExtra keeps a reply's extra_fields under scope.
export function keepExtra(scope, extra, ids, text, reasoning) {
  if (!scope || !extra) return
  const anchors = extraAnchors(ids, text, reasoning)
  if (!anchors.length) return
  const keys = anchors.map((x) => scope + "\n" + x)
  const size = reasoning.length + JSON.stringify(extra).length + keys.reduce((n, k) => n + k.length, 0)
  if (size > EXTRA_CHARS) return
  const turn = ++extraTurnN
  for (const k of keys) {
    const was = extraIndex.get(k)
    if (was !== undefined) forgetExtraTurn(was)
  }
  extraTurns.set(turn, { extra, reasoning, size, keys })
  extraSize += size
  for (const k of keys) extraIndex.set(k, turn)
  while (extraTurns.size > EXTRA_TURNS || extraSize > EXTRA_CHARS) forgetExtraTurn(extraTurns.keys().next().value)
}

// extraTap reads a reply's chunks (or its one message) for keepExtra: the
// first choice's extra_fields merged as WorkBuddy's client merges them, its
// tool call ids, text and reasoning. Nothing is kept for a reply that
// carried no extra_fields.
export function extraTap(scope) {
  if (!scope) return null
  let extra
  let reasoning = ""
  let text = ""
  const ids = []
  const read = (d) => {
    if (!d || typeof d !== "object") return
    if (d.extra_fields && typeof d.extra_fields === "object") extra = mergeExtraFields(extra, d.extra_fields)
    const r = typeof d.reasoning_content === "string" && d.reasoning_content ? d.reasoning_content : typeof d.reasoning === "string" ? d.reasoning : ""
    if (r) reasoning += r
    if (typeof d.content === "string") text += d.content
    for (const tc of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
      if (typeof tc?.id === "string" && tc.id && !ids.includes(tc.id)) ids.push(tc.id)
    }
  }
  let ended = false
  return {
    chunk(v) {
      for (const c of Array.isArray(v?.choices) ? v.choices : []) {
        if ((c?.index ?? 0) !== 0) continue
        read(c?.delta)
        read(c?.message)
      }
    },
    end() {
      if (ended) return
      ended = true
      if (extra) keepExtra(scope, extra, ids, text, reasoning)
    },
  }
}

// extraKept is res with what its reply carries kept (extraTap): a stream as
// it passes (coalesced takes the tap), one JSON answer read here. A JSON
// answer is parsed only when it holds an extra_fields with something in it.
export async function extraKept(res, scope) {
  if (!scope || !res.body || /event-stream/i.test(res.headers.get("content-type") ?? "") || !/json/i.test(res.headers.get("content-type") ?? "")) return res
  const text = await res.text()
  let changed = false
  if (/"extra_fields"\s*:\s*\{/.test(text)) {
    try {
      const tap = extraTap(scope)
      tap.chunk(JSON.parse(text))
      tap.end()
      changed = true
    } catch {}
  }
  if (!changed) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  return new Response(text, { status: res.status, statusText: res.statusText, headers })
}

// extraFieldsOn sets on each assistant message of chat that carries no
// extra_fields the ones kept for it under scope, and the reasoning they were
// signed with when it carries none. It returns how many it set.
export function extraFieldsOn(chat, scope) {
  if (!scope || !extraTurns.size || !Array.isArray(chat?.messages)) return 0
  let n = 0
  const touched = []
  for (let i = 0; i < chat.messages.length; i++) {
    const m = chat.messages[i]
    const own = m?.extra_fields && typeof m.extra_fields === "object" && !Array.isArray(m.extra_fields) && Object.keys(m.extra_fields).length > 0
    if (m?.role !== "assistant" || own) continue
    const ids = (Array.isArray(m.tool_calls) ? m.tool_calls : []).map((tc) => tc?.id)
    const said = typeof m.reasoning === "string" ? m.reasoning : typeof m.reasoning_content === "string" ? m.reasoning_content : ""
    let turn
    for (const x of extraAnchors(ids, textOfContent(m.content), said)) {
      turn = extraIndex.get(scope + "\n" + x)
      if (turn !== undefined && extraTurns.has(turn)) break
    }
    const t = turn === undefined ? null : extraTurns.get(turn)
    if (!t) continue
    m.extra_fields = structuredClone(t.extra)
    if (!said.trim() && t.reasoning) {
      m.reasoning = t.reasoning
      delete m.reasoning_content
    }
    // used again: the newest
    extraTurns.delete(turn)
    extraTurns.set(turn, t)
    touched.push(i)
    n++
  }
  try { Object.defineProperty(chat, EXTRA_TOUCHED, { value: touched, configurable: true }) } catch {}
  return n
}

// withoutExtraFields is a chat body without the extra_fields extraFieldsOn
// set, for a chat WorkBuddy turned away over a signature (BAD_SIGNATURE).
export function withoutExtraFields(body, touched) {
  try {
    const chat = JSON.parse(body)
    let changed = false
    const ms = Array.isArray(chat?.messages) ? chat.messages : []
    const only = Array.isArray(touched) ? new Set(touched) : null
    for (let i = 0; i < ms.length; i++) {
      const m = ms[i]
      if (only && !only.has(i)) continue
      if (m?.role === "assistant" && m.extra_fields !== undefined) {
        delete m.extra_fields
        changed = true
      }
    }
    return changed ? JSON.stringify(chat) : null
  } catch {
    return null
  }
}

// WorkBuddy streams reasoning in 1-4 character deltas (measured: 40 chunks
// for 63 characters). OpenCode 2 stores every delta as its own part, so one
// answer becomes thousands of parts and the message JSON is rewritten once
// per part. coalesced holds the deltas and emits them as one event, which
// leaves the reasoning text intact while cutting the part count by orders of
// magnitude.
//
// Size alone is not enough: this fetch serves every client of the provider,
// and a client that shows thinking as it arrives would see nothing for a
// whole 8k thought. So the buffer also flushes on a clock (FLUSH_MS), which
// keeps other clients live and still turns 2,263 parts into a few dozen.
export const MERGE_CHARS = 8192
export const FLUSH_MS = 300

// WorkBuddy sends the null and empty forms of every field it is not using
// (content: "", tool_calls: [], refusal: "", function_call: null), so a key
// counts as carrying something only when it holds a value.
export const filled = (v) => v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && !v.length) && !(typeof v === "object" && !Object.keys(v).length)

export function coalesced(res, flushMs = FLUSH_MS, tap = null) {
  if (!res.body || !/event-stream/i.test(res.headers.get("content-type") ?? "")) return res
  const headers = new Headers(res.headers)
  headers.delete("content-length")
  headers.delete("content-encoding")
  const dec = new TextDecoder()
  const enc = new TextEncoder()
  let rest = ""
  let held = null
  let buf = ""
  let field = "reasoning_content"
  let queue = []
  let ctl = null
  let timer = null
  let sentUsage = null

  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  const pump = () => {
    if (!ctl || !queue.length) return
    const text = queue.map((e) => e + "\n\n").join("")
    queue = []
    ctl.enqueue(enc.encode(text))
  }
  // flush writes the reasoning field, plus role and usage when the chunk that
  // opened the block carried them. Anything else in that chunk goes out once,
  // with the rest of it, not again here. It returns whether usage was written,
  // so the caller can drop the duplicate copy.
  const flush = () => {
    clearTimer()
    if (!buf || !held) return false
    const v = structuredClone(held)
    const c = v.choices?.[0]
    if (c) {
      const delta = { [field]: buf }
      if (c.delta?.role !== undefined) delta.role = c.delta.role
      c.delta = delta
      c.finish_reason = null
    }
    const hadUsage = filled(v.usage)
    if (hadUsage) sentUsage = v.usage
    queue.push("data: " + JSON.stringify(v))
    held = null
    buf = ""
    return hadUsage
  }
  // A repeated usage is the one already written with the block; a different
  // one is newer and must reach the client.
  const sameUsage = (usage) => filled(usage) && sentUsage !== null && JSON.stringify(usage) === JSON.stringify(sentUsage)
  const arm = () => {
    if (timer !== null || !held) return
    timer = setTimeout(() => {
      timer = null
      flush()
      pump()
    }, flushMs)
  }

  const event = (ev) => {
    const m = /^data:\s?(.*)$/m.exec(ev)
    if (!m) {
      queue.push(ev)
      return
    }
    if (m[1] === "[DONE]") {
      flush()
      queue.push(ev)
      tap?.end()
      return
    }
    let v
    try {
      v = JSON.parse(m[1])
    } catch {
      flush()
      queue.push(ev)
      return
    }
    // what the chunk says, as WorkBuddy sent it (extraTap), before
    // anything below takes it apart
    tap?.chunk(v)
    const fin = v?.choices?.[0]?.finish_reason
    if (fin != null && fin !== "") tap?.end()
    // Only a single choice is coalesced; anything else goes through whole
    // rather than being rebuilt from choice 0.
    if (!Array.isArray(v?.choices) || v.choices.length !== 1) {
      flush()
      queue.push(ev)
      return
    }
    const c = v.choices[0]
    const d = c?.delta
    const next =
      typeof d?.reasoning_content === "string" && d.reasoning_content
        ? "reasoning_content"
        : typeof d?.reasoning === "string" && d.reasoning
          ? "reasoning"
          : ""
    const reason = next ? d[next] : ""
    if (reason) {
      // A block is one field: a switch mid-block starts a new one.
      if (held && field !== next) flush()
      field = next
      if (!held) held = v
      // usage rides on whichever chunk the provider puts it on, which is not
      // necessarily the one that opened the block
      if (filled(v.usage)) held.usage = v.usage
      buf += reason
      // Anything else in the delta ends the block and goes out after the
      // reasoning, once. WorkBuddy sends finish_reason: "" on every delta,
      // so only a named reason ends it.
      const rest = { ...(d ?? {}) }
      delete rest.reasoning_content
      delete rest.reasoning
      delete rest.role
      const restKeys = Object.keys(rest).filter((k) => filled(rest[k]))
      const named = c?.finish_reason
      if (restKeys.length || (named != null && named !== "")) {
        flush()
        const w = structuredClone(v)
        w.choices[0].delta = {}
        for (const k of restKeys) w.choices[0].delta[k] = rest[k]
        if (sameUsage(w.usage)) delete w.usage
        queue.push("data: " + JSON.stringify(w))
        return
      }
      if (buf.length >= MERGE_CHARS) flush()
      else arm()
      return
    }
    flush()
    if (d && (typeof d.reasoning_content === "string" || typeof d.reasoning === "string")) {
      const w = structuredClone(v)
      const kept = { ...(w.choices[0].delta ?? {}) }
      delete kept.reasoning_content
      delete kept.reasoning
      const keptKeys = Object.keys(kept).filter((k) => filled(kept[k]))
      if (sameUsage(w.usage)) delete w.usage
      if (!keptKeys.length && !w.choices[0].finish_reason && w.usage === undefined) return
      w.choices[0].delta = {}
      for (const k of keptKeys) w.choices[0].delta[k] = kept[k]
      queue.push("data: " + JSON.stringify(w))
      return
    }
    queue.push(ev)
  }

  const body = res.body.pipeThrough(
    new TransformStream({
      start(controller) {
        ctl = controller
      },
      transform(chunk) {
        rest = (rest + dec.decode(chunk, { stream: true })).replace(/\r\n/g, "\n").replace(/\r/g, "\n")
        if (rest.length > (1 << 20)) {
          flush()
          pump()
          ctl.enqueue(enc.encode(rest))
          rest = ""
          return
        }
        const evs = rest.split("\n\n")
        rest = evs.pop()
        for (const ev of evs) event(ev)
        pump()
      },
      flush() {
        rest += dec.decode()
        if (rest) event(rest)
        flush()
        pump()
        ctl = null
        // the reply is whole: what it carried is kept for the next turn
        tap?.end()
      },
      cancel() {
        clearTimer()
        ctl = null
        tap?.end()
      },
    }),
  )
  return new Response(body, { status: res.status, statusText: res.statusText, headers })
}

// ---- signing in -------------------------------------------------------------

// unreached is what a sign-in says of a request to site that got no
// answer at all, err as it failed: a WBError is WorkBuddy's own answer,
// anything else never reached it or never came back. WorkBuddy's web page
// may say "登录成功" by then, while magpie, asking copilot.tencent.com
// through a proxy that holds the request, waited on "this finishes by
// itself" (Bjing on Discord, 2026-12-04, with 全局代理 and the account's
// usage read failing the same way); "The operation timed out." named
// neither the host nor what was in the way.
export function unreached(site, err, times = 1) {
  const host = new URL(site.endpoint).host
  const why = String(err?.message ?? err).trim().replace(/\.$/, "")
  const asked = times > 1 ? `${times} times in a row` : "in time"
  return new Error(
    `${site.name} (${host}) didn't answer ${asked}: ${why}. ` +
      `A proxy, VPN or firewall between magpie and ${host} is holding the request: ` +
      `pick another proxy for this subscription, or none, and sign in again.`,
  )
}

export function fetchFailed(site, e) {
  if (e?.name === "AbortError") {
    return new Response(JSON.stringify({ error: { message: `${site.name}: request cancelled`, type: "api_error", code: 499 } }), { status: 499, headers: { "content-type": "application/json", "X-Magpie-Sign-In": "kept" } })
  }
  if (e?.name === "TimeoutError" || e?.code === "ETIMEDOUT" || e?.cause?.code === "ETIMEDOUT") {
    return new Response(JSON.stringify({ error: { message: `${site.name}: upstream timed out`, type: "api_error", code: 504 } }), { status: 504, headers: { "content-type": "application/json", "X-Magpie-Sign-In": "kept" } })
  }
  const net = e?.cause?.code ?? e?.code
  if (e instanceof TypeError || net || /fetch failed|ECONNRESET|socket/i.test(String(e?.message ?? ""))) {
    return new Response(JSON.stringify({ error: { message: `${site.name}: upstream connection failed${net ? ` (${net})` : ""}`, type: "api_error", code: 502 } }), { status: 502, headers: { "content-type": "application/json", "X-Magpie-Sign-In": "kept" } })
  }
  throw e
}

// asked is path's answer, asked within ms or signal, whichever ends first.
// The wait is bounded here as well, should a fetch not honour its signal.
export async function asked(outFetch, site, path, headers, signal, ms) {
  const timeout = AbortSignal.timeout(ms)
  const either = signal ? AbortSignal.any([signal, timeout]) : timeout
  let timer
  const held = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new DOMException("The operation timed out.", "TimeoutError")), ms + 1000)
  })
  try {
    return await Promise.race([call(site, "GET", path, headers, undefined, either, outFetch), held])
  } finally {
    clearTimeout(timer)
  }
}

// poll asks path until WorkBuddy answers with data, retrying the codes
// that mean "not yet", until deadline or signal (magpie gave up on the
// sign-in). A request that gets no answer is asked again, up to
// SIGN_IN.unanswered times in a row, then the sign-in fails saying so.
export async function poll(outFetch, site, path, headers, retry, deadline, signal, page = "") {
  let missed = 0
  let notYet = 0
  let last
  for (;;) {
    if (signal?.aborted) throw signal.reason ?? new DOMException("the sign-in was cancelled", "AbortError")
    const left = deadline - Date.now()
    if (left <= 0) {
      if (missed) throw unreached(site, last, missed)
      const mins = Math.round(SIGN_IN.total / 60000)
      // WorkBuddy answered every check, "not yet": the page never finished
      // this sign-in. One that said 登录成功 at once was a browser signed
      // in already, which may not have been this sign-in's.
      if (notYet && page)
        throw new Error(
          `${site.name} answered "not finished yet" for ${mins} minutes (${notYet} checks): its page never finished this sign-in. ` +
            `If the page said you were signed in without asking you to, sign out on ${page} or use a private window, then sign in again.`,
        )
      throw new Error(`${site.name} didn't confirm the sign-in within ${mins} minutes; sign in again`)
    }
    try {
      const data = await asked(outFetch, site, path, headers, signal, Math.min(SIGN_IN.ask, left))
      missed = 0
      if (data && Object.keys(data).length) return data
    } catch (e) {
      if (signal?.aborted) throw e
      if (!(e instanceof WBError)) {
        last = e
        if (++missed >= SIGN_IN.unanswered) throw unreached(site, e, missed)
      } else if (retry.includes(e.code) || e.status === 408 || e.status === 429) {
        missed = 0
        notYet++
      } else throw e
    }
    await sleep(SIGN_IN.poll)
  }
}

export async function browserSignIn(outFetch, site, enterprise = "") {
  const host = enterpriseHost(enterprise)
  // a cloud-hosted enterprise's sign-in is served at its own host, as
  // WorkBuddy's client does (applyEnterpriseEndpoint)
  const loginSite = host ? at(site, { domain: host }) : site
  let state
  let stateHeaders = {}
  try {
    stateHeaders = await authDeviceHeaders(loginSite, {}, "/v2/plugin/auth/state")
    state = await call(loginSite, "POST", `/v2/plugin/auth/state?platform=${encodeURIComponent(loginSite.platform)}`, {
      "X-No-Authorization": "true",
      "X-No-User-Id": "true",
      "X-No-Enterprise-Id": "true",
      "X-No-Department-Info": "true",
      ...stateHeaders,
    }, {}, undefined, outFetch)
  } catch (e) {
    if (e?.status === 401 && Object.keys(stateHeaders).length) markTokenBad(undefined, "auth:/v2/plugin/auth/state")
    if (e instanceof WBError || e?.name === "AbortError") throw e
    throw unreached(site, e)
  }
  if (!state?.state || !state?.authUrl) throw new Error(`${site.name} gave no sign-in page`)
  const url = new URL(state.authUrl)
  if (url.protocol !== "https:") throw new Error(`${site.name}'s sign-in page isn't https`)
  // the desktop app's own version, as WorkBuddy desktop opens it
  // (openAuthUrl: version = CLIENT_INFO_PLUGIN_VERSION, the app's version).
  // The China build's page hides 企业微信 (WeCom) for a version under 5.8.0
  // (its signin-callback chunk: platform workbuddy and version >= "5.8.0"),
  // so the 2.0.0 sent before offered no WeCom sign-in (shenyebuwu on Discord)
  url.searchParams.set("version", site.app)
  const loginSessionId = hex()
  url.searchParams.set("loginSessionId", loginSessionId)
  writeLoginPending(loginSite, loginSessionId, state, url.toString(), host)
  return {
    url: url.toString(),
    instructions: `Sign in to ${site.name} in the browser; this finishes by itself.`,
    method: "auto",
    loginSessionId,
    resume: async (_code, { signal } = {}) => finishLogin(outFetch, site, readLoginPending(site, loginSessionId), signal),
    // magpie hands its signal (it gave up on the sign-in); OpenCode none
    async callback(_code, { signal } = {}) {
      const pending = readLoginPending(site, loginSessionId)
      if (!pending) return { type: "failed", error: `${site.name} sign-in session expired; sign in again` }
      return finishLogin(outFetch, site, pending, signal)
    },
  }
}

export function success(site, a, name) {
  return {
    type: "success",
    refresh: a.refresh ?? "",
    access: a.access,
    expires: a.expires ?? 0,
    accountId: name || site.name,
    uid: a.uid ?? "",
    domain: a.domain ?? "",
    ...(a.enterpriseId ? { enterpriseId: a.enterpriseId } : {}),
    ...(a.refreshExpiresAt ? { refreshExpiresAt: a.refreshExpiresAt } : {}),
    ...(a.tokenType ? { tokenType: a.tokenType } : {}),
  }
}

// sameAccount tells magpie whether two sign-ins (as plugin-auth.json keeps
// them) are one WorkBuddy account: its uid, and its enterprise, since a
// person's personal and team accounts share the uid. true is one account
// whatever each is named by, false two; undefined leaves it to magpie's
// own rules: a desktop or key account (not an account's own sign-in), a
// sign-in without a uid, or one saved before team accounts were told
// apart (no enterpriseId either way can't say which it was).
export function sameAccount(a, b) {
  const own = (x) => x && typeof x === "object" && x.source !== "desktop" && x.source !== "key" && typeof x.uid === "string" && x.uid && !x.uid.startsWith("anonymous_")
  if (!own(a) || !own(b)) return undefined
  if (a.uid !== b.uid) return false
  const ent = (x) => (typeof x.enterpriseId === "string" ? x.enterpriseId.trim() : "")
  if (ent(a) === ent(b)) return true
  return ent(a) && ent(b) ? false : undefined
}

// desktopFile is where WorkBuddy's desktop app keeps its sign-in.
export function desktopFile(site) {
  const home = homedir()
  const base =
    process.platform === "darwin" ? join(home, "Library", "Application Support", "CodeBuddyExtension")
    : process.platform === "win32" ? join(home, "AppData", "Local", "CodeBuddyExtension")
    : join(home, ".local", "share", "CodeBuddyExtension")
  return join(base, "Data", "Public", "auth", site.authID + ".info")
}

// readDesktop is WorkBuddy desktop's sign-in as the app keeps it now, null
// for none (or tokens the app keeps encrypted, which can't be read).
export function readDesktop(site) {
  try {
    const f = JSON.parse(readFileSync(desktopFile(site), "utf8"))
    const t = f?.auth ?? {}
    if (typeof t.accessToken !== "string" || !t.accessToken || !f?.account?.uid) return null
    const now = Date.now()
    const acct = f.account
    return {
      access: t.accessToken,
      refresh: typeof t.refreshToken === "string" ? t.refreshToken : "",
      expires: t.expiresAt > 0 ? t.expiresAt : t.expiresIn > 0 ? now + t.expiresIn * 1000 : 0,
      refreshExpiresAt: t.refreshExpiresAt > 0 ? t.refreshExpiresAt : t.refreshExpiresIn > 0 ? now + t.refreshExpiresIn * 1000 : 0,
      domain: typeof t.domain === "string" ? t.domain : "",
      tokenType: typeof t.tokenType === "string" ? t.tokenType : "",
      uid: acct.uid,
      ...(typeof acct.enterpriseId === "string" && acct.enterpriseId.trim() ? { enterpriseId: acct.enterpriseId.trim() } : {}),
      name: acct.nickname || acct.phoneNumber || acct.uid,
      // what the errors below say to do goes by it: sign in to the app again
      source: "desktop",
    }
  } catch {
    return null
  }
}

// notDesktop says why there is no desktop sign-in to use: WorkBuddy 5.6
// and later seal its tokens at rest ({$wbEncrypted: 1, envelope}), which
// only the app itself opens (plugins#18), so the browser sign-in is the way;
// else the app isn't signed in.
export function notDesktop(site) {
  try {
    const t = JSON.parse(readFileSync(desktopFile(site), "utf8"))?.auth ?? {}
    if (t.accessToken?.$wbEncrypted || t.refreshToken?.$wbEncrypted)
      return `${site.name} desktop keeps its sign-in encrypted (WorkBuddy 5.6 and later), which magpie can't read; sign in with "${site.name} account (browser)" instead`
  } catch {}
  return `${site.name} desktop isn't signed in`
}

// desktopSignIn uses the account WorkBuddy desktop is signed in to: nothing
// is copied (a copied refresh token would be the app's and the plugin's
// both, and the first to use it would sign the other out); its file is
// read each time, as the app keeps it.
export function desktopSignIn(site) {
  return {
    url: "",
    instructions: `Uses the account ${site.name} desktop is signed in to.`,
    method: "auto",
    async callback() {
      const d = readDesktop(site)
      if (!d) return { type: "failed", error: notDesktop(site) }
      return { type: "success", refresh: "", access: "", expires: 0, source: "desktop", ownership: "read-only", sourceOwnership: "borrowed", accountId: d.name || site.name, uid: d.uid }
    },
  }
}

// ---- accounts from a file (magpie's auth.import) ------------------------------

// IMPORT_FROM says which files magpie's "Import accounts from a file…"
// takes for site (marchen_cc on X: there was no way to bring a WorkBuddy
// sign-in in from its JSON). Importing renews the sign-in, as signing in
// does, so the app the file came from is signed out of that account.
export function importFrom(site) {
  const file = site.authID + ".info"
  return {
    en: `Choose ${site.name} desktop's sign-in file (${file}, in CodeBuddyExtension/Data/Public/auth), or a copy of a sign-in (JSON with its access and refresh tokens). Each account's sign-in is renewed with ${site.name} before it is added, so the app or tool the file came from is signed out of it and has to sign in again.`,
    froms: {
      zh: `选择 ${site.name} 桌面版的登录文件（${file}，在 CodeBuddyExtension/Data/Public/auth 下），或一份登录凭证（含 access 和 refresh token 的 JSON）。每个账号都会先向 ${site.name} 续期登录再添加，所以文件来源的应用或工具会退出该账号，需要重新登录。`,
      "zh-TW": `選擇 ${site.name} 桌面版的登入檔（${file}，在 CodeBuddyExtension/Data/Public/auth 下），或一份登入憑證（含 access 和 refresh token 的 JSON）。每個帳號都會先向 ${site.name} 續期登入再加入，所以檔案來源的應用或工具會登出該帳號，需要重新登入。`,
      ja: `${site.name} デスクトップのサインインファイル（${file}、CodeBuddyExtension/Data/Public/auth 内）か、サインイン情報のコピー（access と refresh トークンを含む JSON）を選んでください。各アカウントは追加の前に ${site.name} でサインインを更新するため、ファイルの元のアプリやツールはそのアカウントからサインアウトされ、再サインインが必要になります。`,
      de: `Wähle die Anmeldedatei von ${site.name} Desktop (${file}, in CodeBuddyExtension/Data/Public/auth) oder eine Kopie einer Anmeldung (JSON mit Access- und Refresh-Token). Die Anmeldung jedes Kontos wird vor dem Hinzufügen bei ${site.name} erneuert, daher wird die App oder das Tool, aus dem die Datei stammt, von diesem Konto abgemeldet und muss sich neu anmelden.`,
    },
  }
}

export const str = (v) => (typeof v === "string" ? v.trim() : "")
export const sealed = (v) => !!(v && typeof v === "object" && v.$wbEncrypted)
// plain is an account a file names with only its plain words: WorkBuddy 5.6
// and later seal the nickname too ({ $wbEncrypted }), which isn't a name
export const plain = (who) => who && { ...who, displayName: str(who.displayName), enterpriseUserName: str(who.enterpriseUserName), nickname: str(who.nickname), phoneNumber: str(who.phoneNumber), uid: str(who.uid) }
export const atMs = (at, inSec, now) => (Number(at) > 0 ? Number(at) : Number(inSec) > 0 ? now + Number(inSec) * 1000 : 0)

// signInsIn are the sign-ins a file's text holds, as found: WorkBuddy
// desktop's .info ({ auth, account }), a plugin's or OpenCode's auth.json
// entry ({ access, refresh, expires, uid, domain, enterpriseId, … }, by
// itself, in a map or a list), or tokens named as OAuth names them
// (accessToken/refreshToken, access_token/refresh_token). Each is
// { a, who, sealed? }: a the sign-in, who the account the file names (or
// null). Nothing is asked of WorkBuddy here.
//
// In a map that names builds (workbuddy, workbuddy-ai, numbered copies), only
// site's are given (Pro 0.2.92): asking one build about the other's sign-in
// can spend it, and another provider's is none of WorkBuddy's business. A
// sign-in's own domain says its build before the name it is filed under.
export function signInsIn(text, site) {
  let v
  try {
    v = JSON.parse(text)
  } catch {
    return [{ error: "not JSON" }]
  }
  const out = []
  const now = Date.now()
  const seen = new Set()
  let named = false
  const walk = (o, depth, build = "") => {
    if (!o || typeof o !== "object" || depth > 4 || seen.has(o)) return
    seen.add(o)
    if (Array.isArray(o)) return o.forEach((x) => walk(x, depth + 1, build))
    // the desktop app's file: its tokens under auth, the account beside
    if (o.auth && typeof o.auth === "object" && ("accessToken" in o.auth || "refreshToken" in o.auth)) {
      const t = o.auth
      if (sealed(t.accessToken) || sealed(t.refreshToken)) return out.push({ build, sealed: true })
      const acct = o.account && typeof o.account === "object" ? o.account : null
      return out.push({
        build,
        a: {
          access: str(t.accessToken), refresh: str(t.refreshToken),
          expires: atMs(t.expiresAt, t.expiresIn, now), refreshExpiresAt: atMs(t.refreshExpiresAt, t.refreshExpiresIn, now),
          domain: str(t.domain), tokenType: str(t.tokenType),
          ...(str(acct?.enterpriseId) ? { enterpriseId: str(acct.enterpriseId) } : {}),
        },
        who: str(acct?.uid) ? plain(acct) : null,
      })
    }
    const access = o.access ?? o.accessToken ?? o.access_token
    const refresh = o.refresh ?? o.refreshToken ?? o.refresh_token
    if (sealed(access) || sealed(refresh)) return out.push({ build, sealed: true })
    if (str(access) || str(refresh)) {
      const uid = str(o.uid)
      return out.push({
        build,
        a: {
          access: str(access), refresh: str(refresh),
          expires: atMs(o.expires ?? o.expiresAt, o.expiresIn ?? o.expires_in, now),
          refreshExpiresAt: atMs(o.refreshExpiresAt, o.refreshExpiresIn ?? o.refresh_expires_in, now),
          domain: str(o.domain), tokenType: str(o.tokenType ?? o.token_type),
          ...(str(o.enterpriseId) ? { enterpriseId: str(o.enterpriseId) } : {}),
        },
        who: uid ? plain({ ...o, uid, nickname: str(o.nickname) || str(o.accountId) }) : null,
      })
    }
    for (const [key, x] of Object.entries(o)) {
      const name = /^(workbuddy(?:-ai)?)(?:-\d+)?$/.exec(key)?.[1] ?? ""
      if (name) named = true
      walk(x, depth + 1, name || build)
    }
  }
  walk(v, 0)
  if (!site) return out.length ? out : [{ error: "no WorkBuddy sign-in in it" }]
  // a sign-in's own domain says its build before the name it is filed under
  const builds = out.map((x) => domainBuild(x.a?.domain) || x.build)
  const mine = named ? out.filter((_, i) => builds[i] === site.id) : out
  if (mine.length) return mine
  const other = named && builds.find(Boolean)
  return [{ error: other ? `this is a ${SITES[other].name} sign-in; import it under ${SITES[other].name}` : "no WorkBuddy sign-in in it" }]
}

// domainBuild is the build a sign-in's domain belongs to, "" when it doesn't
// say. Both cloud-hosted enterprise hosts (…sso.copilot.tencent.com,
// …copilot.qq.com, …sso.codebuddy.cn) are the China build's.
export function domainBuild(domain) {
  const d = str(domain).toLowerCase()
  if (!d) return ""
  if (/(^|\.)(workbuddy\.cn|codebuddy\.cn|tencent\.com|qq\.com)$/.test(d)) return "workbuddy"
  return /(^|\.)workbuddy\.ai$/.test(d) ? "workbuddy-ai" : ""
}

// otherSite says the site a sign-in's domain belongs to when it isn't
// site: a China build's sign-in brought into WorkBuddy AI, or the other way.
export function otherSite(site, a) {
  const build = domainBuild(a?.domain)
  return build && build !== site.id ? SITES[build].name : ""
}

// importSignIns checks each sign-in texts hold with WorkBuddy, as signing
// in does, and gives each as a sign-in result: renewed with its refresh
// token (an access token alone is kept while it lasts), and the account
// looked up — the one the file names, else the one WorkBuddy's account
// list has it signed in to.
export async function importSignIns(site, texts, client, outFetch) {
  const results = []
  const sameUid = new Map()
  const accountKey = (a) => `${site.id}|${a?.uid ?? ""}|${a?.enterpriseId ?? ""}`
  const existing = new Map()
  if (typeof client?.auth?.get === "function") {
    try {
      const got = await client.auth.get({ path: { id: site.id } })
      const list = Array.isArray(got) ? got : [got]
      for (const row of list) {
        if (row?.type !== "oauth" || !row.uid) continue
        existing.set(accountKey(row), row)
      }
    } catch {}
  }
  for (const text of texts) {
    for (const got of signInsIn(text, site)) {
      if (got.error) { results.push({ type: "failed", error: got.error }); continue }
      if (got.sealed) {
        results.push({ type: "failed", error: `${site.name} desktop keeps this sign-in encrypted (WorkBuddy 5.6 and later), which magpie can't read; sign in with "${site.name} account (browser)" instead` })
        continue
      }
      let a = got.a
      const name0 = got.who ? accountName(got.who, null) : ""
      try {
        const other = otherSite(site, a)
        if (other) throw new Error(`this is a ${other} sign-in; import it under ${other}`)
        const known = refusedSignIn(site, a)
        if (known) throw new Error(`WorkBuddy token refresh: ${known}`)
        const stored = existing.get(accountKey(a)) ?? (got.who?.uid ? existing.get(`${site.id}|${got.who.uid}|${a.enterpriseId ?? ""}`) : null)
        if (stored?.refresh && !a.refresh) a.refresh = stored.refresh
        if (refreshable(a)) a = await renew(site, a, undefined, undefined, outFetch)
        else if (!a.access || stale(a)) throw new Error(`the sign-in has ended; sign in to ${site.name} again where it came from`)
        let who = got.who
        if (!who?.uid) {
          const list = await call(at(site, a), "GET", "/v2/plugin/accounts", { Authorization: "Bearer " + a.access, "X-Domain": domainOf(site, a), ...enterpriseHeaders(a) }, undefined, undefined, outFetch)
          const all = (list?.accounts ?? []).filter((x) => x?.uid)
          const ent = a.enterpriseId
          const pick = ent ? all.filter((x) => str(x.enterpriseId) === ent) : all.filter((x) => x.lastLogin)
          who = plain(pick.length === 1 ? pick[0] : all.length === 1 ? all[0] : null)
          if (!who) throw new Error(`${site.name} didn't say whose sign-in this is`)
        }
        a.uid = who.uid
        const ent = await enterpriseOf(site, a, who, outFetch)
        if (ent.id) a.enterpriseId = ent.id
        const alternateKey = accountKey(a)
        const imported = success(site, a, accountName(who, ent))
        if (imported.type === "success") {
          let prior = sameUid.get(alternateKey)
          if (!prior && existing.has(alternateKey)) {
            const stored = existing.get(alternateKey)
            prior = {
              ...stored,
              type: "success",
              ownership: "owned",
              source: stored.source === "desktop" ? "desktop" : "imported",
              sourceOwnership: stored.source === "desktop" ? "borrowed" : "owned",
              alternates: [],
              cas: "upsert",
              sync: "merged",
            }
            results.push(prior)
          }
          imported.source = "imported"
          imported.sourceOwnership = "borrowed"
          imported.cas = prior ? "upsert" : "create"
          imported.sync = prior ? "merged" : "new"
          imported.ownership = prior ? "alternate" : "owned"
          imported.alternates = []
          if (prior) {
            imported.alternates = [...(prior.alternates ?? []).filter((x) => x.access !== imported.access), prior]
            const index = results.indexOf(prior)
            if (index >= 0) results[index] = { ...prior, ownership: "owned", alternates: imported.alternates, cas: "upsert", sync: "merged" }
          }
          sameUid.set(alternateKey, imported)
          existing.set(alternateKey, imported)
        }
        results.push(imported)
      } catch (e) {
        results.push({ type: "failed", error: e?.message ?? String(e), ...(name0 ? { accountId: name0 } : {}) })
      }
    }
  }
  return results
}

// desktopHeld is what a desktop sign-in was renewed to here, by site and
// account: kept in memory only, never written where the app keeps it.
export const desktopHeld = new Map()

// current is the sign-in a stored auth names, fresh: WorkBuddy desktop's,
// read where it keeps it, or one kept here.
export async function current(site, client, auth, outFetch) {
  await authRecoverJournal(site, client)
  if (auth?.source !== "desktop") return fresh(site, client, auth, outFetch)
  const d = readDesktop(site)
  if (!d) throw new Error(notDesktop(site))
  const k = site.id + "|" + d.uid
  const h = desktopHeld.get(k)
  const sameTokens = h && h.access === d.access && h.refresh === d.refresh
  const a = await fresh(site, null, sameTokens && h.expires >= d.expires ? h : d, outFetch)
  desktopHeld.set(k, a)
  capMap(desktopHeld)
  return { ...a, source: "desktop", ownership: "read-only", sourceOwnership: "borrowed" }
}

// ---- allowance ----------------------------------------------------------------

// STATUS_TEXT is Go's http.StatusText, which magpie's built-in said a
// refused meter call with; a status Go has no words for is "HTTP <n>", so
// the card always has an error.
export const STATUS_TEXT = {
  100: "Continue", 101: "Switching Protocols", 102: "Processing", 103: "Early Hints",
  200: "OK", 201: "Created", 202: "Accepted", 203: "Non-Authoritative Information", 204: "No Content", 205: "Reset Content",
  206: "Partial Content", 207: "Multi-Status", 208: "Already Reported", 226: "IM Used",
  300: "Multiple Choices", 301: "Moved Permanently", 302: "Found", 303: "See Other", 304: "Not Modified", 305: "Use Proxy",
  307: "Temporary Redirect", 308: "Permanent Redirect",
  400: "Bad Request", 401: "Unauthorized", 402: "Payment Required", 403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed",
  406: "Not Acceptable", 407: "Proxy Authentication Required", 408: "Request Timeout", 409: "Conflict", 410: "Gone",
  411: "Length Required", 412: "Precondition Failed", 413: "Request Entity Too Large", 414: "Request URI Too Long",
  415: "Unsupported Media Type", 416: "Requested Range Not Satisfiable", 417: "Expectation Failed", 418: "I'm a teapot",
  421: "Misdirected Request", 422: "Unprocessable Entity", 423: "Locked", 424: "Failed Dependency", 425: "Too Early",
  426: "Upgrade Required", 428: "Precondition Required", 429: "Too Many Requests", 431: "Request Header Fields Too Large",
  451: "Unavailable For Legal Reasons",
  500: "Internal Server Error", 501: "Not Implemented", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout",
  505: "HTTP Version Not Supported", 506: "Variant Also Negotiates", 507: "Insufficient Storage", 508: "Loop Detected",
  510: "Not Extended", 511: "Network Authentication Required",
}
export const statusText = (n) => STATUS_TEXT[n] || `HTTP ${n}`

// meterAsked is the billing API's reply to path, asked with a's sign-in.
export async function meterAsked(outFetch, site, a, path, body = {}, signal = AbortSignal.timeout(20000)) {
  const headers = { "Content-Type": "application/json", Accept: "application/json", "User-Agent": "WorkBuddy/" + versionedSite(site).app,
    Authorization: "Bearer " + a.access, "X-User-Id": a.uid ?? "", "X-Domain": domainOf(site, a), "X-Product": "SaaS",
    "X-IDE-Type": "WorkBuddy", ...enterpriseHeaders(a) }
  return askWithDeviceToken(outFetch, site, a, endpointOf(site, a) + path, {
    method: "POST",
    body: JSON.stringify(body),
    signal,
  }, headers, "meter")
}

// EDGE_READS is how much of a request WorkBuddy's front door (APISIX, on
// both sites) reads before it answers a sign-in it refuses. A refused
// request with a longer body gets no answer at all: the connection is
// reset, and the chat fails as "ECONNRESET: The socket connection was
// closed unexpectedly", which says nothing of the sign-in (wyp on Discord,
// 2026-10-15: a Claude Code session past 2 MiB failed on every turn).
// Measured on 2026-10-15 on www.workbuddy.ai and copilot.tencent.com: a
// body of 2097152 bytes with a refused token got 401, one of 2097153 a
// reset; with an accepted token 20 MB went through.
export const EDGE_READS = 2 * 1024 * 1024

export const byteLength = (b) =>
  typeof b === "string" ? Buffer.byteLength(b) : b instanceof ArrayBuffer || ArrayBuffer.isView(b) ? b.byteLength : 0

// unanswered is what a chat whose fetch failed with err comes to: a chat
// past EDGE_READS that the connection was reset on is asked about at the
// billing API, which answers a refused sign-in with its 401 whatever the
// size. A 401 there is the chat's own answer, said as one; anything else
// leaves err as it was, as does a smaller chat, which the front door
// answers itself. The chat isn't sent again.
export async function unanswered(outFetch, site, a, body, err, signal) {
  if (signal?.aborted || err?.name === "AbortError" || err?.name === "TimeoutError") throw err
  const size = byteLength(body)
  if (size <= EDGE_READS) throw err
  const asked = await meterRefusal(outFetch, site, a)
  if (!asked) throw err
  const mb = (size / (1024 * 1024)).toFixed(1)
  return edgeRefused(site, a, `It closes the connection on a refused request over 2 MiB (this one was ${mb} MiB) instead of answering, which is why it read as ECONNRESET.`, asked.challenge, asked.code)
}

// emptyRefusal is what a chat WorkBuddy's front door answered 550 with an
// empty body comes to. It answers a sign-in it has refused that way too,
// not only with 401 or a reset (plugins#2156, 2026-12-08: an account
// whose refresh token was revoked at 19:36 got 550 on a 3.4 MiB chat at
// 21:58, the next account's 401 on the same chat; another got 550 on a
// ~500K-token chat, and 401 on its next, small, request), which read as
// "a firewall in front of the API". It is asked about at the billing
// API, as unanswered asks: a 401 there is the chat's answer, taken as a
// 401 (renewed, else the account marked); anything else leaves res as
// it was. The chat isn't sent again here.
export async function emptyRefusal(outFetch, site, a, res, signal) {
  if (res.status !== 550 || signal?.aborted) return res
  const asked = await meterRefusal(outFetch, site, a)
  if (!asked) return res
  await res.body?.cancel().catch(() => {})
  return edgeRefused(site, a, "It answered 550 with an empty reply instead of 401.", asked.challenge, asked.code)
}

// meterRefusal is the billing API's 401 to a's sign-in, { challenge, code }
// (its WWW-Authenticate and any WorkBuddy error code in its JSON body, 0
// when it named none), or null when it answered otherwise or not at all.
// Cloud-hosted enterprises answer the summary with 404 and are served by the
// enterprise meter alone, so that one is asked too.
export const SUMMARY = "/billing/meter/get-user-resource-summary"
export const ENTERPRISE_USAGE = "/billing/meter/get-enterprise-user-usage"
export const noSummary = (a, said) => said?.status === 404 && !!trimStr(a?.enterpriseId)
export async function meterRefusal(outFetch, site, a) {
  if (a.source === "key") return null
  try {
    const signal = AbortSignal.timeout(20000)
    let res = await meterAsked(outFetch, site, a, SUMMARY, {}, signal)
    if (noSummary(a, res)) {
      await res.body?.cancel().catch(() => {})
      res = await meterAsked(outFetch, site, a, ENTERPRISE_USAGE, {}, signal)
    }
    if (res.status !== 401) {
      await res.body?.cancel().catch(() => {})
      return null
    }
    const challenge = res.headers.get("www-authenticate") ?? ""
    const raw = await res.text().catch(() => "")
    let code = 0
    try {
      code = Number.parseInt(JSON.parse(raw)?.code, 10) || 0
    } catch {}
    return { challenge, code }
  } catch {
    return null
  }
}

// edgeRefused is the 401 a chat the front door didn't answer with one
// stands for, note saying how it answered instead, and code the billing
// API's 401 gave (kept in edgeCodes for the caller, not sent out).
export function edgeRefused(site, a, note, challenge, code = 0) {
  const message =
    `${site.name} refused this account's sign-in (401). ${note} ` +
    (a.source === "desktop" ? `Sign in to ${site.name} desktop again.` : `Sign in to ${site.name} again in magpie.`)
  // the billing API's challenge goes with it: it says whether the token
  // itself was refused (invalidToken), as the chat's own 401 would have
  const headers = { "content-type": "application/json", ...(challenge ? { "www-authenticate": challenge } : {}) }
  const res = new Response(JSON.stringify({ error: { message, type: "authentication_error", code: 401 } }), {
    status: 401,
    statusText: "Unauthorized",
    headers,
  })
  edgeNotes.set(res, note)
  edgeCodes.set(res, code)
  return res
}

// edgeNotes is what unanswered's 401s say of the reset, for signedOut to
// say again when the sign-in can't be renewed. edgeCodes is the billing API
// 401's WorkBuddy code behind an edgeRefused answer.
export const edgeNotes = new WeakMap()
export const edgeCodes = new WeakMap()

// ---- a refused sign-in ----------------------------------------------------------

// invalidToken says res is WorkBuddy refusing the access token itself. Its
// front door (APISIX, on both sites) answers a token it doesn't take with
// 401 and WWW-Authenticate: Bearer realm="copilot", error="invalid_token",
// on a chat (streamed or not) and on the billing API alike; measured on
// www.workbuddy.ai on 2026-10-23 with a real account's token cut short,
// and with "garbage". (Its /v3/config answers 200 to any token, so the
// models list never meets a 401.) A 401 without it is not taken as the
// sign-in's: WorkBuddy answers some paths with a bare 401 to an accepted
// sign-in (magpie's check-in, モモコ on Discord).
export const invalidToken = (res) => res?.status === 401 && /invalid_token/i.test(res.headers.get("www-authenticate") ?? "")

// refreshRefused says e is WorkBuddy turning the refresh token itself away
// with its word that the sign-in is gone (signInGone), or after enough
// unsure refusals that it was given up (unsureRefused). A 5xx, a timeout, a
// 429, or a 12153 in other words says nothing of the sign-in and is retried
// after a wait (Pro 0.3.13 / upstream 0.2.89).

// savedElsewhere is a browser sign-in another process saved meanwhile, read
// again through getAuth: now, or over the settle waits when survey is true
// for a save still being written (plugins#1909). not are access tokens it
// can't be; null when none is there.
export async function savedElsewhere(getAuth, not, survey = false) {
  if (typeof getAuth !== "function") return null
  for (const ms of survey ? [0, ...SETTLE_MS] : [0]) {
    if (ms) await sleep(ms)
    const now = await getAuth().catch(() => null)
    if (now?.type === "oauth" && now.source !== "desktop" && now.access && !not.includes(now.access)) return now
  }
  return null
}

// reissued is the sign-in to send a request WorkBuddy refused a's access
// token for (401) once more with, before that token's time: WorkBuddy can
// refuse one long before it ends (a browser sign-in's lasts as long as
// its refresh token, about 340 days), and renewing only by time left such
// an account refused on every request for months. It is
//   { a }: a sign-in with another access token, to send the request with
//     once more;
//   { why, kind }: none to be had, why, and of what kind: "refresh
//     refused" (WorkBuddy turned the refresh token away too), "nothing to
//     renew with" (no refresh token, or one past its end), or "unknown"
//     (the refresh failed for another reason, the desktop's token is the
//     one refused).
// began is the access token the request read at its start: a stored one
// that isn't it was saved since by someone else (magpie's renewal,
// another of its processes), and is taken rather than renewing again.
//
// A desktop sign-in is the app's: its file is read again, and what was
// renewed here (desktopHeld) is let go, but its refresh token is never
// spent for a refusal, which would sign the app itself out (see
// desktopSignIn).
export async function reissued(site, client, getAuth, a, began, outFetch, asked = "a request") {
  const alternates = Array.isArray(a?.alternates) ? a.alternates : []
  if (alternates.length) {
    for (const alternate of alternates) {
      if (!alternate?.access || alternate.refresh === a.refresh) continue
      try {
        const next = await current(site, client, { ...alternate, type: "oauth" })
        if (next?.access && next.access !== a.access) return { a: next }
      } catch {}
    }
  }
  if (a.source === "desktop") {
    desktopHeld.delete(site.id + "|" + a.uid)
    const d = readDesktop(site)
    if (!d) return { why: notDesktop(site), kind: "unknown" }
    if (d.access !== a.access) {
      desktopHeld.set(site.id + "|" + d.uid, d)
  capMap(desktopHeld)
      return { a: d }
    }
    return { why: `${site.name} desktop's own sign-in is the one refused`, kind: "unknown" }
  }
  // settle: WorkBuddy has just turned the refresh token away as spent, so a
  // save another process of magpie's is making of what it got is waited
  // for (SETTLE_MS) before the sign-in is taken as gone (plugins#1909)
  const newer = (settle = false) => savedElsewhere(getAuth, [began, a.access].filter(Boolean), settle)
  const saved = await newer()
  if (saved) return { a: saved }
  if (!refreshable(a)) return { why: a.refresh ? "its refresh token has ended" : "there is no refresh token to renew it with", kind: "nothing to renew with" }
  // its last renewal's token was refused a moment ago, or too many were:
  // hold it for a wait rather than spending another refresh token
  const held = anewHeld(site, a)
  if (held) return anewSaid(held)
  const said = { client, why: `${asked} was refused (401)` }
  try {
    const next = await renew(site, a, (n) => saveRenewed(site, client, n, a.refresh), client, outFetch)
    return next.access !== a.access ? { a: next } : { why: "renewing it gave the same token", kind: "unknown" }
  } catch (e) {
    if (!e?.known && !e?.shared) renewalSaid(site, said, `renewing the ${site.name} sign-in failed: ${e?.message ?? e}${e?.givenUp ? `; ${givenUpSaid(e)}` : ""}`, a, "warn")
    if (refreshRefused(e)) {
      // spent by someone else, who saved what it gave, or is saving it;
      // one refused before has been waited for already
      const saved = await newer(!e.known)
      if (saved) return { a: saved }
      const why = `it refused the refresh token too (${e.said ?? e.message})`
      const k = refusedKey(site, a.refresh)
      if (refusedRefresh.has(k)) refusedRefresh.set(k, { ...refusedRefresh.get(k), access: a.access, why })
      return { why, kind: "refresh refused" }
    }
    const wait = signInUnsure(e) || e?.held ? "; tried again after a wait" : ""
    return { why: `renewing it failed: ${e?.said ?? e?.message ?? e}${wait}`, kind: "unknown" }
  }
}

// gone says whether a sign-in reissued (r) couldn't renew is gone, on
// WorkBuddy's word: it turned the refresh token away, or refused the access
// token itself (tokenRefused, invalidToken) with none to renew it with, or
// after UNSURE_MOST renewals in a row (renewed refused). A desktop sign-in
// never is: the app's file is read on each request, and signing in to the
// app again is all it takes.
export const gone = (a, r, tokenRefused) =>
  a.source !== "desktop" && (r.kind === "refresh refused" || (["nothing to renew with", "renewed refused"].includes(r.kind) && !!tokenRefused))

// refusedText says WorkBuddy refused a's sign-in, why it wasn't renewed,
// and what to do.
export function refusedText(site, a, why, note) {
  return (
    `${site.name} refused this account's sign-in (401)${why ? "; " + why : ""}. ${note ? note + " " : ""}` +
    (a.source === "desktop"
      ? `Sign in to ${site.name} desktop again; magpie reads its sign-in on the next request.`
      : `Sign in to it again in magpie: Providers → ${site.name} → this account's Sign in again.`)
  )
}

// keyRefused is the answer to a request WorkBuddy refused an API key for
// (401): a key isn't renewed, so it says to check the key. Marked expired
// only on WorkBuddy's word that the token itself is refused (invalidToken).
export function keyRefused(site, expired, note) {
  const message = `${site.name} refused this API key (401). ${note ? note + " " : ""}Check the key at ${site.keys}, then add it again in magpie: Providers → ${site.name}.`
  return new Response(JSON.stringify({ error: { message, type: "authentication_error", code: 401 } }), {
    status: 401,
    statusText: "Unauthorized",
    headers: { "content-type": "application/json", "X-Magpie-Sign-In": expired ? "expired" : "kept" },
  })
}

// signedOut is the answer to a request WorkBuddy refused this account's
// sign-in for, renewed or not: a 401 that says so and what to do, which
// WorkBuddy's own (an HTML page, its {code, msg}) doesn't. expired marks
// the account in magpie (X-Magpie-Sign-In), out of routing and "sign in
// again" on its row, till it is signed in again; else it is kept.
export function signedOut(site, a, why, expired, note) {
  const message = refusedText(site, a, why, note)
  return new Response(JSON.stringify({ error: { message, type: "authentication_error", code: 401 } }), {
    status: 401,
    statusText: "Unauthorized",
    headers: { "content-type": "application/json", "X-Magpie-Sign-In": expired ? "expired" : "kept" },
  })
}

// meter asks the billing API as magpie's built-in did, its errors said
// the same: WorkBuddy's message, else its code, else the HTTP status.
export async function meter(outFetch, site, a, path, body = {}) {
  const res = await meterAsked(outFetch, site, a, path, body)
  const raw = await readError(res)
  let env = {}
  let parsed = true
  try {
    env = JSON.parse(raw) ?? {}
  } catch {
    parsed = false
  }
  if (res.ok && !parsed) {
    const unreadable = raw.trim().slice(0, 120) || "(empty)"
    throw Object.assign(new Error(`unreadable reply ${unreadable}`), { status: res.status, code: 0, unreadable: true })
  }
  const code = Number.parseInt(env.code, 10) || 0
  // the status, the code and whether the token itself was refused go with
  // it, for usage's one renewal on a 401 (reissued) and check-in's outcomes
  const said = { status: res.status, code }
  if (!res.ok) said.invalidToken = invalidToken(res)
  const err = (message) => Object.assign(new Error(message), said)
  if (!res.ok && (res.status === 429 || res.status >= 500)) {
    const headers = new Headers(res.headers)
    headers.set("X-Magpie-Sign-In", "kept")
    throw new Response(JSON.stringify({ error: { message: statusText(res.status), code: res.status } }), { status: res.status, statusText: res.statusText, headers })
  }
  if (!res.ok) {
    // what the reply says when it has no msg: another message field of its
    // JSON, else the first ~200 characters of a body that isn't JSON (an
    // HTML page's tags dropped, whitespace collapsed), so a failed check-in's
    // card and magpie's log say more than the status (plugins#2342). An
    // empty body, or JSON with no message field, reads as before. A
    // token-like run in the reply is masked.
    const field = (v) => (typeof v === "string" && v.trim() ? v : "")
    let more = field(env.message) || field(env.error?.message) || (parsed ? "" : raw.trim().slice(0, 16384))
    more = (/^\s*</.test(more) ? more.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ") : more)
      .replace(/\s+/g, " ")
      .trim()
    if (more) {
      if (a?.access && String(a.access).length >= 8) more = more.split(String(a.access)).join("…")
      more = more
        .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g, "…")
        .replace(/\b(bearer)\s+[^\s"',;]+/gi, "$1 …")
      if (more.length > 200) more = more.slice(0, 200).trimEnd() + "…"
    }
    if (code) throw err(env.msg || (more ? `error ${code}: ${more}` : `error ${code}`))
    if (env.msg) throw err(env.msg)
    throw err(more || statusText(res.status))
  }
  if (code) throw err(env.msg || `error ${code}`)
  return env.data ?? null
}

// vendorSaid is whether e is WorkBuddy's own answer: meter's errors carry
// the reply's HTTP status, a number. A fetch that got no answer has none,
// though it has a code: Bun's network errors a string ("ENOTFOUND",
// "ECONNRESET"), AbortSignal.timeout's TimeoutError the number 23, so the
// code says nothing of who answered (plugins#2134).
export const vendorSaid = (e) => typeof e?.status === "number"

// checkinOf claims the account's daily credits. China has the /v2 meter;
// after the activity status names an active, unchecked day. Transient
// upstream failures are asked again twice (the bounded retry quota-hub
// observed on the billing endpoint; callers may shorten the waits for a
// test).
export async function checkinOf(outFetch, site, a, { waits = [0, 0] } = {}) {
  let status
  try {
    status = await meter(outFetch, site, a, "/v2/billing/meter/checkin-activity-status")
  } catch (e) {
    if (e?.code === 1001) return { outcome: "done" }
    // a reply WorkBuddy sent is the day's failed answer; only a request
    // that got no answer leaves as a throw, for magpie's offline backoff
    if (vendorSaid(e)) return { outcome: "failed", message: e.message }
    throw e
  }
  if (!status?.active) return { outcome: "inactive" }
  if (status.today_checked_in ?? status.todayCheckedIn) {
    // today_credit is what today actually gave, the built-in's word for a
    // day already in; daily_credit is the day's grant
    const credit = Number(status.today_credit ?? status.daily_credit)
    return { outcome: "done", ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}) }
  }
  const paths = ["/v2/billing/meter/daily-checkin"]
  for (let attempt = 0; ; attempt++) {
    let i = 0
    while (i < paths.length) {
      try {
        const got = await meter(outFetch, site, a, paths[i++])
        // the claim's own answer, as the built-in hands it on: the credit
        // and streak it granted and what it said, for the card
        const credit = Number(got?.credit)
        const streak = Number(got?.streak_days)
        return {
          outcome: "claimed",
          ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
          ...(Number.isFinite(streak) && streak > 0 ? { streak } : {}),
          ...(got?.message ? { message: String(got.message) } : {}),
        }
      } catch (e) {
        if (e?.code === 1001) return { outcome: "done" }
        if (e?.code === 1002) return { outcome: "ineligible", message: e.message }
        if (e?.code === 1003) return { outcome: "inactive", message: e.message }
        if (e?.status === 401) {
          try {
            await meter(outFetch, site, a, "/billing/meter/get-user-resource-summary")
          } catch {
            throw e
          }
          return { outcome: "ineligible", message: "WorkBuddy's check-in takes WorkBuddy's own app" }
        }
        if (e?.unreadable) return { outcome: "failed", message: `check-in: ${e.message}` }
        const transient = e?.status >= 500 || e?.code === 10000
        if (transient && attempt < waits.length) {
          await new Promise((r) => setTimeout(r, waits[attempt]))
          break
        }
        // a reply WorkBuddy sent is the day's failed answer; only a request
        // that got no answer leaves as a throw, for magpie's offline backoff
        if (vendorSaid(e)) return { outcome: "failed", message: e.message }
        throw e
      }
    }
  }
}

// ---- the plugins --------------------------------------------------------------

// AFTER_TOOLS_REFUSED is WorkBuddy's 400 code 11153, "the conversation must
// end with a user message", which WorkBuddy AI's gemini-3.8-flash answers to a
// chat whose tool results are followed by the user's message (#113): Claude
// Code's reminders, a user's words sent mid-task, a tool's images, which
// magpie hands over in a user message after the results. It does end with a
// user message; the same chat with any other message between them is served.
// The code is matched whole, as with 14018.
