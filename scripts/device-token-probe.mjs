#!/usr/bin/env node
// device-token-probe —— lib/device-token.mjs 的诊断脚本。
//
// 它把「本机到底能不能铸出 X-Device-Token」一次说清楚：总开关是否关掉、
// 铸造用哪个 node、平台/架构、找到的 Turing Shield 模块目录与它的构建变体、
// macOS 泵（lib/turing-pump.node）是否已编译，以及 _test.sdkDirs() 里的
// 每一个候选目录（存在 / 不存在 / 可加载）。随后默认真的铸造一次，只报耗时、
// 长度和「前 8 个字符 + …」。
//
// 完整令牌不打印、不写进文件：脚本只把 token 留在内存里算长度和前缀，
// 其余一律不落地。
//
// 用法：
//   node scripts/device-token-probe.mjs             查找 + 铸造一次
//   node scripts/device-token-probe.mjs --no-mint   只查找，不铸造
//   node scripts/device-token-probe.mjs --json      输出单个 JSON 对象（同样不含完整令牌）
//
// 退出码：
//   0  铸造成功；或被总开关关闭（会说明）；或 --no-mint 时找到模块
//   1  找不到模块 / 铸造失败；或 --no-mint 时没找到
//   2  命令行参数不认识
//
// 只用 node: 内置模块与 ../lib/device-token.mjs，不依赖任何第三方包。

import { existsSync } from "node:fs"
import { relative } from "node:path"
import {
  _test,
  pumpPath,
  deviceToken as mintDeviceToken,
  resolveSdk,
  setDeviceTokenLog,
  status,
  timeoutMs,
  validToken,
} from "../lib/device-token.mjs"

// ---------------------------------------------------------------------------
// 参数

const argv = process.argv.slice(2)
const options = { mint: true, json: false, help: false }
const unknown = []
for (const raw of argv) {
  const arg = String(raw).trim()
  if (!arg) continue
  if (arg === "--no-mint") options.mint = false
  else if (arg === "--json") options.json = true
  else if (arg === "-h" || arg === "--help") options.help = true
  else unknown.push(arg)
}

const USAGE = [
  "用法: node scripts/device-token-probe.mjs [--no-mint] [--json]",
  "",
  "  --no-mint   只报告本机查找结论，不铸造令牌",
  "  --json      输出单个 JSON 对象（字段含 candidates / mint / exitCode，绝不含完整令牌）",
  "  -h, --help  显示这段说明",
].join("\n")

if (options.help) {
  console.log(USAGE)
  process.exitCode = 0
} else if (unknown.length) {
  console.error(`不认识的参数: ${unknown.join(" ")}`)
  console.error("")
  console.error(USAGE)
  process.exitCode = 2
}

// 真正的入口在文件末尾：那里的函数和常量都已初始化完，不会踩 TDZ。

// ---------------------------------------------------------------------------
// 小工具

const envValue = (name) => String(process.env[name] ?? "").trim()
const debugOn = /^(1|true|on|yes)$/i.test(envValue("WORKBUDDY_DEVICE_TOKEN_DEBUG"))

// 展示用宽度：CJK 与全角标点按 2 列算，好让中文标签对得齐。
const width = (text) =>
  [...String(text)].reduce((sum, ch) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/.test(ch) ? 2 : 1), 0)
const pad = (text, target = 18) => String(text) + " ".repeat(Math.max(0, target - width(text)))

const shortPath = (path) => {
  if (!path) return ""
  const rel = relative(process.cwd(), path)
  return rel && !rel.startsWith("..") ? rel : path
}

const safeCall = (fn, fallback) => {
  try {
    const value = fn()
    return value === undefined || value === null ? fallback : value
  } catch {
    return fallback
  }
}

// 这些环境变量的值本身不含秘密，可以原样显示；WORKBUDDY_DEVICE_TOKEN_VALUE 不在此列。
const ENV_KEYS = [
  "MAGPIE_WORKBUDDY_DEVICE_TOKEN",
  "WORKBUDDY_DEVICE_TOKEN_SDK",
  "WORKBUDDY_DEVICE_TOKEN_APP",
  "WORKBUDDY_APP_PATH",
  "WORKBUDDY_DEVICE_TOKEN_NODE",
  "WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS",
  "WORKBUDDY_DEVICE_TOKEN_DEBUG",
  "WORKBUDDY_DEVICE_TOKEN_PRODUCT",
  "WORKBUDDY_DEVICE_TOKEN_VERSION",
  "WORKBUDDY_DEVICE_TOKEN_CHANNEL",
  "WORKBUDDY_DEVICE_TOKEN_KEYCHAIN",
  "WORKBUDDY_DEVICE_TOKEN_PUMP",
  "WORKBUDDY_DEVICE_TOKEN_AUTH_PATHS",
  "MAGPIE_NODE_PATH",
]

// 每种失败给一句话的下一步，别让人对着错误码猜。
function adviceFor(reason, context) {
  switch (reason) {
    case "missing-sdk":
      return "本机没找到 WorkBuddy 桌面端自带的 Turing Shield 模块：安装 WorkBuddy 国内版桌面端，或用 WORKBUDDY_DEVICE_TOKEN_SDK 直接指向它的 native/turing-sdk 目录。"
    case "non-domestic":
      return "找到的是海外版构建的模块：换装国内版桌面端，或用 WORKBUDDY_DEVICE_TOKEN_SDK 指到国内版安装目录下的 native/turing-sdk。"
    case "load-failed":
      return `模块在子进程里加载失败：确认铸造用的 node（当前 ${context.nodeForMint}）与桌面端的 arch 一致，必要时用 WORKBUDDY_DEVICE_TOKEN_NODE 指向桌面端自带的 node。`
    case "spawn-failed":
      return "起不了 node 子进程：用 WORKBUDDY_DEVICE_TOKEN_NODE 指向一个真实存在的 node 可执行文件（如 C:\\Program Files\\nodejs\\node.exe）。"
    case "unsupported":
      return "该模块自报不支持当前平台/架构：换成对应架构的桌面端；本机不需要的话可以用 MAGPIE_WORKBUDDY_DEVICE_TOKEN=0 关掉这个功能。"
    case "timeout":
      return `模块在 ${context.timeoutMs} ms 内没应答：macOS 上要在 magpie 实际加载的已安装插件目录里跑 scripts/build-turing-pump.sh 生成泵，再用 WORKBUDDY_DEVICE_TOKEN_PUMP 指向该 .node（默认找同目录的 lib/turing-pump.node）；也可以调大 WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS 再试。`
    case "empty":
      return "模块答了一个空的、或不像令牌的值：升级 WorkBuddy 桌面端，让它的 Turing Shield 版本跟插件对得上。"
    case "no-api":
      return "模块里没有 fetchDeviceToken 接口（多半是旧版本）：升级 WorkBuddy 桌面端。"
    case "configure-failed":
      return "configure() 抛错：桌面端与模块版本不匹配，重装或升级国内版桌面端。"
    case "fetch-failed":
      return "fetchDeviceToken() 抛错：用 WORKBUDDY_DEVICE_TOKEN_DEBUG=1 重跑看 [device-token] 日志，并确认桌面端已登录。"
    case "crash":
      return "子进程异常退出：重跑一次并看 stderr；仍失败就重装桌面端。"
    case "disabled":
      return "总开关关掉了：去掉 MAGPIE_WORKBUDDY_DEVICE_TOKEN 的 0/false/off/no 才会铸造。"
    default:
      if (/^exit-\d+$/.test(String(reason))) return "子进程以非零码退出又没给出原因：重跑并看 stderr，必要时重装桌面端。"
      return "没见过的错误：用 WORKBUDDY_DEVICE_TOKEN_DEBUG=1 重跑，看 [device-token] 开头的日志。"
  }
}

// ---------------------------------------------------------------------------
// 主流程

async function run() {
  const logs = []
  setDeviceTokenLog((line) => {
    const text = String(line ?? "")
    logs.push(text)
    if (debugOn) console.error(`[device-token] ${text}`)
  })

  const before = status()
  const limit = timeoutMs()
  const sdk = safeCall(() => resolveSdk(), false)
  const found = Boolean(sdk && sdk.dir)

  const sdkDirs = safeCall(() => _test?.sdkDirs?.(), [])
  const appRoots = safeCall(() => _test?.appRoots?.(), [])
  const moduleOf = (dir) => String(safeCall(() => _test?.moduleOf?.(dir), "") ?? "")
  const variantAt = (dir) => String(safeCall(() => _test?.variantOf?.(dir), "") ?? "")

  const candidates = (Array.isArray(sdkDirs) ? sdkDirs : []).map((dir) => {
    const path = String(dir)
    const exists = existsSync(path)
    const module = exists ? moduleOf(path) : ""
    return { dir: path, exists, module, variant: exists ? variantAt(path) : "" }
  })
  const roots = (Array.isArray(appRoots) ? appRoots : []).map((dir) => ({ dir: String(dir), exists: existsSync(String(dir)) }))

  const staticRaw = envValue("WORKBUDDY_DEVICE_TOKEN_VALUE")
  const staticToken = validToken(staticRaw)
  const staticInfo = { set: staticRaw.length > 0, valid: Boolean(staticToken), length: staticToken.length }

  const report = {
    script: "device-token-probe",
    at: new Date().toISOString(),
    options: { mint: options.mint, json: options.json },
    runtime: {
      platform: process.platform,
      arch: process.arch,
      node: process.version,
      execPath: process.execPath,
      nodeForMint: String(before.node ?? ""),
      timeoutMs: limit,
    },
    switch: {
      disabled: before.disabled,
      retryInMs: Number(before.retryInMs) || 0,
      badRoutes: Array.isArray(before.badRoutes) ? [...before.badRoutes] : [],
      mintCount: Number(before.mintCount) || 0,
      failureCounts: before.failureCounts && typeof before.failureCounts === "object" ? { ...before.failureCounts } : {},
    },
    staticToken: staticInfo,
    env: Object.fromEntries(ENV_KEYS.map((name) => [name, envValue(name)])),
    sdk: {
      found,
      dir: found ? sdk.dir : "",
      module: found ? String(sdk.module ?? "") : "",
      variant: found ? String(sdk.variant ?? "") : "",
      pump: Boolean(before.pump),
      pumpPath: pumpPath(),
    },
    candidates,
    appRoots: roots,
    mint: null,
    exitCode: 0,
    verdict: "not-found",
    notes: [],
    logs,
  }

  // -- 被总开关关掉：仍然把查找结论说完，但不铸造。
  if (before.disabled) {
    report.verdict = "disabled"
    report.exitCode = 0
    report.notes.push("MAGPIE_WORKBUDDY_DEVICE_TOKEN 被设成 0/false/off/no，设备令牌功能整体关闭；按约定这不是失败，退出码 0。")
    return finish(report)
  }

  // -- 只查找
  if (!options.mint) {
    const usable = found || Boolean(staticToken)
    report.verdict = found ? "found" : staticToken ? "static-token" : "not-found"
    report.exitCode = usable ? 0 : 1
    if (!found && staticToken) report.notes.push("没找到本机模块，但 WORKBUDDY_DEVICE_TOKEN_VALUE 里有可用令牌，实际请求不依赖这次查找。")
    if (!found && !staticToken) report.notes.push("--no-mint：只报告查找结论，没有尝试铸造。")
    if (report.switch.retryInMs > 0) report.notes.push(`当前令牌退避中（约 ${Math.ceil(report.switch.retryInMs / 1000)} 秒内全局暂停；被拒绝的路由单独暂停 10 分钟）。`)
    if (report.switch.badRoutes.length) report.notes.push(`被拒绝并单独暂停的路由：${report.switch.badRoutes.join("、")}。`)
    return finish(report)
  }

  // -- 真铸造一次
  const startedAt = Date.now()
  let token = ""
  try {
    token = String(await mintDeviceToken())
  } catch (error) {
    token = ""
    logs.push(`deviceToken() 抛出异常: ${error?.stack || error}`)
  }
  const wallMs = Date.now() - startedAt
  const after = status()
  const got = validToken(token)
  const fromStatic = Boolean(staticToken) && got === staticToken

  const mint = {
    attempted: true,
    ok: Boolean(got),
    fromStatic,
    wallMs,
    internalMs: Number(after.lastMs) || 0,
    length: got.length,
    preview: got ? `${got.slice(0, 8)}…` : "",
    cached: Boolean(after.cached),
    lastError: String(after.lastError ?? ""),
    lastMessage: String(after.lastMessage ?? ""),
    retryInMs: Number(after.retryInMs) || 0,
    retryInSeconds: Math.ceil((Number(after.retryInMs) || 0) / 1000),
    advice: "",
  }
  report.mint = mint

  if (got) {
    report.verdict = "ok"
    report.exitCode = 0
    if (fromStatic) report.notes.push("本次令牌来自 WORKBUDDY_DEVICE_TOKEN_VALUE（手工注入），没有走本机模块。")
  } else {
    const reason = mint.lastError || "unknown"
    mint.advice = adviceFor(reason, { nodeForMint: String(before.node ?? ""), timeoutMs: limit })
    report.verdict = reason === "missing-sdk" ? "missing-sdk" : "failed"
    report.exitCode = 1
  }

  return finish(report)
}

// ---------------------------------------------------------------------------
// 输出

function finish(report) {
  if (report.options.json) {
    // JSON 模式只吐一个对象，不留别的行，方便被机器读。
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  } else {
    process.stdout.write(`${render(report)}\n`)
  }
  process.exitCode = report.exitCode
}

function render(report) {
  const L = []
  const field = (label, value) => L.push(`  ${pad(label)}${value}`)
  const tag = (mark, text) => L.push(`  ${pad(mark, 12)}${text}`)

  L.push("WorkBuddy 设备令牌探针（device-token-probe）")
  L.push("")
  L.push("[环境]")
  field("平台 / 架构", `${report.runtime.platform} / ${report.runtime.arch}`)
  field("Node", `${report.runtime.node}  ${report.runtime.execPath}`)
  field("铸造用 node", report.runtime.nodeForMint)
  field("铸造超时", `${report.runtime.timeoutMs} ms（WORKBUDDY_DEVICE_TOKEN_TIMEOUT_MS 可改）`)
  field("总开关", report.switch.disabled ? "已关闭（MAGPIE_WORKBUDDY_DEVICE_TOKEN=0/false/off/no）" : "开启")
  if (report.switch.retryInMs > 0) field("全局退避", `${report.switch.retryInMs} ms（约 ${Math.ceil(report.switch.retryInMs / 1000)} 秒）`)
  if (report.switch.badRoutes.length) field("拒绝路由", `${report.switch.badRoutes.length} 个：${report.switch.badRoutes.join("、")}`)
  field("计数", `成功铸造 ${report.switch.mintCount} 次；失败 ${Object.entries(report.switch.failureCounts).map(([k, n]) => `${k}=${n}`).join("、") || "0"}`)
  field(
    "静态令牌",
    report.staticToken.set
      ? `WORKBUDDY_DEVICE_TOKEN_VALUE 已设置，${report.staticToken.valid ? "格式有效" : "格式无效（长度/字符不符）"}（不显示内容）`
      : "WORKBUDDY_DEVICE_TOKEN_VALUE 未设置",
  )
  field("调试日志", debugOn ? "on" : "off")

  L.push("")
  L.push("[查找结果]")
  field("结论", report.sdk.found ? "找到模块" : "未找到模块")
  field("模块目录", report.sdk.dir || "（无）")
  field("可加载目标", report.sdk.module || "（无）")
  field("构建变体", report.sdk.variant || (report.sdk.found ? "（无标记，按国内版对待）" : "（无）"))
  field(
    "macOS 泵",
    `${report.sdk.pump ? "已编译" : "未编译"}  ${shortPath(report.sdk.pumpPath)}${report.runtime.platform === "darwin" ? "" : "（非 macOS 不需要）"}`,
  )

  L.push("")
  L.push(`[候选目录] 共 ${report.candidates.length} 个（_test.sdkDirs()）`)
  if (!report.candidates.length) L.push("  （空）")
  for (const item of report.candidates) {
    if (!item.exists) tag("不存在", item.dir)
    else if (!item.module) tag("存在·无模块", item.dir)
    else tag("可加载", `${item.dir}  ->  ${item.module}`)
  }

  L.push("")
  L.push(`[安装根目录] 共 ${report.appRoots.length} 个（_test.appRoots()）`)
  if (!report.appRoots.length) L.push("  （空）")
  for (const item of report.appRoots) tag(item.exists ? "存在" : "不存在", item.dir)

  L.push("")
  L.push("[铸造]")
  if (report.switch.disabled) {
    field("结果", "跳过 —— 总开关关闭")
  } else if (!report.options.mint) {
    field("结果", "跳过 —— --no-mint")
  } else if (report.mint?.ok) {
    field("结果", report.mint.fromStatic ? "成功（来自静态令牌）" : "成功")
    field("墙钟耗时", `${report.mint.wallMs} ms`)
    field("子进程自报", `${report.mint.internalMs} ms`)
    field("令牌长度", `${report.mint.length} 个字符`)
    field("令牌前缀", report.mint.preview)
    field("说明", "只显示前 8 个字符；完整令牌不打印、不落盘。")
  } else if (report.mint) {
    field("结果", "失败")
    field("错误码", report.mint.lastError || "（空）")
    field("错误信息", report.mint.lastMessage || "（空）")
    field(
      "下次可重试",
      report.mint.retryInSeconds > 0
        ? `${report.mint.retryInSeconds} 秒后${report.mint.retryInSeconds >= 600 ? "（结构性错误，10 分钟内不再尝试）" : ""}`
        : "随时",
    )
    field("建议", report.mint.advice)
  }

  if (report.notes.length) {
    L.push("")
    L.push("[说明]")
    for (const note of report.notes) L.push(`  - ${note}`)
  }

  if (debugOn && report.logs.length) {
    L.push("")
    L.push("[device-token 日志]")
    for (const line of report.logs) L.push(`  ${line}`)
  }

  L.push("")
  L.push(`退出码 ${report.exitCode}（${verdictText(report)}）`)
  return L.join("\n")
}

function verdictText(report) {
  if (report.verdict === "disabled") return "总开关关闭，按约定不算失败"
  if (report.verdict === "ok") return "已拿到可用设备令牌"
  if (report.verdict === "missing-sdk") return "本机没有可用的 Turing Shield 模块"
  if (report.verdict === "failed") return "铸造失败"
  if (report.verdict === "found") return "--no-mint，找到模块"
  if (report.verdict === "static-token") return "--no-mint，靠静态令牌可用"
  return "--no-mint，没找到模块"
}
// ---------------------------------------------------------------------------
// 入口

if (!options.help && !unknown.length) {
  run().catch((error) => {
    console.error(`探针自身出错: ${error?.stack || error}`)
    process.exitCode = 1
  })
}
