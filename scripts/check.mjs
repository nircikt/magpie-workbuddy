import { readFileSync, existsSync } from "node:fs"
import { resolve } from "node:path"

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
ok("maxConcurrency is 1", pkg.magpie.maxConcurrency === 1)
ok("upstream exports both plugins", source.includes("export const WorkBuddyAuthPlugin") && source.includes("export const WorkBuddyAIAuthPlugin"))
ok("no MCP tool text", !/\bmcp\b/i.test([pkg.magpie.name, JSON.stringify(pkg.magpie.providers)].join(" ")))
ok("no absolute local paths", !/[A-Za-z]:\\\\|C:\\\\Users|D:\\\\DSH/.test(source))
ok("no token literals", !/(sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})/.test(source))
ok("encoding clean", !source.includes("\uFFFD"))

ok("README install spec", readme.includes("magpie plugin add github:nircikt/magpie-workbuddy#"))
ok("README pins the current release tag", readme.includes(`github:nircikt/magpie-workbuddy#v${pkg.version}`))
ok("README documents verification commands", readme.includes("magpie provider test workbuddy") && readme.includes("magpie models"))
ok("behavior tests exist", existsSync(resolve(root, "tests/behavior.test.mjs")))
ok("behavior tests exercise error mapping", has("tests/behavior.test.mjs", "11140") && has("tests/behavior.test.mjs", "content_filter") && has("tests/behavior.test.mjs", "DSML"))
ok("behavior tests exercise 2MiB/550 edge", has("tests/redteam-injection.test.mjs", "2MiB") && has("tests/redteam-injection.test.mjs", "550"))
ok("behavior tests exercise auth replay/revocation", has("tests/redteam-injection.test.mjs", "resends exactly once") && has("tests/redteam-injection.test.mjs", "revoked refresh"))
ok("redteam injection contract is explicit", has("tests/redteam-injection.test.mjs", "plugin must expose the injected fetch"))

if (problems.length) {
  console.error(`\n${problems.length} check(s) failed`)
  process.exit(1)
}
console.log("\nAll checks passed")


