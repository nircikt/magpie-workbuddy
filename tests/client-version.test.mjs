import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, it } from "node:test"

import {
  BASELINE_CHANNEL,
  BASELINE_CLI_VERSION,
  BASELINE_VERSION,
  cnChatBaggage,
  compareVersions,
  deviceTokenChannel,
  deviceTokenVersion,
  discoverClientVersion,
  gateCnIdentityHeaders,
  normalizeVersion,
  readAsarJson,
  registryRows,
  reset,
} from "../lib/client-version.mjs"
import { _internal } from "../index.mjs"

const dirs = []
const box = () => {
  const dir = mkdtempSync(join(tmpdir(), "wb-client-"))
  dirs.push(dir)
  return dir
}
after(() => {
  gateCnIdentityHeaders("workbuddy", () => false)
  delete process.env.WORKBUDDY_APP_PATH
  delete process.env.WORKBUDDY_DEVICE_TOKEN_VERSION
  delete process.env.WORKBUDDY_DEVICE_TOKEN_CHANNEL
  reset()
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

// A minimal in-memory filesystem for discovery tests.
const fakeIo = ({ files = {}, dirs: knownDirs = [], spawnSync } = {}) => ({
  existsSync: (path) => Object.hasOwn(files, path) || knownDirs.includes(path),
  readFileSync: (path, encoding) => {
    if (!Object.hasOwn(files, path)) throw new Error(`missing ${path}`)
    const value = files[path]
    if (encoding) return typeof value === "string" ? value : value.toString(encoding)
    return Buffer.isBuffer(value) ? value : Buffer.from(String(value))
  },
  readdirSync: (path) => {
    if (knownDirs.includes(path)) return Object.keys(files).filter((p) => p.startsWith(path + "/")).map((p) => p.slice(path.length + 1).split("/")[0])
    throw new Error(`missing dir ${path}`)
  },
  spawnSync: spawnSync ?? (() => ({ status: 1, stdout: "" })),
  homedir: () => "/home/tester",
})

// buildAsar writes an Electron app.asar with one JSON member per entry.
function buildAsar(entries) {
  const root = { files: {} }
  const chunks = []
  let offset = 0
  for (const entry of entries) {
    const parts = entry.path.split("/")
    let node = root
    for (const part of parts.slice(0, -1)) {
      node.files[part] ??= { files: {} }
      node = node.files[part]
    }
    const bytes = Buffer.from(JSON.stringify(entry.json))
    node.files[parts.at(-1)] = { size: bytes.length, offset }
    chunks.push(bytes)
    offset += bytes.length
  }
  const json = JSON.stringify(root)
  const padded = json + " ".repeat((4 - (json.length % 4)) % 4)
  const headerSize = 4 + padded.length
  const bytes = Buffer.alloc(8 + headerSize + offset)
  bytes.writeUInt32LE(4, 0)
  bytes.writeUInt32LE(headerSize, 4)
  bytes.writeUInt32LE(padded.length, 8)
  bytes.write(padded, 12)
  let at = 8 + headerSize
  for (const chunk of chunks) {
    chunk.copy(bytes, at)
    at += chunk.length
  }
  return bytes
}

describe("client version parsing", () => {
  it("extracts the first three-part version", () => {
    assert.equal(normalizeVersion("5.13.2.45538627"), "5.13.2")
    assert.equal(normalizeVersion("WorkBuddy 5.13.4"), "5.13.4")
    assert.equal(normalizeVersion(""), "")
    assert.equal(normalizeVersion(undefined), "")
  })

  it("compares versions numerically", () => {
    assert.equal(compareVersions("5.13.2", "5.13.2"), 0)
    assert.equal(compareVersions("5.13.10", "5.13.9"), 1)
    assert.equal(compareVersions("5.12.3", "5.13.2"), -1)
  })

  it("keeps the known baseline constants stable", () => {
    assert.equal(BASELINE_VERSION, "5.13.2")
    assert.equal(BASELINE_CLI_VERSION, "2.185.0")
    assert.equal(BASELINE_CHANNEL, "109144")
  })
})

describe("asar metadata", () => {
  it("reads a JSON member out of an asar header", () => {
    const bytes = buildAsar([{ path: "resources/app/package.json", json: { version: "5.13.3", applicationName: "WorkBuddy" } }])
    const io = fakeIo({ files: { "/app.asar": bytes } })
    assert.deepEqual(readAsarJson(io, "/app.asar", ["resources/app/package.json"]), { version: "5.13.3", applicationName: "WorkBuddy" })
  })

  it("uses bounded seeks instead of loading a large archive whole", () => {
    const bytes = buildAsar([{ path: "resources/app/package.json", json: { version: "5.13.6", applicationName: "WorkBuddy" } }])
    let reads = 0
    const seekIo = {
      existsSync: () => true,
      openSync: () => 7,
      readSync: (fd, target, offset, length, position) => {
        reads++
        bytes.copy(target, offset, position, position + length)
        return length
      },
      closeSync: () => {},
      readFileSync: () => {
        throw new Error("must not read the whole archive")
      },
    }
    assert.deepEqual(readAsarJson(seekIo, "/app.asar", ["resources/app/package.json"]), { version: "5.13.6", applicationName: "WorkBuddy" })
    assert.ok(reads >= 2 && reads <= 3)
  })

  it("returns null on a missing or malformed archive", () => {
    assert.equal(readAsarJson(fakeIo(), "/missing.asar", ["package.json"]), null)
    assert.equal(readAsarJson(fakeIo({ files: { "/bad.asar": Buffer.from("not an asar") } }), "/bad.asar", ["package.json"]), null)
  })
})

describe("registry discovery", () => {
  it("parses CN and AI rows and prefers the CN one", () => {
    const base = box()
    const stdout = [
      `HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddy`,
      `    DisplayName    REG_SZ    WorkBuddy`,
      `    DisplayVersion    REG_SZ    5.13.3.45538627`,
      `    InstallLocation    REG_SZ    ${join(base, "Programs", "WorkBuddy")}`,
      ``,
      `HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WorkBuddyAI`,
      `    DisplayName    REG_SZ    WorkBuddy AI`,
      `    DisplayVersion    REG_SZ    5.13.9.1`,
      `    InstallLocation    REG_SZ    ${join(base, "Programs", "WorkBuddyAI")}`,
    ].join("\r\n")
    const io = fakeIo({
      spawnSync: (cmd, args) => ({ status: 0, stdout: args?.[1]?.startsWith("HKCU") ? "" : stdout }),
    })
    const rows = registryRows(io)
    assert.equal(rows.length, 2)
    assert.equal(rows[0].displayName, "WorkBuddy")
    assert.equal(rows[0].displayVersion, "5.13.3.45538627")
    const found = discoverClientVersion({ platform: "win32", env: {}, io, registry: true })
    assert.equal(found.version, "5.13.3")
    assert.equal(found.source, "registry")
    assert.equal(found.channel, BASELINE_CHANNEL)
    assert.equal(found.cliVersion, BASELINE_CLI_VERSION)
  })
})

describe("desktop app discovery", () => {
  it("returns null when nothing is installed", () => {
    assert.equal(discoverClientVersion({ platform: "win32", env: {}, io: fakeIo(), registry: false }), null)
  })

  it("ignores unreadable or bad metadata", () => {
    const base = box()
    const root = join(base, "Programs", "WorkBuddy")
    const io = fakeIo({ files: { [join(root, "resources", "app", "product.json")]: "{not json" } })
    assert.equal(discoverClientVersion({ platform: "win32", env: { LOCALAPPDATA: base }, io, registry: false }), null)
  })

  it("prefers the CN domestic build over an international install", () => {
    const base = box()
    const cn = join(base, "Programs", "WorkBuddy")
    const foreign = join(base, "Programs", "workbuddy")
    const io = fakeIo({
      files: {
        [join(cn, "resources", "app", "product.json")]: JSON.stringify({ version: "5.13.3", variant: "domestic", cliVersion: "2.186.0" }),
        [join(cn, "turing-sdk-variant.json")]: JSON.stringify({ variant: "domestic" }),
        [join(foreign, "resources", "app", "product.json")]: JSON.stringify({ version: "5.13.9", variant: "international", cliVersion: "2.190.0" }),
      },
    })
    const found = discoverClientVersion({ platform: "win32", env: { LOCALAPPDATA: base }, io, registry: false })
    assert.equal(found.version, "5.13.3")
    assert.equal(found.cliVersion, "2.186.0")
    assert.equal(found.source, "product.json")
  })

  it("reads version and CLI from app.asar when no loose metadata exists", () => {
    const base = box()
    const root = join(base, "Programs", "WorkBuddy")
    const asar = buildAsar([
      { path: "resources/app/package.json", json: { version: "5.13.5", applicationName: "WorkBuddy", dependencies: { "@genie/agent-cli": "^2.187.1" } } },
    ])
    const io = fakeIo({ files: { [join(root, "resources", "app.asar")]: asar } })
    const found = discoverClientVersion({ platform: "win32", env: { LOCALAPPDATA: base }, io, registry: false })
    assert.equal(found.version, "5.13.5")
    assert.equal(found.cliVersion, "2.187.1")
    assert.equal(found.source, "app.asar")
  })

  it("honours an explicit app root and ignores older builds", () => {
    const root = box()
    const io = fakeIo({
      files: { [join(root, "resources", "app", "package.json")]: JSON.stringify({ version: "5.12.3", applicationName: "WorkBuddy" }) },
    })
    const found = discoverClientVersion({ platform: "win32", env: { WORKBUDDY_APP_PATH: root }, io, registry: false })
    assert.equal(found.version, "5.12.3")
    assert.equal(found.cliVersion, BASELINE_CLI_VERSION)
  })

  it("derives device-token version and channel, failing closed to the baseline", () => {
    const io = fakeIo()
    assert.equal(deviceTokenVersion({ env: {}, io, platform: "win32", registry: false }), BASELINE_VERSION)
    assert.equal(deviceTokenChannel({ env: {}, io, platform: "win32", registry: false }), BASELINE_CHANNEL)
    assert.equal(deviceTokenVersion({ env: { WORKBUDDY_DEVICE_TOKEN_VERSION: "9.9.9" } }), "9.9.9")
    assert.equal(deviceTokenChannel({ env: { WORKBUDDY_DEVICE_TOKEN_CHANNEL: "123456" } }), "123456")
  })

  it("derives device-token versions from a discovered 5.13.4 install", () => {
    const base = box()
    const root = join(base, "Programs", "WorkBuddy")
    const io = fakeIo({
      files: { [join(root, "resources", "app", "product.json")]: JSON.stringify({ version: "5.13.4", variant: "domestic", channel: 109144, cliVersion: "2.186.0" }) },
    })
    assert.equal(deviceTokenVersion({ env: { LOCALAPPDATA: base }, io, platform: "win32", registry: false }), "5.13.4")
    assert.equal(deviceTokenChannel({ env: { LOCALAPPDATA: base }, io, platform: "win32", registry: false }), "109144")
  })
})

describe("UA and client-version derivation through index.mjs", () => {
  it("fails closed to the known baseline when discovery finds nothing", () => {
    const cn = _internal.versionedSite(_internal.SITES.workbuddy, null)
    assert.equal(cn.app, BASELINE_VERSION)
    assert.equal(cn.cli, BASELINE_CLI_VERSION)
    const ai = _internal.versionedSite(_internal.SITES["workbuddy-ai"], null)
    assert.equal(ai.app, _internal.SITES["workbuddy-ai"].app)
    assert.equal(ai.cli, _internal.SITES["workbuddy-ai"].cli)
  })

  it("derives UA versions from a discovered install, ignoring older builds", () => {
    const cn = _internal.versionedSite(_internal.SITES.workbuddy, { version: "5.13.9", cliVersion: "2.190.0" })
    assert.equal(cn.app, "5.13.9")
    assert.equal(cn.cli, "2.190.0")
    const older = _internal.versionedSite(_internal.SITES.workbuddy, { version: "5.12.3", cliVersion: "2.181.0" })
    assert.equal(older.app, BASELINE_VERSION)
    assert.equal(older.cli, BASELINE_CLI_VERSION)
  })

  it("derives the CN site from this machine's install and leaves the AI site alone", () => {
    reset()
    const found = discoverClientVersion()
    reset()
    const expected = found && compareVersions(found.version, BASELINE_VERSION) >= 0 ? found.version : BASELINE_VERSION
    assert.equal(_internal.versionedSite(_internal.SITES.workbuddy).app, expected)
    assert.equal(_internal.versionedSite(_internal.SITES["workbuddy-ai"]).app, _internal.SITES["workbuddy-ai"].app)
  })

  it("uses a discovered 5.13.4 install for the CN site only", () => {
    const base = box()
    const root = join(base, "Programs", "WorkBuddy")
    mkdirSync(join(root, "resources", "app"), { recursive: true })
    writeFileSync(
      join(root, "resources", "app", "product.json"),
      JSON.stringify({ version: "5.13.4.46031840", variant: "domestic", cliVersion: "2.186.0", applicationName: "WorkBuddy" }),
      "utf8",
    )
    const previous = process.env.LOCALAPPDATA
    const previousApp = process.env.WORKBUDDY_APP_PATH
    process.env.LOCALAPPDATA = base
    process.env.WORKBUDDY_APP_PATH = root
    reset()
    try {
      const cn = _internal.versionedSite(_internal.SITES.workbuddy)
      assert.equal(cn.app, "5.13.4")
      assert.equal(cn.cli, "2.186.0")
      assert.equal(_internal.versionedSite(_internal.SITES["workbuddy-ai"]).app, _internal.SITES["workbuddy-ai"].app)
    } finally {
      if (previous === undefined) delete process.env.LOCALAPPDATA
      else process.env.LOCALAPPDATA = previous
      if (previousApp === undefined) delete process.env.WORKBUDDY_APP_PATH
      else process.env.WORKBUDDY_APP_PATH = previousApp
      reset()
    }
  })
})

describe("opt-in CN identity headers", () => {
  it("are off by default and never touch workbuddy-ai", () => {
    gateCnIdentityHeaders("workbuddy", () => false)
    const headers = new Headers()
    assert.equal(_internal.applyCnIdentityHeaders(_internal.SITES.workbuddy, { uid: "u1", access: "tok" }, headers), false)
    assert.equal(headers.get("X-Client-Version"), null)
    gateCnIdentityHeaders("workbuddy", () => true)
    assert.equal(_internal.applyCnIdentityHeaders(_internal.SITES["workbuddy-ai"], { uid: "u1", access: "tok" }, headers), false)
    assert.equal(headers.get("X-Client-Version"), null)
  })

  it("sends bearer and api_key shapes as the 5.13 desktop does when enabled", () => {
    gateCnIdentityHeaders("workbuddy", () => true)
    const bearer = new Headers()
    assert.equal(_internal.applyCnIdentityHeaders(_internal.SITES.workbuddy, { uid: "u1", enterpriseId: "e1", access: "tok" }, bearer), true)
    assert.equal(bearer.get("X-Auth-Method"), "bearer")
    assert.equal(bearer.get("X-Agent-Core"), "agent-cli")
    assert.equal(bearer.get("X-Client-Product"), "WorkBuddy")
    const info = JSON.parse(Buffer.from(bearer.get("X-Userinfo"), "base64").toString("utf8"))
    assert.deepEqual(info, { uin: "u1", owner_uin: "e1", token_source: "bearer" })
    const keyed = new Headers()
    assert.equal(_internal.applyCnIdentityHeaders(_internal.SITES.workbuddy, { source: "key", access: "ck_123", uid: "anonymous_123" }, keyed), true)
    assert.equal(keyed.get("X-Auth-Method"), "api_key")
    assert.equal(keyed.get("X-Userinfo"), null)
  })

  it("adds root request id and 8-segment baggage on a chat, not on custom models", () => {
    gateCnIdentityHeaders("workbuddy", () => true)
    const turn = "a".repeat(32)
    const headers = new Headers({ "X-Conversation-Request-ID": turn, "X-Conversation-ID": "conv-1" })
    assert.equal(_internal.applyCnChatExtras(_internal.SITES.workbuddy, { uid: "u1" }, headers, "deepseek-v4.1-flash"), true)
    assert.equal(headers.get("X-Root-Request-ID"), turn)
    assert.equal(headers.get("X-Feature-Module"), "local-task")
    const bag = headers.get("baggage")
    assert.equal(bag.split(",").length, 8)
    assert.match(bag, /workbuddy\.prompt_request_id=/)
    assert.match(bag, /codebuddy\.session_id=conv-1/)
    const custom = new Headers({ "X-Agent-Intent": "craft" })
    _internal.applyCnChatExtras(_internal.SITES.workbuddy, { uid: "u1" }, custom, "custom:my-model")
    assert.equal(custom.get("X-Feature-Module"), null)
    assert.equal(custom.get("X-Agent-Intent"), null)
  })

  it("builds the documented baggage segment shape", () => {
    const bag = cnChatBaggage("conv 1", "b".repeat(32), 1700000000000)
    const parts = bag.split(",")
    assert.equal(parts.length, 8)
    assert.equal(parts[0], "buddyId=")
    assert.equal(parts[1], "buddyName=")
    assert.equal(parts[2], "workbuddy.prompt_request_id=" + "b".repeat(32))
    assert.equal(parts[3], "workbuddy.client_send_time=1700000000000")
    assert.equal(parts[4], "codebuddy.session_id=conv%201")
    assert.equal(parts[5], "workbuddy.client_platform=pc")
    assert.equal(parts[7], "x-agent-intent=craft")
  })
})
