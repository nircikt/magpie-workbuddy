import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, beforeEach, describe, it } from "node:test"

import {
  CACHE_TTL_MS,
  LOCAL_BASELINE,
  LOCAL_CHERRY_PICKS,
  UPSTREAM_REPO,
  buildDiff,
  buildMarkdownReport,
  compareVersions,
  conflictReport,
  defaultCachePath,
  normalizeVersions,
  parseVersion,
  readCache,
  resolveBaseline,
  status as cachedStatus,
  writeCache,
} from "../lib/upstream-baseline.mjs"

const boxes = []
const box = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-upstream-"))
  boxes.push(dir)
  return dir
}
after(() => {
  for (const dir of boxes) rmSync(dir, { recursive: true, force: true })
})

const releases = (versions) => ({
  ok: true,
  status: 200,
  json: async () => versions.map((v) => ({ tag_name: `v${v}` })),
})

describe("upstream baseline parsing", () => {
  it("parses semver tags and rejects everything else", () => {
    assert.equal(parseVersion("v0.2.70"), "0.2.70")
    assert.equal(parseVersion("0.2.103"), "0.2.103")
    assert.equal(parseVersion("release-0.2.7"), "")
    assert.equal(parseVersion("v0.2"), "")
    assert.equal(parseVersion(undefined), "")
  })

  it("sorts newest first and dedupes with and without the v prefix", () => {
    assert.deepEqual(normalizeVersions(["v0.2.70", "0.2.71", "0.2.70", "junk", "v0.2.9"]), ["0.2.71", "0.2.70", "0.2.9"])
  })

  it("compares numerically, not lexically", () => {
    assert.equal(compareVersions("0.2.9", "0.2.70"), -1)
    assert.equal(compareVersions("0.2.70", "0.2.70"), 0)
    assert.equal(compareVersions("0.2.103", "0.2.70"), 1)
    assert.equal(compareVersions("bad", "0.2.70"), 0)
  })
})

describe("upstream baseline cache", () => {
  it("round-trips a cache file and rejects junk", () => {
    const dir = box()
    const path = join(dir, "upstream-baseline.json")
    assert.equal(writeCache(path, { versions: ["v0.2.72", "0.2.70"], fetchedAt: 1000, repo: UPSTREAM_REPO }), true)
    const cached = readCache(path)
    assert.deepEqual(cached.versions, ["0.2.72", "0.2.70"])
    assert.equal(cached.fetchedAt, 1000)
    writeFileSync(path, "{not json")
    assert.equal(readCache(path), null)
    assert.equal(readCache(join(dir, "missing.json")), null)
  })

  it("keeps the default cache inside the magpie config tree", () => {
    const path = defaultCachePath({ env: {}, home: join(box(), "home") })
    assert.ok(path.endsWith(join("workbuddy-auth", "upstream-baseline.json")))
    assert.ok(path.includes(join(".config", "magpie", "workbuddy-auth")))
    const xdg = join(box(), "xdg")
    assert.equal(defaultCachePath({ env: { XDG_CACHE_HOME: xdg }, home: "ignored" }).startsWith(xdg), true)
  })
})

describe("upstream baseline resolution", () => {
  beforeEach(() => {
    delete process.env.WORKBUDDY_UPSTREAM_OFFLINE
    delete process.env.WORKBUDDY_UPSTREAM_TAGS
    delete process.env.WORKBUDDY_UPSTREAM_CACHE
    delete process.env.WORKBUDDY_UPSTREAM_REPO
  })

  it("fails closed to the known local baseline when offline and uncached", async () => {
    const dir = box()
    const status = await resolveBaseline({ offline: true, cachePath: join(dir, "none.json"), env: {} })
    assert.equal(status.localBaseline, LOCAL_BASELINE)
    assert.equal(status.upstreamLatest, null)
    assert.equal(status.delta, "unknown")
    assert.deepEqual(status.newerTags, [])
    assert.equal(status.source, "fallback")
    assert.equal(status.safe, true)
    assert.ok(status.localCherryPicks.includes(LOCAL_CHERRY_PICKS[0]))
  })

  it("uses a fresh cache without touching the network", async () => {
    const dir = box()
    const path = join(dir, "cache.json")
    writeCache(path, { versions: ["0.2.75", "0.2.71", "0.2.70"], fetchedAt: 5000, repo: UPSTREAM_REPO })
    let called = 0
    const status = await resolveBaseline({
      cachePath: path,
      env: {},
      now: 5000 + 1000,
      fetchImpl: async () => {
        called++
        return releases(["0.2.99"])
      },
    })
    assert.equal(called, 0)
    assert.equal(status.source, "cache")
    assert.equal(status.upstreamLatest, "0.2.75")
    assert.equal(status.delta, "behind")
    assert.deepEqual(status.newerTags, ["0.2.75", "0.2.71"])
  })

  it("refreshes an expired cache from the host-injected fetch and writes it", async () => {
    const dir = box()
    const path = join(dir, "cache.json")
    const now = 20_000_000
    writeCache(path, { versions: ["0.2.71"], fetchedAt: now - CACHE_TTL_MS - 1, repo: UPSTREAM_REPO })
    const status = await resolveBaseline({
      cachePath: path,
      env: {},
      now,
      fetchImpl: async (url) => {
        assert.match(url, /releases\?per_page=100$/)
        return releases(["0.2.103", "0.2.101", "0.2.70"])
      },
    })
    assert.equal(status.source, "network")
    assert.equal(status.upstreamLatest, "0.2.103")
    assert.equal(status.delta, "behind")
    assert.equal(readCache(path).versions[0], "0.2.103")
  })

  it("reports ahead and same deltas", async () => {
    const now = Date.now()
    const ahead = await resolveBaseline({ cachePath: join(box(), "a.json"), env: {}, now, fetchImpl: async () => releases(["0.2.60"]) })
    assert.equal(ahead.delta, "ahead")
    const same = await resolveBaseline({ cachePath: join(box(), "b.json"), env: {}, now, fetchImpl: async () => releases(["0.2.70"]) })
    assert.equal(same.delta, "same")
    assert.deepEqual(same.newerTags, [])
  })

  it("falls back to a stale cache when upstream is unreachable", async () => {
    const dir = box()
    const path = join(dir, "cache.json")
    writeCache(path, { versions: ["0.2.72"], fetchedAt: 1000, repo: UPSTREAM_REPO })
    const status = await resolveBaseline({
      cachePath: path,
      env: {},
      now: 1000 + CACHE_TTL_MS + 1,
      fetchImpl: async () => {
        throw new Error("offline")
      },
      useGh: false,
    })
    assert.equal(status.source, "cache")
    assert.equal(status.stale, true)
    assert.equal(status.upstreamLatest, "0.2.72")
    assert.match(status.reason, /offline|unavailable/)
  })

  it("fails closed when upstream answers non-2xx and nothing is cached", async () => {
    const status = await resolveBaseline({
      cachePath: join(box(), "none.json"),
      env: {},
      fetchImpl: async () => ({ ok: false, status: 404 }),
      useGh: false,
    })
    assert.equal(status.source, "fallback")
    assert.equal(status.delta, "unknown")
    assert.match(status.reason, /404/)
  })

  it("accepts an explicit tag list for mirror/offline testing", async () => {
    const status = await resolveBaseline({
      cachePath: join(box(), "none.json"),
      env: { WORKBUDDY_UPSTREAM_TAGS: "v0.2.80, 0.2.79" },
      now: 1000,
    })
    assert.equal(status.source, "env")
    assert.equal(status.upstreamLatest, "0.2.80")
    assert.equal(status.delta, "behind")
  })

  it("exposes a synchronous cache-only snapshot", () => {
    const dir = box()
    const path = join(dir, "cache.json")
    writeCache(path, { versions: ["0.2.73"], fetchedAt: 1000, repo: UPSTREAM_REPO })
    const snapshot = cachedStatus({ cachePath: path, env: {}, now: 2000 })
    assert.equal(snapshot.source, "cache")
    assert.equal(snapshot.upstreamLatest, "0.2.73")
    const stale = cachedStatus({ cachePath: path, env: {}, now: 1000 + CACHE_TTL_MS + 1 })
    assert.equal(stale.source, "fallback")
    assert.equal(stale.stale, true)
  })
})

describe("upstream reports are advisory only", () => {
  it("names local cherry-picks and likely conflict files without applying anything", async () => {
    const status = await resolveBaseline({
      cachePath: join(box(), "none.json"),
      env: {},
      fetchImpl: async () => releases(["0.2.80"]),
    })
    const report = conflictReport(status)
    assert.equal(report.delta, "behind")
    assert.deepEqual(report.newerTags, ["0.2.80"])
    assert.ok(report.conflicts.some((c) => c.file === "index.mjs"))
    assert.match(report.safety, /read-only/)
    const markdown = buildMarkdownReport(status)
    assert.match(markdown, /0\.2\.70/)
    assert.match(markdown, /0\.2\.80/)
    assert.match(markdown, /plugin-auth\.json/)
    assert.match(markdown, /fail(?:s)? closed|fail-closed/)
  })

  it("buildDiff is fail-closed when upstream latest is unknown", async () => {
    const status = await resolveBaseline({ offline: true, cachePath: join(box(), "none.json"), env: {} })
    const diff = await buildDiff({ status, fetchImpl: async () => releases([]) })
    assert.deepEqual(diff.files, [])
    assert.match(diff.reason, /unknown/)
  })

  it("buildDiff reports overlap and survives a compare failure", async () => {
    const status = await resolveBaseline({
      cachePath: join(box(), "none.json"),
      env: {},
      fetchImpl: async () => releases(["0.2.80"]),
    })
    const diff = await buildDiff({
      status,
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ files: [{ filename: "index.mjs", status: "modified", changes: 10 }, { filename: "README.md", status: "modified", changes: 2 }] }) }),
    })
    assert.deepEqual(diff.overlap, ["index.mjs"])
    const failed = await buildDiff({ status, fetchImpl: async () => ({ ok: false, status: 404 }) })
    assert.deepEqual(failed.files, [])
    assert.match(failed.reason, /404/)
  })

  it("does not write outside the cache path", async () => {
    const dir = box()
    const path = join(dir, "cache.json")
    await resolveBaseline({ cachePath: path, env: {}, fetchImpl: async () => releases(["0.2.80"]) })
    mkdirSync(join(dir, "installed"), { recursive: true })
    assert.equal(readCache(path).versions[0], "0.2.80")
  })
})
