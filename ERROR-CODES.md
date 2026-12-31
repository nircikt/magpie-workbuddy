# Error codes and red-team contract

This fork keeps the upstream WorkBuddy error mapping and defines a stable
contract for errors returned to magpie. It does not add MCP tools or change
the provider ids.

## Error response contract

Errors are returned as HTTP responses with OpenAI-shaped JSON bodies and
`X-Magpie-Sign-In` headers. The HTTP status, `error.type`, `error.message`,
and `error.code` are all meaningful; host routing relies on the status and
header rather than on a synthetic `WB_*` string.

| Field | Contract |
|---|---|
| HTTP status | Original upstream status where safe; 499 cancellation, 502 upstream reset/DSML cut, 504 timeout. 429 and 5xx are never converted to 200. |
| `error.message` | One actionable sentence, including WorkBuddy's verified status/code or stream condition, without tokens, full URLs with queries, phone numbers, emails, uids, or raw upstream HTML. |
| `error.type` | OpenAI-compatible category: `authentication_error`, `permission_error`, `invalid_request_error`, `insufficient_quota`, or `api_error`. |
| `error.code` | WorkBuddy's numeric code when present (e.g. `11140`, `14018`, `11166`), HTTP status for transport errors, or a stable string for local gates (`free_only_unknown`, `model_not_found`). |
| `error.request_id` | WorkBuddy's `requestId` when present; diagnostic only, never an account identity. |
| `Retry-After` | Upstream value preserved; when upstream's 6004 body names a numeric `resetAt` and sends no header, the plugin sets it to `ceil(resetAt - now)` (never below 1), and also sets `X-WorkBuddy-Reset-At`. A `14018` "Credits exhausted" names no instant of its own, so the account's cycle end (its credits card's `resetsAt`, when a usage read gave one that is still ahead and within 7 days) is used the same way and said in the message before the hint. |
| `X-Magpie-Sign-In` | `kept` for model/transient errors and refused sign-ins whose refresh token is still valid; `expired` only on a definite terminal auth refusal. |

Error bodies must not expose secrets or raw upstream bodies. When a sensitive
value must be referenced, use a redacted or short-hashed form.

## Hard rules

- Errors are never swallowed into HTTP 200 JSON bodies. A failure must have a
  non-2xx status or an explicit provider error carrying the fields above.
- `signIn:"expired"` is reserved for precise terminal auth codes on
  key-authenticated endpoints: `invalid_grant` (including WorkBuddy 12153),
  a definite `invalid_token`, or a terminal 550 refusal. A generic 401, a
  failed renewal, a session endpoint failure, and an empty login state use
  `kept`; desktop sign-ins are never marked expired.
- Cancelled requests keep 499; timeouts keep 504; upstream resets become 502.
  Billing POSTs are never auto-retried after timeout or cancellation.
  Every 429 carries `Retry-After` (see the table above; a 6004 whose body names `resetAt` gets one computed from it); the normalized error exposes it as `retryAfter`.
- A chat/usage 401 is re-signed at most once and re-sent at most once. Before
  spending the refresh token, a token saved by another process is reused;
  a second 401, or no usable new token, ends as a terminal 401/expired
  result. A previously revoked refresh token is short-circuited before the
  prompt is sent: no megabyte body is transmitted and the result is
  `401 + X-Magpie-Sign-In: expired`.
- A chat body above the 2 MiB edge-read threshold whose fetch is reset is
  treated as an edge refusal: query the billing endpoint, normalize a 401 to
  an explicit sign-in error, and otherwise report 502. A 550 empty response
  is a terminal login refusal, not a generic transport error.
- WorkBuddy 11128 prompt-identity refusals are soft and never rest the
  account: retry with a comma variant, then move the system prompt into a
  user message. Surface the refusal only after those two attempts fail.
  `hide_dsh` is a send-side prompt-hygiene switch, not an error code; it
  strips harness identity from system/assistant text and tool descriptions
  while preserving paths and tool results.
- 11140 (`account has been restricted due to unusual activity`) means account
  restriction, not insufficient balance. Tell the user to submit feedback in
  WorkBuddy; repeated sign-ins or model changes do not lift it. 14018 remains
  a credits/balance failure. 11166 marks a retired/offline model and gives a
  replacement; 10085 is a User-Agent rejection; 11217 and 12151 mean sign-in
  or account not ready.
- A 11153 tool-result-then-user-message refusal is retried once with an empty
  assistant message between them; a chat already ending in an assistant
  prefill stays refused. A 11159 `extra_fields` thinking-signature refusal is
  retried once after dropping that signature; unsigned thinking blocks from
  other conversations are removed before a Messages request.
- The stream contract stays streaming: SSE deltas are coalesced (default
  300 ms) and reasoning is emitted as one event, with gzip and tool-call
  translation preserved. Do not buffer the entire response before returning.
  A stream ending in `content_filter` whose only text is WorkBuddy's refusal
  line is emptied so magpie can fail over to the next provider. A DSML-only
  tool-call residue becomes 502, never a fabricated answer. Stream errors
  are mapped before the stream ends; no HTTP 200 body may smuggle them.

## Canonical code map

| Trigger | HTTP / `error.code` | `Retry-After` | User action |
|---|---|---|---|
| 11128 identity refusal | 400 / `11128` | none | Change client/prompt after the two soft retries; no re-login. |
| 11140 restriction | 403 / `11140` | none | Submit feedback in WorkBuddy. |
| 11153 conversation order | 400 / `11153` | none | Retry once with the empty assistant separator. |
| 11159 thinking signature | 400 / `11159` | none | Retry once after dropping the signature. |
| 11166 offline model | 400 / `11166` | none | Switch to the replacement model. |
| 12153 / `invalid_grant` / terminal 550 | 401 / `401` + `X-Magpie-Sign-In: expired` | none | Sign in again. |
| Other terminal 401 | 401 / `401` + `X-Magpie-Sign-In: kept` | none | Sign in again; keep `signIn` until WorkBuddy confirms expiry. |
| 6004/6003 free-window refusal | 429 / `6004` (or config `code`) | computed from `resetAt` | Model is rate-limited until that reset, not the whole account. With `paid_fallback` on (default) the plugin switches once to the config's `paidId` and spends credits instead; off, wait until `Retry-After` and switch models, never busy-retry. |
| Timeout | 504 / `504` | none | Check network/proxy; billing POSTs are not replayed. |
| Cancellation | 499 / `499` | none | Reissue intentionally. |
| 2 MiB reset / upstream reset / DSML residue | 502 / `502` | none | Retry via provider group or change prompt/model. |
| `content_filter` refusal-only stream | 200 stream emptied or 502 | none | Fail over; do not present as an answer. |

## Device token (China build)

`X-Device-Token` is minted by the WorkBuddy desktop app's own Turing Shield
module in a short-lived child process; a failure here is always fail-closed
and never changes the response contract above. With
`WORKBUDDY_DEVICE_TOKEN_DEBUG=1`, the reason is printed to the console (never
the token); `node scripts/device-token-probe.mjs` reports which module was
found and what a mint returned.

| Reason | Meaning | Effect | User action |
|---|---|---|---|
| `missing-sdk` | No loadable `native/turing-sdk` in the configured or default app directories. | No header is attached; the request is exactly as 0.1.9 sent it. | Install the China build's desktop app (5.13.x), or set `WORKBUDDY_DEVICE_TOKEN_SDK`; the search re-checks every 60 s. |
| `non-domestic` / `variant-unreadable` | The module found belongs to another build, or its build marker is unreadable. | No header; 10-minute structural backoff. | Point `WORKBUDDY_DEVICE_TOKEN_SDK` at the China build's module; when several installs exist, the domestic one is preferred. |
| `load-failed` / `unsupported` / `no-api` / `crash` | The native module could not be loaded or does not support this platform. | No header; 10-minute structural backoff, and the resolved path is invalidated so an app update is found. | Update/reinstall the desktop app; Windows and Linux need no extra step, macOS needs `lib/turing-pump.node` built with `scripts/build-turing-pump.sh`. |
| `timeout` / `fetch-failed` / `empty` | The module did not answer in time or returned no usable token. | No header; 60-second retry. | Check `WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS` and the desktop app's sign-in; pass a hand-copied token via `WORKBUDDY_DEVICE_TOKEN_VALUE` only to verify. |
| `refused` | A request that carried the token answered 401 while the same request without it was answered. | Token dropped; the refusing route pauses 10 minutes, other routes 2 minutes. | None — the request already went out bare before any sign-in was renewed. This protects the one-shot refresh token from `12153`. |

Sign-in/refresh endpoints carry no device header by default. If a route is measured to require it, add the path to `WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS` (comma separated); a 401 there bans that auth path's token without retrying the one-shot refresh. A `14018` "Credits exhausted" refusal invalidates the account's cached usage reading so the next routing decision sees live package state, and leaves `X-Magpie-Sign-In: kept`.

## Red-team mode: what is implemented

`options.redteam` is accepted as a test-only option marker. The current
fixture contract is:

- Tests import `WorkBuddyAuthPlugin`, `WorkBuddyAIAuthPlugin`, and
  `_internal` from `index.mjs`.
- A fake implementation may be passed as the second factory argument,
  `{ fetch: fakeFetch }`, to prove the built plugin/config does not perform
  network side effects during construction. The fake is not a universal
  fetch override for the chat loader, billing, auth, or speech paths.
- `_internal` exposes read-only metadata such as `SITES` and helper values
  for assertions; it is not a fault-injection control surface.
- `tests/redteam.test.mjs` records both provider ids, asserts fake calls stay
  empty, and checks configuration/auth methods. It does **not** inject HTTP
  statuses, malformed SSE, `Retry-After`, 2 MiB bodies, or token failures.

Setting `process.env.REDTEAM=1` alone has no defined runtime behavior in this
version; no real account is contacted by the existing red-team tests. The
scenario table above is the contract for future behavior tests, not a claim
that those scenarios are already exercised.

- 6004/6003 `usage exceeds frequency limit` is a per-account, per-model 24h token window (`in + cache_read + out` counted); it never means the whole account is blocked. With `paid_fallback` on (default), the plugin retries once as the config's `paidId` instead of passing the refusal on.
