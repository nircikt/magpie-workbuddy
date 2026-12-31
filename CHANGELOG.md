# CHANGELOG

## 0.1.16

- **A "Credits exhausted" refusal now says when the balance returns.** A `14018` names no instant: its body is the sentence alone, with no `resetAt` and no `Retry-After` (measured 2026-12-31 on www.workbuddy.ai, four Free-plan accounts, on `deepseek-v4.1-flash` and `hy4.1-flash` alike), so neither magpie nor any client could say when the account works again — while the account's own credits card already said "8 小时后重置". The cycle end a usage read gives (`usageOf`/`cycleOf`) is now kept per account and carried by the refusal: `error.reset_at`, `X-WorkBuddy-Reset-At`, and the message before the hint magpie matches on (… `(its credits renew at 2026-12-31 23:38:00 UTC+8) — WorkBuddy requires an active credit package …`, in the vendor's own spelling with its zone, so a parser written for this build places it right). The wait the plugin asks a client for stays capped at `CREDITS_WAIT_MOST` (1800 s, the range an empty balance is already rested for): a rest that lasted the whole cycle would hold an account out after a top-up, and magpie's credit classification rests an account on its own ladder whatever a header says. A vendor-named reset still wins; an account whose card has credits left, and a refusal that is not a `429`, are untouched.
- The record is keyed by domain, account id and team (`enterpriseId`: one person is a personal account and a team's at once) and never by a token, so a renewal does not lose it. It is forgotten when a read shows credits again, when an answered chat proves there are credits, and when the instant is past or more than 7 days out; a card that could not be parsed (`? / 100`) keeps it rather than dropping it.
- Also on the credits path: the paid fallback's `14018` invalidates the cached usage card, so the next chat does not pay a second POST into the same refusal; `usage()` answers a `429` with `Retry-After: 60` when the meter sent none; and `invalidateUsage` clears every cached read of that account, not only the key the credential was renewed to.
- Boundaries: the rest itself is magpie's — a top-up while an account rests is cleared in magpie, not here — and an account whose package the plugin cannot read still has no instant to give.
- Tests: `tests/credits-reset.test.mjs` (13 cases): the reset carried by the refusal with its capped wait, nothing invented when unknown, stale, too far out or wallet-only, an unparsed card keeping what was kept, personal and team accounts apart, the two builds apart, a `400` untouched, the vendor's reset winning, and three through the plugin — `usage()` keeping the cycle end it read, a refused chat's headers and message on the loader path, and an answered chat forgetting it.
## 0.1.15 `tests/credits-reset-redteam.test.mjs` (24 adversarial cases) presses the same surface from outside: nine non-object accounts, ten malformed `windows` shapes, junk `resetsAt`, the 7-day edge, `140185` (not a `14018`), `"14018"` as a string, a NUL-laden body and a 64 KiB one, upstream instants that must not be truncated, and no-uid / same-uid / other-build / team accounts each keeping their own. It found one real defect before release: the usage-cache sweep keyed on site and uid dropped every uid-less account's card when one of them was refused — it now sweeps only when there is a uid.

- **CI / release**: removed `VERIFY_REMOTE=0` from both `.github/workflows/test.yml` and `.github/workflows/release.yml`, so the release gate now checks `git ls-remote origin` against the pinned commit on every tag push instead of skipping the remote tag assertion. `check.mjs` asserts neither workflow reintroduces the bypass.

## 0.1.14

Full P0/P1/P2 hardening, observability and modularity pass:

- **CI / release**: `test.yml` now triggers on `v*` tags (the tag-only release gate was previously dead code) and runs on Windows, Ubuntu and macOS × Node 20/22/24. `verify-release.mjs` actually executes the test suite and checks the CHANGELOG version entry. Added `.github/workflows/release.yml` to run the release gate and generate GitHub Release notes from the matching CHANGELOG section on tag push.
- **Switch script / self-check**: `switch-workbuddy.ps1` reads its default tag from `package.json` instead of a stale hardcoded `v0.1.12`. `check.mjs` now scans all source files for absolute local paths (not just `index.mjs`), asserts the tag trigger, release workflow, CHANGELOG entry, lib delegation and dynamic switch-script version.
- **Device token**: `status()` uses `resolveSdk({ peek: true })` so diagnostics never re-cache a module a refusal just invalidated. `status()` and `device-token-probe` expose token-free `mintCount` / `failureCounts` counters plus current `retryInMs` / `badRoutes`; the macOS timeout advice now names `WORKBUDDY_DEVICE_TOKEN_PUMP` and the installed plugin directory.
- **Observability**: a `14018` credits-exhausted response now carries `X-Magpie-Credits-Exhausted: 1` on both the pass-through and explained paths.
- **Modularity**: extracted bounded body reading (`wb-http.mjs`), tool/schema fitting (`wb-schema.mjs`), speech/audio (`wb-speech.mjs`) and error explanations (`wb-errors.mjs`) from the 8237-line `index.mjs` into `lib/` with explicit dependency injection; `_internal` and all provider behavior stay unchanged.
- **Tests**: added observability, malformed-error-body fuzz, probe-schema, status-peek and script/workflow checks (120 tests total).

## 0.1.13

- Replaced the hand-drawn purple/yellow "W" placeholder in `magpie.icon` with the official WorkBuddy logo SVG from `www.workbuddy.ai` / `www.workbuddy.cn` (identical on both sites), embedded as a self-contained `data:image/svg+xml;base64` URI. Added a `check.mjs` assertion so the data URI cannot regress to the old broken `;base64,` prefix.

## 0.1.12

- Completed the remaining device-token discovery and routing fixes: a found module is re-resolved every 10 minutes (`SDK_FOUND_MS`) and every structural refusal — including `non-domestic` and `variant-unreadable` — invalidates the cached path, so installing or updating the app while magpie runs takes effect without a reload. `REFRESH_MS` drops from 4 to 3 minutes because the worker can receive an already cached token whose age is unknown.
- `markTokenBad()` now takes a scope: the refusing route is banned for 10 minutes while all other routes pause for `TOKEN_BAD_MS` (2 minutes), instead of a global 10-minute ban on every route.
- macOS pump path can be overridden with `WORKBUDDY_DEVICE_TOKEN_PUMP` (the build script accepts `-o` and honors the variable), and the README now directs macOS users to build it in magpie's installed plugin directory rather than a separate checkout. `resolveNode()` accepts `MAGPIE_NODE_PATH` and probes common Node locations when magpie's host is Bun.
- Added `WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS`, an empty-by-default allowlist of sign-in/refresh paths allowed to carry `X-Device-Token`, so a measured route can be enabled without risking a one-shot refresh token on unmeasured ones. A `14018` "Credits exhausted" refusal now invalidates the cached usage reading so routing re-checks live package state.
- Tooling: `switch-workbuddy.ps1` detects the installed spec instead of assuming the old upstream one, `backup-magpie-config.ps1` skips missing files, CI covers Node 20/22/24 plus a tag release gate, and `tests/probe-smoke.test.mjs` exercises the probe's CLI entry point.

## 0.1.11

- Hardened the device-token layer without changing how it is enabled or which requests it covers. The config (`/v3/config`, both the model list and the rate-cap read) and billing meter calls now retry a 401 once without `X-Device-Token` before blaming the token, matching the chat and speech guard: a real sign-in refusal stays a sign-in refusal, and the ten-minute token ban happens only when the bare request is answered.
- `resolveSdk()` no longer caches a missing module forever: it re-checks every 60 s so installing the desktop app while magpie runs activates the layer without a plugin reload. With several installs present, the China build's (`variant: "domestic"`) module wins over an unmarked or foreign one, and a `load-failed` / `no-api` / `unsupported` / `crash` invalidates the resolved path so an app update is picked up.
- The worker's default `WORKBUDDY_DEVICE_TOKEN_VERSION` is now `5.13.2` (the CN desktop line that ships `native/turing-sdk`) instead of `5.12.3`; it can still be overridden with the environment variable. The child's environment now carries read-only system variables (such as `COMPUTERNAME`, `USERDOMAIN`, `OS`, `PROCESSOR_ARCHITECTURE`) that the native module may use for its device fingerprint, while still never forwarding token, secret or proxy variables.
- Added regression tests for SDK miss expiry, domestic-build preference, load-failure rediscovery, worker environment isolation, and the config/meter 401 bare retry. Added a remote-tag check to `scripts/verify-release.mjs`, ignored the locally built `lib/turing-pump.node`, and fixed the `magpie.icon` MIME prefix.

## 0.1.10

- Added the China build's device-token layer. The CN client has sent `X-Device-Token` since its 5.13 line; whether the gateway refuses a request that goes without it depends on the account and the route — measured 2026-12-28, chats from a free CN account were answered 200 without the header under both a `WorkBuddy/5.12.3` and a `WorkBuddy/5.13.2` user agent — and a 401 is what makes it worth sending: WorkBuddy's client re-signs on one, each re-sign spends the account's one-shot refresh token, and an account that keeps taking them ends revoked (`12153`). The token is minted by the WorkBuddy desktop app's own native module (`native/turing-sdk`, `turing_sdk.node` under its `build/Release`) in a separate child process, and attached to the chat request (the paid retry after a spent window included), the `/v3/config` model list, the usage/check-in meter and speech (TTS/ASR). Attaching it also drops the `X-Machine-ID` and `X-Session-ID` headers the app stopped sending once it sent a token.
- A 401 to a request that carried the token is retried once without it before any sign-in is renewed (chat and speech alike); when that one is answered, the token is dropped, as it is at the config and meter calls when they meet a 401, and none is minted for ten minutes. A token this gateway won't take can therefore never be what spends the account's refresh token.
- Fail-closed throughout: no module on this machine, a module that is not the China build's, an unsupported platform/arch or a failed call all leave the request exactly as 0.1.9 sent it. The international provider (`workbuddy-ai`) and API-key sign-ins never carry the header.
- Added `lib/device-token.mjs` (finds the app's module, reuses a token for 4 minutes of a 5-minute token, one mint in flight at a time, 60 s backoff after a failed call and 10 minutes after a structural one such as a missing or foreign module, 15 s timeout with a forced kill 3 s later), `lib/device-token-worker.cjs` (the child: `isSupported`/`configure`/`fetchDeviceToken`, one JSON line on stdout), and `lib/turing-pump.c` + `scripts/build-turing-pump.sh` (macOS only, never built or loaded on Windows/Linux: the module delivers its answer onto the main thread's CFRunLoop, which a plain Node process never runs, so the worker pumps it with a ~30-line shim built on that machine).
- Added the `device_token` provider option, on by default; `false` stops minting and changes nothing else.
- Added optional environment variables: `MAGPIE_WORKBUDDY_DEVICE_TOKEN=0` (kill switch for the whole layer), `WORKBUDDY_DEVICE_TOKEN_SDK` (a `native/turing-sdk` directory to use instead of the search), `WORKBUDDY_DEVICE_TOKEN_APP` / `WORKBUDDY_APP_PATH` (an app install root to search first), `WORKBUDDY_DEVICE_TOKEN_VALUE` (a token pasted in by hand, used as given and never cached), `WORKBUDDY_DEVICE_TOKEN_NODE` (the node binary the worker runs on), `WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS`, `WORKBUDDY_DEVICE_TOKEN_PRODUCT` / `_VERSION` / `_CHANNEL` / `_KEYCHAIN`, and `WORKBUDDY_DEVICE_TOKEN_DEBUG=1` (prints why a mint failed, never the token).
- Added a probe, `node scripts/device-token-probe.mjs` (`--no-mint` to skip the call, `--json` for one JSON object; also `npm run device-token`), reporting the module found, the platform, whether the macOS pump is built and the outcome of a mint.
- Boundaries: no binary is bundled and no third-party implementation is copied (the module is used where the app installed it); the token exists only in memory, never in a file and never in a log, so a hand-pasted `WORKBUDDY_DEVICE_TOKEN_VALUE` is not cached either.

## 0.1.9

- Fixed a free model being shown as `余额不足` when its account had no credits. WorkBuddy refuses even a 0-rate model (`kimi-k3.2-flash`) with 14018 on a 0-credit account, but `spareFree` had exempted free models from every credits window, so usage routing could pick such an account for a free model. Free models are now spared from the credits windows only while the account has credits left; at zero they stay counted, so routing skips the account instead of sending a guaranteed refusal.
- When a free model's window is spent and the configured paid id is tried, a credits-exhausted answer from that paid id no longer replaces the free model's own 429 with `Credits exhausted`. The original spent-window refusal (with its reset) is returned, so a free model is not relabelled as a balance problem just because the paid fallback had nothing to spend.
- Added `tests/free-routing.test.mjs` (credits-left, zero-credits, single-window and unknown-usage cases) and a paid-fallback regression for the 14018 answer.

## 0.1.8

- `authGc` now follows the real pending-sign-in schema: `login-*.json` records carry `startedAt`/`expiresAt` (and a `status`, including `cancelled`), not `at`/`createdAt`. 0.1.7 stopped the crash but would still have kept an expired pending login forever; it now expires at `expiresAt`, falling back to `startedAt + LOGIN_PENDING_MS`. Renewal sidecars still expire at `at + AUTH_SIDECAR_MS`.
- Extended `tests/auth-gc.test.mjs` with the real pending-login shape and a cancelled sign-in whose `expiresAt` has passed.

## 0.1.7

- Fixed the startup `ReferenceError: SIGN_IN_PENDING_MS is not defined` in `authGc` (present since 0.1.3). Whenever `~/.config/magpie/workbuddy-auth` held a pending `login-*.json` sidecar, both provider factories threw during plugin load, magpie logged `didn't load`, and the provider had no auth handler to renew or keep its accounts signed in. Pending sign-in sidecars now expire with `LOGIN_PENDING_MS` (the lifetime of the login they belong to); renewal sidecars keep `AUTH_SIDECAR_MS`.
- `authGc(now, dir)` accepts an explicit directory so the GC contract is testable without touching live auth state.
- Added `tests/auth-gc.test.mjs`: separate TTL boundaries for login and renew sidecars, unrelated files and journals untouched, missing directory tolerated, and a child-process load of both exported providers with a real `login-*.json` present under a temporary home.

## 0.1.6

- Added `paid_fallback` (on by default, off while "Free models only" is on): when a chat to a free model is refused with a spent-window 429 (`6004`/`6003`, "usage exceeds frequency limit"), the plugin reads `ModelRateLimitCap` from `/v3/config` and sends the same chat once more as the paid id named with `allowPaidSwitch: true`, charged in credits. Measured 2026-12-24 on WorkBuddy AI: `hy4flash-free` 429 → `hy4flash` 200, `kimi-k3.2-flash` 429 → `kimi-k3.2-flash-paid` 200, `deepseek-v4.1-flash` 429 → `deepseek-v4.1-flash-sg` 200 — the paid ids answered while the free ids were refused, and `-sg` did not share the refusal in these measurements. Non-window 429s (busy model, full queue, credits) are not switched.
- While `paid_fallback` is on, a spent window whose model has a paid id is reported as an informational card (`aside: true`, showing the paid id and reset) instead of a `refused` card that holds the model; with the switch off the `refused` card and its hold are unchanged.
- Preferred the refusal body's machine-readable `resetAt` (unix seconds) over the sentence in `resetOf`, and made `explained()` put `Retry-After` (seconds), `X-WorkBuddy-Reset-At` and `error.reset_at` on 429 responses that carry one (upstream sends none on this path).
- Corrected `FREE_WINDOW_AI.cap` from `1e8` to `5e7`, matching upstream 0.2.84's measurement (plugins#2877: 26 windows between 48.7M and 50.5M tokens, `in + cache_read + out`). The 1e8 figure from the fork's 0.2.70 baseline no longer matched WorkBuddy AI.
- Fixed a `ReferenceError` on the usage-meter renewal path: `usageUncached()` referenced `getAuth` without it being in scope, so a meter `401` ended as `"getAuth is not defined"` (`signIn: "kept"`) instead of renewing the sign-in. It now takes the hook's `getAuth` (found live 2026-12-24).
- Added `tests/paid-fallback.test.mjs` (fallback on/off, exact reset preference, `Retry-After` stamping, `ModelRateLimitCap` parsing).
## 0.1.5

- Removed the plugin's `magpie.maxConcurrency` cap (`1 -> 0`), so Magpie treats this plugin as declaring no local concurrency ceiling. User-level provider `accountConcurrency` and WorkBuddy's server-side quotas still apply.
- Added a loader regression test that preserves HTTP 429 and `Retry-After` without issuing a second chat request or leaking credentials.

## 0.1.4

- Fixed the false Windows warning `workbuddy-auth is not owner-only on this filesystem; restrict it with OS ACLs`. Windows has no POSIX owner/group/other mode bits; `statSync().mode` is synthesized from file attributes (ordinary files read as `0666`) regardless of the NTFS ACL. `authWarnMode` now runs the mode-bit check only on POSIX, where those bits are meaningful; Windows relies on the auth directory's owner-only NTFS ACL.
- Added an `authWarnMode(dir)` seam and a cross-platform regression test: a sidecar-shaped file in a temporary directory must not warn on Windows, while POSIX still warns when group/other bits are exposed.

## 0.1.3

- Config/meta reads now use a 4 MiB bounded reader; oversized or unparseable `/v3/config` throws instead of poisoning the catalog cache with an empty list.
- Fixed negative catalog cache, price TTL (60s), fail-closed discount/promotion parsing, and strict quota used/remain semantics.
- Fixed cross-process renewal lock fallback self-deadlock, host-injected fetch propagation across auth/login/import paths, sidecar expiration/GC, and journal cleanup.
- Added a top-level loader error boundary (499/502/504) and fixed CRLF SSE tool-name rewriting, non-stream/EOF `content_filter` handling, DSML delta/call guards, and `extra_fields` signature restoration.
- Fixed ledger window math (exact model matching, strict reset edges, key normalization, short reads, prune edge divergence, failed routing-trace caching), model/effort/speech edge cases, and `hide_dsh` overreach.
- Repaired `verify-release.mjs`, `check.mjs`, `lib/perf-state.mjs`, packaging and backup scripts; replaced vacuous tests with executable regression coverage.

## 0.1.2

- Unified all upstream helpers on host-injected fetch and added bounded response reads.
- Added catalog/usage TTL, single-flight and last-known-good caching.
- Wired journal recovery, atomic stale-lock handoff, import upsert/CAS metadata, and alternate sign-in fallback.
- Added regression tests for auth transactions, import upsert, transport and cache paths.

## 0.1.1

- Hardened authentication transactions: persisted browser login sessions, cross-process refresh locking with a 0600 result sidecar, durable renewal recovery journals, and ownership/alternate metadata for desktop and imported sign-ins.
- Removed the silent no-lock refresh fallback when the host does not provide `auth.lock`; refresh serialization now uses the plugin-owned file lock.
- Added a real `options.fetch` injection path for redteam/loader requests, replaced skipped injection guesses with seven executable tests, and added behavior tests for error mapping and 2 MiB/550 edge cases.
- Added an asynchronously batched, CAS-aware state-write helper with atomic temp+rename persistence and dedicated tests.
- Expanded `ERROR-CODES.md` with the common `code`/`meaning`/`action`/`retryable`/`retryAfter`/`requestId` contract and canonical mappings for 429, 401, reset/550, content filtering, DSML, SSE, and the named WorkBuddy codes.
- Documented revoked-refresh short-circuiting, one-shot 401 re-signing, 2 MiB edge-refusal diagnosis, and the streaming boundary without changing implementation files.
- Corrected the red-team section to describe the implemented fake-fetch/configuration fixture; environment-only injection is not claimed.
- Clarified that `UPSTREAM-README.md` records upstream facts and version numbers rather than this fork's release state.

## 0.1.0

- Forked the mature `@magpie-community/opencode-workbuddy-auth` 0.2.70 provider implementation.
- Kept provider ids `workbuddy` and `workbuddy-ai` so existing magpie accounts continue to work.
- Repackaged as `@nircikt/magpie-workbuddy` for independent release and hardened red-team verification.
- No MCP tools or MCP capability added.
