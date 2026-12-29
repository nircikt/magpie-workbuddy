import { readFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"
import { execFileSync } from "node:child_process"

const git = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd()
const tag = process.argv[3] || `v${JSON.parse(readFileSync(resolve(root, "package.json"), "utf8")).version}`
const expectedCommit = process.argv[4] || git(["rev-parse", "HEAD"])
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const readme = readFileSync(resolve(root, "README.md"), "utf8")
const fail = []
const check = (name, fn) => {
  try {
    const result = fn()
    if (result) console.log(`OK   ${name}`)
    else { console.log(`FAIL ${name}`); fail.push(name) }
  } catch (error) {
    console.log(`FAIL ${name}: ${error.message}`)
    fail.push(name)
  }
}

check("working tree clean", () => process.env.ALLOW_DIRTY === "1" || git(["status", "--porcelain"]) === "")
check("tag provided", () => tag.startsWith("v"))
check("package version matches tag", () => tag.replace(/^v/, "") === pkg.version)
check("Node >=20", () => /^>=\s*20/.test(pkg.engines?.node ?? ""))
check("HEAD equals pinned commit", () => git(["rev-parse", "HEAD"]) === expectedCommit)
check("tag equals pinned commit", () => git(["rev-parse", `refs/tags/${tag}^{commit}`]) === expectedCommit)
// Published against the remote: an annotated tag whose target is the commit
// in the argument. Skipped only when a deliberate flag says so, for a host
// that can reach the checkout but not GitHub.
check("remote tag equals pinned commit", () => {
  if (process.env.VERIFY_REMOTE === "0") return true
  const lines = git(["ls-remote", "origin", `refs/tags/${tag}^{}`, `refs/tags/${tag}`]).split("\n").filter(Boolean)
  const peeled = lines.find((line) => line.endsWith(`refs/tags/${tag}^{}`))
  const sha = (peeled || lines.find((line) => line.endsWith(`refs/tags/${tag}`)))?.split("\t")[0]
  return sha === expectedCommit
})
check("README pins expected tag", () => readme.includes(`github:nircikt/magpie-workbuddy#${tag}`))
check("README documents verification", () => readme.includes("magpie provider test workbuddy") && readme.includes("magpie models"))
check("behavior tests present", () => ["behavior.test.mjs", "redteam-injection.test.mjs"].every((name) => readFileSync(resolve(root, "tests", name), "utf8").length > 0))
check("behavior tests pass", () => {
  const tests = readdirSync(resolve(root, "tests")).filter((name) => name.endsWith(".test.mjs")).sort().map((name) => resolve(root, "tests", name))
  const out = execFileSync(process.execPath, ["--test", "--test-reporter=tap", ...tests], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).replace(/\r/g, "")
  return /^#\s+tests\s+\d+/m.test(out) && /^#\s+fail\s+0$/m.test(out)
})
check("CHANGELOG mentions expected version", () => readFileSync(resolve(root, "CHANGELOG.md"), "utf8").includes(`## ${tag.replace(/^v/, "")}`))
check("check.mjs runs clean", () => execFileSync(process.execPath, [resolve(root, "scripts", "check.mjs"), root], { encoding: "utf8", stdio: "pipe" }).includes("All checks passed"))

if (fail.length) {
  console.error(`\n${fail.length} release gate(s) failed`)
  process.exit(1)
}
console.log("\nRelease gate passed (behavior tests, changelog and version pin are reproducible)")
