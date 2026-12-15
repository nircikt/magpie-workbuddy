# Error codes and red-team contract

This plugin keeps the upstream WorkBuddy error mapping and adds a test-only red-team harness.

## Hard rules

- Errors are never swallowed into HTTP 200 JSON bodies.
- `signIn:"expired"` only comes from precise terminal auth codes on key-authenticated endpoints.
- Session endpoint failures and empty login state use `kept`.
- `429` responses always carry `Retry-After`.
- Cancelled requests keep 499; timeouts keep 504; upstream resets become 502.
- Billing POSTs are never auto-retried on timeout or cancellation.
- 11128 prompt identity refusals are soft: a comma variant and then moving the system prompt into a user message are tried before surfacing the refusal; neither rests the account.
- 11140 `account has been restricted due to unusual activity` is an account restriction, not a balance error: tell the user to submit feedback in WorkBuddy; repeated sign-ins or model changes do not lift it.
- `hide_dsh` is a send-side prompt-hygiene switch, not an error code: it strips harness identity from system/assistant text and tool descriptions while preserving paths and tool results.
- Tool-result-then-user-message 11153 is retried with an empty assistant message between them; a prefill ending in assistant stays refused.
- An `extra_fields` thinking signature rejected with 11159 is dropped and that chat retried once; unsigned thinking blocks from other conversations are removed before sending a Messages request.
- A stream ending `content_filter` with only WorkBuddy's refusal line is emptied so magpie can failover; a DSML-only tool-call residue becomes 502 so no fake answer reaches the agent.

## Red-team mode

Set `options.redteam = true` or `process.env.REDTEAM=1` only in tests. All fault injection goes through the injected `options.fetch`; no real account is contacted.
