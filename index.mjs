// OpenCode provider plugins for WorkBuddy's plans, Tencent's two builds of
// WorkBuddy (CodeBuddy's desktop agent):
//   - workbuddy:    the China build, copilot.tencent.com
//   - workbuddy-ai: the international build, www.workbuddy.ai
// A WorkBuddy account signs in in the browser (Tencent's page, polled for
// the token as WorkBuddy's desktop app does) or is taken from WorkBuddy
// desktop's own sign-in. Its chats are chat completions at <endpoint>/v2,
// streamed only, with WorkBuddy's headers: a request whose User-Agent isn't
// WorkBuddy/<version> is refused (error 10085). Each build's headers are
// those of its current desktop app (see SITES' app, cli and appName).

import { createHash, randomBytes } from "node:crypto"
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readdirSync, readSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync, fsyncSync } from "node:fs"
import { arch, cpus, homedir, hostname, release, totalmem, userInfo } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { createGunzip, gzipSync } from "node:zlib"
import { attachDeviceToken, deviceToken, deviceTokenForAccount, deviceTokenOff, gateDeviceToken, markTokenBad, perAccountEnabled, status as deviceTokenStatus } from "./lib/device-token.mjs"
import { GUARD_CODE, GUARD_STATUS, SIGN_IN_HEADER, TuringTokenUnavailableError, deviceTokenDisabled, requireDeviceToken, shouldSendDeviceToken, turingFailOpen, turingGuardEnabled, withTuringErrorResponse } from "./lib/turing-guard.mjs"
import { BASELINE_CLI_VERSION, BASELINE_VERSION, CN_IDENTITY_HEADERS, applyCnChatExtras, applyCnIdentityHeaders, compareVersions, discoverClientVersion, gateCnIdentityHeaders } from "./lib/client-version.mjs"
import { LOCAL_BASELINE, status as upstreamBaselineCached, resolveBaseline as upstreamBaselineStatus } from "./lib/upstream-baseline.mjs"
import { ERROR_BODY_LIMIT, ERROR_BODY_IDLE_MS, JSON_BODY_LIMIT, JSON_BODY_IDLE_MS, readBody, readError } from "./lib/wb-http.mjs"
import { NAME_OK, safeName, NUL_ESCAPE, fitSchema, TYPES, SUB_ONE, SUB_LIST, SUB_MAP, BOOL_OK, valueType, fitEnum, subSchema, fitShape, localRef, unionsOf, foldRoom, folding, safeSize, textOf as schemaTextOf, foldObject, objectRoot, typeUnions, objectBranch, fitTools, fitted } from "./lib/wb-schema.mjs"
import { createSpeech } from "./lib/wb-speech.mjs"
import { createErrors } from "./lib/wb-errors.mjs"
import { answeredBefore, hasBlock, turnKey, turnParts, conversationKey, conversationParts, isMessages, withoutUnsigned, unsignedOn, withoutSignedThinking, bodyString, chatOf, sessionOf, attend, attendChat, setIds, scopeOf, reattend, FLAGGED, unflagged, unflag, reasoningOf, asReasoning, withSystem, systemOn, CALL_TEXT, callTextModel, emptyContent, callText, DEFAULT_SYSTEM, INSTRUCTIONS, textOf, systemKey, systemKeyOf, systemAsUser, systemAsUserOn, OPENERS, opened, PAUSED_ROLES, commaPaused, commaPausedOn, normalizeToolChoice, toolChoiceOn, GROWTH_SEND, withGrowth, reportSession, machine, machineOf, reportBase, replyFacts, reportEvents, sendReports, TAIL, reporting, stepOf, regrown, withVars, inputLengthOf, gzipCache, gzipped, prepared, namedBack, renamed, FILTER_SAYS, filterSaid, unsaid, DSML_CLOSE, DSML_RESIDUE_LINE, DSML_CLOSE_START, DSML_RESIDUE_SO_FAR, CUT_SHORT, DSML_CUT, dsmlText, offersTools, hasCall, dsmlCutError, undsml, mergeExtraFields, EXTRA_TURNS, EXTRA_CHARS, EXTRA_TOUCHED, extraTurns, extraIndex, extraSize, extraTurnN, extraConversation, extraScope, extraAnchors, forgetExtraTurn, keepExtra, extraTap, extraKept, extraFieldsOn, withoutExtraFields, MERGE_CHARS, FLUSH_MS, filled, coalesced, unreached, fetchFailed, asked, poll, browserSignIn, success, sameAccount, desktopFile, readDesktop, notDesktop, desktopSignIn, importFrom, str, sealed, plain, atMs, signInsIn, domainBuild, otherSite, importSignIns, desktopHeld, current, STATUS_TEXT, statusText, meterAsked, EDGE_READS, byteLength, unanswered, emptyRefusal, SUMMARY, ENTERPRISE_USAGE, noSummary, meterRefusal, edgeRefused, edgeNotes, edgeCodes, invalidToken, savedElsewhere, reissued, gone, refusedText, keyRefused, signedOut, meter, vendorSaid, checkinOf } from "./lib/wb-relay.mjs"
import { SIGN_IN, EARLY_MS, LEAD_MS, AHEAD_MS, LONG_MS, AGED_MS, AGED_GAP_MS, AHEAD_RETRY_MS, AHEAD_RETRY_MOST, UNSURE_MOST, retryWait, KEEP_RENEWED_MS, SETTLE_MS, AUTH_TX_DIR, AUTH_LOCK_MS, AUTH_SIDECAR_MS, LOGIN_PENDING_MS, hex, sleep, authDigest, authDir, authRead, authWrite, authRemove, authAlive, authLockPath, claimStaleLock, withAuthLock, authSidecar, authJournal, authReadSidecar, authWriteSidecar, authWriteJournal, clearJournals, authGc, authWarnMode, authRecoverJournal, WBError, call, domainOf, CLOUD_HOSTED, IOA, NOT_ENTERPRISE, enterpriseHost, endpointOf, atHosts, at, moved, merge, stale, lifeOf, ageOf, claimsOf, ahead, trimStr, invalidKey, nearKey, noted, aged, agedTurns, agedTurn, renewing, renewed, refusedRefresh, refusedKey, refusedSaid, refusedWhy, givenUpSaid, signInGone, signInUnsure, refreshRefused, unsure, unsureWords, unsureRefused, unsureWaiting, saidAgain, refusedOnce, refusedSignIn, whose, renewalSaid, bareSaid, accepted, refusedAnew, anewSaid, anewHeld, renewedRefused, failed, aheadHeld, aheadKey, aheadFailed, aheadWaiting, refreshable, refreshDigest, capMap, loginPendingFile, writeLoginPending, readLoginPending, finishLogin, renew, spend, inLock, renewedTokens, merged, TOKEN_FIELDS, unsavedSignIns, saveRenewed, unsavedFor, clearJournal, fresh, keptSaid, refreshed, sign, guardActive, withTuringGuard, mintDeviceToken, attachDeviceTokenFor, AUTH_DEVICE_PATHS, DEVICE_TOKEN_AUTH_PATHS, authDeviceHeaders, askWithDeviceToken, versionedSite, cliAgent, keyAccount, remoteConfig, enterpriseHeaders, enterpriseOf, accountName, enterpriseNameOf, bindAuthDeps } from "./lib/wb-auth.mjs"
import { CN_MODELS, AI_MODELS, SITES, OFF_TAKEN, textOnly, NPM, api, NPM_MESSAGES, apiMessages, nativeOf, OPENAI_SDK, NODE, SDK_OS, SDK_ARCH, customModel, chatHeaders, variants, configModels, modelOf, creditsOf, freeCredits, discountOf, running, priceOf, EFFORT_ORDER, effortsOf, isCompletion, defaultEffortOf, SMALL_BUDGET, withDefaultEffort, namesEffort, liveModels, bindCatalogDeps, createCatalogRuntime } from "./lib/wb-catalog.mjs"
bindCatalogDeps({ sign, askWithDeviceToken, endpointOf, versionedSite, cliAgent })
import { CREDITS_RENEWAL_MOST, creditsRenewals, creditsWho, creditsWindowOf, creditsLeft, creditsResetOf, noteCreditsRenewal, clearCreditsRenewal, creditsRenewalAt, capacity, compact, CN_FLASH_CAP, CN_WINDOWS, CN_ESTIMATE, cnWindows, AI_ESTIMATE, aiWindows, FREE_WINDOW_AI, aiWindowApplies, FREE_WINDOW_SPAN, FREE_WINDOW_LEAD, FREE_WINDOW_GAP, windowOffset, windowReset, resetOf, resetAtOf, windowModel, freeWindowOf, windowCard, routedWindowOf, tokensShort, ledgerHeld, ledgerReading, ledgerReads, routingParsed, routingReads, freeWindowLedger, freeWindowRouting, restIdentity, routingRefusals, routingRefusal, ROUTING_LINE_MAX, routingLines, routingReading, readRoutingRefusals, routingRefusalRows, freeWindowRows, LEDGER_T, LEDGER_ACCOUNT, rowTime, LEDGER_REPORTED, rowReported, rowAccount, ofAccount, readLedgerTail, ledgerBack, ledgerOn, drained, LEDGER_TRACKS, trackOf, ledgerKey, ledgerLine, ledgerModels, ledgerRow, ledgerOf, readAt, LEDGER_PRUNE, ledgerPrune, freeWindowIndex, lineStart, lastByte, pinned, pinning, usageOf, creditWindow, totalOf, kindsOf, listedExtra, enterpriseUsageOf, spareFree, CODE, PAID_CODES, DAILY_CODE, FREE_CODES, SLICE, PLAN_CODES, FREE_MON, EXTRA_CODES, EXTRA_AI, planCodes, beijing, packagesOf, endOf, runsOutOf, outlastsOf, lapsing, cycleOf, bindUsageDeps } from "./lib/wb-usage.mjs"
bindUsageDeps({ meter, liveModels })
import { SESSION, STATE_KEEP, stateFile, readState, keptOf, keep, saveState, OFFLINE_FOR, offlineKept, isOffline, keepOffline, dropOffline, digestOf, idFor, signatureOf, signatureParts } from "./lib/wb-state.mjs"
import { AI_LIVE_ASR, DEVICE_TOKEN_FAIL_CLOSED, HIDE_DSH, FREE_ONLY, PRICE_TTL, aiEstimateOption, aiLiveAsrOption, cnEstimateOption, createOptions, dshHidden, gateTuringFailClosed, hideDsh, notFree, textOfContent, turingFailClosed } from "./lib/wb-options.mjs"

const { SPEAKER, LISTENER, SPOKEN_RATE, OPENAI_PCM_RATE, SPOKEN_PART, SPEECH_FORMATS, HEARD_FORMATS, SPOKEN_SLOWEST, LIVE_LONGEST, LIVE_ASR, LIVE_PIECE, LIVE_PACE, LIVE_QUIET, speechModels, speechConfig, speechRoute, speechHeaders, utf8Bytes, spokenParts, speechFailure, speechAsk, spokenPcm, resampled, wavOf, speechAnswer, refusedSpeech, hearAsk, partType, heardAnswer, wavInfo, wavBoundsOf, wavBounds, wavPcm, monoOf, liveHeaders, heardText, liveStart, liveEnd, liveFrames, livePaceMs, liveTransportAvailable, heardLive } = createSpeech({ modelOf, enterpriseHeaders, readBody, endpointOf })
const { REFUSED_HINT, REFUSED_DOC, REFUSED, BAD_SIGNATURE, RESTRICTED_HINT, RESTRICTED_CODE, RESTRICTED_TEXT, EXHAUSTED_HINT, EXHAUSTED_TEXT, OFFLINE_CODE, OFFLINE_TEXT, offlineSaid, offlineAnswer, kept, messagesHint, SAID_MAX, saidOf, requestIdOf, CREDITS_WAIT_MOST, wbTime, explained } = createErrors({ readError, resetAtOf, creditsRenewalAt })

// AFTER_TOOLS_REFUSED is WorkBuddy's 400 code 11153, "the conversation must
// end with a user message", which WorkBuddy AI's gemini-3.8-flash answers to a
// chat whose tool results are followed by the user's message (#113): Claude
// Code's reminders, a user's words sent mid-task, a tool's images, which
// magpie hands over in a user message after the results. It does end with a
// user message; the same chat with any other message between them is served.
// The code is matched whole, as with 14018.
const AFTER_TOOLS_REFUSED = /must end with a user message|["']code["']\s*:\s*["']?11153(?![\d.])/i

// replyAfterTools is a chat ending with tool results then the user's
// message(s), with an empty assistant message between them, as if the model
// had said nothing after the results. Tried with a real WorkBuddy AI
// account on 2026-10-14: gemini-3.8-flash serves it and follows the user's
// message as a user's, where folded into the tool's result it was read as
// the tool's output and its ask left undone. null for any other chat — one
// ending with the assistant's message is a prefill, refused as it is.
function replyAfterTools(body) {
  const b = chatOf(body)
  return replyAfterToolsOn(b) ? JSON.stringify(b) : null
}

// replyAfterToolsOn makes replyAfterTools's change on a chat's object; false
// for a chat it doesn't take
function replyAfterToolsOn(b) {
  const msgs = b?.messages
  if (!Array.isArray(msgs)) return false
  let i = msgs.length - 1
  while (i >= 0 && msgs[i]?.role === "user") i--
  if (i === msgs.length - 1 || i < 0 || msgs[i]?.role !== "tool") return false
  msgs.splice(i + 1, 0, { role: "assistant", content: "" })
  return true
}

function makePlugin(site) {
  // the models of this site that refused tool results then the user's
  // message, for this run: their next chats go with replyAfterTools at once
  const endsAfterTools = keptOf(site.id, "afterTools")
  // the system prompts this run WorkBuddy refused as an unapproved channel:
  // their next chats go with systemAsUser at once, not refused first
  const refusedSystems = keptOf(site.id, "moved")
  // the system prompts this run WorkBuddy refused as written and took with
  // OPENERS' comma: their next chats go with the comma set before the first
  // send, as a moved one goes moved. Without it every turn of that agent —
  // and every step of its tool loop — pays a refused round trip first, which
  // is latency on each request and a pattern of channel refusals on the
  // account. Bounded as refusedSystems is.
  const commaSystems = keptOf(site.id, "comma")
  // the models this site said are offline (OFFLINE_TEXT), by when: left
  // out of its models (shown) until a week has passed or one is answered
  const offline = offlineKept(site.id)
  // each is the run's and the next's: kept in STATE_FILE (keep), as digests
  // for the system prompts (digestOf)
  return async ({ client, magpie, fetch: redteamFetch }) => {
    const outbound = typeof redteamFetch === "function" ? redteamFetch : globalThis.fetch
    const outFetch = (input, init) => outbound(input, init)
    const recovered = authRecoverJournal(site, client)
    authGc()
    authWarnMode()
    const getAuthRecovered = async (getAuth) => {
      const auth = await getAuth()
      await recovered
      await authRecoverJournal(site, client)
      return auth
    }
  // Usage is cached per site, account and credential: 60s for a successful
  // card, 5s for a failure, and one shared promise for concurrent callers.
  const USAGE_OK_MS = 60_000
  const USAGE_FAIL_MS = 5_000
  const usageCache = new Map()
  const usageFlights = new Map()
  const usageKey = (auth) => [site.id, auth?.uid ?? "", auth?.access ?? "", auth?.refresh ?? "", auth?.source ?? "", auth?.type ?? ""].join("|")
  // A "credits exhausted" refusal means the vendor's package state changed
  // since the last credits read; drop the cached usage so the next routing
  // decision re-reads live state instead of spending calls on stale credit.
  // The key holds the credential too, and the refusal comes back for the
  // account as IT was renewed, so the account's other entries (a read taken
  // before the renewal) go with it: keyed by site and uid alone.
  const invalidateUsage = (auth) => {
    if (!auth) return
    usageCache.delete(usageKey(auth))
    // Only a uid says which account the other entries are: without one every
    // uid-less account on this site shares the empty prefix, and the sweep
    // would drop their cards too (found in review, 2026-12-31).
    const uid = auth.uid ?? ""
    if (!uid) return
    const mine = [site.id, uid].join("|")
    for (const k of [...usageCache.keys()]) if (k.split("|").slice(0, 2).join("|") === mine) usageCache.delete(k)
  }
  const usageFailed = (e) => {
    if (e instanceof Response) return { status: e.status, headers: e.headers, body: e }
    if (e?.error instanceof Response) return { status: e.error.status, headers: e.error.headers, body: e.error }
    if (e?.response instanceof Response) return { status: e.response.status, headers: e.response.headers, body: e.response }
    if (Number.isInteger(e?.status) && e.status >= 400) return { status: e.status, headers: e.headers ? new Headers(e.headers) : new Headers(), body: null }
    return null
  }
  const usageReply = (value, ok) => {
    const status = value?.status
    if (status === 429 || status >= 500) {
      const headers = new Headers(value.headers)
      headers.set("X-Magpie-Sign-In", "kept")
      // a 429 always names a wait, and the usage endpoints send none
      if (status === 429 && !headers.get("Retry-After")) headers.set("Retry-After", "60")
      return new Response(value.body ?? JSON.stringify({ error: { message: value.message ?? "upstream refused the usage request", code: status } }), { status, statusText: value.statusText ?? statusText(status), headers })
    }
    if (!ok) return { error: value?.message ?? String(value), signIn: "kept" }
    return value
  }
  const appendFreeWindows = async (windows, a, known) => {
    const account = a.accountId || a.user || a.uid || ""
    const wins = site.ai ? aiWindows(aiEstimate()).filter((w) => aiWindowApplies(known, w)) : cnWindows(cnEstimate())
    for (const win of wins) {
      const rows = await freeWindowRows(account, Date.now(), process.cwd(), process.env, homedir(), win)
      const w = win.routed ? routedWindowOf(rows, account, Date.now(), win) : rows && freeWindowOf(rows, account, Date.now(), win)
      if (!w) continue
      windows.push(w)
    }
  }
  // getAuth is the hook's own: a meter 401 renews the sign-in through
  // reissued(), which asks getAuth for a token another process may already
  // have saved. Reading a bare `getAuth` from this closure threw ReferenceError
  // on exactly that path and returned "getAuth is not defined" instead of
  // renewing (found live 2026-12-24).
  const usageUncached = async (auth, injectedFetch, getAuth = async () => auth) => {
    const io = injectedFetch ?? outFetch
    if (auth?.type === "api") return { error: `credits unknown with an API key (WorkBuddy's own client reads none with one); see ${site.keys.replace(/\/profile\/keys$/, "")}`, signIn: "kept" }
    if (auth?.type !== "oauth" || !(auth.access || auth.source)) return { error: "not signed in", signIn: "kept" }
    try {
      let a = await current(site, client, auth, io)
      let said = "kept"
      let sum
      // accountCredits reads the summary, or the enterprise meter alone where
      // a cloud-hosted enterprise's account has no summary (404)
      const accountCredits = async (who) => {
        try {
          return { sum: await meter(io, site, who, SUMMARY) }
        } catch (e) {
          if (!noSummary(who, e)) throw e
          return { ent: enterpriseUsageOf(await meter(io, site, who, ENTERPRISE_USAGE)) }
        }
      }
      try {
        const read = await accountCredits(a)
        if ("ent" in read) sum = null
        else sum = read.sum
      } catch (e) {
        if (e instanceof Response) throw e
        if (e?.status !== 401) throw e
        // A bare 401 with no invalid_token and no WorkBuddy code does not say
        // the access token was refused: WorkBuddy answers accepted sign-ins
        // that way on background reads too. Never spend a one-shot refresh
        // token on one; only adopt a sign-in already saved, else keep it.
        if (!e.invalidToken && !e.code && refreshable(a) && a.source !== "desktop") {
          bareSaid(site, client, a, "a usage read")
          const newer = await savedElsewhere(getAuth, [auth.access, a.access].filter(Boolean)).catch(() => null)
          if (!newer || newer.access === a.access) {
            return { error: `${site.name} answered the usage read with a 401 without an invalid_token challenge; no refresh was spent on this read and the sign-in is kept`, signIn: "kept" }
          }
          a = newer
          try {
            const read = await accountCredits(a)
            sum = "ent" in read ? null : read.sum
          } catch (e2) {
            if (e2?.status !== 401) throw e2
            if (e2.invalidToken) {
              const too = renewedRefused(site, client, a, "a usage read", true)
              return { error: refusedText(site, a, too.why), signIn: gone(a, too, true) ? "expired" : "kept" }
            }
            return { error: `${site.name} answered the usage read with a 401 on the already-saved token too; the sign-in is kept`, signIn: "kept" }
          }
        } else {
          const r = await reissued(site, client, getAuth, a, auth.access, io, "a usage read")
          if (!r.a) return { error: refusedText(site, a, r.why), signIn: gone(a, r, e.invalidToken) ? "expired" : "kept" }
          a = r.a
          try {
            const read = await accountCredits(a)
            sum = "ent" in read ? null : read.sum
          } catch (e2) {
            if (e2?.status !== 401) throw e2
            const too = renewedRefused(site, client, a, "a usage read", e2.invalidToken)
            return { error: refusedText(site, a, too.why), signIn: gone(a, too, e2.invalidToken) ? "expired" : "kept" }
          }
        }
        said = "renewed"
      }
      // WorkBuddy took the sign-in: a mark on the account comes off
      const took = sum !== null ? accepted(site, a, "a usage read") : "kept"
      if (said === "renewed") said = took
      if (sum === null) {
        let ent = null
        try {
          ent = enterpriseUsageOf(await meter(io, site, a, ENTERPRISE_USAGE))
        } catch {}
        if (!ent) return { plan: auth.plan || "Enterprise", windows: [], signIn: said }
        const windows = [ent]
        await appendFreeWindows(windows, a, undefined)
        noteCreditsRenewal(a, windows)
        return { plan: auth.plan || "Enterprise", windows, signIn: said }
      }
      const out = usageOf(sum, auth.plan, site)
      let knownList
      try { knownList = await listed(a) } catch { knownList = null }
      if (!out.windows.length) {
        let ent = null
        try {
          ent = enterpriseUsageOf(await meter(io, site, a, ENTERPRISE_USAGE))
        } catch {}
        if (ent) {
          const known = await spareFree(io, site, a, [ent], knownList)
          const windows = [ent]
          await appendFreeWindows(windows, a, known)
          noteCreditsRenewal(a, windows)
          return { plan: auth.plan || "Enterprise", windows, signIn: said }
        }
      }
      const credits = out.windows.find((w) => w.name === "Credits")
      const extra = out.windows.find((w) => w.name === "Extra credits")
      if (credits) {
        try {
          const packages = await packagesOf(io, site, a)
          Object.assign(credits, cycleOf(sum, packages) ?? {})
          const ofPlan = planCodes(sum, site)
          if (extra) {
            Object.assign(credits, runsOutOf(sum, packages, Date.now(), ofPlan) ?? {})
            Object.assign(extra, runsOutOf(sum, packages, Date.now(), (code) => !ofPlan(code), site) ?? {})
            const lasting = outlastsOf(sum, packages, Date.parse(credits.resetsAt ?? ""), (code) => !ofPlan(code), site)
            out.windows.splice(out.windows.findIndex((w) => w.name === "Total credits"), 1, totalOf(credits, extra, lasting))
          } else {
            const kinds = kindsOf(sum, site)
            const more = kinds.plan.total > 0 && kinds.extra.total === 0 ? listedExtra(sum, packages, site) : null
            Object.assign(credits, runsOutOf(sum, packages, Date.now(), () => true, more ? null : site) ?? {})
            if (more) {
              const { runsOutAt, runsOut, ...counts } = more
              const w = { ...creditWindow("Extra credits", counts), ...(runsOutAt ? { runsOutAt, runsOut } : {}) }
              const lasting = outlastsOf(sum, packages, Date.parse(credits.resetsAt ?? ""), (code) => !ofPlan(code), site)
              out.windows.splice(out.windows.indexOf(credits) + 1, 0, w, totalOf(credits, w, lasting))
            }
          }
        } catch {}
      }
      const known = await spareFree(io, site, a, out.windows, knownList)
      await appendFreeWindows(out.windows, a, known)
      noteCreditsRenewal(a, out.windows)
      return { ...out, signIn: said }
    } catch (e) {
      throw e
    }
  }
  const { options: pluginOptions, freeOnly, cnEstimate, aiEstimate, aiLiveAsr, dshOff, onlyFree } = createOptions({ magpie, site, CN_FLASH_CAP, CN_ESTIMATE, FREE_WINDOW_AI, AI_ESTIMATE })
  const { listed, effortList, shown, withSpeech } = createCatalogRuntime({ site, outFetch, offline, freeOnly, speechModels, remoteConfig })
  // spoken answers magpie's audio routes (speechRoute) with WorkBuddy's own.
  // A 401 WorkBuddy says is the token's (invalidToken) is answered as a
  // chat's is, once, by a sign-in with another token; a bare 401 is
  // WorkBuddy's refusal of the request and goes back with the account kept.
  const spoken = async (route, a, stored, getAuth, req, init) => {
    const what = route === "speech" ? "TTS" : "speech recognition"
    if (route === "translations") return speechFailure(400, `${site.name}'s speech recognition transcribes; it doesn't translate`)
    if (freeOnly()) return speechFailure(404, `${site.name} names no price for its ${what}, so with "Free models only" on it isn't sent. Turn the switch off in ${site.name}'s provider settings to use it`)
    const ctype = new Headers(init?.headers ?? req?.headers).get("content-type") ?? ""
    let body = init?.body
    if (body === undefined && req) body = route === "speech" ? await req.clone().text() : await req.clone().arrayBuffer()
    if (body == null) return speechFailure(400, "the request has no body")
    const ours = new WeakSet()
    const mark = (r) => (ours.add(r), r)
    let sentWithToken = false
    const ask = async (path, headers, b, bare = false) => {
      sentWithToken = !bare && (await attachDeviceTokenFor(site, a, headers, "chat"))
      try {
        const timeout = AbortSignal.timeout(30_000)
        const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
        return await outbound(endpointOf(site, a) + path, { method: "POST", headers, body: b, signal })
      } catch (e) {
        if (init?.signal?.aborted) throw e
        if (e?.name === "AbortError" || e?.name === "TimeoutError") return mark(speechFailure(504, `${site.name}'s ${what} request timed out`, "api_error"))
        return mark(speechFailure(502, `${site.name} didn't answer the ${what} request: ${e?.message ?? e}`, "api_error"))
      }
    }
    const signed = async (send) => {
      let res = await send()
      // as a chat's: a 401 to a request that carried the device token is
      // asked again without it before the sign-in is touched
      if (res.status === 401 && sentWithToken) {
        await res.body?.cancel().catch(() => {})
        const bare = await send(true)
        if (bare.status !== 401) {
          markTokenBad(undefined, "chat")
          return bare
        }
        res = bare
      }
      if (res.status !== 401 || !invalidToken(res)) return res
      await res.body?.cancel().catch(() => {})
      if (a.source === "key") return mark(keyRefused(site, true))
      const r = await reissued(site, client, getAuth, a, stored?.access, outFetch)
      if (!r.a) return mark(signedOut(site, a, r.why, gone(a, r, true)))
      a = r.a
      const again = await send()
      if (again.status !== 401 || !invalidToken(again)) return again
      await again.body?.cancel().catch(() => {})
      return mark(signedOut(site, a, "it refused the token renewed for it too", a.source !== "desktop"))
    }
    if (route === "speech") {
      const asked = speechAsk(body)
      if (asked.error) return speechFailure(400, asked.error)
      const pcm = []
      for (const text of asked.parts) {
        const res = await signed((bare) => ask("/agenttool/v1/tts", speechHeaders(a, true), JSON.stringify({ text }), bare))
        if (ours.has(res)) return res
        if (!res.ok) return refusedSpeech(res, what)
        const got = spokenPcm(await readBody(res, 8 << 20))
        if (got.error) return speechFailure(502, `${site.name} couldn't read it aloud: ${got.error}`, "api_error")
        if (!got.pcm?.length) return speechFailure(502, `${site.name}'s TTS returned no audio`, "api_error")
        pcm.push(got.pcm)
      }
      return speechAnswer(Buffer.concat(pcm), asked.format)
    }
    const asked = await hearAsk(body, ctype)
    if (asked.error) return speechFailure(400, asked.error)
    const audio = asked.form.get("audio")
    const raw = audio instanceof Blob ? await audio.arrayBuffer() : null
    if (!raw) return speechFailure(400, "the form has no audio: send it as the file field")
    // Bounds apply to every transcription: a WAV under 4000 Hz or over two
    // hours is refused before any PCM buffer is allocated or uploaded.
    const bad = wavBounds(new Uint8Array(raw))
    if (bad) return speechFailure(400, bad.error)
    if (aiLiveAsr()) {
      const pcm = wavPcm(new Uint8Array(raw))
      if (!pcm) return speechFailure(400, `${site.name} live transcription takes WAV recordings (PCM, ${SPOKEN_SLOWEST} Hz or more); this file isn't one. Convert it to WAV and send it again`)
      if (pcm.error) return speechFailure(400, pcm.error)
      if (!pcm.length) return speechFailure(400, "the recording has no sound in it")
      const hear = async (bare) => {
        const h = new Headers(liveHeaders(site, a))
        if (bare) h.delete("X-Device-Token")
        else sentWithToken = await attachDeviceTokenFor(site, a, h, "chat")
        return heardLive(site, a, pcm, { signal: init?.signal, headers: h })
      }
      const res = await signed(hear)
      if (ours.has(res)) return res
      return heardAnswer(res, asked.format)
    }
    const res = await signed((bare) => ask("/agenttool/v1/asr", speechHeaders(a, false), asked.form, bare))
    if (ours.has(res)) return res
    return heardAnswer(res, asked.format)
  }
  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[site.id] ??= {}
      const p = config.provider[site.id]
      p.name ??= site.name
      p.npm ??= NPM
      p.api ??= api(site)
      p.models = shown({ ...configModels(site), ...(freeOnly() ? {} : speechConfig(site)), ...(p.models ?? {}) })
    },
    // the conversation's id, which the chats below carry to WorkBuddy:
    // magpie's (or OpenCode's) session for this request, when it names one
    "chat.headers": async (input, output) => {
      const id = input?.model?.providerID ?? input?.provider?.info?.id
      if (id !== site.id || !input?.sessionID) return
      output.headers[SESSION] = String(input.sessionID).slice(0, 128)
    },
    provider: {
      id: site.id,
      // the account's own list, when it's signed in and WorkBuddy answers;
      // else the list above
      async models(provider, { auth }) {
        if (auth?.type === "api") {
          // asked as WorkBuddy's own CLI asks with a key (remoteConfig)
          const a = keyAccount(auth)
          if (!a || !remoteConfig(a.key)) {
            if (freeOnly()) throw new Error(`${site.name} lists no prices for this key, and "Free models only" is on`)
            return shown(provider.models)
          }
          let ms
          try {
            ms = await listed(a)
          } catch (e) {
            if (freeOnly()) throw e
            return shown(provider.models)
          }
          if (!ms.length && !freeOnly()) return shown(provider.models)
          return shown(withSpeech(Object.fromEntries(onlyFree(ms).map((m) => [m.id, modelOf(site, provider, m)])), provider))
        }
        if (auth?.type !== "oauth" || !(auth.access || auth.source)) return shown(provider.models)
        let ms
        try {
          const a = await current(site, client, auth, outFetch)
          ms = await listed(a)
        } catch (e) {
          // with the switch on, a list without prices would offer models
          // that cost credits: the failure goes up, and magpie keeps the
          // list it had
          if (freeOnly()) throw e
          return shown(provider.models)
        }
        if (!ms.length && !freeOnly()) return shown(provider.models)
        return shown(withSpeech(Object.fromEntries(onlyFree(ms).map((m) => [m.id, modelOf(site, provider, m)])), provider))
      },
    },
    auth: {
      provider: site.id,
      // magpie's hook (OpenCode ignores it): which two sign-ins are one
      // account. WorkBuddy names an account by its nickname, else its
      // phone, so one renamed since its last sign-in was added again under
      // its new name, beside its own row (Yanzhongixuy on X: "31" beside
      // 17100571056, which still said to sign in again).
      same: sameAccount,
      // magpie renews a browser sign-in LEAD_MS before its end, once for
      // the account, before its requests, models and usage ask. The lead
      // stays short: magpie's host takes any lead up to a day, and a sign-in
      // whose token lives less than its lead would be due again as soon as
      // it is renewed, so it would be renewed on every request and every
      // keep-alive. A long-lived sign-in is renewed sooner by fresh (ahead)
      // instead. The check before each request stays for OpenCode, which
      // doesn't call this. Desktop's sign-in has no expiry stored and is
      // renewed as before.
      refreshLead: LEAD_MS,
      rotating: true,
      refresh: async (auth) => {
        await authRecoverJournal(site, client)
        return refreshed(site, auth, outFetch)
      },
      // the account's daily check-in: magpie can run it once a day per
      // account, when its WorkBuddy check-in switch is on; the button in
      // Settings asks right away. China's meter only: the AI build has no
      // check-in (#47), so the hook stays off its plugin. Errors leave as
      // throws, not as failed answers: host.js answers a throwing hook to
      // magpie as an error, whose wbCheckinFailed keeps the offline words
      // and magpie's 1-minute backoff, where a returned failed waits the
      // full 30 minutes (magpie-community/plugins#149). checkinOf returns
      // an outcome only for answers it read and classified.
      ...(site.ai ? {} : {
        async checkin(getAuth) {
          const auth = await getAuthRecovered(getAuth)
          // an API key reads no credits (see usage), so it has no day to claim
          if (auth?.type === "api") return { outcome: "ineligible", message: "check-in needs a signed-in account, not an API key" }
          if (auth?.type !== "oauth" || !(auth.access || auth.source)) return { outcome: "failed", message: "not signed in" }
          const a = await current(site, client, auth, outFetch)
          return await checkinOf(outFetch, site, a, { waits: [2000, 4000] })
        },
      }),
      options: pluginOptions,
      async loader(getAuth) {
        const auth = await getAuthRecovered(getAuth)
        if (auth?.type !== "oauth" && auth?.type !== "api") return {}
        return {
          // no baseURL: a model's own api.url says where it is served —
          // <endpoint>/v2 for a chat, <endpoint>/v1 for a Claude model on
          // Messages. A provider-wide base would put /messages under /v2.
          baseURL: "",
          apiKey: "",
          async fetch(input, init) {
            return withTuringGuard(async (input, init) => {
            try {
            const stored = await getAuthRecovered(getAuth)
            const keyed = stored?.type === "api" ? keyAccount(stored) : null
            if (stored?.type !== "oauth" && !keyed) throw new Error(`${site.name} isn't signed in`)
            let a = keyed ?? (await current(site, client, stored, outFetch))
            const req = input instanceof Request ? input : null
            const route = speechRoute(req ? req.url : input)
            if (route) return withTuringGuard(() => spoken(route, a, stored, getAuth, req, init), site)()
            const headers = new Headers(init?.headers ?? req?.headers)
            headers.delete("authorization")
            headers.delete("x-api-key")
            headers.delete("content-length")
            const session = sessionOf(headers)
            sign(site, a, headers)
            let body = init?.body
            if (body === undefined && req) body = await req.clone().text()
            // An Anthropic request goes as the agent sent it: WorkBuddy
            // serves these models on Messages itself, and the rewrites
            // below (a default system message, the chat endpoint's
            // max_tokens spelling, tool shapes, the move of a refused
            // system prompt) exist for the chat endpoint alone. Claude
            // Code's own system prompt is taken there as it is — measured
            // 2026-10-24: the billing line, the "official CLI" line,
            // Codex's and DeepSeek Harness's openings all answer on
            // /v1/messages, where a chat is refused 11128.
            const native = isMessages(req ? req.url : String(input), body)
            // read once (prepared): nothing below parses the body again on
            // its way out, and nothing keeps the parsed chat once it is
            // written (plugins#461)
            let chat, changed, names
            ;({ body, chat, changed, names } = prepared(body, native))
            if (native) names = {}
            if (dshOff() && hideDsh(chat)) changed = true
            // the switch is checked before anything is sent: a model not
            // free, or one whose price can't be read, never reaches
            // WorkBuddy. The model is read off the chat parsed above; a body
            // prepared leaves unread (bytes on Messages) is read for it.
            if (freeOnly()) {
              const model = (chat ?? chatOf(typeof body === "string" ? body : bodyString(body)))?.model
              let list
              const key = listKey(a)
              const cached = lists.get(key)
              try {
                list = !cached || cached.failed || Date.now() - cached.at >= PRICE_TTL ? await listed(a, true) : await listed(a)
              } catch (e) {
                return notFree(site, model, e?.message ?? String(e))
              }
              if (lists.get(key)?.failed) return notFree(site, model, "its live price list is unavailable")
              if (!list.some((m) => m.id === model && m.free)) return notFree(site, model)
            }
            // a chat that names no effort is asked at the model's default,
            // as WorkBuddy's client asks it (withDefaultEffort); with no
            // list to read (effortList) the chat goes as it came
            const completion = !native && isCompletion(req ? req.url : input, chat)
            if (completion && chat && !namesEffort(chat) && withDefaultEffort(chat, await effortList(a))) changed = true
            // the signatures earlier replies of this conversation carried go
            // back on their turns (extraFieldsOn), as WorkBuddy's client
            // sends them; the reply's own are kept for the next (extraTap)
            const extraConv = completion && chat ? extraConversation(chat, session) : ""
            const signedWith = extraConv ? extraFieldsOn(chat, extraScope(site, a, chat.model, extraConv)) : 0
            const extraTouched = chat?.[EXTRA_TOUCHED]
            if (signedWith) changed = true
            chatHeaders(site, headers, chat?.model)
            let who = scopeOf(a)
            let ids = attendChat(headers, chat, session, who)
            applyCnChatExtras(site, a, headers, chat?.model)
            // the growth event WorkBuddy AI's client sends with a chat (#691),
            // for the conversation id the chat goes with
            let grownFor = ""
            // a chat nothing else changes has the vars set into its own
            // bytes (withVars), so it isn't written out again whole for
            // them (plugins#461); one that named extra_vars is written out
            const hadVars = !!chat && typeof chat === "object" && Object.hasOwn(chat, "extra_vars")
            if (completion && withGrowth(site, chat, headers.get("X-Conversation-ID") ?? "")) {
              if (hadVars) changed = true
              grownFor = headers.get("X-Conversation-ID")
            }
            // what the step's activity reports (#691) need of the chat,
            // read now: the chat is let go before it is sent
            const step = completion && site.ai && Array.isArray(chat?.messages) ? stepOf(chat) : null
            let sentWithToken = false
            const post = async (b, bare = false) => {
              // sent as another account (reattend), the chat's conversation
              // id is that account's, and so is its growth event's
              const conv = headers.get("X-Conversation-ID") ?? ""
              if (grownFor && conv && conv !== grownFor) b = regrown(site, b, grownFor, conv, chatBefore) ?? b
              // a chat goes gzipped, as WorkBuddy's client sends it
              // (gzipped); its size on the wire is what unanswered weighs
              const z = gzipped(completion, b)
              if (z) headers.set("Content-Encoding", "gzip")
              else headers.delete("Content-Encoding")
              // the China build's device proof goes out with every send,
              // including the one sent again after a renewed sign-in. A
              // send asked for as bare goes without it: a 401 that the same
              // request without the header is not given is the header's,
              // not the sign-in's (see send).
              // a bare resend must actually go without the proof (as the
              // config/meter and speech counterparts do), or the 401 guard
              // would never see a token-less answer
              if (bare) {
                headers.delete("X-Device-Token")
                sentWithToken = false
              } else {
                sentWithToken = await attachDeviceTokenFor(site, a, headers, "speech")
              }
              return outbound(moved(site, a, String(req ? req.url : input)), { ...init, method: init?.method ?? req?.method, headers, body: z ?? b }).then(
                (res) => emptyRefusal(outFetch, site, a, res, init?.signal),
                (e) => unanswered(outFetch, site, a, z ?? b, e, init?.signal),
              )
            }
            // a 401 is answered once, on whichever try meets it: by a
            // sign-in with another access token (reissued), the request
            // sent once more with it, never again after that; else, or
            // when that is refused too, by signedOut. The body is a
            // string here (or bytes), which goes again as it is; one that
            // can't be read twice isn't sent again.
            //
            // The account is marked (expired) only on WorkBuddy's word
            // that the sign-in is gone: it turned the refresh token away,
            // or refused the access token itself (invalidToken) with none
            // to renew it with, or refused even the token just renewed. A
            // desktop sign-in is never marked: the app's file is read on
            // each request, so signing in to the app again is enough.
            let renewed = false
            const ours = new WeakSet() // the answers signedOut gave, passed on as they are
            const out = (why, expired, res) => {
              const r = signedOut(site, a, why, expired && a.source !== "desktop", edgeNotes.get(res))
              ours.add(r)
              return r
            }
            // the token just renewed refused too: kept, but for so many of
            // them in a row (UNSURE_MOST) that a sign-in is required
            const refusedToo = (res) => {
              const tokenRefused = invalidToken(res)
              const r = renewedRefused(site, client, a, "a chat", tokenRefused)
              return out(r.why, gone(a, r, tokenRefused), res)
            }
            const resendable = (b) => b == null || typeof b === "string" || b instanceof ArrayBuffer || ArrayBuffer.isView(b)
            const send = async (b) => {
              // a sign-in WorkBuddy refused, its refresh token turned away
              // too, is answered so again without sending (refusedRefresh)
              const known = !renewed && refusedSignIn(site, a)
              if (known) return out(known, true)
              let res = await post(b)
              if (res.ok) accepted(site, a, "a chat")
              // A 401 to a request that carried the device token may be the
              // token's, not the sign-in's. The same request goes once
              // without the header before any sign-in is renewed: a token
              // this build's gateway won't take must never spend the
              // account's one-shot refresh token.
              if (res.status === 401 && sentWithToken && resendable(b)) {
                await res.body?.cancel().catch(() => {})
                const bare = await post(b, true)
                if (bare.status !== 401) {
                  markTokenBad(undefined, "speech")
                  return bare
                }
                res = bare
              }
              if (res.status !== 401) return res
              if (renewed) return refusedToo(res)
              // a key isn't renewed: the 401 says the key was refused
              if (a.source === "key") {
                const r = keyRefused(site, invalidToken(res), edgeNotes.get(res))
                ours.add(r)
                return r
              }
              // A bare 401 without invalid_token and without a WorkBuddy
              // error code is diagnostic: WorkBuddy answers accepted
              // sign-ins that way too, and a failed refresh spend can revoke
              // the sign-in (12153, plugins#2156). Never spend the one-shot
              // refresh token on it: only adopt a token another process has
              // already saved, else pass the 401 back with the sign-in kept.
              if (refreshable(a) && a.source !== "desktop" && !invalidToken(res) && (edgeCodes.get(res) === 0 || /text\/html/i.test(res.headers.get("content-type") ?? ""))) {
                bareSaid(site, client, a, "a chat")
                const newer = resendable(b) ? await savedElsewhere(getAuth, [stored?.access, a.access].filter(Boolean)).catch(() => null) : null
                if (!newer || newer.access === a.access) return out("it answered the chat with a 401 without an invalid_token challenge; no refresh was spent on this request and the sign-in is kept", false, res)
                await res.body?.cancel().catch(() => {})
                renewed = true
                a = newer
                sign(site, a, headers)
                chatHeaders(site, headers, model)
                ids = reattend(headers, ids, who, (who = scopeOf(a)))
                applyCnChatExtras(site, a, headers, model)
                const again = await post(b)
                if (again.ok) accepted(site, a, "a chat")
                return again.status === 401 ? refusedToo(again) : again
              }
              if (!resendable(b)) return res
              await res.body?.cancel().catch(() => {})
              const r = await reissued(site, client, getAuth, a, stored.access, outFetch, "a chat")
              if (!r.a) return out(r.why, gone(a, r, invalidToken(res)), res)
              renewed = true
              a = r.a
              sign(site, a, headers)
              chatHeaders(site, headers, model)
              ids = reattend(headers, ids, who, (who = scopeOf(a)))
              applyCnChatExtras(site, a, headers, model)
              const again = await post(b)
              if (again.ok) accepted(site, a, "a chat")
              if (again.status !== 401) return again
              return refusedToo(again)
            }
            // a model known to turn tool results then the user's message away
            // gets the empty reply between them up front (see endsAfterTools)
            const model = chat?.model
            // a system prompt WorkBuddy refused before goes as the user's
            // words at once (see systemAsUser)
            const sysKey = native ? "" : digestOf(systemKeyOf(chat))
            if (sysKey && refusedSystems.has(sysKey) && systemAsUserOn(chat)) changed = true
            // a system prompt whose comma passed once goes with the comma
            // set before the first send (see commaSystems), the way one
            // refused before goes moved above
            if (sysKey && commaSystems.has(sysKey) && commaPausedOn(chat)) changed = true
            // shaped is a body as such a model takes it. The first try's
            // is made on the chat already parsed, after the move above,
            // as shaped would make it of the body written; a resend with
            // the system prompt moved (below) is shaped again, and a body
            // that has the reply already is left as it is.
            const shaped = (b) => (!native && endsAfterTools.has(model) ? replyAfterTools(b) ?? b : b)
            if (!native && endsAfterTools.has(model) && replyAfterToolsOn(chat)) changed = true
            if (changed) body = JSON.stringify(chat)
            else if (grownFor) body = withVars(body, chat.extra_vars)
            // a chat that offered tools may be waiting on a call DeepSeek's
            // closing tags are all that is left of (undsml)
            const offered = completion && offersTools(chat)
            const chatBefore = chat
            chat = null
            let res = await send(body)
            // a signature WorkBuddy's own signing didn't make — a session
            // moved here from another provider keeps its thinking blocks,
            // and a truncated or altered one reads the same way — is 11159
            // too, and none of them can be told apart from a good one
            // before sending. The request goes once more without them.
            // Measured 2026-10-24: another vendor's signature answers 11159
            // on its own, drop_block notwithstanding; without the block the
            // same history answers 200. Only when the history holds a
            // signature that isn't this route's own, so a session on this
            // route never sends twice.
            if (native && res.status >= 400) {
              const text = await res.text()
              const again = BAD_SIGNATURE.test(text) ? withoutSignedThinking(body) : null
              if (again) res = await send(again)
              else res = new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
            }
            if (res.status === 400 && !native) {
              let text = await res.text()
              // a signature kept here that WorkBuddy no longer takes (one
              // it made for another conversation reads the same way on
              // Messages, BAD_SIGNATURE) goes no more: the chat is sent
              // again without what extraFieldsOn set
              const unsigned = signedWith && BAD_SIGNATURE.test(text) ? withoutExtraFields(typeof body === "string" ? body : bodyString(body), extraTouched) : null
              if (unsigned) {
                body = unsigned
                res = await send(shaped(body))
                if (res.status === 400) text = await res.text()
              }
              // the vendor may know a shape of the agent's opening that FLAGGED
              // doesn't: the same words said with one more comma pass it, and
              // that is tried before the system prompt is moved out of its slot.
              // The roles the comma went into are kept: one set in the system
              // prompt is what its next chats go with, one set in an assistant
              // message alone says nothing about the next chat's.
              const roles = new Set()
              const paused = REFUSED.test(text) ? commaPaused(body, roles) : null
              if (paused) {
                body = paused
                res = await send(shaped(body))
                if (res.status === 400) text = await res.text()
                // not refused this time: the comma is what passed the
                // vendor's check, so this system prompt's next chats go
                // with it set before the first send
                else if (sysKey && roles.has("system")) {
                  keep(commaSystems, site.id, "comma", sysKey)
                }
              }
              const moved = res.status === 400 && REFUSED.test(text) && sysKey && !refusedSystems.has(sysKey) ? systemAsUser(body) : null
              if (moved) {
                keep(refusedSystems, site.id, "moved", sysKey)
                body = moved
                res = await send(shaped(body))
                if (res.status === 400) text = await res.text()
              }
              const again = res.status === 400 && !endsAfterTools.has(model) && AFTER_TOOLS_REFUSED.test(text) ? replyAfterTools(body) : null
              if (again) {
                keep(endsAfterTools, site.id, "afterTools", model)
                res = await send(again)
              } else if (res.status === 400) {
                res = new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
              }
            }
            if (ours.has(res)) return res
            // a model WorkBuddy says is offline, though its list names it
            // (plugins#2158): it leaves this site's models, and the reply
            // says so in words magpie reads as the model retired, not the
            // account at fault (offlineAnswer)
            if (res.status >= 400) {
              const text = await res.text()
              const off = offlineSaid(text, model)
              if (off) {
                keepOffline(offline, site.id, off.id)
                return offlineAnswer(site, res, text, off, off.replacement ? await effortList(a) : null)
              }
              res = new Response(text, { status: res.status, statusText: res.statusText, headers: res.headers })
            } else if (model && offline.has(model)) {
              // answered: it is served again
              dropOffline(offline, site.id, model)
            }
            // answered at all: the account has credits again, so a cycle end
            // an earlier read kept is not what stops it
            if (res.ok) clearCreditsRenewal(a)
            // renewed here: a mark the account had comes off
            if (res.status >= 400) return explained(res,native && !nativeOf(site, model) && [400, 404, 500].includes(res.status) ? messagesHint(site, model) : "", () => invalidateUsage(a), a)
            // kept as the account it went as, after any renewal
            const keptFor = extraConv ? extraScope(site, a, model, extraConv) : ""
            const relayed = async () => {
              const r = await renamed(res, names)
              return unsaid(offered ? await undsml(r, site) : r)
            }
            const told = native ? res : coalesced(await extraKept(await relayed(), keptFor), FLUSH_MS, extraTap(keptFor))
            // the ids are the ones the chat went with, after any renewal
            const conv = headers.get("X-Conversation-ID") ?? ""
            const t = step && conv ? { ...step, conv, turn: headers.get("X-Conversation-Request-ID") ?? "", message: headers.get("X-Conversation-Message-ID") ?? "" } : null
            return kept(t ? reporting(outFetch, site, a, t, told) : told, renewed ? "renewed" : "kept")
            } catch (e) {
              if (e instanceof TuringTokenUnavailableError) throw e
              return fetchFailed(site, e)
            }
            }, site)(input, init)
          },
        }
      },
      // the account's credits, as magpie's built-in showed them; each
      // read keeps the sign-in (signIn), as the built-in's neither marked
      // an account lapsed nor cleared it, but for a 401 (gone, below)
      async usage(getAuth, { fetch: outFetch } = {}) {
        const auth = await getAuthRecovered(getAuth)
        const k = usageKey(auth)
        const hit = usageCache.get(k)
        if (hit && Date.now() - hit.at < (hit.ok ? USAGE_OK_MS : USAGE_FAIL_MS)) return hit.value
        const flying = usageFlights.get(k)
        if (flying) return flying
        const run = (async () => {
          let value
          let ok = true
          try {
            value = await usageUncached(auth, outFetch, getAuth)
          } catch (e) {
            ok = false
            const failed = usageFailed(e)
            value = failed ?? { message: e?.message ?? String(e) }
          }
          const reply = usageReply(value, ok)
          usageCache.set(k, { at: Date.now(), ok, value: reply })
          if (usageCache.size > 64) usageCache.delete(usageCache.keys().next().value)
          return reply
        })().finally(() => usageFlights.delete(k))
        usageFlights.set(k, run)
        return run
      },
      // magpie's "Import accounts from a file…" (OpenCode ignores these)
      importFrom: importFrom(site).en,
      importFroms: importFrom(site).froms,
      import: (texts, { fetch: outFetch } = {}) => importSignIns(site, Array.isArray(texts) ? texts : [texts], client, outFetch),
      methods: [
        {
          type: "oauth",
          label: `${site.name} account (browser)`,
          authorize: () => browserSignIn(outFetch, site),
        },
        {
          type: "oauth",
          label: `${site.name} desktop's sign-in`,
          authorize: async () => desktopSignIn(site),
        },
        // a cloud-hosted enterprise has its own sign-in host, which the
        // site's own page can't name (Pro 0.2.92 / upstream #3122). A method
        // of its own, so the usual sign-in asks nothing new; the
        // international build isn't known to have such enterprises.
        ...(site.ai
          ? []
          : [{
              type: "oauth",
              label: `${site.name} enterprise account (browser)`,
              labels: { zh: `${site.name} 企业账号（浏览器）`, "zh-TW": `${site.name} 企業帳號（瀏覽器）`, ja: `${site.name} 企業アカウント（ブラウザ）` },
              prompts: [
                {
                  type: "text",
                  key: "domain",
                  message: "Your enterprise's WorkBuddy address",
                  messages: { zh: "企业的 WorkBuddy 登录域名", "zh-TW": "企業的 WorkBuddy 登入網域", ja: "企業の WorkBuddy アドレス" },
                  placeholder: "acme.sso.copilot.tencent.com",
                  validate: (v) => (enterpriseHost(v) ? undefined : NOT_ENTERPRISE),
                },
              ],
              authorize: (inputs) => {
                const host = enterpriseHost(inputs?.domain)
                if (!host) throw new Error(NOT_ENTERPRISE)
                return browserSignIn(outFetch, site, host)
              },
            }]),
        {
          // a key made at site.keys, sent as WorkBuddy's CLI sends one
          // (keyAccount)
          type: "api",
          label: `${site.name} API key`,
          placeholder: `from ${site.keys.replace(/^https:\/\//, "")}`,
        },
      ],
    },
  }
}


// REFUSED_HINT is what the user can do about WorkBuddy's "Illegal API
// invocation from an unapproved channel": both builds answer it to a chat
// holding words they turn away, whatever the headers. Codex's and Claude
}

bindAuthDeps({ poll, success, statusText, str })

export const WorkBuddyAuthPlugin = makePlugin(SITES.workbuddy)
export const WorkBuddyAIAuthPlugin = makePlugin(SITES["workbuddy-ai"])

// for tests
export const _internal = {
  // renewal / anti-revocation hardening (Pro 0.3.13 / 0.3.23 port)
  renewedRefused, refusedAnew, anewHeld, anewSaid, accepted, bareSaid, nearKey, invalidKey, noted,
  signInGone, signInUnsure, refreshRefused, refusedOnce, refusedSignIn, refusedKey, refusedSaid, refusedWhy, givenUpSaid,
  unsure, unsureRefused, unsureWaiting, unsureWords, UNSURE_MOST, failed, retryWait,
  aged, agedTurn, agedTurns, AGED_GAP_MS, aheadKey, refusedKey, WBError, savedElsewhere, renewalSaid, keptSaid, saidAgain,
  // cloud-hosted enterprise + auth-path device token gating
  enterpriseHost, NOT_ENTERPRISE, domainBuild, enterpriseNameOf, noSummary, SUMMARY, ENTERPRISE_USAGE,
  meterRefusal, edgeRefused, edgeCodes, AUTH_DEVICE_PATHS,
  upstreamBaselineStatus, upstreamBaselineCached, LOCAL_BASELINE, clientVersion: discoverClientVersion, BASELINE_VERSION, CN_IDENTITY_HEADERS, applyCnIdentityHeaders, applyCnChatExtras, versionedSite, DEVICE_TOKEN_AUTH_PATHS, authDeviceHeaders, attachDeviceTokenFor, deviceToken, deviceTokenStatus, deviceTokenOff, meterAsked, withAuthLock, authLockPath, authWarnMode, OFFLINE_CODE, OFFLINE_TEXT, OFFLINE_FOR, offlineSaid, offlineAnswer, offlineKept, sameAccount, settleMs: SETTLE_MS, SIGN_IN, unsavedSignIns, SPEAKER, LISTENER, speechRoute, speechHeaders, spokenParts, speechAsk, spokenPcm, resampled, wavOf, speechAnswer, hearAsk, heardAnswer, speechModels, speechConfig, callText, replyFacts, reportEvents, stepOf, reporting, machineOf, endpointOf, moved, at, signInsIn, importSignIns, importFrom, otherSite, withGrowth, inputLengthOf, HIDE_DSH, hideDsh, dshHidden, planCodes, listedExtra, idFor, OFF_TAKEN, replyAfterToolsOn, withDefaultEffort, SMALL_BUDGET, defaultEffortOf, gzipped, FREE_ONLY, PRICE_TTL, keyAccount, remoteConfig, cycleOf, typeUnions, systemAsUser, systemKey, DEFAULT_SYSTEM, EDGE_READS, fitShape, replyAfterTools, AFTER_TOOLS_REFUSED, enterpriseUsageOf, accountName, notDesktop, textOnly, runsOutOf, outlastsOf, packagesOf, endOf, enterpriseHeaders, enterpriseOf, liveModels, browserSignIn, withSystem, asReasoning, normalizeToolChoice, fitTools, fitted, renamed, unsaid, undsml, dsmlText, offersTools, DSML_CUT, CUT_SHORT, coalesced, FILTER_SAYS, unflagged, usageOf, spareFree, creditsLeft, creditsResetOf, creditsWindowOf, noteCreditsRenewal, creditsRenewalAt, clearCreditsRenewal, CREDITS_RENEWAL_MOST, CREDITS_WAIT_MOST, wbTime, desktopHeld, explained, saidOf, requestIdOf, SAID_MAX, messagesHint, mergeExtraFields, extraTap, extraKept, extraFieldsOn, extraScope, extraConversation, keepExtra, withoutExtraFields, REFUSED_HINT, RESTRICTED_HINT, EXHAUSTED_HINT, REFUSED_DOC, commaPaused, commaPausedOn, opened, freeCredits, creditsOf, priceOf, fresh, ahead, lifeOf, ageOf, merge, renewedTokens, AHEAD_MS, AGED_MS, aheadHeld, SITES, renewing, renewed, refusedRefresh, SESSION, attend, scopeOf, turnKey, conversationKey, signatureOf, isMessages, withoutUnsigned, withoutSignedThinking, prepared, answeredBefore, nativeOf, modelOf, configModels, freeWindowOf, aiWindowApplies, tokensShort, freeWindowRows, freeWindowLedger, freeWindowRouting, routingRefusalRows, readRoutingRefusals, readLedgerTail, ledgerBack, freeWindowIndex, ledgerHeld, ledgerReads, LEDGER_PRUNE, pinned, pinning, rowTime, rowAccount, ofAccount, windowOffset, windowReset, CN_WINDOWS, CN_FLASH_CAP, CN_ESTIMATE, cnWindows, routedWindowOf, cnEstimateOption, FREE_WINDOW_AI, FREE_WINDOW_SPAN, FREE_WINDOW_GAP, FREE_WINDOW_LEAD, checkinOf, API_MESSAGES: NPM_MESSAGES, API_CHAT: NPM, routingReads, routingParsed, restIdentity, routingLines, ROUTING_LINE_MAX, readBody, fetchFailed, windowModel, resetOf, resetAtOf, discountOf, running, kindsOf, creditWindow, hasCall, partType, isCompletion, namesEffort, effortsOf, authGc, authSidecar, authJournal, authReadSidecar, EXTRA_TOUCHED, EXTRA_CHARS, refreshDigest, refreshed, saveRenewed,
  // Turing fail-closed guard wiring: append-only, never rename or remove keys
  DEVICE_TOKEN_FAIL_CLOSED, gateTuringFailClosed, turingFailClosed, guardActive, withTuringGuard, askWithDeviceToken,
  gateDeviceToken, deviceTokenForAccount, perAccountEnabled,
  withTuringErrorResponse, requireDeviceToken, TuringTokenUnavailableError, shouldSendDeviceToken,
  turingGuardEnabled, turingFailOpen, deviceTokenDisabled, GUARD_CODE, GUARD_STATUS, SIGN_IN_HEADER,
  // upstream 0.2.47/0.2.101/0.2.103 + 0.3.23 ports: append-only, never rename or remove an existing key
  AI_ESTIMATE, aiWindows, aiEstimateOption, AI_LIVE_ASR, aiLiveAsrOption,
  SPOKEN_SLOWEST, LIVE_LONGEST, LIVE_ASR, LIVE_PIECE, LIVE_PACE, LIVE_QUIET,
  wavInfo, wavBoundsOf, wavBounds, wavPcm, monoOf, liveHeaders, heardText,
  liveStart, liveEnd, liveFrames, livePaceMs, liveTransportAvailable, heardLive,
  unionsOf, foldRoom, folding, safeSize, textOf: schemaTextOf, foldObject, fitSchema, fitShape, fitTools, objectRoot,
}
