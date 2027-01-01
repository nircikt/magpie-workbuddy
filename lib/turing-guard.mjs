// Fail-closed guard foundation for the China build's X-Device-Token.
//
// This module is inert until index.mjs wires it in. It deliberately keeps no
// token state and makes no network requests: it only names the escape hatches,
// the typed error and the 503 response a guarded route must answer when no
// device token can be minted. Sending a domestic non-API-key request without
// the token is what causes WorkBuddy to revoke the sign-in (12153), so a
// guarded request is never sent bare and never answered with a bare 401.
//
// Escape hatches (all opt-in, default fail-closed):
//   WORKBUDDY_TURING_FAIL_OPEN=1   restore the legacy token-less request
//   WORKBUDDY_DEVICE_TOKEN=off     disable injection and the guard entirely
//   MAGPIE_WORKBUDDY_DEVICE_TOKEN=off  same, magpie's env name
//   site.device_token === false    provider switch off (via gateDeviceToken)

export const GUARD_CODE = "turing_token_unavailable"
export const GUARD_STATUS = 503
export const SIGN_IN_HEADER = "X-Magpie-Sign-In"

const TRUTHY = /^(?:1|on|true|yes)$/i
const OFF = /^(?:0|false|off|no)$/i

function field(env, name) {
  return String(env?.[name] ?? "").trim()
}

// turingFailOpen is the temporary rollback switch for fail-closed behavior.
export function turingFailOpen(env = process.env) {
  return TRUTHY.test(field(env, "WORKBUDDY_TURING_FAIL_OPEN"))
}

// deviceTokenDisabled matches lib/device-token.mjs's kill switch, and also
// accepts the newer WORKBUDDY_DEVICE_TOKEN=off spelling used by Pro.
export function deviceTokenDisabled(env = process.env) {
  const raw = field(env, "WORKBUDDY_DEVICE_TOKEN") || field(env, "MAGPIE_WORKBUDDY_DEVICE_TOKEN")
  return OFF.test(raw)
}

// deviceTokenOptionOff reads the provider's "device_token" option when the
// site carries it (wiring in index.mjs passes gateDeviceToken's result).
export function deviceTokenOptionOff(site) {
  if (!site || typeof site !== "object") return false
  return site.device_token === false || site.options?.device_token === false
}

export function turingGuardEnabled({ enabled = true, site, env = process.env } = {}) {
  if (enabled === false) return false
  if (deviceTokenDisabled(env) || turingFailOpen(env)) return false
  if (site && (!site.id || site.id !== "workbuddy" || site.ai === true || deviceTokenOptionOff(site))) return false
  return true
}

// shouldSendDeviceToken mirrors gateDeviceToken's scope: domestic build only,
// never an API-key session, and never when the provider switch is off.
export function shouldSendDeviceToken(site, account, env = process.env) {
  if (!site || typeof site !== "object") return false
  if (site.id !== "workbuddy" || site.ai === true) return false
  if (!account || typeof account !== "object") return false
  if (account.source === "key" || account.type === "api") return false
  if (deviceTokenOptionOff(site)) return false
  if (deviceTokenDisabled(env)) return false
  return true
}

export class TuringTokenUnavailableError extends Error {
  constructor(reason = "Turing Shield SDK unavailable or mint failed") {
    super(
      `WorkBuddy CN device token unavailable (${reason}). Run the WorkBuddy desktop app or configure WORKBUDDY_TURING_URL; ` +
      `the request was not sent so the saved sign-in stays valid.`,
    )
    this.name = "TuringTokenUnavailableError"
    this.code = GUARD_CODE
    this.status = GUARD_STATUS
    this.reason = String(reason)
  }
}

// turingUnavailableResponse is the only answer a guarded route may return
// when the token could not be minted: 503 JSON plus X-Magpie-Sign-In: kept.
export function turingUnavailableResponse(error = new TuringTokenUnavailableError()) {
  const message = error instanceof Error ? error.message : String(error)
  return Response.json(
    { error: { message, type: GUARD_CODE, code: GUARD_CODE } },
    { status: GUARD_STATUS, headers: { [SIGN_IN_HEADER]: "kept" } },
  )
}

// withTuringErrorResponse wraps a fetch-like handler. Only the typed guard
// error becomes a 503; every other error is rethrown unchanged, so nothing is
// ever swallowed into a 200 or turned into a bare 401.
export function withTuringErrorResponse(fn, { enabled = true, site, env = process.env } = {}) {
  if (typeof fn !== "function") throw new TypeError("withTuringErrorResponse expects a handler function")
  return async (input, init) => {
    try {
      return await fn(input, init)
    } catch (error) {
      if (error instanceof TuringTokenUnavailableError && turingGuardEnabled({ enabled, site, env })) {
        return turingUnavailableResponse(error)
      }
      throw error
    }
  }
}

// requireDeviceToken is the assertion index.mjs can use right after minting:
// with fail-closed on, a missing token throws; with an escape hatch on, it
// returns "" so the caller sends the request as it did before.
export function requireDeviceToken(token, { enabled = true, site, account, env = process.env, reason } = {}) {
  if (token) return token
  if (!turingGuardEnabled({ enabled, site, env })) return ""
  if (site && account && !shouldSendDeviceToken(site, account, env)) return ""
  throw new TuringTokenUnavailableError(reason)
}
