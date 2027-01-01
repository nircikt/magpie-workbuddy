// Provider options, their gates, and the small pure text/response helpers they
// share. Dependency-injected from index.mjs so this module stays acyclic and
// directly importable in tests.
import { gateCnIdentityHeaders } from "./client-version.mjs"
import { gateDeviceToken } from "./device-token.mjs"

export const HIDE_DSH = "hide_dsh"
export const FREE_ONLY = "free_only"
export const PRICE_TTL = 60_000
export const AI_LIVE_ASR = "ai_live_asr"
export const DEVICE_TOKEN = "device_token"
export const CN_IDENTITY = "cn_identity_headers"

// Opt-in fail-closed guard for the China build's X-Device-Token
// (lib/turing-guard.mjs). Fail-open is the default: only the CN provider
// option "device_token_fail_closed" turns the guard on, and the escape
// hatches in lib/turing-guard.mjs (WORKBUDDY_TURING_FAIL_OPEN=1,
// WORKBUDDY_DEVICE_TOKEN=off / MAGPIE_WORKBUDDY_DEVICE_TOKEN=off,
// device_token: false) always restore the legacy token-less request.
// The gate is registered per site by createOptions, so a plugin constructed
// without the option leaves every guarded path in its original fail-open
// shape.
export const DEVICE_TOKEN_FAIL_CLOSED = "device_token_fail_closed"
const turingFailClosedGates = new Map()

export function gateTuringFailClosed(siteId, on) {
  if (typeof siteId === "string" && typeof on === "function") turingFailClosedGates.set(siteId, on)
}

export function turingFailClosed(site) {
  const gate = turingFailClosedGates.get(site?.id)
  if (!gate) return false
  try { return gate() === true } catch { return false }
}

export const textOfContent = (c) =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((p) => (typeof p === "string" ? p : typeof p?.text === "string" ? p.text : "")).join("") : ""

const DSH_LINES = [
  [/You are an AI agent,? powered by DeepSeek Harness\.?/g, "You are an AI agent."],
  [/DeepSeek Harness (Web GUI)/g, "$1"],
  [/DeepSeek Harness (implementation checkout)/g, "agent $1"],
  [/\bDSH itself\b/g, "the agent itself"],
]
// before and after a name, what makes it part of a path, a file's name or
// an identifier rather than a word of prose
const IN_PATH_BEFORE = String.raw`(?<![\p{L}\p{N}_/\\.~:@-])`
const IN_PATH_AFTER = String.raw`(?![\p{L}\p{N}_/\\@-]|\.\w|\s+--[A-Za-z])`
const DSH_PROSE = [
  ...DSH_LINES,
  [new RegExp(IN_PATH_BEFORE + "([Tt]he )?DeepSeek Harness" + IN_PATH_AFTER, "gu"), (_, the) => (the ?? "the ") + "agent harness"],
  [new RegExp(IN_PATH_BEFORE + "DSH" + IN_PATH_AFTER, "gu"), "the agent harness"],
]

// dshHidden takes the name out of text dsh wrote (the system prompt, a
// tool's description); in the user's or the assistant's text (said) only
// dsh's own lines are reworded.
export function dshHidden(text, said = false) {
  for (const [re, to] of said ? DSH_LINES : DSH_PROSE) text = text.replace(re, to)
  return text
}

// hideDsh puts dshHidden on the text of a chat's messages (Chat
// Completions or Messages: a string, or a part of type text), on Messages'
// system, and on the tools' descriptions; true when it changed any.
// A tool's result (role tool, or a tool_result part) is left as it came.
export function hideDsh(chat) {
  if (!chat || typeof chat !== "object") return false
  let changed = false
  const parts = (content, said) => {
    if (typeof content === "string") {
      const t = dshHidden(content, said)
      if (t !== content) changed = true
      return t
    }
    if (!Array.isArray(content)) return content
    return content.map((p) => {
      if (!p || typeof p.text !== "string" || (p.type !== undefined && p.type !== "text")) return p
      const t = dshHidden(p.text, said)
      if (t === p.text) return p
      changed = true
      return { ...p, text: t }
    })
  }
  if (Array.isArray(chat.messages))
    for (const m of chat.messages) {
      if (!m || typeof m !== "object" || m.role === "tool" || m.role === "function") continue
      const own = m.role !== "system" && m.role !== "developer"
      if (own) {
        const raw = textOfContent(m.content)
        const markers = [/implementation checkout/i, /Web GUI/i, /powered by DeepSeek Harness/i].filter((re) => re.test(raw)).length
        if (markers < 2) continue
      }
      m.content = parts(m.content, own)
    }
  if (chat.system !== undefined) chat.system = parts(chat.system, false)
  const described = (o) => {
    if (!o || typeof o !== "object") return
    if (Array.isArray(o)) return o.forEach(described)
    for (const k of Object.keys(o)) {
      if (k === "description" && typeof o[k] === "string") {
        const t = dshHidden(o[k])
        if (t !== o[k]) {
          o[k] = t
          changed = true
        }
      } else described(o[k])
    }
  }
  if (Array.isArray(chat.tools)) described(chat.tools)
  return changed
}

// cnEstimateOption is CN_ESTIMATE as magpie shows it in the provider's
// editor: what it counts, the size, and whom it is for.
export function cnEstimateOption({ CN_FLASH_CAP = 2e8, CN_ESTIMATE = "cn_flash_estimate" } = {}) {
  const size = `${CN_FLASH_CAP / 1e6}M`
  return {
    key: CN_ESTIMATE,
    label: "Count deepseek-v4.1-flash's daily tokens",
    description: `For accounts used only through this magpie. Counts deepseek-v4.1-flash tokens from this computer's usage against the ${size} a day WorkBuddy was measured to allow, so an account's usage cap stops the model before WorkBuddy refuses it. Use elsewhere isn't counted.`,
    labels: {
      zh: "统计 deepseek-v4.1-flash 每日 token",
      "zh-TW": "統計 deepseek-v4.1-flash 每日 token",
      ja: "deepseek-v4.1-flash の 1 日の token を数える",
      de: "Tägliche Tokens von deepseek-v4.1-flash zählen",
    },
    descriptions: {
      zh: `只适用于仅通过本机 magpie 使用的账号。按本机用量统计 deepseek-v4.1-flash 的 token，对照实测的每日 ${size} 上限，账号的用量上限会在 WorkBuddy 拒绝之前停用这个模型。在别处的用量不计入。`,
      "zh-TW": `只適用於僅透過本機 magpie 使用的帳號。依本機用量統計 deepseek-v4.1-flash 的 token，對照實測的每日 ${size} 上限，帳號的用量上限會在 WorkBuddy 拒絕之前停用這個模型。在別處的用量不計入。`,
      ja: `この magpie だけで使うアカウント向けです。このコンピューターの使用量から deepseek-v4.1-flash の token を数え、実測の 1 日 ${size} に対して表示するので、WorkBuddy に断られる前にアカウントの使用上限でモデルを止められます。ほかでの使用は数えません。`,
      de: `Nur für Konten, die allein über dieses magpie genutzt werden. Zählt die Tokens von deepseek-v4.1-flash aus der Nutzung dieses Computers gegen die gemessenen ${size} pro Tag, sodass die Nutzungsgrenze des Kontos das Modell stoppt, bevor WorkBuddy ablehnt. Nutzung anderswo wird nicht gezählt.`,
    },
  }
}

// aiEstimateOption is AI_ESTIMATE as magpie shows it in WorkBuddy AI's
// provider editor, beside the China build's cnEstimateOption: what window it
// counts, its measured size, and whom it is for.
export function aiEstimateOption({ FREE_WINDOW_AI = { cap: 1e9 }, AI_ESTIMATE = "ai_flash_estimate" } = {}) {
  const size = `${FREE_WINDOW_AI.cap / 1e6}M`
  return {
    key: AI_ESTIMATE,
    label: "Count the free model's token window",
    description: `For accounts used only through this magpie. Counts WorkBuddy AI's deepseek-v4.1-flash free-model window from this computer's usage.jsonl ledger (${size} a day, as measured) and exposes its used/resetsAt to routing, so an account cap can sit on it. Use elsewhere isn't counted; a WorkBuddy refusal always wins.`,
    default: false,
    labels: {
      zh: "统计免费模型的 token 窗口",
      "zh-TW": "統計免費模型的 token 窗口",
      ja: "無料モデルの token ウィンドウを数える",
      de: "Token-Fenster der kostenlosen Modelle zählen",
    },
    descriptions: {
      zh: `只适用于仅通过本机 magpie 使用的账号。按本机 usage.jsonl 账本统计 WorkBuddy AI 的 deepseek-v4.1-flash 免费模型窗口（实测每日 ${size}），并把已用量与重置时间提供给路由，因此可以把账号上限设在这个窗口上。在别处的用量不计入；WorkBuddy 的拒绝始终优先。`,
      "zh-TW": `只適用於僅透過本機 magpie 使用的帳號。依本機 usage.jsonl 帳本統計 WorkBuddy AI 的 deepseek-v4.1-flash 免費模型窗口（實測每日 ${size}），並把已用量與重設時間提供給路由，因此可在這個窗口上設定帳號上限。在別處的用量不計入；WorkBuddy 的拒絕一律優先。`,
      ja: `この magpie だけで使うアカウント向けです。このコンピューターの usage.jsonl から WorkBuddy AI の deepseek-v4.1-flash 無料モデル窗口（実測 1 日 ${size}）を数え、使用量とリセット時刻をルーティングに渡します。ほかでの使用は数えません。WorkBuddy の拒否が常に優先します。`,
      de: `Nur für Konten, die allein über dieses magpie genutzt werden. Zählt WorkBuddy AIs kostenloses deepseek-v4.1-flash-Fenster aus der lokalen usage.jsonl (gemessen: ${size} pro Tag) und gibt Nutzung und Reset-Zeit an das Routing. Nutzung anderswo zählt nicht; eine Ablehnung von WorkBuddy gewinnt immer.`,
    },
  }
}

// AI_LIVE_ASR is WorkBuddy AI's opt-in WebSocket transcription (upstream
// 0.2.101), off by default. The default /agenttool/v1/asr HTTP path is
// unchanged; turning this on sends WAV recordings as 16 kHz mono PCM16 in
// 10x-chunked frames over /v2/audio/asr?model=cloud-asr-3 when the host's
// WebSocket runtime accepts signed request headers.
export function aiLiveAsrOption() {
  return {
    key: AI_LIVE_ASR,
    label: "Use live WebSocket speech recognition",
    description: "WorkBuddy AI only, off by default. Sends WAV recordings as 16 kHz mono PCM16 in 10x-chunked frames over the signed WebSocket /v2/audio/asr?model=cloud-asr-3 instead of POST /agenttool/v1/asr. Requires a WebSocket runtime that accepts signed request headers; otherwise the request is refused with 503 instead of being sent unsigned. WAV inputs under 4000 Hz or over 2 hours are always rejected.",
    default: false,
    labels: {
      zh: "使用实时 WebSocket 语音转写",
      "zh-TW": "使用即時 WebSocket 語音轉寫",
      ja: "リアルタイム WebSocket 音声認識を使う",
      de: "Live-WebSocket-Spracherkennung verwenden",
    },
    descriptions: {
      zh: "仅 WorkBuddy AI，默认关闭。将 WAV 录音转换为 16 kHz 单声道 PCM16，按 10 倍速分片经带签名的 WebSocket /v2/audio/asr?model=cloud-asr-3 发送，替代 POST /agenttool/v1/asr。需要支持在握手请求上带签名的 WebSocket 运行时，否则返回 503 而不发送无签名请求。低于 4000 Hz 或超过 2 小时的 WAV 始终被拒绝。",
      "zh-TW": "僅 WorkBuddy AI，預設關閉。將 WAV 錄音轉為 16 kHz 單聲道 PCM16，以 10 倍速分片經帶簽章的 WebSocket /v2/audio/asr?model=cloud-asr-3 傳送，取代 POST /agenttool/v1/asr。需要支援在握手請求帶簽章的 WebSocket 執行階段，否則回傳 503 而不傳送未簽章請求。低於 4000 Hz 或超過 2 小時的 WAV 一律拒絕。",
      ja: "WorkBuddy AI のみ、既定はオフ。WAV を 16 kHz モノラル PCM16 に変換し、10 倍速のチャンクで署名付き WebSocket /v2/audio/asr?model=cloud-asr-3 へ送ります（POST /agenttool/v1/asr の代わり）。署名ヘッダーを付けられる WebSocket 実行時が必要で、使えない場合は未署名で送らず 503 を返します。4000 Hz 未満または 2 時間超の WAV は常に拒否します。",
      de: "Nur WorkBuddy AI, standardmäßig aus. WAV-Aufnahmen werden als 16 kHz Mono-PCM16 in 10-fach getakteten Blöcken über den signierten WebSocket /v2/audio/asr?model=cloud-asr-3 statt per POST /agenttool/v1/asr gesendet. Erfordert eine WebSocket-Laufzeit, die signierte Anfrageheader akzeptiert; sonst wird mit 503 abgelehnt statt unsigniert zu senden. WAV unter 4000 Hz oder über 2 Stunden werden immer abgelehnt.",
    },
  }
}

// notFree is the answer to a request the switch keeps from WorkBuddy. Its
// words say the model, not the account, is what is turned away, so magpie
// rests that model alone and asks another provider of it; they name no
// quota or credit, which would rest the whole account as out of credit.
export function notFree(site, model, why) {
  const msg = why
    ? `${site.name}'s model list couldn't be read (${why}), so whether model ${model || "(none)"} is free is unknown; with "Free models only" on it isn't sent`
    : `model ${model || "(none)"} is not available while "Free models only" is on: ${site.name} charges for it. Turn the switch off in ${site.name}'s provider settings to use it`
  return new Response(JSON.stringify({ error: { message: msg, type: "invalid_request_error", code: why ? "free_only_unknown" : "model_not_found" } }), {
    status: why ? 503 : 404,
    headers: { "content-type": "application/json", "X-Magpie-Sign-In": "kept" },
  })
}

// createOptions registers this site's option gates and builds magpie's
// provider editor options. `option` keeps magpie?.option?.(site.id, key)
// exactly, including optional chaining on both magpie and option.
export function createOptions({ magpie, site, CN_FLASH_CAP = 2e8, CN_ESTIMATE = "cn_flash_estimate", FREE_WINDOW_AI = { cap: 1e9 }, AI_ESTIMATE = "ai_flash_estimate" }) {
  const option = (key) => magpie?.option?.(site.id, key)
  // FREE_ONLY is the switch that keeps an account off credits (#430): its
  // list holds only the models WorkBuddy serves at no cost (priceOf's free),
  // and a request for any other is answered here, never sent. A price that
  // can't be read is not free, and a list that can't be read sends nothing.
  const freeOnly = () => option(FREE_ONLY) === true
  // the China build's switch, off unless the user turns it on; the AI
  // build declares none (its window is counted already)
  const cnEstimate = () => !site.ai && option(CN_ESTIMATE) === true
  // WorkBuddy AI's free token window counted and routed (AI_ESTIMATE), and
  // its opt-in live WebSocket transcription (AI_LIVE_ASR), both off by default
  const aiEstimate = () => site.ai && option(AI_ESTIMATE) === true
  const aiLiveAsr = () => site.ai && option(AI_LIVE_ASR) === true
  // on by default: magpie hands over the user's value, else the default;
  // OpenCode, with no magpie, has it on
  const dshOff = () => option(HIDE_DSH) !== false
  // DEVICE_TOKEN is the China build's own switch for the device proof
  // (attachDeviceTokenFor): on unless turned off. The international build
  // never has a token to send, whatever its provider says.
  gateDeviceToken(site.id, () => option(DEVICE_TOKEN) === false)
  // DEVICE_TOKEN_FAIL_CLOSED is the CN-only opt-in guard: off by default, so
  // a missing device token leaves the request as 0.1.16 sent it unless the
  // user asks for the typed 503. The international build never registers it.
  if (!site.ai) gateTuringFailClosed(site.id, () => option(DEVICE_TOKEN_FAIL_CLOSED) === true)
  // CN_IDENTITY is the opt-in 5.13.2 desktop identity header set; default off
  // so requests keep the measured pre-5.13 shape until a user turns it on.
  gateCnIdentityHeaders(site.id, () => option(CN_IDENTITY) === true)
  // onlyFree is a list with the switch on: its free models, or a failure
  // when there are none to tell (magpie then keeps the list it had)
  const onlyFree = (ms) => {
    if (!freeOnly()) return ms
    const free = ms.filter((m) => m.free)
    if (!free.length) throw new Error(`${site.name} lists no free model, and "Free models only" is on`)
    return free
  }
  const options = [
    {
      key: FREE_ONLY,
      label: "Free models only",
      description: `Lists only the models ${site.name} serves at no cost, and turns away a request for any other here instead of sending it, so no credits are spent. A model free only at night counts as paid.`,
      // the same words in magpie's other languages, and that the list
      // leaves models out while it is on (plugins#590); magpie's own
      // fields, which an older magpie and OpenCode leave alone
      labels: { zh: "仅免费模型", "zh-TW": "僅免費模型", ja: "無料モデルのみ", de: "Nur kostenlose Modelle" },
      descriptions: {
        zh: `只列出 ${site.name} 免费提供的模型；其他模型的请求在这里就被拒绝、不会发出，因此不消耗积分。只在夜间免费的模型按付费算。`,
        "zh-TW": `只列出 ${site.name} 免費提供的模型；其他模型的請求在這裡就被拒絕、不會送出，因此不消耗積分。只在夜間免費的模型以付費計。`,
        ja: `${site.name} が無料で提供するモデルだけを表示し、ほかのモデルへのリクエストは送信せずここで断るので、クレジットを消費しません。夜間だけ無料のモデルは有料として扱います。`,
        de: `Listet nur die Modelle, die ${site.name} kostenlos anbietet, und weist eine Anfrage an jedes andere hier ab, statt sie zu senden, sodass keine Credits verbraucht werden. Ein Modell, das nur nachts kostenlos ist, gilt als kostenpflichtig.`,
      },
      filtersModels: true,
    },
    {
      key: HIDE_DSH,
      label: "Hide DeepSeek Harness's name",
      description: `Takes DeepSeek Harness's name out of what it sends to ${site.name}: its opening line, and the lines naming its checkout and Web GUI. Paths, commands and tools stay as they are.`,
      default: true,
      labels: { zh: "隐去 DeepSeek Harness 的名字", "zh-TW": "隱去 DeepSeek Harness 的名字", ja: "DeepSeek Harness の名前を伏せる", de: "Namen von DeepSeek Harness ausblenden" },
      descriptions: {
        zh: `把 DeepSeek Harness 的名字从发给 ${site.name} 的内容里去掉：开头那句，以及说明它源码目录和 Web GUI 的几行。路径、命令和工具保持不变。`,
        "zh-TW": `把 DeepSeek Harness 的名字從送給 ${site.name} 的內容裡去掉：開頭那句，以及說明它原始碼目錄和 Web GUI 的幾行。路徑、命令和工具保持不變。`,
        ja: `${site.name} に送る内容から DeepSeek Harness の名前を外します。冒頭の一文と、チェックアウトや Web GUI を示す行が対象です。パス、コマンド、ツールはそのままです。`,
        de: `Entfernt den Namen von DeepSeek Harness aus dem, was an ${site.name} gesendet wird: die erste Zeile sowie die Zeilen zu seinem Checkout und seiner Web-GUI. Pfade, Befehle und Tools bleiben unverändert.`,
      },
    },
    // the China build's deepseek-v4.1-flash window counted from this
    // machine's ledger and routed on (CN_ESTIMATE, plugins#1806)
    // WorkBuddy AI's free window estimate (AI_ESTIMATE, upstream 0.2.103)
    // and opt-in live WebSocket ASR (AI_LIVE_ASR, upstream 0.2.101),
    // both default off; the China build keeps cn_flash_estimate.
    ...(site.ai ? [aiEstimateOption({ FREE_WINDOW_AI, AI_ESTIMATE }), aiLiveAsrOption()] : [cnEstimateOption({ CN_FLASH_CAP, CN_ESTIMATE })]),
    // the 5.13.2 desktop identity headers, opt-in and off by default:
    // measured only in the reference implementation, not yet proven safe
    // on CN here, so no request changes shape until a user turns it on
    ...(site.ai ? [] : [{
      key: CN_IDENTITY,
      label: "WorkBuddy 5.13 desktop identity headers",
      description: "Sends the China build's 5.13.2 first-party identity headers (X-Client-Version, X-Client-Platform, X-Client-Product, X-Agent-Core, X-Feature-Module, X-Auth-Method, X-Userinfo, and on a chat X-Root-Request-ID and baggage). Off by default; the international build and API-key sessions are unchanged.",
      default: false,
      labels: { zh: "WorkBuddy 5.13 桌面身份头", "zh-TW": "WorkBuddy 5.13 桌面身分標頭" },
      descriptions: {
        zh: "发送国内版 5.13.2 桌面客户端的第一方身份头（X-Client-Version、X-Client-Platform、X-Client-Product、X-Agent-Core、X-Feature-Module、X-Auth-Method、X-Userinfo，对话还会带 X-Root-Request-ID 与 baggage）。默认关闭；国际版与 API Key 会话不受影响。",
        "zh-TW": "送出國內版 5.13.2 桌面客戶端的第一方身分標頭（X-Client-Version、X-Client-Platform、X-Client-Product、X-Agent-Core、X-Feature-Module、X-Auth-Method、X-Userinfo，對話另帶 X-Root-Request-ID 與 baggage）。預設關閉；國際版與 API Key 工作階段不受影響。",
      },
    }]),
    // Opt-in fail-closed guard for the China build's X-Device-Token.
    // Fail-open stays the default: the legacy token-less path is only
    // refused when the user explicitly turns this on, and every escape
    // hatch still wins (lib/turing-guard.mjs).
    ...(site.ai ? [] : [{
      key: DEVICE_TOKEN_FAIL_CLOSED,
      label: "Require device token (fail closed)",
      description: "China build only: when a device token cannot be minted, refuse chat, /v3/config, billing meter and speech requests with HTTP 503 turing_token_unavailable and X-Magpie-Sign-In: kept instead of sending them without the proof. Off by default (fail open); WORKBUDDY_TURING_FAIL_OPEN=1, WORKBUDDY_DEVICE_TOKEN=off / MAGPIE_WORKBUDDY_DEVICE_TOKEN=off and device_token: false always restore the legacy token-less path. The international build and API-key sessions are never fail-closed.",
      default: false,
      labels: { zh: "要求设备令牌（失败即拒绝）", "zh-TW": "要求裝置令牌（失敗即拒絕）", ja: "デバイストークンを必須にする（失敗時は拒否）", de: "Gerätetoken erzwingen (bei Fehler ablehnen)" },
      descriptions: {
        zh: "仅国内版：无法取得设备令牌时，对话、/v3/config、计费与语音请求返回 HTTP 503 turing_token_unavailable 并带 X-Magpie-Sign-In: kept，不发送无令牌请求。默认关闭（失败放行）；WORKBUDDY_TURING_FAIL_OPEN=1、WORKBUDDY_DEVICE_TOKEN=off / MAGPIE_WORKBUDDY_DEVICE_TOKEN=off 与 device_token: false 始终恢复旧的无令牌路径。国际版与 API Key 会话永不失败即拒绝。",
        "zh-TW": "僅國內版：無法取得裝置令牌時，對話、/v3/config、計費與語音請求回傳 HTTP 503 turing_token_unavailable 並帶 X-Magpie-Sign-In: kept，不傳送無令牌請求。預設關閉（失敗放行）；WORKBUDDY_TURING_FAIL_OPEN=1、WORKBUDDY_DEVICE_TOKEN=off / MAGPIE_WORKBUDDY_DEVICE_TOKEN=off 與 device_token: false 一律恢復舊的無令牌路徑。國際版與 API Key 工作階段永不失敗即拒絕。",
        ja: "中国版のみ：デバイストークンを取得できない場合、チャット・/v3/config・課金・音声リクエストをトークンなしで送信せず、HTTP 503 turing_token_unavailable と X-Magpie-Sign-In: kept を返します。既定はオフ（失敗時は従来どおり送信）。WORKBUDDY_TURING_FAIL_OPEN=1、WORKBUDDY_DEVICE_TOKEN=off / MAGPIE_WORKBUDDY_DEVICE_TOKEN=off、device_token: false は常に従来のパスへ戻します。国際版と API キー セッションは対象外です。",
        de: "Nur für den China-Build: Kann kein Gerätetoken erzeugt werden, werden Chat-, /v3/config-, Abrechnungs- und Sprachanfragen nicht ohne Nachweis gesendet, sondern mit HTTP 503 turing_token_unavailable und X-Magpie-Sign-In: kept beantwortet. Standardmäßig aus (Fail-Open); WORKBUDDY_TURING_FAIL_OPEN=1, WORKBUDDY_DEVICE_TOKEN=off / MAGPIE_WORKBUDDY_DEVICE_TOKEN=off und device_token: false stellen immer den alten Pfad wieder her. Der internationale Build und API-Key-Sitzungen sind nie Fail-Closed.",
      },
    }]),
  ]
  return { options, freeOnly, cnEstimate, aiEstimate, aiLiveAsr, dshOff, onlyFree }
}
