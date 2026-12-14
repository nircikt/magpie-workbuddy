import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { execFileSync } from "node:child_process"

const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd()
const tag = process.argv[3] || ""
const specNeedle = process.argv[4] || ""
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const git = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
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

check("working tree clean", () => git(["status", "--porcelain"]) === "")
check("tag provided", () => !!tag)
check("package version matches tag", () => tag.replace(/^v/, "") === pkg.version)
check("HEAD equals tag commit", () => git(["rev-parse", "HEAD"]) === git(["rev-parse", `${tag}^{commit}`]))
if (specNeedle) check("install spec recorded in README", () => readFileSync(resolve(root, "README.md"), "utf8").includes(specNeedle))

if (fail.length) {
  console.error(`\n${fail.length} release gate(s) failed`)
  process.exit(1)
}
console.log("\nRelease gate passed (remaining online/plugin gates require post-publish verification)")
