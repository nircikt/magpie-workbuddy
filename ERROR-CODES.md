# Error codes and red-team contract

This plugin keeps the upstream WorkBuddy error mapping and adds a test-only red-team harness.

## Hard rules

- Errors are never swallowed into HTTP 200 JSON bodies.
- `signIn:"expired"` only comes from precise terminal auth codes on key-authenticated endpoints.
- Session endpoint failures and empty login state use `kept`.
- `429` responses always carry `Retry-After`.
- Cancelled requests keep 499; timeouts keep 504; upstream resets become 502.
- Billing POSTs are never auto-retried on timeout or cancellation.

## Red-team mode

Set `options.redteam = true` or `process.env.REDTEAM=1` only in tests. All fault injection goes through the injected `options.fetch`; no real account is contacted.
