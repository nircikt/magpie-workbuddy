# magpie-workbuddy

Hardened fork of the mature community WorkBuddy provider plugin for magpie 0.1.5560. Provider ids stay unchanged: workbuddy (CN) and workbuddy-ai (global). No MCP tools.

Install (authoritative spec):

```powershell
magpie plugin rm @magpie-community/opencode-workbuddy-auth
magpie plugin add github:nircikt/magpie-workbuddy#65275e6a60b1a8fd8ae8b6131b7443277d11e3a6
magpie provider on workbuddy
magpie provider on workbuddy-ai
```
Back up plugin-auth.json, providers.json, plugins.json, limit-notices.json before switching. Verify with: magpie plugin list, magpie providers, magpie provider test workbuddy, magpie provider test workbuddy-ai, magpie models. Expected models: CN 22, AI 32.

Development: node scripts/check.mjs && node --test tests/*.test.mjs


