import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const root = process.argv[2] ? resolve(process.argv[2]) : process.cwd()
const pkg = JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))
const source = readFileSync(resolve(root, "index.mjs"), "utf8")
const readme = readFileSync(resolve(root, "README.md"), "utf8")

const problems = []
const ok = (name, condition) => console.log(`${condition ? "OK  " : "FAIL"} ${name}`) || (condition || problems.push(name))

ok("package name", pkg.name === "@nircikt/magpie-workbuddy")
ok("main is index.mjs", pkg.main === "./index.mjs" && pkg.exports === "./index.mjs")
ok("provider ids preserved", JSON.stringify(Object.keys(pkg.magpie.providers)) === JSON.stringify(["workbuddy", "workbuddy-ai"]))
ok("provider entries ids", pkg.magpie.providers.workbuddy.id === "workbuddy" && pkg.magpie.providers["workbuddy-ai"].id === "workbuddy-ai")
ok("maxConcurrency is 1", pkg.magpie.maxConcurrency === 1)
ok("upstream exports both plugins", source.includes("export const WorkBuddyAuthPlugin") && source.includes("export const WorkBuddyAIAuthPlugin"))
ok("no MCP tool text", !/claude\.use/i.test(source) && !/mcp\s+tool\s+declaration|mcp\s+capability|registermcp/i.test(source) && !/\bmcp\b/i.test([pkg.magpie.name, JSON.stringify(pkg.magpie.providers)].join(" ")))
ok("no absolute local paths", !/[A-Za-z]:\\\\|C:\\\\Users|D:\\\\DSH/.test(source))
ok("no token literals", !/(sk-[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{20,})/.test(source))
ok("readme documents switch", readme.includes("magpie plugin add github:nircikt/magpie-workbuddy"))
ok("readme documents hide_dsh", readme.includes("hide_dsh") && readme.includes("default on"))
ok("error codes document prompt hygiene", readFileSync(resolve(root, "ERROR-CODES.md"), "utf8").includes("hide_dsh"))
ok("encoding clean", !source.includes("\uFFFD"))

if (problems.length) {
  console.error(`\n${problems.length} check(s) failed`)
  process.exit(1)
}
console.log("\nAll checks passed")
