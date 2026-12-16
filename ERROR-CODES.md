# Error codes and red-team contract

This fork keeps the upstream WorkBuddy error mapping and defines a stable
contract for errors returned to magpie. It does not add MCP tools or change
the provider ids.

## Error response contract

Every error surfaced by a provider, tool, or test fixture uses one shape:

| Field | Contract |
|---|---|
| `code` | Stable machine-readable string. Preserve WorkBuddy's numeric code as `WB_<number>`; use `WB_RESET`, `WB_TIMEOUT`, `WB_CANCELLED`, `WB_RATE_LIMITED`, `WB_AUTH_EXPIRED`, or `WB_STREAM_*` for transport/stream reasons. A mapped error has exactly one canonical code. |
| `meaning` | One fact sentence: what happened, including the verified status, WorkBuddy code, or stream condition. Do not include tokens, full URLs with queries, phone numbers, emails, uids, or raw upstream HTML. |
| `action` | One recommended next step, phrased for the user or calling agent. Use "sign in again", "submit feedback in WorkBuddy", "wait until retryAfter", "change provider/model", or "collect diagnosticId"; do not invent an upstream capability. |
| `retryable` | `false`, `true`, or `"conditional"`. `true` means the host may retry unchanged; `"conditional"` means only after the stated action and inside the stated limit. |
| `retryAfter` | ISO-8601 timestamp when a server supplied a usable time; otherwise `null`. For a 429 it is derived from `Retry-After` (seconds or HTTP-date). It is `null` for non-waiting failures. |
| `requestId` | WorkBuddy's `requestId` when present, or the host request/job correlation id. It is diagnostic only and is never used as an account identity. |

The HTTP status, provider reason, and `code` must remain distinguishable;
`code` is not a substitute for the status. Error bodies must not expose
secrets or raw upstream bodies. When a sensitive value must be referenced,
use a redacted or short-hashed form.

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
  Every 429 carries `Retry-After`; the normalized error exposes it as
  `retryAfter`.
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

| Trigger | `code` | `retryable` | `retryAfter` | User action |
|---|---|---|---|---|
| 11128 identity refusal | `WB_11128` | `"conditional"` | `null` | Change client/prompt after the two soft retries; no re-login. |
| 11140 restriction | `WB_11140` | `false` | `null` | Submit feedback in WorkBuddy. |
| 11153 conversation order | `WB_11153` | `"conditional"` | `null` | Retry once with the empty assistant separator. |
| 11159 thinking signature | `WB_11159` | `"conditional"` | `null` | Retry once after dropping the signature. |
| 11166 offline model | `WB_11166` | `"conditional"` | `null` | Switch to the replacement model. |
| 12153 / `invalid_grant` / terminal 550 | `WB_AUTH_EXPIRED` | `false` | `null` | Sign in again. |
| Other terminal 401 | `WB_AUTH_EXPIRED` | `false` | `null` | Sign in again; keep `signIn` until WorkBuddy confirms expiry. |
| 429 | `WB_RATE_LIMITED` | `true` | server value | Wait until `retryAfter`; do not busy-retry. |
| Timeout | `WB_TIMEOUT` | `false` | `null` | Check network/proxy; billing POSTs are not replayed. |
| Cancellation | `WB_CANCELLED` | `false` | `null` | Reissue intentionally. |
| 2 MiB reset / upstream reset / DSML residue | `WB_RESET` / `WB_STREAM_DSML` | `false` | `null` | Retry via provider group or change prompt/model. |
| `content_filter` refusal-only stream | `WB_STREAM_CONTENT_FILTER` | `"conditional"` | `null` | Fail over; do not present as an answer. |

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
