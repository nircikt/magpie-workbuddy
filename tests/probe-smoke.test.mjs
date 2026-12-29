// Runtime smoke test for scripts/device-token-probe.mjs: check.mjs only
// inspects the source, so a probe with an output renderer but no entry point
// (or a broken flag) would otherwise ship unnoticed.

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

const PROBE = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "device-token-probe.mjs")

function run(args) {
  try {
    return { status: 0, output: execFileSync(process.execPath, [PROBE, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }
  } catch (error) {
    return { status: error.status, output: `${error.stdout ?? ""}${error.stderr ?? ""}` }
  }
}

test("--help prints usage and exits 0", () => {
  const got = run(["--help"])
  assert.equal(got.status, 0)
  assert.match(got.output, /--no-mint/)
  assert.match(got.output, /--json/)
})

test("--no-mint --json reports the probe schema without minting a token", () => {
  const got = run(["--no-mint", "--json"])
  assert.ok([0, 1].includes(got.status))
  const report = JSON.parse(got.output)
  assert.equal(report.script, "device-token-probe")
  assert.equal(report.options.mint, false)
  assert.equal(report.mint, null)
  assert.ok(report.sdk.pumpPath.endsWith("turing-pump.node"))
  assert.ok(Array.isArray(report.candidates))
  assert.ok("WORKBUDDY_DEVICE_TOKEN_PUMP" in report.env)
  assert.equal(typeof report.switch.retryInMs, "number")
  assert.ok(Array.isArray(report.switch.badRoutes))
  assert.equal(typeof report.switch.mintCount, "number")
  assert.equal(typeof report.switch.failureCounts, "object")
})

test("--no-mint text output shows the diagnostic counters", () => {
  const got = run(["--no-mint"])
  assert.ok([0, 1].includes(got.status))
  assert.match(got.output, /成功铸造 \d+ 次/)
})

test("an unknown option exits 2 with a message", () => {
  const got = run(["--bogus-flag"])
  assert.equal(got.status, 2)
  assert.match(got.output, /--bogus-flag/)
})
