# magpie-workbuddy

Hardened fork of the mature community WorkBuddy provider plugin for magpie 0.1.5560.

- Provider ids stay unchanged: `workbuddy` (CN) and `workbuddy-ai` (global).
- Keeps existing magpie sign-ins because credentials are keyed by provider id.
- No MCP tools, no MCP capability, no `claude.use`.
- Red-team mode is test-only fault injection through `options.fetch`; it never touches real accounts.

## Install

After publishing to GitHub with a public repo:

```powershell
magpie plugin rm @magpie-community/opencode-workbuddy-auth
magpie plugin add github:nircikt/magpie-workbuddy#6cbbc5afc726bd6d3c5f19f8561056811c1ec528
magpie provider on workbuddy
magpie provider on workbuddy-ai
```

Before switching, back up `plugin-auth.json`, `providers.json`, `plugins.json`, and `limit-notices.json` outside the magpie config directory.

## Verify

```powershell
magpie plugin list
magpie providers
magpie provider test workbuddy
magpie provider test workbuddy-ai
magpie models
```

Expected baseline: `workbuddy-ai` 32 models, `workbuddy` 22 models, both signed in.

## Development

```powershell
node --test tests/*.test.mjs
node scripts/check.mjs
```

Upstream provenance: the original plugin is `@magpie-community/opencode-workbuddy-auth` 0.2.70 from `magpie-community/plugins/packages/workbuddy`. See `UPSTREAM-README.md`.
