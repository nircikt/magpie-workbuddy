# WorkBuddy

Hardened fork of the WorkBuddy provider plugin for magpie. Provider ids are unchanged: `workbuddy` (CN) and `workbuddy-ai` (global). No MCP tools.

Install (authoritative spec):

```powershell
magpie plugin rm github:nircikt/magpie-workbuddy#v0.1.4
magpie plugin add github:nircikt/magpie-workbuddy#v0.1.5
magpie provider on workbuddy
magpie provider on workbuddy-ai
```

Back up `plugin-auth.json`, `providers.json`, `plugins.json`, `limit-notices.json` before switching. Verify with `magpie plugin list`, `magpie providers`, `magpie provider test workbuddy`, `magpie provider test workbuddy-ai`, `magpie models`. Model counts are account/config dependent (CN typically 21, global 32).

Development: `node scripts/check.mjs && node --test tests/*.test.mjs`. Release gate: `node scripts/verify-release.mjs . v0.1.5`.

Provider options:
- `free_only` (Free models only): lists and sends only models whose live price is 0; when the price list is unavailable, the request is refused with 503 and never sent.
- `hide_dsh` (Hide DeepSeek Harness's name, default on): strips harness identity from system/developer messages, tool descriptions and explicit DSH runtime-context messages; paths, commands, `DSH_HOME`, `~/.dsh`, tool results and users' own words stay as they are.
- `cn_flash_estimate` (China build only, off by default): counts `deepseek-v4.1-flash` daily tokens from this machine's ledger and routes on that estimate.

See `ERROR-CODES.md` for the error contract and `CHANGELOG.md` for release notes.
