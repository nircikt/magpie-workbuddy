// wb-speech — extracted from index.mjs in 0.1.14 for modularity.
// Kept behaviour-identical; index.mjs re-exports its helpers through _internal.

import { randomUUID } from "node:crypto"

export function createSpeech({ modelOf, enterpriseHeaders, readBody, endpointOf }) {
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
// SPOKEN_SLOWEST is the lowest WAV sample rate a recording is taken at, in Hz
// (a telephone's is 8000); LIVE_LONGEST the longest it may be, in seconds —
// two hours are 230 MB at 16 kHz mono PCM16. The check runs from the PCM byte
// length before any output buffer is allocated, so a few KB declaring 1 Hz or
// a huge buffer declaring 16 kHz cannot hang or OOM the plugin host.
const SPOKEN_SLOWEST = 4000
const LIVE_LONGEST = 2 * 3600
// WorkBuddy AI's live transcription (its 5.13.4 app): WAV → 16 kHz mono
// PCM16, sent in 0.2-second frames at 10x real time over WebSocket.
const LIVE_ASR = "/v2/audio/asr?model=cloud-asr-3"
const LIVE_PIECE = SPOKEN_RATE * 2 * 0.2
const LIVE_PACE = 10
const LIVE_QUIET = 30_000
const LIVE_SIGNED_HEADERS = ["Authorization", "X-API-Key", "X-User-Id", "X-Enterprise-Id", "X-Tenant-Id", "X-Domain"]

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

// wavInfo reads a RIFF/WAVE container's fmt and data chunks without copying
// the audio: only the header bytes and the chunk table are touched. null for
// anything that isn't a WAV or has no fmt chunk.
function wavInfo(bytes) {
  if (!(bytes instanceof Uint8Array)) return null
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (b.length < 12 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") return null
  let f = null
  for (let at = 12; at + 8 <= b.length; ) {
    const id = b.toString("latin1", at, at + 4)
    const size = b.readUInt32LE(at + 4)
    const from = at + 8
    if (id === "fmt " && size >= 16 && from + 16 <= b.length) {
      let tag = b.readUInt16LE(from)
      if (tag === 0xfffe && size >= 26 && from + 26 <= b.length) tag = b.readUInt16LE(from + 24)
      f = { tag, channels: b.readUInt16LE(from + 2), rate: b.readUInt32LE(from + 4), bits: b.readUInt16LE(from + 14) }
    }
    if (id === "data") {
      const end = size && from + size <= b.length ? from + size : b.length
      return f ? { fmt: f, data: b.subarray(from, Math.max(from, end)) } : null
    }
    at = from + size + (size & 1)
  }
  return null
}

// wavBoundsOf checks a WAV's declared sample rate and duration from the data
// chunk's byte length, channels, sample rate and bits per sample. {error} for
// a recording outside those bounds, null otherwise.
function wavBoundsOf(info) {
  if (!info?.fmt) return null
  const { channels, rate, bits } = info.fmt
  const width = bits / 8
  if (!rate) return null
  if (rate < SPOKEN_SLOWEST) return { error: `the recording is at ${rate} Hz, too low for speech: send a WAV of ${SPOKEN_SLOWEST} Hz or more` }
  if (!Number.isInteger(width) || width <= 0 || !channels) return null
  const n = Math.floor(info.data.length / (width * channels))
  if (n / rate > LIVE_LONGEST) return { error: `the recording is ${Math.round(n / rate / 60)} minutes long: send it in parts of ${LIVE_LONGEST / 60} minutes at most` }
  return null
}

// wavBounds is wavBoundsOf for raw bytes, for the HTTP transcription path
// which sends the file as it came: it rejects out-of-bounds WAVs before they
// are uploaded, without changing the bytes of a valid one.
function wavBounds(bytes) {
  return wavBoundsOf(wavInfo(bytes))
}

// wavPcm is a WAV recording as the 16 kHz mono PCM16 the live transcription
// takes, null for anything else: PCM of 8, 16, 24 or 32 bits or 32-bit
// floats, its channels mixed to one. {error} is a WAV that isn't converted:
// its rate is below SPOKEN_SLOWEST or its duration exceeds LIVE_LONGEST.
function wavPcm(bytes) {
  const info = wavInfo(bytes)
  if (!info) return null
  const bad = wavBoundsOf(info)
  if (bad) return bad
  return monoOf(info.data, info.fmt)
}

function monoOf(data, { tag, channels, rate, bits }) {
  const read =
    tag === 1 && bits === 8 ? (at) => (data[at] - 128) / 128
    : tag === 1 && bits === 16 ? (at) => data.readInt16LE(at) / 32768
    : tag === 1 && bits === 24 ? (at) => data.readIntLE(at, 3) / 8388608
    : tag === 1 && bits === 32 ? (at) => data.readInt32LE(at) / 2147483648
    : tag === 3 && bits === 32 ? (at) => data.readFloatLE(at)
    : null
  if (!read || !channels || !rate) return null
  const bad = wavBoundsOf({ fmt: { channels, rate, bits }, data })
  if (bad) return bad
  const width = bits / 8
  const n = Math.floor(data.length / (width * channels))
  if (tag === 1 && bits === 16 && channels === 1 && rate === SPOKEN_RATE) return data.subarray(0, data.length & ~1)
  const per = Math.max(1, rate / SPOKEN_RATE)
  const m = rate > SPOKEN_RATE ? Math.floor(n / per) : n
  const out = Buffer.alloc(m * 2)
  for (let i = 0; i < m; i++) {
    const from = Math.floor(i * per)
    const to = Math.min(n, Math.max(from + 1, Math.floor((i + 1) * per)))
    let sum = 0
    for (let j = from; j < to; j++) for (let c = 0; c < channels; c++) sum += read((j * channels + c) * width)
    const v = sum / ((to - from) * channels)
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v * 32768))) || 0, i * 2)
  }
  return rate < SPOKEN_RATE ? resampled(out, rate, SPOKEN_RATE) : out
}

// liveHeaders are the signed headers WorkBuddy AI's app opens the live
// transcription with: the account's own speech headers plus its IDE names and
// fresh conversation ids.
function liveHeaders(site, a) {
  const from = speechHeaders(a, false)
  const h = {}
  for (const k of LIVE_SIGNED_HEADERS) if (from.has(k)) h[k] = from.get(k)
  for (const k of ["X-Request-ID", "X-Conversation-ID", "X-Conversation-Request-ID", "X-Conversation-Message-ID"]) h[k] = randomUUID()
  h["X-IDE-Type"] = "WorkBuddy"
  h["X-IDE-Name"] = "WorkBuddy"
  h["User-Agent"] = "WorkBuddy/" + site.app
  return h
}

// heardText is a transcript's text, joining sentences the server runs together.
function heardText(data) {
  const whole = typeof data?.text === "string" ? data.text : ""
  const parts = (Array.isArray(data?.sentences) ? data.sentences : []).map((s) => s?.text)
  if (!parts.length || parts.some((t) => typeof t !== "string")) return whole
  const bare = (t) => t.replace(/\s+/g, "")
  if (bare(parts.join("")) !== bare(whole)) return whole
  const wide = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/
  return parts
    .map((t) => t.trim())
    .filter(Boolean)
    .reduce((all, t) => all + (all && !wide.test(all.at(-1)) && !wide.test(t[0]) ? " " : "") + t, "")
}

// liveStart/liveEnd are the two control frames of the WebSocket protocol.
const liveStart = () => JSON.stringify({ event: "asr.start", audio: { format: "pcm", sample_rate: SPOKEN_RATE, channel: 1 } })
const liveEnd = () => JSON.stringify({ event: "asr.end" })
// liveFrames cuts pcm into frames no larger than LIVE_PIECE, never allocating
// more than the audio itself.
function liveFrames(pcm, piece = LIVE_PIECE) {
  if (!(pcm instanceof Uint8Array) || piece <= 0) return []
  const b = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)
  const out = []
  for (let from = 0; from < b.length; from += piece) out.push(b.subarray(from, Math.min(b.length, from + piece)))
  return out
}
// livePaceMs says when frame starting at byte `from` goes out at LIVE_PACE.
const livePaceMs = (from) => (from / (SPOKEN_RATE * 2 * LIVE_PACE)) * 1000

// liveTransportAvailable is honest about the host's WebSocket support. The
// protocol needs signed headers on the upgrade request; Node's built-in
// WebSocket (undici) ignores a headers option, so it must not be used to send
// unauthenticated frames. Bun and Deno accept headers; any other host can
// pass its own WebSocketImpl with header support to heardLive.
function liveTransportAvailable(WS = globalThis.WebSocket) {
  return typeof WS === "function" && Boolean(globalThis.process?.versions?.bun || globalThis.Deno)
}

// heardLive has pcm transcribed over the WebSocket and answers in WorkBuddy's
// {code, msg, text} shape, as the HTTP /agenttool/v1/asr route does.
async function heardLive(site, a, pcm, { signal, quiet = LIVE_QUIET, headers, WebSocketImpl } = {}) {
  const WS = WebSocketImpl ?? globalThis.WebSocket
  const h = headers ? Object.fromEntries(new Headers(headers)) : liveHeaders(site, a)
  signal?.throwIfAborted()
  const failed = (status, msg, code) => Response.json({ ...(code !== undefined && code !== null ? { code } : {}), msg }, { status })
  if ((WebSocketImpl ? typeof WS !== "function" : !liveTransportAvailable(WS)) || !h.Authorization) {
    return failed(503, `${site.name} live transcription needs a WebSocket runtime that supports signed request headers; turn off "ai_live_asr" to use /agenttool/v1/asr`)
  }
  const url = endpointOf(site, a) + LIVE_ASR
  const frames = liveFrames(pcm)
  const got = await new Promise((resolve, reject) => {
    const ws = new WS(url.replace(/^http/, "ws"), { headers: h })
    let opened = false
    let timer, pace
    const end = (settle, v) => {
      clearTimeout(timer)
      clearTimeout(pace)
      signal?.removeEventListener("abort", left)
      try {
        ws.close()
      } catch {}
      settle(v)
    }
    const left = () => end(reject, signal.reason)
    const alive = () => {
      clearTimeout(timer)
      timer = setTimeout(() => end(resolve, failed(504, `it said nothing for ${Math.round(quiet / 1000)} seconds`)), quiet)
    }
    const send = (i, began) => {
      while (i < frames.length) {
        const wait = began + livePaceMs(i * LIVE_PIECE) - performance.now()
        if (wait > 1) {
          pace = setTimeout(send, wait, i, began)
          return
        }
        if (ws.readyState !== WS.OPEN) return
        ws.send(frames[i++])
        alive()
      }
      ws.send(liveEnd())
    }
    signal?.addEventListener("abort", left, { once: true })
    alive()
    ws.onopen = () => {
      opened = true
      alive()
      ws.send(liveStart())
    }
    let started = false
    ws.onmessage = (e) => {
      let j
      try {
        j = JSON.parse(String(e.data))
      } catch {
        return
      }
      alive()
      const type = j?.type ?? j?.event
      if (type === "error" || j?.error || (j?.code && j.code !== 0)) {
        const why = j.error?.message || j.msg || j.message || "recognition failed"
        const code = j.error?.code ?? j.code
        end(resolve, failed(j.error?.type === "invalid_request_error" ? 400 : 502, why, code))
      } else if (type === "asr.started" && !started) {
        started = true
        send(0, performance.now())
      } else if (type === "asr.done") end(resolve, Response.json({ code: 0, text: heardText(j.data) }))
    }
    let why = ""
    ws.onerror = (e) => (why = e?.message || why)
    ws.onclose = (e) => {
      if (opened) end(resolve, failed(502, `the connection closed before the transcript was done (${[e.code, e.reason].filter(Boolean).join(" ")})`))
      else end(resolve, failed(502, why || "the connection didn't open"))
    }
  })
  return got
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

  return { SPEAKER, LISTENER, SPOKEN_RATE, OPENAI_PCM_RATE, SPOKEN_PART, SPEECH_FORMATS, HEARD_FORMATS, SPOKEN_SLOWEST, LIVE_LONGEST, LIVE_ASR, LIVE_PIECE, LIVE_PACE, LIVE_QUIET, speechModels, speechConfig, speechRoute, speechHeaders, utf8Bytes, spokenParts, speechFailure, speechAsk, spokenPcm, resampled, wavOf, speechAnswer, refusedSpeech, hearAsk, partType, heardAnswer, wavInfo, wavBoundsOf, wavBounds, wavPcm, monoOf, liveHeaders, heardText, liveStart, liveEnd, liveFrames, livePaceMs, liveTransportAvailable, heardLive }
}
