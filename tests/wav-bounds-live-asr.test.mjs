import { test } from "node:test"
import assert from "node:assert/strict"

import { WorkBuddyAIAuthPlugin, WorkBuddyAuthPlugin, _internal as I } from "../index.mjs"

const SITE = I.SITES["workbuddy-ai"]
const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } })
const client = {
  auth: { get: async () => undefined, set: async () => {}, remove: async () => {}, lock: async (_k, fn) => await fn(undefined), recovering: new Set() },
  app: { log: async () => {} },
}
const auth = {
  type: "oauth", access: "acc-wav", refresh: "ref-wav", uid: "u-wav", accountId: "u-wav",
  source: "browser", domain: "www.workbuddy.ai", expires: Date.now() + 3600_000,
}

// A small valid PCM WAV; `frames` is the number of sample frames, not bytes.
function wav({ rate = 16000, channels = 1, bits = 16, tag = 1, frames = 160 } = {}) {
  const width = bits / 8
  const data = Buffer.alloc(frames * width * channels, 0x40)
  const fmtSize = tag === 0xfffe ? 40 : 16
  const h = Buffer.alloc(28 + fmtSize)
  h.write("RIFF", 0)
  h.writeUInt32LE(20 + fmtSize + data.length, 4)
  h.write("WAVE", 8)
  h.write("fmt ", 12)
  h.writeUInt32LE(fmtSize, 16)
  h.writeUInt16LE(tag, 20)
  h.writeUInt16LE(channels, 22)
  h.writeUInt32LE(rate, 24)
  h.writeUInt32LE(rate * channels * width, 28)
  h.writeUInt16LE(channels * width, 32)
  h.writeUInt16LE(bits, 34)
  if (tag === 0xfffe) {
    h.writeUInt16LE(22, 40)
    h.writeUInt16LE(1, 44) // WAVE_FORMAT_EXTENSIBLE SubFormat GUID's PCM tag
  }
  h.write("data", 20 + fmtSize)
  h.writeUInt32LE(data.length, 24 + fmtSize)
  return Buffer.concat([h, data])
}

const transcribe = async (wavBytes, options = {}, seen = []) => {
  const plugin = await WorkBuddyAIAuthPlugin({
    client,
    magpie: { option: (_id, key) => options[key] },
    fetch: async (input, init) => {
      seen.push({ url: String(input), method: init?.method })
      return json({ code: 0, text: "hello" })
    },
  })
  const loader = await plugin.auth.loader(async () => auth)
  const form = new FormData()
  form.append("model", "workbuddy-transcribe")
  form.append("file", new Blob([wavBytes], { type: "audio/wav" }), "recording.wav")
  const req = new Request("https://www.workbuddy.ai/v1/audio/transcriptions", { method: "POST", body: form })
  return await loader.fetch(req)
}

test("wavBounds and wavPcm reject sample rates under 4000 Hz and durations over 2 hours", () => {
  const low = wav({ rate: 1000, frames: 100 })
  assert.equal(I.wavBounds(low).error, "the recording is at 1000 Hz, too low for speech: send a WAV of 4000 Hz or more")
  assert.match(I.wavPcm(low).error, /1000 Hz/)
  assert.equal(I.wavBounds(wav({ rate: 4000, frames: 100 })), null)

  // Duration is computed from the PCM byte length without allocating a 2h buffer.
  const tooLong = I.wavBoundsOf({
    fmt: { rate: 16000, channels: 1, bits: 16 },
    data: { length: 16000 * 2 * (3 * 3600) + 2 },
  })
  assert.match(tooLong.error, /180 minutes long: send it in parts of 120 minutes at most/)
  assert.equal(I.wavBoundsOf({ fmt: { rate: 16000, channels: 1, bits: 16 }, data: { length: 16000 * 2 * I.LIVE_LONGEST } }), null)
  assert.equal(I.monoOf(Buffer.alloc(320), { tag: 1, channels: 1, rate: 1000, bits: 16 }).error, "the recording is at 1000 Hz, too low for speech: send a WAV of 4000 Hz or more")
})

test("wavPcm converts valid PCM WAVs to 16 kHz mono PCM16 without allocation blowups", () => {
  const exact = wav({ rate: 16000, channels: 1, bits: 16, frames: 320 })
  const pcm = I.wavPcm(exact)
  assert.ok(Buffer.isBuffer(pcm))
  assert.equal(pcm.length, 640)
  assert.equal(pcm.readInt16LE(0), 0x4040)

  const stereo32 = wav({ rate: 32000, channels: 2, bits: 16, frames: 320 })
  const down = I.wavPcm(stereo32)
  assert.ok(Buffer.isBuffer(down))
  assert.equal(down.length, 320) // 320 frames at 32 kHz -> 160 frames at 16 kHz

  const mono8k = wav({ rate: 8000, channels: 1, bits: 16, frames: 320 })
  const up = I.wavPcm(mono8k)
  assert.ok(Buffer.isBuffer(up))
  assert.equal(up.length, 640 * 2) // 8000 -> 16000

  const extensible = wav({ rate: 16000, channels: 1, bits: 16, tag: 0xfffe, frames: 100 })
  assert.equal(I.wavPcm(extensible).length, 200)
  assert.equal(I.wavPcm(Buffer.from("not a wav at all")), null)
  assert.equal(I.wavPcm(wav({ bits: 12, frames: 10 })), null)
})

test("ai_live_asr is declared only on WorkBuddy AI, default off, with multilingual copy", async () => {
  const ai = await WorkBuddyAIAuthPlugin({ client, magpie: { option: () => undefined }, fetch: json })
  const cn = await WorkBuddyAuthPlugin({ client, magpie: { option: () => undefined }, fetch: json })
  const opt = ai.auth.options.find((o) => o.key === I.AI_LIVE_ASR)
  assert.equal(I.AI_LIVE_ASR, "ai_live_asr")
  assert.equal(I.LIVE_ASR, "/v2/audio/asr?model=cloud-asr-3")
  assert.equal(opt.default, false)
  for (const lang of ["zh", "zh-TW", "ja", "de"]) {
    assert.ok(opt.labels?.[lang] && opt.descriptions?.[lang])
  }
  assert.ok(!cn.auth.options.some((o) => o.key === I.AI_LIVE_ASR))
})

test("live framing, pacing, headers and transcript text helpers match the protocol", () => {
  const pcm = Buffer.alloc(I.LIVE_PIECE * 2 + 17, 7)
  const frames = I.liveFrames(pcm)
  assert.equal(frames.length, 3)
  assert.equal(frames[0].length, I.LIVE_PIECE)
  assert.equal(frames[2].length, 17)
  assert.deepEqual(Buffer.concat(frames), pcm)
  assert.equal(I.livePaceMs(0), 0)
  assert.equal(I.livePaceMs(I.LIVE_PIECE), 20)
  assert.deepEqual(JSON.parse(I.liveStart()), { event: "asr.start", audio: { format: "pcm", sample_rate: 16000, channel: 1 } })
  assert.deepEqual(JSON.parse(I.liveEnd()), { event: "asr.end" })

  const h = I.liveHeaders(SITE, auth)
  assert.equal(h.Authorization, "Bearer acc-wav")
  assert.equal(h["X-User-Id"], "u-wav")
  assert.equal(h["X-Domain"], "www.workbuddy.ai")
  assert.equal(h["X-IDE-Type"], "WorkBuddy")
  assert.equal(h["User-Agent"], "WorkBuddy/" + SITE.app)
  for (const k of ["X-Request-ID", "X-Conversation-ID", "X-Conversation-Request-ID", "X-Conversation-Message-ID"]) {
    assert.match(h[k], /^[0-9a-f-]{36}$/)
  }
  assert.equal(I.heardText({ text: "你好世界" , sentences: [{ text: "你好" }, { text: "世界" }] }), "你好世界")
  assert.equal(I.heardText({ text: "hello world", sentences: [{ text: "hello" }, { text: "world" }] }), "hello world")
  assert.equal(I.heardText({ text: "plain" }), "plain")
})

test("the Node host is honestly reported as lacking signed-header WebSocket support", async () => {
  assert.equal(I.liveTransportAvailable(), Boolean(globalThis.process?.versions?.bun || globalThis.Deno))
  const pcm = Buffer.alloc(128)
  const res = await I.heardLive(SITE, auth, pcm)
  assert.equal(res.status, 503)
  assert.match(await res.text(), /signed request headers|ai_live_asr/)
})

// A WebSocket implementation that accepts signed headers, as Bun's does; used
// to test the real framing/timeout/error logic without faking host support.
class MockWebSocket {
  static OPEN = 1
  static instances = []
  constructor(url, init) {
    this.url = url
    this.headers = init?.headers ?? {}
    this.readyState = 0
    this.sent = []
    MockWebSocket.instances.push(this)
    queueMicrotask(() => {
      this.readyState = MockWebSocket.OPEN
      this.onopen?.()
    })
  }
  send(frame) {
    this.sent.push(frame)
    const last = this.sent.at(-1)
    if (typeof last === "string" && JSON.parse(last).event === "asr.start" && !this.failWith) {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "asr.started" }) }))
    } else if (typeof last === "string" && JSON.parse(last).event === "asr.end" && !this.failWith) {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "asr.done", data: { text: "hello world" } }) }))
    } else if (this.failWith) {
      queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(this.failWith) }))
    }
  }
  close() {
    this.readyState = 3
  }
}

test("heardLive streams bounded frames over a signed WebSocket and returns a transcript", async () => {
  MockWebSocket.instances = []
  const pcm = Buffer.alloc(I.LIVE_PIECE + 10, 3)
  const res = await I.heardLive(SITE, auth, pcm, { WebSocketImpl: MockWebSocket })
  assert.equal(res.status, 200)
  assert.deepEqual(await res.json(), { code: 0, text: "hello world" })
  const ws = MockWebSocket.instances[0]
  assert.match(ws.url, /^wss:\/\/www\.workbuddy\.ai\/v2\/audio\/asr\?model=cloud-asr-3$/)
  assert.equal(ws.headers.Authorization, "Bearer acc-wav")
  assert.equal(ws.headers["X-IDE-Type"], "WorkBuddy")
  assert.equal(ws.sent[0], I.liveStart())
  assert.equal(ws.sent.at(-1), I.liveEnd())
  const audio = ws.sent.slice(1, -1)
  assert.deepEqual(Buffer.concat(audio), pcm)
  assert.ok(audio.every((f) => f.length <= I.LIVE_PIECE))
})

test("heardLive surfaces WebSocket errors, quiet timeouts and aborts without leaking timers", async () => {
  MockWebSocket.instances = []
  class ErrorWS extends MockWebSocket {
    constructor(url, init) {
      super(url, init)
      this.failWith = { type: "error", error: { type: "invalid_request_error", message: "bad audio", code: 400001 } }
    }
  }
  const err = await I.heardLive(SITE, auth, Buffer.alloc(64), { WebSocketImpl: ErrorWS })
  assert.equal(err.status, 400)
  assert.match(await err.text(), /bad audio/)

  class QuietWS extends MockWebSocket {
    send() {}
  }
  const quiet = await I.heardLive(SITE, auth, Buffer.alloc(64), { WebSocketImpl: QuietWS, quiet: 20 })
  assert.equal(quiet.status, 504)
  assert.match(await quiet.text(), /it said nothing/)

  const ac = new AbortController()
  const abort = I.heardLive(SITE, auth, Buffer.alloc(64), { WebSocketImpl: MockWebSocket, signal: ac.signal })
  ac.abort(new Error("cancelled"))
  await assert.rejects(abort, /cancelled/)
})

test("default transcription still POSTs /agenttool/v1/asr; bounds apply on both paths", async () => {
  const seen = []
  const ok = await transcribe(wav({ rate: 16000, frames: 100 }), {}, seen)
  assert.equal(ok.status, 200)
  assert.deepEqual(await ok.json(), { text: "hello" })
  assert.equal(seen.length, 1)
  assert.match(seen[0].url, /\/agenttool\/v1\/asr$/)

  seen.length = 0
  const low = await transcribe(wav({ rate: 1000, frames: 100 }), {}, seen)
  assert.equal(low.status, 400)
  assert.match((await low.json()).error.message, /1000 Hz/)
  assert.equal(seen.length, 0, "an out-of-bounds WAV is never uploaded")

  seen.length = 0
  const refused = await transcribe(wav({ rate: 16000, frames: 100 }), { [I.AI_LIVE_ASR]: true }, seen)
  assert.equal(refused.status, 503)
  assert.match((await refused.json()).error.message, /signed request headers/)
  assert.equal(seen.length, 0, "the Node host must not send unsigned WebSocket frames")

  seen.length = 0
  const lowLive = await transcribe(wav({ rate: 1000, frames: 100 }), { [I.AI_LIVE_ASR]: true }, seen)
  assert.equal(lowLive.status, 400)
  assert.match((await lowLive.json()).error.message, /1000 Hz/)
  assert.equal(seen.length, 0)
})
