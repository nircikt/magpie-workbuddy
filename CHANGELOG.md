# CHANGELOG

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
