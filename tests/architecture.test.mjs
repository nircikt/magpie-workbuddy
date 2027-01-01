// Architecture guard: the _internal facade is an append-only contract.
// 248 behavioral tests depend on these exact key names and on the mutable
// Map/Set identities exported through them. Dropping or renaming a key is a
// breaking change, so the whole key set is frozen here.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")

// Snapshot taken from the verified 0.1.16 baseline (331 keys, none undefined).
const INTERNAL_KEYS = [
  "renewedRefused", "refusedAnew", "anewHeld", "anewSaid", "accepted", "bareSaid", "nearKey", "invalidKey", "noted",
  "signInGone", "signInUnsure", "refreshRefused", "refusedOnce", "refusedSignIn", "refusedKey", "refusedSaid", "refusedWhy", "givenUpSaid",
  "unsure", "unsureRefused", "unsureWaiting", "unsureWords", "UNSURE_MOST", "failed", "retryWait",
  "aged", "agedTurn", "agedTurns", "AGED_GAP_MS", "aheadKey", "WBError", "savedElsewhere", "renewalSaid", "keptSaid", "saidAgain",
  "enterpriseHost", "NOT_ENTERPRISE", "domainBuild", "enterpriseNameOf", "noSummary", "SUMMARY", "ENTERPRISE_USAGE",
  "meterRefusal", "edgeRefused", "edgeCodes", "AUTH_DEVICE_PATHS",
  "upstreamBaselineStatus", "upstreamBaselineCached", "LOCAL_BASELINE", "clientVersion", "BASELINE_VERSION", "CN_IDENTITY_HEADERS",
  "applyCnIdentityHeaders", "applyCnChatExtras", "versionedSite", "DEVICE_TOKEN_AUTH_PATHS", "authDeviceHeaders",
  "attachDeviceTokenFor", "deviceToken", "deviceTokenStatus", "deviceTokenOff", "meterAsked", "withAuthLock", "authLockPath", "authWarnMode",
  "OFFLINE_CODE", "OFFLINE_TEXT", "OFFLINE_FOR", "offlineSaid", "offlineAnswer", "offlineKept", "sameAccount", "settleMs", "SIGN_IN",
  "unsavedSignIns", "SPEAKER", "LISTENER", "speechRoute", "speechHeaders", "spokenParts", "speechAsk", "spokenPcm", "resampled",
  "wavOf", "speechAnswer", "hearAsk", "heardAnswer", "speechModels", "speechConfig", "callText", "replyFacts", "reportEvents",
  "stepOf", "reporting", "machineOf", "endpointOf", "moved", "at", "signInsIn", "importSignIns", "importFrom", "otherSite",
  "withGrowth", "inputLengthOf", "HIDE_DSH", "hideDsh", "dshHidden", "planCodes", "listedExtra", "idFor", "OFF_TAKEN",
  "replyAfterToolsOn", "withDefaultEffort", "SMALL_BUDGET", "defaultEffortOf", "gzipped", "FREE_ONLY", "PRICE_TTL", "keyAccount",
  "remoteConfig", "cycleOf", "typeUnions", "systemAsUser", "systemKey", "DEFAULT_SYSTEM", "EDGE_READS", "fitShape",
  "replyAfterTools", "AFTER_TOOLS_REFUSED", "enterpriseUsageOf", "accountName", "notDesktop", "textOnly", "runsOutOf",
  "outlastsOf", "packagesOf", "endOf", "enterpriseHeaders", "enterpriseOf", "liveModels", "browserSignIn", "withSystem",
  "asReasoning", "normalizeToolChoice", "fitTools", "fitted", "renamed", "unsaid", "undsml", "dsmlText", "offersTools",
  "DSML_CUT", "CUT_SHORT", "coalesced", "FILTER_SAYS", "unflagged", "usageOf", "spareFree", "creditsLeft", "creditsResetOf",
  "creditsWindowOf", "noteCreditsRenewal", "creditsRenewalAt", "clearCreditsRenewal", "CREDITS_RENEWAL_MOST", "CREDITS_WAIT_MOST",
  "wbTime", "desktopHeld", "explained", "saidOf", "requestIdOf", "SAID_MAX", "messagesHint", "mergeExtraFields", "extraTap",
  "extraKept", "extraFieldsOn", "extraScope", "extraConversation", "keepExtra", "withoutExtraFields", "REFUSED_HINT",
  "RESTRICTED_HINT", "EXHAUSTED_HINT", "REFUSED_DOC", "commaPaused", "commaPausedOn", "opened", "freeCredits", "creditsOf",
  "priceOf", "fresh", "ahead", "lifeOf", "ageOf", "merge", "renewedTokens", "AHEAD_MS", "AGED_MS", "aheadHeld", "SITES",
  "renewing", "renewed", "refusedRefresh", "SESSION", "attend", "scopeOf", "turnKey", "conversationKey", "signatureOf",
  "isMessages", "withoutUnsigned", "withoutSignedThinking", "prepared", "answeredBefore", "nativeOf", "modelOf", "configModels",
  "freeWindowOf", "aiWindowApplies", "tokensShort", "freeWindowRows", "freeWindowLedger", "freeWindowRouting",
  "routingRefusalRows", "readRoutingRefusals", "readLedgerTail", "ledgerBack", "freeWindowIndex", "ledgerHeld", "ledgerReads",
  "LEDGER_PRUNE", "pinned", "pinning", "rowTime", "rowAccount", "ofAccount", "windowOffset", "windowReset", "CN_WINDOWS",
  "CN_FLASH_CAP", "CN_ESTIMATE", "cnWindows", "routedWindowOf", "cnEstimateOption", "FREE_WINDOW_AI", "FREE_WINDOW_SPAN",
  "FREE_WINDOW_GAP", "FREE_WINDOW_LEAD", "checkinOf", "API_MESSAGES", "API_CHAT", "routingReads", "routingParsed",
  "restIdentity", "routingLines", "ROUTING_LINE_MAX", "readBody", "fetchFailed", "windowModel", "resetOf", "resetAtOf",
  "discountOf", "running", "kindsOf", "creditWindow", "hasCall", "partType", "isCompletion", "namesEffort", "effortsOf",
  "authGc", "authSidecar", "authJournal", "authReadSidecar", "EXTRA_TOUCHED", "EXTRA_CHARS", "refreshDigest", "refreshed",
  "saveRenewed", "DEVICE_TOKEN_FAIL_CLOSED", "gateTuringFailClosed", "turingFailClosed", "guardActive", "withTuringGuard",
  "askWithDeviceToken", "gateDeviceToken", "deviceTokenForAccount", "perAccountEnabled", "withTuringErrorResponse",
  "requireDeviceToken", "TuringTokenUnavailableError", "shouldSendDeviceToken", "turingGuardEnabled", "turingFailOpen",
  "deviceTokenDisabled", "GUARD_CODE", "GUARD_STATUS", "SIGN_IN_HEADER", "AI_ESTIMATE", "aiWindows",
  "aiEstimateOption", "AI_LIVE_ASR", "aiLiveAsrOption", "SPOKEN_SLOWEST", "LIVE_LONGEST", "LIVE_ASR", "LIVE_PIECE",
  "LIVE_PACE", "LIVE_QUIET", "wavInfo", "wavBoundsOf", "wavBounds", "wavPcm", "monoOf", "liveHeaders", "heardText",
  "liveStart", "liveEnd", "liveFrames", "livePaceMs", "liveTransportAvailable", "heardLive", "unionsOf", "foldRoom",
  "folding", "safeSize", "textOf", "foldObject", "fitSchema", "objectRoot",
]

const libDir = join(root, "lib")
const libFiles = () => readdirSync(libDir).filter((f) => f.endsWith(".mjs")).sort()

// Parse static relative imports of a lib module (single-line import ... from "..." form).
const localImports = (file) => {
  const src = readFileSync(join(libDir, file), "utf8")
  const out = []
  const re = /(?:^|\n)\s*(?:import|export)\b[^;\n]*?from\s*["']([^"']+)["']/g
  let m
  while ((m = re.exec(src))) if (m[1].startsWith(".")) out.push(m[1])
  return out
}

test("_internal facade preserves all 331 keys with no undefined values", async () => {
  process.env.NODE_ENV = "test"
  const { _internal } = await import(pathToFileURL(join(root, "index.mjs")).href)
  assert.equal(INTERNAL_KEYS.length, 331)
  assert.deepEqual(Object.keys(_internal).sort(), [...INTERNAL_KEYS].sort())
  const missing = INTERNAL_KEYS.filter((k) => _internal[k] === undefined)
  assert.deepEqual(missing, [], `undefined exports: ${missing.join(", ")}`)
})

test("lib modules form an acyclic graph and never import ../index.mjs", () => {
  const files = libFiles()
  assert.ok(files.length >= 10, "expected at least the baseline lib modules")
  const graph = new Map()
  for (const f of files) {
    const deps = localImports(f)
    assert.ok(!deps.some((d) => /index\.mjs$/.test(d)), `${f} must not import index.mjs`)
    graph.set(f, deps.map((d) => d.split("/").pop()).filter((d) => graph.has(d) || files.includes(d)))
  }
  const visiting = new Set()
  const visited = new Set()
  const walk = (f, path) => {
    if (visiting.has(f)) throw new Error(`cyclic lib import: ${[...path, f].join(" -> ")}`)
    if (visited.has(f)) return
    visiting.add(f)
    for (const d of graph.get(f) ?? []) if (files.includes(d)) walk(d, [...path, f])
    visiting.delete(f)
    visited.add(f)
  }
  for (const f of files) walk(f, [])
})

test("every lib/*.mjs is directly importable under NODE_ENV=test", async () => {
  const prev = process.env.NODE_ENV
  process.env.NODE_ENV = "test"
  try {
    for (const f of libFiles()) {
      const mod = await import(pathToFileURL(join(libDir, f)).href)
      assert.ok(mod && typeof mod === "object", `${f} did not load as a module namespace`)
    }
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = prev
  }
})
