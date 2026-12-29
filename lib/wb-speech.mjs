// wb-speech — extracted from index.mjs in 0.1.14 for modularity.
// Kept behaviour-identical; index.mjs re-exports its helpers through _internal.

export function createSpeech({ modelOf, enterpriseHeaders, readBody }) {
// ---- speech -------------------------------------------------------------------

// WorkBuddy's desktop app reads a reply aloud and takes dictation through
// its own server (both builds' workbuddy-server, tts/service.ts and
// asr/service.ts, read from 5.9.3 and WorkBuddy AI 5.6.2):
//
//   POST <endpoint>/agenttool/v1/tts  {"text": …}, answered as SSE: each
//     "audio" event's data a piece of base64 raw PCM, 16-bit signed
//     little-endian mono at 16 kHz (use-tts-playback.ts, PCM_SAMPLE_RATE),
//     an "error" event's data the reason;
//   POST <endpoint>/agenttool/v1/asr  multipart, the recording as "audio"
//     (16 kHz mono WAV, recording.wav), answered {code, msg, text}, code 0
//     or none for a transcript.
//
// Neither names a model, a voice or a format: WorkBuddy has one voice and
// one recogniser. They are listed here as two models of their own, named
// so magpie knows what each is for (catalog.ServesOf: "-tts" speaks,
// "transcribe" transcribes), and magpie's /v1/audio/speech and
// /v1/audio/transcriptions, which arrive at this plugin's fetch in OpenAI's
// shape, are sent on in WorkBuddy's.
const SPEAKER = "workbuddy-tts"
const LISTENER = "workbuddy-transcribe"
const SPOKEN_RATE = 16000
// OPENAI_PCM_RATE is the rate OpenAI's response_format "pcm" is at, which
// a client asking for pcm plays it at
const OPENAI_PCM_RATE = 24000
// SPOKEN_PART is the most UTF-8 bytes of text one TTS request carries: the
// app's own (MAX_TEXT_BYTES), under the 1800 WorkBuddy's server allows
const SPOKEN_PART = 1000
const SPEECH_FORMATS = ["wav", "pcm"]
const HEARD_FORMATS = ["json", "text"]

// speechModels are the two as a provider's models: the speaker gives audio
// alone, and the recogniser is said to give nothing to talk with (its text
// is a transcript, as an embedding's vector is no reply), so magpie keeps
// both out of its chat lists (#3279) and serves them on the audio routes.
function speechModels(site, provider) {
  const as = (id, name, input, output) => ({
    ...modelOf(site, provider, { id, name }),
    capabilities: {
      temperature: false,
      reasoning: false,
      attachment: false,
      toolcall: false,
      input: { text: false, image: false, audio: false, video: false, pdf: false, ...input },
      output: { text: false, image: false, audio: false, video: false, pdf: false, ...output },
      interleaved: false,
    },
  })
  return {
    [SPEAKER]: as(SPEAKER, `${site.name} TTS`, { text: true }, { audio: true }),
    [LISTENER]: as(LISTENER, `${site.name} speech recognition`, { audio: true }, {}),
  }
}

// speechConfig is the same two as config models, for the list before an
// account's is read
function speechConfig(site) {
  const as = (name, input, output) => ({ name, limit: { context: 0, output: 0 }, tool_call: false, attachment: false, modalities: { input, output } })
  return {
    [SPEAKER]: as(`${site.name} TTS`, ["text"], ["audio"]),
    [LISTENER]: as(`${site.name} speech recognition`, ["audio"], []),
  }
}

// speechRoute is which audio route url is: "speech", "transcriptions",
// "translations", or "" for any other request
function speechRoute(url) {
  let path
  try {
    path = new URL(String(url)).pathname
  } catch {
    return ""
  }
  return path.match(/\/audio\/(speech|transcriptions|translations)$/)?.[1] ?? ""
}

// speechHeaders are what the app's server signs these two with: the
// account's token, uid, enterprise and domain, each only when it has one,
// and nothing of the chat's client headers. It asks through Node's own
// fetch (createWorkbuddyServerHttpFetch), so the User-Agent, Accept,
// Accept-Language and Sec-Fetch-Mode are that fetch's. A key is sent as
// WorkBuddy's CLI sends one (keyAccount), both headers.
function speechHeaders(a, json) {
  const h = new Headers()
  if (json) h.set("Content-Type", "application/json")
  h.set("Authorization", "Bearer " + a.access)
  if (a.source === "key") h.set("X-API-Key", a.key)
  if (a.uid) h.set("X-User-Id", a.uid)
  for (const [k, v] of Object.entries(enterpriseHeaders(a))) h.set(k, v)
  if (a.source !== "key" && typeof a.domain === "string" && a.domain) h.set("X-Domain", a.domain)
  h.set("User-Agent", "node")
  h.set("Accept", "*/*")
  h.set("Accept-Language", "*")
  h.set("Sec-Fetch-Mode", "cors")
  return h
}

const utf8Bytes = (s) => Buffer.byteLength(s, "utf8")

// spokenParts is text cut into pieces of at most SPOKEN_PART bytes, as the
// app cuts a long reply: at the last sentence end that fits, else the last
// comma or colon, else the last space, else where the bytes run out.
function spokenParts(text) {
  let rest = String(text ?? "").trim()
  const parts = []
  while (rest) {
    if (utf8Bytes(rest) <= SPOKEN_PART) {
      parts.push(rest)
      break
    }
    let fit = 0
    let bytes = 0
    for (const ch of rest) {
      const n = utf8Bytes(ch)
      if (bytes + n > SPOKEN_PART) break
      bytes += n
      fit += ch.length
    }
    const head = rest.slice(0, fit)
    const lastOf = (re) => {
      let at = -1
      for (const m of head.matchAll(re)) at = m.index + m[0].length
      return at
    }
    let cut = lastOf(/[。！？!?.\n]/g)
    if (cut <= 0) cut = lastOf(/[，,；;：:]/g)
    if (cut <= 0) cut = lastOf(/\s/g)
    if (cut <= 0) cut = fit
    const part = rest.slice(0, cut).trim()
    if (part) parts.push(part)
    rest = rest.slice(cut).trim()
  }
  return parts
}

// speechFailure is an answer in OpenAI's error shape, the account kept
function speechFailure(status, message, type = "invalid_request_error") {
  return new Response(JSON.stringify({ error: { message, type, code: status } }), {
    status,
    headers: { "content-type": "application/json", "X-Magpie-Sign-In": "kept" },
  })
}

// speechAsk reads OpenAI's /audio/speech body: the text cut for WorkBuddy,
// and the format to answer in. voice, speed and instructions have nowhere
// to go: WorkBuddy speaks in its one voice.
function speechAsk(body) {
  let b
  try {
    b = JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body))
  } catch {
    return { error: "send {\"model\", \"input\"} as JSON, as OpenAI's /v1/audio/speech takes it" }
  }
  if (typeof b?.input !== "string" || !b.input.trim()) return { error: "input is the text to read aloud, and it is empty" }
  const format = b.response_format ?? "wav"
  if (!["wav", "pcm"].includes(format)) return { error: `response_format must be wav or pcm; this provider cannot encode ${format}` }
  return { parts: spokenParts(b.input), format }
}

// spokenPcm is the PCM a TTS answer's SSE carries, its audio events in
// order, or {error} for an error event. The app reads it the same way:
// "event: " names an event, "data: " lines add to it, a blank line ends it.
function spokenPcm(sse) {
  const pieces = []
  let type = ""
  let data = ""
  let failed = null
  const flush = () => {
    if (!type && !data) return
    if (type === "error") { failed = data || "WorkBuddy couldn't read it aloud"; type = ""; data = ""; return }
    if (type === "audio" && data) pieces.push(Buffer.from(data, "base64"))
    type = ""
    data = ""
  }
  for (const raw of String(sse).replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    const line = raw
    const ev = /^event:\s?(.*)$/.exec(line)
    const da = /^data:\s?(.*)$/.exec(line)
    if (ev) type = ev[1].trim()
    else if (da) data += (data ? "\n" : "") + da[1]
    else if (line === "") flush()
  }
  flush()
  if (failed) return { error: failed }
  return { pcm: Buffer.concat(pieces) }
}

// resampled is 16-bit mono PCM at rate from, at rate to, by linear
// interpolation
function resampled(pcm, from, to) {
  const n = pcm.length >> 1
  if (!n || from === to) return pcm
  const m = Math.max(1, Math.round((n * to) / from))
  const out = Buffer.alloc(m * 2)
  for (let i = 0; i < m; i++) {
    const x = (i * from) / to
    const j = Math.floor(x)
    const a = pcm.readInt16LE(Math.min(j, n - 1) * 2)
    const b = pcm.readInt16LE(Math.min(j + 1, n - 1) * 2)
    out.writeInt16LE(Math.round(a + (b - a) * (x - j)), i * 2)
  }
  return out
}

// wavOf is 16-bit mono PCM at rate in a WAV file
function wavOf(pcm, rate) {
  if (pcm.length % 2) pcm = Buffer.concat([pcm, Buffer.from([0])])
  const h = Buffer.alloc(44)
  h.write("RIFF", 0)
  h.writeUInt32LE(36 + pcm.length, 4)
  h.write("WAVE", 8)
  h.write("fmt ", 12)
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20)
  h.writeUInt16LE(1, 22)
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * 2, 28)
  h.writeUInt16LE(2, 32)
  h.writeUInt16LE(16, 34)
  h.write("data", 36)
  h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

// speechAnswer is WorkBuddy's PCM as the format asked: pcm at OpenAI's
// 24 kHz, as a client asking for pcm plays it; anything else as WAV, the
// one container the plugin can write without an encoder (mp3, opus, aac
// and flac are answered WAV, its Content-Type saying so).
function speechAnswer(pcm, format) {
  if (format !== "pcm" && format !== "wav") return speechFailure(400, `response_format must be wav or pcm; this provider cannot encode ${format}`)
  if (!pcm.length) return speechFailure(502, "WorkBuddy's TTS returned no audio", "api_error")
  if (format === "pcm") return new Response(resampled(pcm, SPOKEN_RATE, OPENAI_PCM_RATE), { status: 200, headers: { "content-type": "audio/pcm" } })
  return new Response(wavOf(pcm, SPOKEN_RATE), { status: 200, headers: { "content-type": "audio/wav" } })
}

// refusedSpeech is a refusal of WorkBuddy's own ({code, msg}, or a body of
// text) with its status
async function refusedSpeech(res, what) {
  const raw = await readBody(res, 64 * 1024).catch(() => "")
  let said = raw.trim().slice(0, 300)
  try {
    const j = JSON.parse(raw)
    said = j?.msg || j?.message || j?.error?.message || said
    if (j?.code) said = `${said} (code ${j.code})`
  } catch {}
  return speechFailure(res.status, `WorkBuddy refused the ${what} (HTTP ${res.status})${said ? ": " + said : ""}`, res.status >= 500 ? "api_error" : "invalid_request_error")
}

// hearAsk reads OpenAI's /audio/transcriptions form: its file goes on as
// the app's "audio", under the file's own name and type; language and
// prompt have nowhere to go. json and text are answered: WorkBuddy gives
// no timings, so verbose_json, srt and vtt are not.
async function hearAsk(body, ctype) {
  let form
  try {
    form = body instanceof FormData ? body : await new Response(body, { headers: { "content-type": ctype } }).formData()
  } catch {
    return { error: "send the audio as multipart/form-data, as OpenAI's /v1/audio/transcriptions takes it: a file and a model" }
  }
  const file = form.get("file")
  if (!(file instanceof Blob) || !file.size) return { error: "the form has no audio: send it as the file field" }
  const format = String(form.get("response_format") ?? "json")
  if (!HEARD_FORMATS.includes(format)) return { error: `WorkBuddy's speech recognition answers json or text, not ${format}` }
  // the part's type as sent: a runtime's form reader can rename it (Bun
  // reads audio/wav as audio/x-wav), and the app sends audio/wav
  const type = partType(body, "file") || file.type
  const out = new FormData()
  out.append("audio", new Blob([await file.arrayBuffer()], { type }), typeof file.name === "string" && file.name ? file.name : "audio.wav")
  return { form: out, format }
}

// partType is the Content-Type a multipart body gives its part name, "" for
// none found
function partType(body, name) {
  let text
  if (typeof body === "string") text = body
  else if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
    const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    // the part's headers are near the start of it; the audio after them isn't read
    text = Buffer.from(bytes.subarray(0, 64 * 1024)).toString("latin1")
  } else return ""
  for (const chunk of text.split(/\r?\n\r?\n/)) {
    // the part's own headers: what follows its boundary line
    const head = chunk.slice(chunk.lastIndexOf("\n--") + 1)
    if (!new RegExp(`content-disposition:[^\\r\\n]*\\bname=(?:"${name}"|${name})(?=[;\\s]|$)`, "i").test(head)) continue
    return head.match(/content-type:\s*([^\r\n;]+)/i)?.[1]?.trim() ?? ""
  }
  return ""
}

// heardAnswer is WorkBuddy's {code, msg, text} as OpenAI answers the format
async function heardAnswer(res, format) {
  const raw = await readBody(res, 1 << 20).catch(() => "")
  let j
  try {
    j = JSON.parse(raw)
  } catch {}
  if (!j || typeof j !== "object") {
    if (!res.ok) return speechFailure(res.status, `WorkBuddy refused the transcription (HTTP ${res.status})${raw.trim() ? ": " + raw.trim().slice(0, 300) : ""}`, res.status >= 500 ? "api_error" : "invalid_request_error")
    return speechFailure(502, "WorkBuddy's speech recognition answered something that isn't JSON", "api_error")
  }
  const code = typeof j.code === "number" ? j.code : (typeof j.code === "string" && j.code.trim() ? Number(j.code) : 0)
  if ((code && code !== 0) || !res.ok) {
    const status = res.ok ? 502 : res.status
    return speechFailure(status, `WorkBuddy couldn't transcribe it: ${j.msg || "recognition failed"}${j.code ? ` (code ${j.code})` : ""}`, status >= 500 ? "api_error" : "invalid_request_error")
  }
  const text = typeof j.text === "string" ? j.text : ""
  if (format === "text") return new Response(text, { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } })
  return new Response(JSON.stringify({ text }), { status: 200, headers: { "content-type": "application/json" } })
}

  return { SPEAKER, LISTENER, SPOKEN_RATE, OPENAI_PCM_RATE, SPOKEN_PART, SPEECH_FORMATS, HEARD_FORMATS, speechModels, speechConfig, speechRoute, speechHeaders, utf8Bytes, spokenParts, speechFailure, speechAsk, spokenPcm, resampled, wavOf, speechAnswer, refusedSpeech, hearAsk, partType, heardAnswer }
}
