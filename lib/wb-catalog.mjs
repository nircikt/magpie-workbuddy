// Sites, declared models, headers, pricing and the per-site live catalog.
// liveModels' request dependencies and makePlugin's catalog closures are
// injected by index.mjs so this module stays acyclic and directly importable.
import { arch } from "node:os"
import { applyCnChatExtras } from "./client-version.mjs"
import { readBody } from "./wb-http.mjs"
import { PRICE_TTL } from "./wb-options.mjs"
import { isOffline } from "./wb-state.mjs"

let catalogDeps = { sign: null, askWithDeviceToken: null, endpointOf: null, versionedSite: null, cliAgent: null }
export function bindCatalogDeps(deps) { catalogDeps = { ...catalogDeps, ...deps } }
// [id, name, context, efforts, output]
//
// output is the config's maxOutputTokens, where a config read from the site
// gave it (testdata/config-561.json, config-efforts.json); without it magpie
// fills in models.dev's, which for deepseek-v4.1-flash is 384000 where
// WorkBuddy's own config says 128000 (sayagoodbyeplz on Discord). A model
// with none here is left to models.dev, as before.
export const CN_MODELS = [
  ["auto", "Auto", 168000],
  ["hy4-preview-f", "Hy4 preview", 1000000, ["high"]],
  ["hy3", "Hy3", 192000, ["low", "high"]],
  ["hy3-x", "Hy3-X", 192000, ["low", "high"]],
  ["deepseek-v4.1-flash", "Deepseek-V4.1-Flash", 1000000, ["none", "low", "high", "max"], 128000],
  ["glm-5.3", "GLM-5.3", 1000000, ["low", "high", "max"]],
  ["glm-5.3-flash", "GLM-5.3-Flash", 1000000, ["low", "high", "max"], 131072],
  ["glm-5.2", "GLM-5.2", 1000000, ["high", "xhigh"]],
  ["glm-5.1", "GLM-5.1", 200000],
  ["glm-5v-turbo", "GLM-5v-Turbo", 200000],
  ["minimax-m3", "MiniMax-M3", 512000],
  ["kimi-k3-1", "Kimi-K3", 1000000, ["low", "high", "xhigh"]],
  ["kimi-k2.7", "Kimi-K2.7-Code", 256000],
  ["kimi-k2.6", "Kimi-K2.6", 256000],
  ["deepseek-v4-pro", "Deepseek-V4-Pro", 1000000, ["none", "high", "xhigh"], 128000],
]

export const AI_MODELS = [
  ["default-model", "Default", 176000, undefined, 24000],
  ["fast-model", "Fast", 200000, undefined, 32000],
  ["balanced-model", "Balanced", 256000],
  ["primary-model", "Primary", 272000, undefined, 72000],
  ["deep-model", "Deep", 176000],
  ["gpt-5.5", "GPT-5.5", 1000000],
  ["gpt-5.4", "GPT-5.4", 272000],
  ["gpt-5.3-codex", "GPT-5.3-Codex", 272000],
  ["gemini-3.1-pro", "Gemini-3.1-Pro", 400000],
  ["gemini-3.5-flash", "Gemini-3.5-Flash", 1000000, undefined, 65536],
  ["glm-5.3", "GLM-5.3", 1000000, ["low", "high", "max"]],
  ["glm-5.2", "GLM-5.2", 1000000, ["high", "xhigh"], 48000],
  ["hy3", "Hy3", 192000, ["low", "high"], 64000],
  ["kimi-k3", "Kimi-K3", 1000000, undefined, 32000],
  ["kimi-k2.6", "Kimi-K2.6", 256000],
  ["minimax-m3", "MiniMax-M3", 512000],
]

export const SITES = {
  workbuddy: {
    id: "workbuddy",
    name: "WorkBuddy",
    endpoint: "https://copilot.tencent.com",
    authID: "workbuddy-desktop",
    platform: "workbuddy",
    ai: false,
    // the desktop app the requests are WorkBuddy's own client's of: its
    // version, its bundled CLI's (@genie/agent-cli), and the CLI's
    // product.json applicationName. Read from WorkBuddy 5.12.3.45538627
    // (CLI 2.181.0, product.json applicationName WorkBuddy), the update
    // feed's current build on 2026-12-11 (plugins#2312).
    app: "5.12.3",
    cli: "2.181.0",
    appName: "WorkBuddy",
    // 5.9's CLI says on each chat where the agent runs; the desktop's own
    // is "local-agent" (X-Agent-Runtime, absent in 5.8)
    runtime: "local-agent",
    // where this build's API keys are made (see keyAccount)
    keys: "https://www.workbuddy.cn/profile/keys",
    models: CN_MODELS,
    // it serves the Claude models on Anthropic's Messages API too (see
    // nativeOf)
    messages: true,
  },
  "workbuddy-ai": {
    id: "workbuddy-ai",
    name: "WorkBuddy AI",
    endpoint: "https://www.workbuddy.ai",
    authID: "workbuddy-desktop-ai",
    platform: "workbuddy-ai",
    ai: true,
    // WorkBuddy AI 5.12.4.46031840, its update feed's current build on
    // 2026-12-11 (plugins#2312): the same CLI version as the China build's
    // 5.12.3 (2.181.0, the same OpenAI SDK chunk byte for byte), its
    // product.json applicationName workbuddy-ai, and the same Electron
    // (37.10.3); its desktop puts agentRuntime local-agent in the prompt
    // meta as the China build's does
    app: "5.12.4",
    cli: "2.181.0",
    appName: "workbuddy-ai",
    runtime: "local-agent",
    keys: "https://www.workbuddy.ai/profile/keys",
    models: AI_MODELS,
    // models whose images WorkBuddy AI drops though its config says they
    // take them (see textOnly): the ids a chat was seen to filter, by name
    noImages: new Set(["glm-5.3", "glm-5.2"]),
  },
}

// A model's context is its config's maxInputTokens, on both sites. 0.2.7
// capped deepseek-v4.1-flash at 100000 on copilot.tencent.com from one
// report's error ("prompt is too long: 100001 tokens > 100000 maximum"),
// and it was wrong: on 2026-10-31 China Free-plan accounts of three other
// users took 110,041 to 992,389-token prompts on it there, the whole prompt
// read (needles recalled), and the vendor's own refusal of 1,157,831 named
// 1048576 as the maximum (plugins#561). The cap made every client compact at
// 100k. Where a prompt really is too long, WorkBuddy's 400 says "prompt is
// too long" and goes to the client as it came (explained), which magpie
// reads as the context overflowing (context_length_exceeded): the agent is
// told to compact, and the account isn't rested for it.

// OFF_TAKEN are models that turn thinking off for reasoning_effort "none"
// though the config says onlyReasoning (so WorkBuddy's own client offers no
// off switch): deepseek-v4.1-flash, and the same model under its paid id.
// Measured 2026-10-31 on www.workbuddy.ai: "none" answered 200 with 0
// reasoning tokens on both, where "low" thought 1221 and 1127; and on the
// China build by the reporter of plugins#563 (0 reasoning tokens, a 30-item
// prompt in 14s instead of 50s). Without the level magpie sends "low" for
// a client's "none".
export const OFF_TAKEN = new Set(["deepseek-v4.1-flash", "deepseek-v4.1-flash-sg"])

// textOnly says whether site drops the images sent to model, whatever its
// config says. On 2026-10-13, with a real WorkBuddy AI account (Yirasumi on
// Discord), www.workbuddy.ai's /v3/config marked every model
// supportsImages: true, but a chat to glm-5.3-flash, glm-5.3 or glm-5.2
// came back saying "[System reminder: the current model does not support
// images. Content filtered. ...]": the server had taken the image out.
// Its other models (deepseek-v4.1-flash, kimi, gemini, grok, gpt) read
// them, and WorkBuddy (China)'s glm-5.3-flash does too, so this is WorkBuddy
// AI's GLM models alone. Said text-only, magpie's image-describing model
// reads the image for them; a user who said the model takes images keeps
// their own answer (magpie's settings, over what this list says).
//
// The list names those three ids, not every id starting glm-: on 2026-12-06
// the config listed glm-5.4 supportsImages: true, and a chat to it with a
// flat red, white or blue PNG named the colour, without the reminder
// (ruan-cat, plugins#2108). A GLM model the list doesn't name follows its
// config's supportsImages, as every other model does.
//
// glm-5.3-flash left the list on 2026-12-07: with the image part really
// sent (a per-model override), a 64x64 red PNG with a dark digit 4 came
// back "4", HTTP 200, without the reminder (ruan-cat, plugins#2108). The
// 10-13 filtering was not seen again. glm-5.3 and glm-5.2 weren't retested
// with an image part, so they stay.
export function textOnly(site, model) {
  return !!site.noImages?.has(model)
}

export const NPM = "@ai-sdk/openai-compatible"

export const api = (site) => site.endpoint + "/v2"

// MESSAGES is the API SDK package for Anthropic's Messages shape, which
// WorkBuddy serves the Claude models on, beside its chat completions:
// <endpoint>/v1/messages. Those models are Anthropic's own, and their
// thinking is asked for the way Anthropic asks it (thinking.type adaptive
// with output_config.effort), which the chat endpoint has no field for: a
// chat carries reasoning_effort alone, and WorkBuddy's chat endpoint gives
// the same answer at every level, so an agent that picked max got no more
// than one that picked low. See nativeOf.
export const NPM_MESSAGES = "@ai-sdk/anthropic"
export const apiMessages = (site) => site.endpoint + "/v1"

// nativeOf is whether site serves model on Messages rather than chat: a
// Claude model, on a site that serves Messages at all (site.messages).
// Measured 2026-10-24 on WorkBuddy's China build, each model of
// /v3/config's cli agent asked on /v1/messages: claude-opus-5.5,
// claude-sonnet-5.5, claude-opus-5 and claude-opus-4.8-1m answered in
// Anthropic's stream; glm-5.3 and deepseek-v4.1-flash answered 500, gpt-5.5
// and kimi-k3-1 400. An account may still be refused a Claude model it has
// no entitlement for (11158), which is the account's, not the endpoint's.
// WorkBuddy AI (www.workbuddy.ai) has no such route: /v1/messages,
// /v2/messages and /v1/messages?beta=true are all "404 Route Not Found"
// there, whatever the model, so its models stay on chat, a Claude one too
// should it list one.
export function nativeOf(site, model) {
  return site?.messages === true && /^claude-/i.test(String(model ?? ""))
}

// ---- WorkBuddy's API ------------------------------------------------------

// OPENAI_SDK and NODE are what the CLI's chats go out through: the OpenAI
// SDK it bundles (7.39.0 in CLI 2.181.0's lazy chunk, X-Stainless-Package-
// Version; 6.25.0 in 2.165.0) and the Node its Electron runs it on
// (Electron 37.10.3, ELECTRON_RUN_AS_NODE).
export const OPENAI_SDK = "7.39.0"
export const NODE = "v22.21.1"
export const SDK_OS = { darwin: "MacOS", win32: "Windows", linux: "Linux", freebsd: "FreeBSD", openbsd: "OpenBSD", android: "Android" }
export const SDK_ARCH = { x64: "x64", arm64: "arm64", arm: "arm", ia32: "x32", x32: "x32" }

// chatHeaders sets on a chat what WorkBuddy's CLI adds to its model
// requests alone (axiosToFetchAdapter, both builds): the agent type
// (resolveModelCallAgentType, "main" for the conversation's own agent),
// the runtime where a build sends one, and the OpenAI SDK's own headers,
// which the CLI's fetch passes on. Its client has a 1200s timeout and
// no retries of its own.
//
// X-Private-Data is "true" on each of them, the value WorkBuddy's client
// sends when the user's data is not to be used to optimize its models
// (plugins#2313). CLI 2.181.0's getCustomHeaders sets it on every model
// request from the "model optimization" setting ("false" when it is on,
// "true" when it is off, and always "true" for an enterprise, where it is
// forced off), and applyPrivateDataHeaderPolicy takes it off a request to
// a custom model (isCustomModelRequest: an id starting "custom:" or
// "custom-local:") or one sent with the internal headers skipped. The
// plugin sends the value that keeps the data out, whatever the agent put
// there. The model list, the usage calls and the speech routes go without
// it, as the client's do: nothing else in the CLI sets it, and the
// desktop's own requests carry it only on its image proxy (VlmUpstream).
//
// A custom model's request goes without X-Agent-Intent too: the CLI sets
// it again only where shouldApplyInternalModelRequestHeaders holds (never
// for a custom model), and the transformRequest it adds for a custom model
// drops X-Private-Data and X-Agent-Intent both, whatever was set before
// (plugins#2320). sign() sets the intent, so this runs after every sign()
// of a chat.
//
// customModel is whether WorkBuddy's CLI takes model as a custom one by its
// id (isCustomModelRequest: CUSTOM_MODEL_ID_PREFIX "custom:", an
// enterprise's own model, or CUSTOM_LOCAL_MODEL_PREFIX "custom-local:").
export const customModel = (model) => typeof model === "string" && /^custom(-local)?:/.test(model)

export function chatHeaders(site, headers, model) {
  if (customModel(model)) {
    headers.delete("X-Private-Data")
    headers.delete("X-Agent-Intent")
  } else headers.set("X-Private-Data", "true")
  headers.set("X-Agent-Type", "main")
  if (site.runtime) headers.set("X-Agent-Runtime", site.runtime)
  else headers.delete("X-Agent-Runtime")
  headers.set("Accept", "application/json")
  headers.set("X-Stainless-Retry-Count", "0")
  headers.set("X-Stainless-Timeout", "1200")
  headers.set("X-Stainless-Lang", "js")
  headers.set("X-Stainless-Package-Version", OPENAI_SDK)
  headers.set("X-Stainless-OS", SDK_OS[process.platform] ?? (process.platform ? `Other:${process.platform}` : "Unknown"))
  headers.set("X-Stainless-Arch", SDK_ARCH[process.arch] ?? (process.arch ? `other:${process.arch}` : "unknown"))
  headers.set("X-Stainless-Runtime", "node")
  headers.set("X-Stainless-Runtime-Version", NODE)
  applyCnChatExtras(site, null, headers, model)
}

// keyAccount is the account an API key (OpenCode's {type: "api", key}) is
// sent as, the way WorkBuddy's own CLI sends one (@tencent-ai/codebuddy-code
// 2.177.0, CODEBUDDY_API_KEY): its API-key sign-in is a session whose access
// token is the key and whose uid is "anonymous_" and the key's last eight
// characters (ACC_USER_ID unset), personal, with no domain and no
// enterprise; and its model requests carry the key twice, X-API-Key and
// Authorization: Bearer (getCustomHeaders). Its requests go to the build's
// own host, the one its other sign-ins use: for the China build that is
// copilot.tencent.com, the CLI's own endpoint for that build
// (CODEBUDDY_INTERNET_ENVIRONMENT=internal, product.internal.json), and the
// same API as www.workbuddy.cn, where the keys are made (the CLI's
// CN_SAAS_CORE_API_FRONT_DOORS); for the international build,
// www.workbuddy.ai (the CLI's own default, www.codebuddy.ai, is CodeBuddy's,

// ---- models -----------------------------------------------------------------

// variants are the reasoning levels as OpenCode gives them to the AI SDK.
export function variants(efforts) {
  return Object.fromEntries((efforts ?? []).map((e) => [e, { reasoningEffort: e }]))
}

// configModels is the site's own list as a provider's models, each on the
// API it is served on: a Claude model on Messages, the rest on chat.
// A model declared here (before an account's list is read, for a key
// whose CLI reads no config, or when /v3/config can't be read) takes images
// unless textOnly says the site drops them: both sites' configs mark every
// model supportsImages (read 2026-11-01), and a chat to WorkBuddy AI's
// kimi-k3 with a two-colour PNG named both colours (plugins#572). Declared
// text-only, as before, every model read as one that can't see.
export function configModels(site) {
  return Object.fromEntries(site.models.map(([id, name, context, efforts, output]) => [id, {
    name,
    limit: { context, output: output ?? 0 },
    tool_call: true,
    attachment: !textOnly(site, id),
    modalities: { input: textOnly(site, id) ? ["text"] : ["text", "image"], output: ["text"] },
    // OpenCode (and magpie's host) read a config model's package and URL
    // from provider: { npm, api }, not api
    ...(nativeOf(site, id) ? { provider: { npm: NPM_MESSAGES, api: apiMessages(site) } } : {}),
    ...(efforts ? { reasoning: true, variants: variants(efforts) } : {}),
  }]))
}

export function modelOf(site, provider, m) {
  return {
    id: m.id,
    providerID: provider.id,
    name: m.name,
    api: { id: m.id, url: nativeOf(site, m.id) ? apiMessages(site) : api(site), npm: nativeOf(site, m.id) ? NPM_MESSAGES : NPM },
    status: "active",
    headers: {},
    options: {},
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    ...(Number.isFinite(m.context) || Number.isFinite(m.output) ? { limit: { ...(Number.isFinite(m.context) ? { context: m.context } : {}), ...(Number.isFinite(m.output) ? { output: m.output } : {}) } } : {}),
    capabilities: {
      temperature: true,
      reasoning: !!m.efforts?.length,
      attachment: !!m.images,
      toolcall: m.toolcall !== false,
      input: { text: true, image: !!m.images, audio: false, video: false, pdf: false },
      output: { text: true, image: false, audio: false, video: false, pdf: false },
      interleaved: false,
    },
    release_date: "",
    variants: variants(m.efforts),
    // magpie's own: served at no cost to the plan's credits
    free: !!m.free,
    // magpie's own: the credits a request costs, as a multiple (0: none)
    rate: m.rate ?? 0,
    // magpie's own: the price before a discount running now (0: none)
    rateWas: m.rateWas ?? 0,
  }
}

// liveModels asks WorkBuddy's product config for the plan's models: the
// "cli" agent's list, each with its details. The CLI User-Agent picks
// WorkBuddy's config (a bare WorkBuddy/<v> gets CodeBuddy IDE's, no cli).
// creditsOf reads a model's credits, the multiple WorkBuddy's picker shows
// by it: "x0.03", "0" or 0; "x0.00" is free. A rate it can't read (or
// none, or an infinite one) is undefined: the model is neither free nor
// rated. The same rule as magpie's built-in (wbCredits).
export function creditsOf(c) {
  if (c == null || c === "") return undefined
  const s = String(c).trim().toLowerCase().replace(/\s+credits?$/, "").replace(/^x/, "")
  const n = Number(s)
  return s !== "" && Number.isFinite(n) && n >= 0 ? n : undefined
}

// freeCredits says whether a model's credits are none: "x0.00", "0" or 0.
// A rate it can't read is not free.
export function freeCredits(c) {
  return creditsOf(c) === 0
}

// discountOf reads a promotion's price: its discountedCredits ("0.50x",
// "0.00x"), else the factor times the model's own credits.
export function discountOf(p, base) {
  const said = creditsOf(String(p.discount?.discountedCredits ?? "").trim().replace(/x$/i, ""))
  if (said !== undefined) return said
  const raw = p.discount?.factor
  const f = typeof raw === "number" ? raw : (typeof raw === "string" && raw.trim() !== "" ? Number(raw) : NaN)
  return Number.isFinite(f) && f >= 0 && base !== undefined ? base * f : undefined
}

// running says whether a promotion is on at now: enabled, and inside its
// validFrom..validUntil. Its daily hours are not looked at here.
export function running(p, now) {
  if (!p || p.enabled === false || p.enabled === 0 || p.enabled === "false" || p.enabled === "0") return false
  const from = Date.parse(p.schedule?.validFrom ?? "")
  const until = Date.parse(p.schedule?.validUntil ?? "")
  if (!Number.isFinite(from) || !Number.isFinite(until)) return false
  return from <= now && now < until
}

// priceOf is a model's price as magpie keeps it, from its credits and the
// config's modelPromotions (what WorkBuddy's picker shows as 限时免费,
// 夜间免费, 夜间折扣). magpie keeps the list it is given until it asks
// again, so a price that holds only some hours of the day (Hy4 preview,
// free 23:00–8:00 only) is given as its full price, never as free: a list
// asked for at night would otherwise say "free" all day (#121). A discount
// for whole days (Step-5-Preview's 独家限免) is the price now, with the
// price before it as rateWas.
export function priceOf(d, promotions, now = Date.now()) {
  const base = creditsOf(d.credits)
  if (base === 0) return { free: true, rate: 0 }
  const mine = (Array.isArray(promotions) ? promotions : []).filter(
    (p) => p?.kind === "discount" && Array.isArray(p.modelIds) && p.modelIds.includes(d.id) && running(p, now),
  )
  if (mine.some((p) => Array.isArray(p.schedule?.daily) && p.schedule.daily.length)) {
    // by the hour: the full price, which the credits are unless a night
    // discount already took them to its own price
    const night = mine.filter((p) => p.discount && Array.isArray(p.schedule?.daily) && p.schedule.daily.length)
    if (base === undefined) return { free: false }
    return { free: false, rate: base }
  }
  const off = mine.filter((p) => p.discount).map((p) => discountOf(p, base)).filter((r) => r !== undefined)
  if (off.length) {
    const r = Math.min(...off)
    return { free: r === 0, rate: r, ...(base !== undefined && base > r ? { rateWas: base } : {}) }
  }
  if (base === undefined) return {}
  return { free: base === 0, rate: base }
}

// effortsOf are the levels a config model takes. Most list them in
// reasoning.supportedEfforts; some (fast-model, deepseek-v4.1-flash, kimi-k3,
// gemini-3.5-flash … on both sites, plugins#255) say only supportsReasoning
// and a default reasoning.effort. Those take low, high and max (each
// reasoned under a real account, on four of them) and their own default.
export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"]
export function effortsOf(d, site, id) {
  const said = d.reasoning?.supportedEfforts
  if (Array.isArray(said) && said.length) {
    const clean = [...new Set(said.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim()))]
    if (!clean.length) return []
    // A Claude model on Messages takes max though the config's list stops
    // at xhigh: measured 2026-10-24, output_config.effort "max" answered
    // 200 on each Claude model, and on claude-opus-5.5 with more thinking
    // than xhigh (11248 thinking tokens against 1999, one run each). How
    // much more a level gives varies by model and run; what matters here
    // is that a client picking max reaches the server as max, not xhigh.
    // On chat max means nothing more (see NPM_MESSAGES), so a model there
    // keeps what the config says.
    if (nativeOf(site, id) && !clean.includes("max")) return [...clean, "max"]
    return clean
  }
  if (d.supportsReasoning !== true) return []
  const own = d.reasoning?.effort
  const set = new Set(["low", "high", "max", ...(typeof own === "string" && EFFORT_ORDER.includes(own) ? [own] : [])])
  return EFFORT_ORDER.filter((e) => set.has(e))
}

// isCompletion is whether a request is a chat completion: one to
// .../chat/completions, or, with no URL to read, a body holding a chat's
// messages. Nothing else the loader's fetch sends (magpie's drawings to
// /v2/images/*) is a chat: it goes neither gzipped nor given an effort.
export function isCompletion(url, chat) {
  let path = ""
  try {
    path = new URL(String(url ?? "")).pathname
  } catch {}
  if (path) return /\/chat\/completions\/?$/.test(path)
  return Array.isArray(chat?.messages)
}

// defaultEffortOf is the level WorkBuddy's own client asks a model for when
// the user picked none: its CLI's configureThinkingSettings (WorkBuddy
// 5.9.3, CLI 2.165.0) takes the session's effort, else the settings', else
// the config's reasoning.defaultEffort, else reasoning.effort, and sends it
// as reasoning_effort unless thinking was turned off. A request with no
// reasoning_effort is not thinking on WorkBuddy's side: measured 2026-10-28
// on www.workbuddy.ai, deepseek-v4.1-flash (defaultEffort "high") answered
// with 0 reasoning tokens without one, and thought at low and high
// (troilus1011 on X, OpenCode's default variant). A default the model's
// levels don't hold is left out, as the CLI clamps it to one they do.
export function defaultEffortOf(d, efforts) {
  const own = d.reasoning?.defaultEffort ?? d.reasoning?.effort
  return typeof own === "string" && efforts.includes(own) ? own : undefined
}

// SMALL_BUDGET is the largest output budget a chat can name and still be
// one no client meant to think in: Anthropic's API takes thinking only with
// a budget of at least 1024 tokens and a max_tokens above it, so a request
// of 1024 or less can't have asked for thinking there, and a client's own
// short asks (a session title, a classification) name such budgets. A
// default effort spends them on reasoning: itspig (#643) saw 230+ title
// requests at max_tokens 64 on deepseek-v4-pro end out=64, reasoning=64,
// no text. Measured 2026-11-03 on www.workbuddy.ai, deepseek-v4.1-flash-sg
// at its default high: max_tokens 64 ended "length" with 64 reasoning
// tokens and no text; without an effort it answered the title.
export const SMALL_BUDGET = 1024

// withDefaultEffort gives a chat that names no effort the model's default
// (defaultEffortOf), as WorkBuddy's client sends it; true when it did. An
// effort the client named, "none" too, goes as it came. A chat whose
// max_tokens is SMALL_BUDGET or less is given none: WorkBuddy doesn't
// think without one, so its budget goes to the answer.
export function withDefaultEffort(chat, list) {
  if (!chat || typeof chat !== "object" || namesEffort(chat)) return false
  const rawLimit = chat.max_tokens ?? chat.max_completion_tokens
  const limit = typeof rawLimit === "string" && rawLimit.trim() !== "" ? Number(rawLimit) : rawLimit
  if (typeof limit === "number" && limit > 0 && limit <= SMALL_BUDGET) return false
  const m = list?.find((x) => x.id === chat.model)
  if (!m?.effort) return false
  chat.reasoning_effort = m.effort
  return true
}

// namesEffort is whether a chat names its effort itself, in either spelling
export function namesEffort(chat) {
  const named = (v) => v !== undefined && v !== null && !(typeof v === "string" && !v.trim())
  return named(chat.reasoning_effort) || (!!chat.reasoning && typeof chat.reasoning === "object" && named(chat.reasoning.effort))
}

export async function liveModels(outFetch, site, a) {
  const { sign, askWithDeviceToken, endpointOf, versionedSite, cliAgent } = catalogDeps
  const headers = new Headers()
  sign(site, a, headers)
  headers.set("User-Agent", cliAgent(versionedSite(site)))
  headers.set("X-Requested-With", "XMLHttpRequest")
  headers.set("Accept", "application/json")
  const res = await askWithDeviceToken(outFetch, site, a, endpointOf(site, a) + "/v3/config", { signal: AbortSignal.timeout(15000) }, headers, "config")
  const text = await readBody(res)
  const env = JSON.parse(text)
  if (!res.ok) throw new Error(`${site.name}'s config: HTTP ${res.status}`)
  if (env.code) throw new Error(`${site.name}'s config: ${env.msg} (${env.code})`)
  const cfg = env.data
  if (!cfg || typeof cfg !== "object" || !Array.isArray(cfg.models)) throw new Error(`${site.name}'s config has no models`)
  const models = cfg.models.filter((x) => x && typeof x === "object")
  const out = []
  const seen = new Set()
  const add = (id, d) => {
    if (typeof id !== "string" || !id || seen.has(id)) return
    seen.add(id)
    const m = { id, name: d?.name || id }
    if (d) {
      if (Number.isFinite(d.maxInputTokens)) m.context = d.maxInputTokens
      if (Number.isFinite(d.maxOutputTokens)) m.output = d.maxOutputTokens
      m.images = d.supportsImages === true && !textOnly(site, id)
      m.toolcall = d.supportsToolCall !== false
      Object.assign(m, priceOf(d, cfg.modelPromotions))
      const es = effortsOf(d, site, id)
      if (es.length) {
        const canOff = d.reasoning?.canDisableThinking
        const off = (!d.onlyReasoning && (canOff == null || canOff)) || OFF_TAKEN.has(id)
        m.efforts = [...(off ? ["none"] : []), ...es]
        const def = defaultEffortOf(d, m.efforts)
        if (def) m.effort = def
      }
    }
    out.push(m)
  }
  let cli = false
  for (const agent of Array.isArray(cfg.agents) ? cfg.agents : []) {
    if (!agent || typeof agent !== "object") continue
    if (agent.name !== "cli") continue
    cli = true
    for (const id of Array.isArray(agent.models) ? agent.models : []) add(id, models.find((x) => x.id === id))
  }
  // An enterprise's own models ("custom:<name>|<name>", modelType
  // "enterprise") come in the config's models, not in the cli agent's
  // list: WorkBuddy's CLI (as bundled in WorkBuddy 5.5.6, read from its
  // AgentManager.computeModels) appends every model whose id starts with
  // "custom:" to the agent's list itself, after the ones the agent names,
  // in the config's order (plugins#1015). The id is sent as it is, "|" and
  // all: WorkBuddy serves a chat to it. The CLI
  // appends models tagged "custom" or "chat" too; those in a desktop's
  // config are its own local models, with their own url and apiKey, and
  // aren't WorkBuddy's to serve, so they stay out.
  if (cli) {
    for (const d of models) {
      if (typeof d?.id === "string" && d.id.startsWith("custom:") && !seen.has(d.id)) add(d.id, d)
    }
  }
  // tell apart models the config names alike: deepseek-v4.1-flash and
  // deepseek-v4.1-flash-sg are both "Deepseek-V4.1-Flash". The bare name
  // goes to the model whose id the others' start with, whatever the
  // config's order (plugins#1881): with -sg listed first, the plain model
  // read "Deepseek-V4.1-Flash (deepseek-v4.1-flash)" and looked like the
  // variant. The others are named by the rest of their id ("(SG)"). With no
  // such id, the first in order keeps the name and the rest show their id.
  const alike = new Map()
  for (const m of out) alike.set(m.name, [...(alike.get(m.name) ?? []), m])
  for (const [name, ms] of alike) {
    if (ms.length < 2) continue
    const base = ms.find((b) => ms.every((m) => m === b || m.id.startsWith(b.id + "-"))) ?? ms[0]
    for (const m of ms) {
      if (m === base) continue
      const rest = m.id.startsWith(base.id + "-") ? m.id.slice(base.id.length + 1) : ""
      m.name = `${name} (${rest ? rest.toUpperCase() : m.id})`
    }
  }
  return out
}

// ---- the plugins --------------------------------------------------------------

// AFTER_TOOLS_REFUSED is WorkBuddy's 400 code 11153, "the conversation must
// end with a user message", which WorkBuddy AI's gemini-3.8-flash answers to a
// chat whose tool results are followed by the user's message (#113): Claude
// Code's reminders, a user's words sent mid-task, a tool's images, which
// magpie hands over in a user message after the results. It does end with a
// user message; the same chat with any other message between them is served.

export function createCatalogRuntime({ site, outFetch, offline, freeOnly, speechModels, remoteConfig }) {
    // Each site's factory has its own maps; the key also carries the realm and
    // credential, so accounts of one site never share a catalog or its failures.
    const LIST_TTL = 600_000
    const LIST_MISS_TTL = 30_000
    const lists = new Map()
    const listFlights = new Map()
    const listKey = (a) => [site.id, a.uid ?? "", a.enterpriseId ?? "", a.domain ?? "", a.source === "key" ? `key:${a.key}` : `oauth:${a.access ?? ""}`].join("|")
    // listed is the account's live list: ten minutes of a good read, thirty
    // seconds of a failed one, and one request shared by all concurrent callers.
    // The last good list remains available when a later read fails.
    const listed = async (a, fresh = false) => {
      const k = listKey(a)
      const was = lists.get(k)
      const now = Date.now()
      if (!fresh && was?.list && now - was.at < (was.failed ? LIST_MISS_TTL : LIST_TTL)) {
        return was.list
      }
      const flying = listFlights.get(k)
      if (flying) return flying
      const run = (async () => {
        try {
          const list = await liveModels(outFetch, site, a)
          lists.set(k, { at: Date.now(), list, good: list, failed: false })
          if (lists.size > 64) lists.delete(lists.keys().next().value)
          return list
        } catch (e) {
          const good = was?.good ?? was?.list
          lists.set(k, { at: Date.now(), failed: true, list: good, good, error: e })
          if (lists.size > 64) lists.delete(lists.keys().next().value)
          if (good) return good
          throw e
        } finally {
          listFlights.delete(k)
        }
      })()
      listFlights.set(k, run)
      return run
    }
    // effortList is the list a chat's default effort is read from
    // (withDefaultEffort): listed's, or null when there is none to read — a
    // key WorkBuddy's CLI reads no config with (as models does), or a read
    // that failed within PRICE_TTL, so a config that can't be read costs a
    // chat one try a minute, not one each
    const unlisted = new Map()
  
    const effortList = async (a) => {
      if (a.source === "key" && !remoteConfig(a.key)) return null
      const k = listKey(a)
      const missed = unlisted.get(k)
      if (missed && Date.now() - missed < PRICE_TTL) return null
      try {
        return await listed(a)
      } catch {
        unlisted.set(k, Date.now())
        if (unlisted.size > 64) unlisted.delete(unlisted.keys().next().value)
        return null
      }
  }
    // shown is a list (by id) without the models this site said are offline
    // (offline): an account's own list, a key's and the one declared alike,
    // on either site and for an enterprise's account too
    const shown = (ms) => {
      if (!offline.size || !ms || typeof ms !== "object") return ms
      const now = Date.now()
      return Object.fromEntries(Object.entries(ms).filter(([id]) => !isOffline(offline, id, now)))
    }
    // withSpeech is a list with the speech models on it (speechModels); with
    // "Free models only" on it has none, as WorkBuddy names no price for them
    const withSpeech = (ms, provider) => (freeOnly() ? ms : { ...ms, ...speechModels(site, provider) })
  return { listed, effortList, shown, withSpeech }
}
