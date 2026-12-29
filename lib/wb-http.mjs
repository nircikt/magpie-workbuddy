// wb-http — extracted from index.mjs in 0.1.14 for modularity.
// Kept behaviour-identical; index.mjs re-exports its helpers through _internal.

const ERROR_BODY_LIMIT = 64 * 1024
const ERROR_BODY_IDLE_MS = 5_000
const JSON_BODY_LIMIT = 4 * 1024 * 1024
const JSON_BODY_IDLE_MS = 30_000

// readBody reads at most `limit` bytes and gives up when a chunk takes longer
// than `idleMs` to arrive. A truncated body throws instead of being returned
// as a parseable empty object; callers must never treat truncation as success.
async function readBody(res, limit = JSON_BODY_LIMIT, idleMs = JSON_BODY_IDLE_MS) {
  if (!res?.body) return ""
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const chunks = []
  let size = 0
  let idle
  const clear = () => {
    if (idle) clearTimeout(idle)
    idle = null
  }
  const wait = (p) => new Promise((resolve, reject) => {
    idle = setTimeout(() => {
      reader.cancel(new DOMException("The operation timed out.", "TimeoutError")).catch(() => {})
      reject(Object.assign(new Error("the reply body stopped arriving"), { name: "TimeoutError" }))
    }, idleMs)
    Promise.resolve(p).then((v) => { clear(); resolve(v) }, (e) => { clear(); reject(e) })
  })
  try {
    for (;;) {
      const { done, value } = await wait(reader.read())
      if (done) break
      if (size + value.byteLength > limit) {
        const e = Object.assign(new Error(`reply body exceeded ${limit} bytes`), { tooLarge: true })
        reader.cancel(e).catch(() => {})
        throw e
      }
      const take = value
      chunks.push(decoder.decode(take, { stream: true }))
      size += take.byteLength
    }
    chunks.push(decoder.decode())
    return chunks.join("")
  } finally {
    clear()
    await reader.cancel().catch(() => {})
  }
}

const readError = (res) => readBody(res, ERROR_BODY_LIMIT, ERROR_BODY_IDLE_MS)

export { ERROR_BODY_LIMIT, ERROR_BODY_IDLE_MS, JSON_BODY_LIMIT, JSON_BODY_IDLE_MS, readBody, readError }
