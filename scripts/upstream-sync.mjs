#!/usr/bin/env node
// Read-only upstream baseline sync advisor.
//
// Usage:
//   node scripts/upstream-sync.mjs [--check|--report|--diff] [--json] [--refresh] [--offline]
//
// --check  (default) structured JSON status of local vs upstream baseline
// --report human-readable Markdown report with local cherry-picks and conflicts
// --diff   read-only GitHub compare summary plus overlap with local patches
// --json   print --report's conflict report as JSON instead of Markdown
// --refresh ignore the 6-hour cache for this check
// --offline force fail-closed fallback without network calls
//
// Safety: never writes installed plugin code, credentials or config files.

import { conflictReport, buildMarkdownReport, buildDiff, resolveBaseline } from "../lib/upstream-baseline.mjs"

const args = new Set(process.argv.slice(2))
const mode = args.has("--report") ? "report" : args.has("--diff") ? "diff" : "check"
const asJson = args.has("--json") || mode === "check"
const refresh = args.has("--refresh")
const offline = args.has("--offline")

const status = await resolveBaseline({ refresh, offline, timeoutMs: 8000 })
if (mode === "diff") {
  const diff = await buildDiff({ status })
  console.log(JSON.stringify({
    localBaseline: status.localBaseline,
    upstreamLatest: status.upstreamLatest,
    delta: status.delta,
    newerTags: status.newerTags,
    source: status.source,
    reason: status.reason,
    files: diff.files,
    overlap: diff.overlap,
    diffReason: diff.reason,
    safety: "read-only compare; no files patched",
  }, null, 2))
} else if (mode === "report" && !asJson) {
  process.stdout.write(buildMarkdownReport(status))
} else {
  console.log(JSON.stringify(mode === "report" ? conflictReport(status) : status, null, 2))
}
