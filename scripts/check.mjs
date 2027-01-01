import { readFileSync, existsSync, readdirSync, statSync } from "node:fs"
import { resolve, join } from "node:path"

const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd()
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const source = readFileSync(resolve(root, "index.mjs"), "utf8")
const readme = readFileSync(resolve(root, "README.md"), "utf8")

const problems = []
const ok = (name, condition) => {
  console.log(`${condition ? "OK  " : "FAIL"} ${name}`)
  if (!condition) problems.push(name)
}
const has = (path, needle) => existsSync(resolve(root, path)) && readFileSync(resolve(root, path), "utf8").includes(needle)

ok("package name", pkg.name === "@nircikt/magpie-workbuddy")
ok("version is a semver tag base", /^\d+\.\d+\.\d+$/.test(pkg.version))
ok("main is index.mjs", pkg.main === "./index.mjs" && pkg.exports === "./index.mjs")
ok("Node >=20", /^>=\s*20(?:\.\d+)?(?:\D|$)/.test(pkg.engines?.node ?? ""))
ok("provider ids preserved", JSON.stringify(Object.keys(pkg.magpie.providers)) === JSON.stringify(["workbuddy", "workbuddy-ai"]))
ok("provider entries ids", pkg.magpie.providers.workbuddy.id === "workbuddy" && pkg.magpie.providers["workbuddy-ai"].id === "workbuddy-ai")
ok("maxConcurrency is unlimited", pkg.magpie.maxConcurrency === 0)
ok("upstream exports both plugins", source.includes("export const WorkBuddyAuthPlugin") && source.includes("export const WorkBuddyAIAuthPlugin"))
const libFiles = readdirSync(resolve(root, "lib")).filter((f) => f.endsWith(".mjs")).sort()
const libSrc = new Map(libFiles.map((f) => [f, readFileSync(resolve(root, "lib", f), "utf8")]))
const relImports = (text) =>
  [...text.matchAll(/(?:^|\n)\s*(?:import|export)\b[^;\n]*?from\s*["']([^"']+)["']/g)].map((m) => m[1]).filter((s) => s.startsWith("."))
const libGraph = new Map(libFiles.map((f) => [f, relImports(libSrc.get(f)).map((s) => s.split("/").pop())]))
ok("index.mjs delegates to every runtime lib module", (() => {
  const seen = new Set()
  const walk = (m) => {
    if (seen.has(m)) return
    seen.add(m)
    for (const d of relImports(libSrc.get(m) ?? "")) {
      const f = d.split("/").pop()
      if (libGraph.has(f)) walk(f)
    }
  }
  for (const d of relImports(source)) {
    const f = d.split("/").pop()
    if (libGraph.has(f)) walk(f)
  }
  // perf-state.mjs is a test-only helper; every other lib module is reachable
  // from index.mjs directly or through another lib module.
  return libFiles.every((f) => f === "perf-state.mjs" || seen.has(f))
})())
ok("lib modules never import ../index.mjs", libFiles.every((f) => !relImports(libSrc.get(f)).some((d) => /index\.mjs$/.test(d))))
ok("lib import graph is acyclic", (() => {
  const visiting = new Set()
  const visited = new Set()
  const walk = (f, path) => {
    if (visiting.has(f)) throw new Error(path.concat(f).join(" -> "))
    if (visited.has(f)) return
    visiting.add(f)
    for (const d of libGraph.get(f)) if (libGraph.has(d)) walk(d, path.concat(f))
    visiting.delete(f)
    visited.add(f)
  }
  try {
    for (const f of libFiles) walk(f, [])
    return true
  } catch {
    return false
  }
})())
ok("entry line-count ratchet", source.split("\n").length <= 1000)
ok("no paid_fallback", !source.includes("paid_fallback") && ![...libSrc.values()].some((t) => /(?:key|option|name)\s*:\s*["']paid_fallback["']/.test(t)))
ok("no MCP tool text", !/\bmcp\b/i.test([pkg.magpie.name, JSON.stringify(pkg.magpie.providers)].join(" ")))
ok("no token literals", ![source, ...libSrc.values()].some((t) => /(sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})/.test(t)))
ok("encoding clean", !source.includes("\uFFFD"))
const allFiles = []
const walk = (dir) => {
  for (const name of readdirSync(dir)) {
    if (name === ".git" || name === "node_modules") continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p)
    else if (/\.(mjs|js|json|md|ps1|yml|yaml)$/i.test(name)) allFiles.push(p)
  }
}
walk(root)
ok("all source files encoding clean", allFiles.every((p) => !readFileSync(p, "utf8").includes("\uFFFD")))
const localPath = /[A-Za-z]:\\(?:Users|AppData)|D:\\DSH NEXT/
ok("no absolute local paths in any source file", allFiles.every((p) => !localPath.test(readFileSync(p, "utf8"))))
ok("files whitelist includes lib", (pkg.files ?? []).some((x) => x.startsWith("lib")))
ok("verify-release has no TDZ", (() => {
  const v = readFileSync(resolve(root, "scripts/verify-release.mjs"), "utf8")
  return v.indexOf("const git =") < v.indexOf("git([")
})())
ok("backup script uses USERPROFILE", !readFileSync(resolve(root, "scripts/backup-magpie-config.ps1"), "utf8").includes("C:\\Users\\c"))
ok("switch script derives version from package.json", (() => {
  const s = readFileSync(resolve(root, "scripts/switch-workbuddy.ps1"), "utf8")
  return s.includes(".version") && !/\$Sha\s*=\s*"v\d/.test(s)
})())
ok("CI triggers on version tags and runs the release gate", (() => {
  const y = readFileSync(resolve(root, ".github/workflows/test.yml"), "utf8")
  return y.includes("tags: ['v*']") && y.includes("startsWith(github.ref, 'refs/tags/v')") && y.includes("run: node --test") && !y.includes("tests/*.test.mjs")
})())
ok("release workflow exists", existsSync(resolve(root, ".github/workflows/release.yml")))
ok("CI does not bypass remote tag verification", [".github/workflows/test.yml", ".github/workflows/release.yml"].every((p) => !readFileSync(resolve(root, p), "utf8").includes("VERIFY_REMOTE")))
ok("CHANGELOG mentions current version", readFileSync(resolve(root, "CHANGELOG.md"), "utf8").includes(`## ${pkg.version}`))

ok("README install spec", readme.includes("magpie plugin add github:nircikt/magpie-workbuddy#"))
ok("README pins the current release tag", readme.includes(`github:nircikt/magpie-workbuddy#v${pkg.version}`))
ok("README documents verification commands", readme.includes("magpie provider test workbuddy") && readme.includes("magpie models"))
ok("behavior tests exist", existsSync(resolve(root, "tests/behavior.test.mjs")))
ok("behavior tests exercise error mapping", has("tests/behavior.test.mjs", "11140") && has("tests/behavior.test.mjs", "content_filter") && has("tests/behavior.test.mjs", "DSML"))
ok("behavior tests exercise 2MiB/550 edge", has("tests/redteam-injection.test.mjs", "2MiB") && has("tests/redteam-injection.test.mjs", "550"))
ok("behavior tests exercise auth replay/revocation", has("tests/redteam-injection.test.mjs", "resends exactly once") && has("tests/redteam-injection.test.mjs", "revoked refresh"))
ok("redteam injection contract is explicit", has("tests/redteam-injection.test.mjs", "plugin must expose the injected fetch"))
ok("device-token probe has an entry point", has("scripts/device-token-probe.mjs", "run().catch"))
ok("magpie icon is a valid SVG data URI", (() => {
  const icon = pkg.magpie?.icon ?? ""
  if (!icon.startsWith("data:image/svg+xml;base64,")) return false
  try {
    return Buffer.from(icon.slice("data:image/svg+xml;base64,".length), "base64").toString("utf8").trimStart().startsWith("<svg")
  } catch {
    return false
  }
})())

if (problems.length) {
  console.error(`\n${problems.length} check(s) failed`)
  process.exit(1)
}
console.log("\nAll checks passed")
