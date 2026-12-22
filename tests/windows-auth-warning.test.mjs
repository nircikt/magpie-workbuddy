import { test } from "node:test"
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { _internal as I } from "../index.mjs"

test("authWarnMode uses POSIX mode bits only where they are meaningful", () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-auth-mode-"))
  const file = join(dir, "renew-deadbeef.json")
  const errors = []
  const original = console.error
  try {
    writeFileSync(file, "{}")
    if (process.platform === "win32") {
      // Node/Bun synthesize 0666 from attributes even for an owner-only NTFS file.
      assert.equal(statSync(file).mode & 0o077, 0o066)
    } else {
      chmodSync(file, 0o666)
    }
    console.error = (...args) => errors.push(args.join(" "))
    I.authWarnMode(dir)
    if (process.platform === "win32") assert.deepEqual(errors, [])
    else assert.equal(errors.length, 1)
  } finally {
    console.error = original
    rmSync(dir, { recursive: true, force: true })
  }
})
