// Usage cards, credits renewal memory, free-window ledgers and package cycles.
// meter and liveModels are injected by index.mjs via bindUsageDeps so this
// module stays acyclic and directly importable in tests.
import { closeSync, createReadStream, openSync, readdirSync, readSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join } from "node:path"
import { createGunzip } from "node:zlib"

let usageDeps = { meter: null, liveModels: null }
export function bindUsageDeps(deps) { usageDeps = { ...usageDeps, ...deps } }
// ---- credits renewals ------------------------------------------------------
//
// A 14018 "Credits exhausted" is the one WorkBuddy refusal that names no
// instant: its body is the sentence alone, with no resetAt and no
// Retry-After (measured 2026-12-31 on www.workbuddy.ai, four Free-plan
// accounts, deepseek-v4.1-flash and hy4.1-flash alike). The account's own
// credits card already says when they come back — the package's cycle end
// that usageOf/cycleOf read for the card ("8 小时后重置" in the panel) — yet
// that instant never reached the refusal. Given no reset, magpie rests the
// account for its generic half hour and asks again, so four empty accounts
// answer 14018 every 30 minutes all day, and the error never says when the
// balance returns.
//
// So the cycle end a usage read gives is kept per account and handed to
// explained() for the refusal to carry (Retry-After, X-WorkBuddy-Reset-At,
// error.reset_at), and named in the message before the hint magpie matches
// on. It is forgotten as soon as a read shows credits again — a top-up is
// not held back by a remembered cycle end — and it is never more than
// CREDITS_RENEWAL_MOST away: an instant that far out is not this cycle's,
// and a stale one would rest an account for a week.
export const CREDITS_RENEWAL_MOST = 7 * 86400 * 1000
export const creditsRenewals = new Map()

// creditsWho keys the memory as the account is stored: its domain, its own
// id and the team it is signed in to (one person is a personal account and a
// team's at once, sameAccount), and never the access token, which a renewal
// replaces, so a record kept before a renewal is still the account's after it.
export const creditsWho = (a) =>
  a && typeof a === "object" ? [a.domain ?? "", a.uid || a.accountId || "", a.enterpriseId ?? ""].join("|") : ""

// creditsWindowOf is the window that says the account's balance: the one
// that stops it ("Total credits", totalOf), else its plan's ("Credits"), as
// usageOf builds them. undefined when the read reported neither (no package
// with a total at all: nothing to rest on).
export function creditsWindowOf(windows) {
  const list = Array.isArray(windows) ? windows : []
  return list.find((w) => w?.name === "Total credits") ?? list.find((w) => /^credits$/i.test(String(w?.name ?? "")))
}

// creditsLeft is what that window says is left, in credits. NaN when it says
// nothing (no window, or no numbers in it).
export function creditsLeft(windows) {
  const w = creditsWindowOf(windows)
  if (!w) return NaN
  const limit = Number(w.limit)
  const amount = Number(w.amount)
  if (!Number.isFinite(limit) || !Number.isFinite(amount)) return NaN
  return limit - amount
}

// creditsResetOf is when those credits come back, ms, from the same window
// (cycleOf's resetsAt). NaN when it names none.
export function creditsResetOf(windows) {
  const at = Date.parse(String(creditsWindowOf(windows)?.resetsAt ?? ""))
  return Number.isFinite(at) ? at : NaN
}

// noteCreditsRenewal keeps (or forgets) an account's cycle end as a usage
// read found it: kept while the credits are spent and the end is ahead and
// near, dropped as soon as any is left, or the end is unknown or far off.
export function noteCreditsRenewal(a, windows) {
  const who = creditsWho(a)
  if (!who) return
  const left = creditsLeft(windows)
  const at = creditsResetOf(windows)
  const now = Date.now()
  if (Number.isFinite(left) && left <= 0 && Number.isFinite(at) && at > now && at - now <= CREDITS_RENEWAL_MOST) {
    creditsRenewals.set(who, at)
    if (creditsRenewals.size > 64) creditsRenewals.delete(creditsRenewals.keys().next().value)
  } else if (Number.isFinite(left)) creditsRenewals.delete(who)
  // A reading that says nothing (no credits window, or one whose numbers
  // could not be read: "? / 100") keeps what an earlier read kept: a card
  // that failed to parse is not the account being topped up, and dropping
  // the instant there would put the half-hour churn back on a blip.
}

// clearCreditsRenewal forgets the account's cycle end: an answer is the
// one fact that beats any reading — the account has credits again.
export function clearCreditsRenewal(a) {
  const who = creditsWho(a)
  if (who) creditsRenewals.delete(who)
}

// creditsRenewalAt is the cycle end kept for the account, ms, or NaN when
// nothing (or something already past) is known.
export function creditsRenewalAt(a) {
  const who = creditsWho(a)
  if (!who) return NaN
  const at = creditsRenewals.get(who)
  if (!Number.isFinite(at)) return NaN
  if (at <= Date.now()) {
    creditsRenewals.delete(who)
    return NaN
  }
  return at
}
// capacity is a capacity the billing API sends, as a string ("438.88")
// or now and then a number; empty is 0.
export function capacity(v) {
  if (v == null || v === "") return 0
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) throw new Error(`strconv.ParseFloat: parsing ${JSON.stringify(v)}: invalid syntax`)
    return v
  }
  const s = String(v)
  const n = Number(s)
  if (s.trim() !== s || !Number.isFinite(n) || n < 0) throw new Error(`strconv.ParseFloat: parsing ${JSON.stringify(s)}: invalid syntax`)
  return n
}

// compact is a count as magpie says one: whole, else to two places.
export const compact = (n) => {
  if (!Number.isFinite(n)) return "?"
  if (n !== 0 && Math.abs(n) < 0.01) return n.toExponential(1)
  return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")
}

// The window WorkBuddy rate limits deepseek-v4.1-flash by, which its credit
// meter does not show: WorkBuddy AI measured at about 1e8 over ten days, the
// China build at about 2e8 on 2026-11-02 (see CN_WINDOWS).
//
// A free account's usage() reports only the credits window, so a plan with
// 160 credits untouched reads 0% while chats to deepseek-v4.1-flash are
// already refused: the model has a token allowance of its own, counted
// apart from credits, and nothing the vendor answers with reports it. The
// refusal is the only place it appears, and only as a time:
//
//   429 usage exceeds frequency limit, but don't worry, your usage will
//   reset at 2026-10-20 19:47:41 UTC+8, alternatively, you can switch to
//   the other models to continue using it.
//
// The China build (copilot.tencent.com) says the same in its own words:
//
//   429 WorkBuddy: 您的使用量已超出频率限制，将在 2026-11-02 19:17:02
//   UTC+8 重置，您也可以切换其他模型继续使用。
//
// Measured on a free plan over ten days (one account, deepseek-v4.1-flash
// only), counting in + cache_read + out:
//
//   10-15 15:40 → 100,183,315  429      10-18 19:52 →  92,792,962  429
//   10-16 16:48 →  99,971,831  429      10-19 19:47 →  98,201,537  429
//   10-14 15:38 →  71,687,717  lapsed
//
// so the cap is per account per 24 hours at about 1e8 tokens, the largest
// value that still answered being 100,183,315. Three things about it are
// easy to get wrong and were all checked:
//
//   - cache_read counts. In + out alone is 20× smaller (0.75M–3.9M a
//     window) and never comes near the cap.
//   - the window is fixed, not sliding: peak trailing-24h over the same
//     data is 172.85M, which a sliding window would have held to 1e8.
//   - the reset a refusal names is the window's start + 24h exactly, and
//     the start is the first request answered after the previous window
//     ended — not the reset instant. Gaps of 6, 68, 80 and 182 minutes
//     were seen between a reset and the next request, each opening the new
//     window.
//
// The China build was measured after that, on 2026-11-02: two Free-plan
// accounts on copilot.tencent.com, both spending the machine's ledger only
// on this model, were refused at 200,389,043 and 200,485,923 tokens counted
// the same way. Its cap sits at about 2e8 — and its refusals name the reset
// in Chinese (将在 … UTC+8 重置), which windowReset reads as well.
//
// deepseek-v4.1-flash-sg is the same model under its paid id (the product
// config's ModelRateLimitCap.lines[0] names it as paidId to this freeId,
// allowPaidSwitch: true) and draws on the same window: it was refused in
// the same windows, to the second, with about 0.01M tokens of its own.
// Both ids are named in models: magpie matches a plugin window's models
// against a model id exactly, folding only an @size suffix
// (internal/provider/plugin_usage.go, idSetOf), so one id alone leaves the
// other unrestricted.
//
// The window is read two ways, and a refusal wins:
//
//   - the sum (in + cache_read + out) of this machine's rows, which holds
//     until the account is first refused. The ledger is this machine's
//     only, so an account also used on another machine or through another
//     client reads short: 92.8M read as "93%" on one refused at 92,792,962,
//     the rest of its spending being elsewhere.
//   - a refusal whose named reset is still ahead, which makes the window
//     full whatever the sum says. That is the one exact signal there is,
//     and routing must not pass over it either.
//
// So the sum is an estimate, and on WorkBuddy AI it is shown, not routed on
// (the China build shows only the refusal, see CN_WINDOWS): its card is set
// aside (aside: true), which magpie draws beside the account and never counts
// as its allowance. Only a refusal's card stops the model. The estimate used
// to stop it as well, and it read a paid China account at 99% of a cap it had
// never been refused at, with 2,457 credits left (XiaoFeiyu9, plugins#641):
// the cap is two accounts' measurement, the ledger is one machine's, and
// neither is the vendor's word for this account. Nothing is lost by waiting
// for that word: magpie's gateway reads the refusal's reset ("将在 … 重置",
// "reset at …") and its "switch to the other models", and rests this model
// alone, on this account alone, until the time the vendor named.
//
// The ledger is magpie's own, in magpie's config folder (appdir.Config()):
// the folder the plugin host runs in, which is the portable data folder
// when magpie runs portable, $XDG_CONFIG_HOME/magpie when that is set, and
// ~/.config/magpie otherwise. No endpoint reports the window; a ledger that
// cannot be read yields no window rather than a made-up one.

// A window: the build's ledger rows it counts (provider and model), the cap
// it reports against, and how its card reads. Two builds, two sets of
// windows: the same phone number can be signed in to both, and their ledgers
// stay apart — one build's spending must not fill the other's window.
//
// The China build's windows show the vendor's refusal only (refusedOnly):
// the card says 100% used until the reset WorkBuddy named, and nothing
// before it. The ledger's sum against the measured cap was shown as an
// estimate ("deepseek-v4.1-flash tokens (est.)", 0.2.12 to 0.2.48) and read
// wrong for the accounts it was shown to:
//
//   - XiaoFeiyu9 (plugins#641): 99% of a cap never refused at, with 2,457
//     credits left;
//   - Dazzle_sys on X (2026-11-30): two accounts with every credit spent,
//     0 / 1,000 and 0 / 7,147, read "160,056,671 / 400,000,000 · 40% left"
//     together, for a model WorkBuddy charges credits for (x0.11) and so
//     no longer serves them at all.
//
// On the China build the model is charged in credits, about 985 of them
// over 2e8 tokens (#288's accounts, plugins#641), so the credits meter —
// the vendor's own count, exact — is what runs out on a Free plan, beside
// this window. The sum is this machine's ledger only (an account used in
// WorkBuddy's own app or on another machine reads short: the reporter's
// 8,147 spent credits would be about 1.6e9 tokens at that rate, were they
// all spent on this model; the ledger had 2.4e8), and the cap was measured on two Free-plan accounts, never on a
// paid one. It was set aside, never routed on, so nothing in routing
// changes: a refusal still pins the card full, and the gateway still rests
// this model on this account until the reset it names.
//
// The cap stays as what was measured (two accounts refused at 200.39M and
// 200.49M on 2026-11-02). No card reads it unless the provider's switch
// CN_ESTIMATE is on (plugins#1806, zane668): then the sum is a card again,
// and a routed one, for accounts spent through this magpie alone.
export const CN_FLASH_CAP = 2e8
export const CN_WINDOWS = [
  {
    provider: "workbuddy",
    model: "deepseek-v4.1-flash",
    aliases: ["deepseek-v4.1-flash-sg"],
    cap: CN_FLASH_CAP,
    refusedOnly: true,
    // the card WorkBuddy's refusal makes: nothing in it is estimated
    refusedName: "deepseek-v4.1-flash tokens",
  },
]

// CN_ESTIMATE is the China build's switch (auth.options, off unless the user
// turns it on) that counts CN_WINDOWS from the ledger again and routes on
// the count (plugins#1806, zane668): the card reads the sum (in +
// cache_read + out) against the measured cap, and is not set aside, so the
// account's "cap at N%" stops the model before WorkBuddy refuses it. The
// reporter's accounts, spent through this machine's magpie alone, were
// refused within about 1% of 2e8, at the first request of the window + 24h.
//
// It is for such accounts only, and the switch says so: an account also
// spent in WorkBuddy's app or on another machine reads short (#641), and
// one whose credits are spent is not served whatever the sum says
// (Dazzle_sys) — the credits card stops it there. The size is the measured
// cap, the same for every account; magpie has no per-account setting for
// a plugin to declare. A refusal still wins, as it does with the switch off.
export const CN_ESTIMATE = "cn_flash_estimate"

// cnWindows are the China build's windows as the switch has them: off,
// CN_WINDOWS as they are (refusedOnly); on, each counted and routed.
export function cnWindows(estimate) {
  if (!estimate) return CN_WINDOWS
  return CN_WINDOWS.map((w) => ({
    ...w,
    refusedOnly: false,
    routed: true,
    name: `${w.model} tokens (est.)`,
    short: `~${w.cap / 1e6}M`,
    // no unit: the name already says tokens, and magpie's narrow account
    // cards cut a unit short ("tok…") beside the nine-digit numbers
    unit: "",
  }))
}

// AI_ESTIMATE is WorkBuddy AI's own switch (upstream 0.2.103), off by
// default. With it on, FREE_WINDOW_AI is counted from this machine's
// usage.jsonl ledger and exposed to routing (used/resetsAt), so an account's
// usage cap can sit on the model's own window. Off, the card is set aside
// (aside: true) and only a real vendor refusal stops the model. The ledger is
// this machine's only, so an account also spent in WorkBuddy's app or on
// another computer reads short; a refusal always wins over the estimate.
export const AI_ESTIMATE = "ai_flash_estimate"

// aiWindows are WorkBuddy AI's windows as AI_ESTIMATE has them: off, the
// single FREE_WINDOW_AI as it came (shown only); on, routed on the same sum.
// The card's own name already says "(est.)", so nothing is renamed here,
// and a vendor's refusal still wins either way (freeWindowOf/windowCard).
export function aiWindows(estimate) {
  if (!estimate) return [FREE_WINDOW_AI]
  return [{ ...FREE_WINDOW_AI, routed: true }]
}

// WorkBuddy AI's window is deepseek-v4.1-flash's while WorkBuddy AI serves
// that model at x0.00. The card names the model and says its cap is an
// estimate, as the China build's does (plugins#663): "Free model tokens"
// read as an allowance for whatever model is free now, and the cap was
// measured on deepseek only (plugins#1567). It is shown only while the
// account's model list, when there is one, still has deepseek free
// (aiWindowApplies).
//
// The cap is 5e7, not the 1e8 this fork carried from the upstream 0.2.70 it
// was forked from. Upstream re-measured it after plugins#2877: from 2026-12-15
// to 12-23 four Free-plan accounts were refused in 26 windows between
// 48,704,640 and 50,457,810 tokens counted in + cache_read + out, so about
// 5e7 per account per 24 hours (upstream 0.2.84's number, "an estimate within
// 3%"). A 1e8 card reads every window as half spent and never warns before the
// vendor refuses it.
export const FREE_WINDOW_AI = {
  provider: "workbuddy-ai",
  model: "deepseek-v4.1-flash",
  aliases: ["deepseek-v4.1-flash-sg"],
  cap: 5e7,
  name: "deepseek-v4.1-flash tokens (est.)",
  refusedName: "deepseek-v4.1-flash tokens",
  short: "~100M",
  unit: "",
}

// aiWindowApplies says whether a model's window still applies to an account
// whose model list is `list` (liveModels' shape), or null for no list read.
// With a list it applies only while the model is in it and not priced: once
// WorkBuddy AI stops serving it free, the estimate is retired, and nothing
// carries its count or cap to the model that is free instead.
export function aiWindowApplies(list, win = FREE_WINDOW_AI) {
  if (!Array.isArray(list)) return true
  const m = list.find((x) => windowModel(x?.id, win))
  return !!m && m.free !== false
}
export const FREE_WINDOW_SPAN = 24 * 3600 * 1000
// The lead: how far back of an edge the read goes on. A chain read from a row
// that opens a window needs the window the span makes of the rows above it,
// so the rows kept reach a day past the edge — the window opening at the
// request after it, minutes to hours into that day, whatever the first row
// after the edge falls on.
export const FREE_WINDOW_LEAD = 86400 * 1000
// A gap this long between two of this account's answered rows ends every
// window before it, so the later row opens one: the window holding the
// earlier row began at most 24h before it, and so ended 24h after it at the
// latest. This is one of the two edges the ledger itself spells out.
export const FREE_WINDOW_GAP = FREE_WINDOW_SPAN
// the model a window is counted for is its spec's `model`; `aliases` are the
// ids that share the window (-sg is the same model under its paid id), and
// both are named in the card's models so magpie's exact match finds them

// windowOffset is the UTC offset a refusal spells out, in minutes, from
// "UTC+8", "UTC+08:00", "UTC-5" or "GMT+8". null when it spells out none,
// which is not the same as +08:00: an offset guessed wrong puts the reset
// hours from where it is, so a reset that cannot be placed is not used as
// an edge at all.
export function windowOffset(text) {
  const m = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(String(text ?? ""))
  if (!m) return null
  const min = Number(m[2]) * 60 + Number(m[3] ?? 0)
  if (min > 14 * 60) return null
  return m[1] === "-" ? -min : min
}

// windowReset is the instant a refusal names, or NaN when it names none or
// names it in an offset that cannot be read. Both builds name it — WorkBuddy
// AI in its English "will reset at …", the China build in its Chinese
// "将在 … 重置" — with the time in the same shape, so the two patterns share
// the group numbering and the offset below reads the "UTC+8" either way.
export function windowReset(text) {
  const s = String(text ?? "")
  const at =
    /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s) ||
    /将在\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(s)
  if (!at) return NaN
  const tail = s.slice(at.index + at[0].length, at.index + at[0].length + 80)
  const off = windowOffset(tail)
  if (off === null) return NaN
  return Date.UTC(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6]) - off * 60000
}

// resetOf is the vendor reset a row names, whether its words spell it out or
// a routing trace handed it as the instant itself.
export function resetOf(row) {
  const body = resetAtOf(row?.err)
  if (Number.isFinite(body)) return body
  const said = windowReset(row?.err)
  if (Number.isFinite(said)) return said
  const raw = row?.restUntil
  if (typeof raw !== "number" && !(typeof raw === "string" && raw.trim() !== "")) return NaN
  const until = typeof raw === "number" ? raw : (/^\d{10,16}$/.test(raw.trim()) ? Number(raw) : Date.parse(raw))
  return Number.isFinite(until) && until > 0 ? until : NaN
}

// resetAtOf is the instant a refusal's own body names, in ms, or NaN. Both
// builds answer a spent window with the same machine-readable field beside
// the sentence (measured 2026-12-24 on www.workbuddy.ai and
// copilot.tencent.com):
//
//   {"code":6004,"msg":"usage exceeds frequency limit, … reset at 2026-12-24
//   07:29:07 UTC+8 …","resetAt":1798068547,"extra":{"resetAt":1798068547}}
//
// which is the same instant the sentence spells out, said without words or an
// offset to read, so it is preferred wherever a body is at hand: a body that
// says nothing (a usage row's message alone, a routing trace) falls back to
// windowReset's reading of the sentence.
export function resetAtOf(text) {
  const s = String(text ?? "")
  if (!s.includes("resetAt")) return NaN
  let v
  try {
    v = JSON.parse(s)
  } catch {
    return NaN
  }
  if (!v || typeof v !== "object") return NaN
  for (const raw of [v.resetAt, v.extra?.resetAt, v.data?.resetAt, v.error?.resetAt, v.error?.extra?.resetAt]) {
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0) continue
    return n > 1e12 ? n : n * 1000
  }
  return NaN
}


export function windowModel(model, win) {
  if (typeof model !== "string") return false
  const bare = model.split("@")[0]
  return bare === win.model || (win.aliases ?? []).includes(bare)
}

// freeWindowOf is the window account is in now, from rows (magpie's usage
// records), or null when it has lapsed — the next request opens a new one.
// now is passed in so the reading is testable; win is the build's window
// (which build's rows count, what cap they fill), AI by default.
//
// The window is a chain: it begins at the first request answered after the
// previous one ended, so where this window began depends on every window
// before it. A window ends at a refusal's reset when the ledger holds one,
// and otherwise a day after it began. ledgerBack (which see) stops on
// both, so that these rows read the same as the whole ledger.
export function freeWindowOf(rows, account, now = Date.now(), win = FREE_WINDOW_AI) {
  const mine = (Array.isArray(rows) ? rows : []).filter(
    (r) =>
      r?.provider === win.provider &&
      String(r.providerAccount ?? "").trim().toLowerCase() === String(account ?? "").trim().toLowerCase() &&
      typeof r.model === "string" &&
      windowModel(r.model, win) &&
      r.t,
  )
  if (!mine.length) return null

  const at = (r) => {
    const t = Date.parse(r.t)
    return Number.isFinite(t) ? t : 0
  }
  const counted = (r) => (r.in ?? 0) + (r.cache_read ?? 0) + (r.out ?? 0)
  // two rows a day apart: the first of them opened a window that has ended by
  // the second. Written as a function so that no minifier folds the
  // subtraction into the comparison.
  const apart = (a, b) => a - b >= FREE_WINDOW_SPAN

  // a refusal names the end of the window it refused in
  const edges = []
  for (const r of mine) {
    if (Number(r.status) !== 429) continue
    const t = resetOf(r)
    if (Number.isFinite(t)) edges.push(t)
  }
  edges.sort((a, b) => a - b)

  const answered = mine.filter((r) => Number(r.status) === 200 && at(r) > 0).sort((a, b) => at(a) - at(b))
  if (!answered.length) return null

  const head = (from) => {
    let start = null
    let used = 0
    let edge = 0 // the refusals already read
    for (let i = from; i < answered.length; i++) {
      const r = answered[i]
      const t = at(r)
      // every refusal this row's window ended at closes it
      while (edge < edges.length && edges[edge] <= t) {
        start = null
        used = 0
        edge++
      }
      if (start === null) start = t
      else if (apart(t, start)) {
        start = t
        used = 0
      }
      used += counted(r)
    }
    return start === null ? null : { start, used }
  }

  // The rows may begin before the window now: ledgerBack goes a day past
  // the edge it stops at, so the run of rows that opens a window can start a
  // day after the first row kept. That window opens at a row with no answered
  // row of this account's within a day before it — where the chain is read
  // from. Read from the first row kept, the chain would begin shifted, a day
  // early: every window after it, the card with it.
  let w = null
  for (let i = 0; i < answered.length; i++) {
    if (i && !apart(at(answered[i]), at(answered[i - 1]))) continue
    const h = head(i)
    if (h === null) continue
    if (h.start + FREE_WINDOW_SPAN <= now) continue // lapsed before now
    w = h
    break
  }
  const start = w?.start
  const used = w?.used
  if (!(start > 0)) return null

  const end = start + FREE_WINDOW_SPAN
  if (now >= end) return null // lapsed: nothing is exhausted, a new window opens on the next request

  const card = (amount, resetsAt, refused) => windowCard(win, amount, resetsAt, refused)

  // A refusal still in force is exact: the account is spending this window
  // from elsewhere too, so the sum undercounts it, and the refusal is the
  // answer the vendor would give again. Its reset is the window's end,
  // named by the vendor rather than derived from start.
  let live = null
  for (const r of mine) {
    if (Number(r.status) !== 429) continue
    const t = resetOf(r)
    if (!Number.isFinite(t) || t <= now || t <= start) continue
    if (live === null || t > live) live = t
  }
  if (live !== null) return card(0, live, true)

  // the build's sum is not shown, only the vendor's refusal (CN_WINDOWS)
  if (win.refusedOnly) return null
  return card(used, end, false)
}

// windowCard is a window's card: the sum of a window open now (amount, its
// end resetsAt), or the vendor's refusal (refused, resetsAt the reset it
// named), which says no count.
export function windowCard(win, amount, resetsAt, refused) {
  return {
    name: (refused && win.refusedName) || win.name,
    // A refusal is the vendor's word that the window is spent, and says
    // nothing of a count: the card says 100% used and when WorkBuddy said it
    // resets, with no tokens. It used to say the cap as its count,
    // "200,000,000 / 200,000,000" under "(est.)", a number nothing measured,
    // which read as magpie's estimate gone wrong (wsyfree on X).
    ...(refused
      ? { used: 100, display: "" }
      : {
          used: Math.min(100, (100 * amount) / win.cap),
          amount,
          limit: win.cap,
          unit: win.unit,
          display: `${tokensShort(amount)} / ${win.short}`,
        }),
    resetsAt: new Date(resetsAt).toISOString(),
    span: FREE_WINDOW_SPAN / 1000,
    // the window's own model and the ids that share it, so magpie's exact
    // match finds every id it limits
    models: [win.model, ...win.aliases],
    // the ledger's sum is an estimate, shown and set aside; the vendor's
    // refusal is the one that stops the model (see the window above). The
    // China build's with CN_ESTIMATE on is routed on: the user's switch
    // says the ledger is the account's whole spending
    ...(refused ? { refused: true } : win.routed ? {} : { aside: true }),
  }
}

// routedWindowOf is the China build's window with CN_ESTIMATE on: a card
// whatever the ledger holds, so that the switch reads as on. The window
// open now is freeWindowOf's (its start the first request answered after
// the last window ended, its end that + 24h, a refusal's reset winning);
// with none open, a refusal whose reset is still ahead is the card, and
// else nothing is spent yet: 0, with no end, as the next request opens it.
// rows null is a ledger that could not be read: the count is unknown, said
// as a card with no share, never as 0 used (which routing would spend on).
export function routedWindowOf(rows, account, now = Date.now(), win) {
  if (!Array.isArray(rows)) {
    return { name: win.name, display: "?", models: [win.model, ...win.aliases], aside: true }
  }
  const open = freeWindowOf(rows, account, now, win)
  if (open) return open
  let live = null
  for (const r of rows) {
    if (r?.provider !== win.provider || r.providerAccount !== account || !windowModel(r.model, win)) continue
    if (Number(r.status) !== 429) continue
    const t = resetOf(r)
    if (Number.isFinite(t) && t > now && (live === null || t > live)) live = t
  }
  if (live !== null) return windowCard(win, 0, live, true)
  const { resetsAt, ...idle } = windowCard(win, 0, now, false)
  return idle
}

// tokensShort says a token count small: 11.9M, 812k. The credits card's
// compact() (2 decimals, credited to credits) reads a token count badly.
export function tokensShort(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`
  return String(Math.round(n))
}

// ledgerHeld is what the ledger has been read for, per file, build and
// model: every account's rows at once, and how far into the file they go.
// The ledger is only ever appended to, so a file that has grown is read on
// from where the last read stopped, and only the new lines are decoded.
//
// Reading the ledger whole was 48 ms on 2026-10-21 (10.3 MiB, 17925 lines:
// 6.4 ms to read, 32.8 ms to JSON.parse, 8 ms to find the window), spent
// synchronously on the plugin host's thread every time a panel opened or a
// card was asked about, which is what made the free-token window feel slow
// beside the credits, whose reading is a network call and so blocks nothing.
// A heavy ledger runs to hundreds of MiB, so the read starts at the end.
//
// Through 0.2.56 the rows held were one account's, read from the file's end
// for that account alone, and any call appended to the ledger dropped them.
// A server with ten-odd accounts at ~9 requests a second (plugins#2114, a
// 990 MB ledger) read the whole file once per account per usage poll, on
// the host's one thread, holding every decoded line: magpie-bun went to
// 2.5 GB and the machine swapped until it froze. Now one read takes every
// account's rows, each kept as the few fields the window is counted from,
// a call appended costs the bytes it added, and a long read gives the
// thread back every few MiB.
//
// A read for an earlier instant keeps all the rows a read for a later one
// would — the bounds are only further back, and an edge is the same time in
// either — so the rows held over answer for the later one too: freeWindowOf
// is what decides with its own now.
export const ledgerHeld = new Map()
// ledgerReading is the reads under way, so that the usage polls of several
// accounts at once read the ledger once
export const ledgerReading = new Map()
// ledgerReads counts the reads that start over, for a test
export const ledgerReads = { count: 0, appended: 0 }

// routingParsed is the WorkBuddy refusals read from a routing file, keyed by
// that file, provider and model. The
// usage ledger beside it changes on every request; the routing files need not
// be read — least of all the gzip days — merely because usage did.
export const routingParsed = new Map()
export const routingReads = { count: 0 }

// freeWindowLedger is the ledgers looked for, in magpie's own folder order
// (appdir.Config()): the plugin host runs in that folder — the portable
// data folder when magpie runs portable, $XDG_CONFIG_HOME/magpie when that
// is set, ~/.config/magpie otherwise — so its cwd answers first; the other
// two are named as well, for a plugin asked outside the host. The first
// readable ledger wins: a stale copy in a folder magpie does not use must
// not hide the live one.
//
// $XDG_CONFIG_HOME counts only when it is absolute, as appdir.rooted has it:
// an empty or relative value is not where magpie keeps its ledger.
export function freeWindowLedger(cwd = process.cwd(), env = process.env, home = homedir()) {
  const dirs = [cwd]
  if (env.XDG_CONFIG_HOME && isAbsolute(env.XDG_CONFIG_HOME)) dirs.push(join(env.XDG_CONFIG_HOME, "magpie"))
  if (home) dirs.push(join(home, ".config", "magpie"))
  return dirs.map((d) => join(d, "usage.jsonl"))
}

// freeWindowRouting is the trace files a window can need, from the same root
// as the ledger. Magpie writes one plain file a day and gzips the days before,
// so only the local dates a 24h window and its lead can reach are named:
// three, from the day two days back through today. A busy day goes on past
// 256 MB in numbered files (2026-11-13.1.jsonl, magpie 5d93f6b3), each
// gzipped in turn, and every one of them is that day's too (#1077).
export function freeWindowRouting(base, now = Date.now()) {
  const days = new Set()
  for (let at = new Date(now); days.size < 3; at.setDate(at.getDate() - 1)) {
    days.add(`${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`)
  }
  let names
  try {
    names = readdirSync(join(base, "routing"))
  } catch {
    return []
  }
  const found = []
  for (const day of days) {
    const of = []
    for (const name of names) {
      const m = /^(?:\.(\d+))?\.jsonl(\.gz)?$/.exec(name.startsWith(day) ? name.slice(day.length) : "")
      if (m) of.push({ name, n: Number(m[1] ?? 0), gz: m[2] ? 1 : 0 })
    }
    of.sort((a, b) => a.n - b.n || a.gz - b.gz)
    for (const { name } of of) found.push(join(base, "routing", name))
  }
  return found
}

// restIdentity reads the gateway rest key's exact shape,
// workbuddy@<account>/<model>: the provider must be this build's whole name,
// the model starts at the last slash, and the account is everything before it,
// so an account may itself contain @ or /.
export function restIdentity(rest, win) {
  if (typeof rest?.key !== "string") return null
  if (!rest.key.startsWith(win.provider + "@")) return null
  const tail = rest.key.slice(win.provider.length + 1)
  const modelAt = tail.lastIndexOf("/")
  if (modelAt <= 0 || modelAt === tail.length - 1) return null
  const model = tail.slice(modelAt + 1)
  return windowModel(model, win) ? { account: tail.slice(0, modelAt), model } : null
}

// routingRefusals turns a routing trace's failed WorkBuddy attempts into the
// same shape as a usage row, so freeWindowOf can read the vendor reset an
// ordinary usage read never saw. An attempt is named either by order[]'s who
// or, when the gateway rest carries a reset, by rest.key's account and model;
// keyed accounts are compared case-insensitively, and an order's spelling is
// kept. Where both name different accounts the attempt is left out rather
// than guessed onto one of them.
export function routingRefusals(win, text) {
  const rows = []
  for (const line of text.split("\n")) routingRefusal(win, line, rows)
  return rows
}

// routingRefusal adds one trace line's refusals to rows. Only a line that
// names a 429 and this build is decoded.
export function routingRefusal(win, line, rows) {
  if (!/"status"\s*:\s*429/.test(line)) return
  if (!line.includes(win.provider)) return
  let event
  try {
    event = JSON.parse(line)
  } catch {
    return
  }
  const orders = Array.isArray(event?.order) ? event.order : []
  const named = new Map()
  const ambiguous = new Set()
  for (const order of orders) {
    if (order?.provider !== undefined && order.provider !== win.provider) continue
    if (typeof order.id !== "string" || typeof order.who !== "string") continue
    if (ambiguous.has(order.id)) continue
    const was = named.get(order.id)
    if (was === undefined) named.set(order.id, order.who)
    else if (was.toLowerCase() !== order.who.toLowerCase()) {
      named.delete(order.id)
      ambiguous.add(order.id)
    }
  }
  for (const attempt of Array.isArray(event?.tries) ? event.tries : []) {
    if (Number(attempt?.status) !== 429) continue
    if (attempt.provider !== undefined && attempt.provider !== win.provider) continue
    if (!windowModel(attempt.model, win)) continue
    const error = typeof attempt.error === "string" ? attempt.error : typeof attempt.error?.message === "string" ? attempt.error.message : ""
    const keyed = restIdentity(attempt.rest, win)
    let reset = windowReset(error)
    let restUntil = NaN
    if (!Number.isFinite(reset)) {
      restUntil = keyed && attempt.rest.by === "resets" ? Date.parse(typeof attempt.rest.until === "string" ? attempt.rest.until : "") : NaN
      if (Number.isFinite(restUntil)) reset = restUntil
    }
    if (!Number.isFinite(reset)) continue
    const ordered = named.get(String(attempt.id ?? ""))
    if (ordered !== undefined && keyed && ordered.toLowerCase() !== keyed.account.toLowerCase()) continue
    const account = ordered ?? keyed?.account
    if (typeof account !== "string" || !account) continue
    const keyedOnly = ordered === undefined
    rows.push({
      provider: win.provider,
      providerAccount: account,
      model: attempt.model,
      t: attempt.start ?? event?.time,
      status: 429,
      err: error,
      ...(keyedOnly ? { keyedOnly: true } : {}),
      ...(Number.isFinite(windowReset(error)) ? {} : { restUntil }),
    })
  }
}

// ROUTING_LINE_MAX is the longest trace line read; a longer one is passed
// over. A refusal's line is a few KiB, and the longest line of a 520 MB day
// was 88 KiB (#1077).
export const ROUTING_LINE_MAX = 4 << 20

// routingLines calls each with every whole line of a routing trace, from
// byte `from` of a plain file on, unzipped as it is read when compressed.
// Only a chunk and one line are ever held, never the file: a busy day's .gz
// unzipped to 520 MB, and reading it whole took the plugin host past 1 GB
// on a 2 GB machine, where the kernel killed it and every request in flight
// with it (#1077). It resolves to the offset just past a plain file's last
// newline, where a later read goes on: a last line with none yet may be
// half written. A .gz's last line is passed whole, as magpie's own reader
// takes it. A read that fails part way resolves to how far it got, the
// lines before kept.
export async function routingLines(path, compressed, from, each) {
  let offset = from
  let ok = true
  let line = [] // the pieces of the line being read, while it fits
  let lineBytes = 0
  const add = (piece) => {
    if (lineBytes + piece.length <= ROUTING_LINE_MAX) line.push(piece)
    else line = null
    lineBytes += piece.length
  }
  const done = () => {
    if (line && lineBytes) each(Buffer.concat(line, lineBytes).toString("utf8"))
    offset += lineBytes
    line = []
    lineBytes = 0
  }
  const file = createReadStream(path, compressed ? undefined : { start: from })
  const stream = compressed ? file.pipe(createGunzip()) : file
  if (compressed) file.on("error", (e) => stream.destroy(e))
  try {
    for await (const chunk of stream) {
      let start = 0
      for (let nl = chunk.indexOf(10); nl !== -1; nl = chunk.indexOf(10, start)) {
        add(chunk.subarray(start, nl))
        done()
        offset++
        start = nl + 1
      }
      if (start < chunk.length) add(chunk.subarray(start))
    }
    if (compressed) done()
  } catch {
    ok = false
    file.destroy()
    stream.destroy()
  }
  return { offset, ok }
}

// routingReading is the reads under way, so that two usage reads at once
// read a trace once.
export const routingReading = new Map()

export async function readRoutingRefusals(path, compressed, win) {
  let st
  try {
    st = statSync(path)
  } catch {
    return []
  }
  const key = `${path}|${win.provider}|${win.model}`
  const held = routingParsed.get(key)
  const fingerprint = `${st.mtimeMs}:${st.size}`
  if (held?.fingerprint === fingerprint) return held.rows
  const going = routingReading.get(key)
  if (going) return going
  const read = (async () => {
    routingReads.count++
    // magpie only appends to a day's plain file, so one that has grown is
    // read on from where the last read stopped; one that shrank or kept its
    // size was written anew, and is read whole
    const grown = !compressed && held && held.ino === st.ino && st.size > held.size
    const rows = grown ? [...held.rows] : []
    const { offset, ok } = await routingLines(path, compressed, grown ? held.offset : 0, (line) => routingRefusal(win, line, rows))
    if (ok) routingParsed.set(key, { key, path, fingerprint, size: st.size, ino: st.ino, offset, rows })
    else if (held) routingParsed.delete(key)
    return rows
  })()
  routingReading.set(key, read)
  try {
    return await read
  } finally {
    routingReading.delete(key)
  }
}

export async function routingRefusalRows(path, compressed, now, account, win = FREE_WINDOW_AI, text) {
  const parsed = text === undefined ? await readRoutingRefusals(path, compressed, win) : routingRefusals(win, text)
  const rows = []
  const oldest = now - 2 * FREE_WINDOW_SPAN
  for (const attempt of parsed) {
    const t = Date.parse(attempt.t)
    if (!Number.isFinite(t) || t < oldest || t > now) continue
    if (attempt.providerAccount.toLowerCase() !== account.toLowerCase()) continue
    rows.push({ ...attempt, providerAccount: attempt.keyedOnly ? account : attempt.providerAccount })
  }
  return rows
}

// freeWindowRows reads magpie's usage ledger for account, oldest row first.
// null when no ledger can be read: the window is then left unknown rather
// than guessed.
//
// The ledger is appended to a line at a time, so a read that lands while a
// call is being written can catch that line half-written. Only the last
// line can be torn that way (everything before it was written whole), and
// only it is passed over in silence. A whole line in the middle that won't
// decode is a real fault — a truncated file, a writer that lost a record —
// and is said aloud, because passing it over quietly is how a window goes
// missing with nothing to point at: on 2026-10-21 a restart caught the
// ledger mid-write, the one row holding the free window's start was
// dropped without a word, and the panel showed no window at all until the
// next read happened to succeed.
export async function freeWindowRows(account, now = Date.now(), cwd = process.cwd(), env = process.env, home = homedir(), win = FREE_WINDOW_AI) {
  if (!account) return null
  let found = null
  for (const path of freeWindowLedger(cwd, env, home)) {
    try {
      const st = statSync(path)
      if (!st.size) continue
      if (!found || st.mtimeMs > found.st.mtimeMs || (st.mtimeMs === found.st.mtimeMs && st.size > found.st.size)) found = { path, st }
    } catch {}
  }
  if (!found) return null
  const { path, st } = found
  let held
  try {
    held = await freeWindowIndex(path, st, now, win)
  } catch {
    return null
  }
  const own = held.rows.get(ledgerKey(win, account)) ?? []
  const routes = freeWindowRouting(dirname(path), now)
  const current = new Set(routes)
  for (const [key, held] of routingParsed) if (!current.has(held.path)) routingParsed.delete(key)
  const refused = []
  for (const route of routes) refused.push(...(await routingRefusalRows(route, route.endsWith(".gz"), now, account, win)))
  // each row's time read once, not at every comparison: an account a server
  // spends on all day has tens of thousands of rows
  const a = own.map((r) => [Date.parse(r.t), r]), b = refused.map((r) => [Date.parse(r.t), r])
  a.sort((x, y) => x[0] - y[0])
  b.sort((x, y) => x[0] - y[0])
  const out = []
  for (let i = 0, j = 0; i < a.length || j < b.length;) out.push(i < a.length && (j >= b.length || a[i][0] <= b[j][0]) ? a[i++][1] : b[j++][1])
  return out
}

// LEDGER_T is where a row's time sits: "t" is among the first keys
// usage.Record writes, within this many bytes of the line's start, so every
// line's time is read without decoding the line — most of a ledger's lines
// belong to another provider, or to this account and out of reach.
export const LEDGER_T = /"t"\s*:\s*"([^"]{10,64})"/

// LEDGER_ACCOUNT finds the account a line was written under, before the line
// is decoded. usage.Record writes providerAccount second.
export const LEDGER_ACCOUNT = /"providerAccount"\s*:\s*"([^"]{0,256})"/

// rowTime is the instant a line is written at, from that "t", or NaN.
export function rowTime(line) {
  const m = LEDGER_T.exec(line)
  return m ? Date.parse(m[1]) : NaN
}

// LEDGER_REPORTED finds what a client reported: POST /v1/magpie/usage/requests
// (#1874) appends a client's own calls to the same ledger, with the time the
// client gives them, and a past time is kept on purpose so history can be
// backfilled (docs/integrating.md). Such a row is written at the end of the
// file and dated anywhere, so it says nothing about where the file's own
// records have got to — magpie's index leaves it out of firstOwn for the same
// reason (log_index.go). It never carries providerAccount, being not in
// ingestFields, so it is never a row of this account either.
export const LEDGER_REPORTED = /"source"\s*:\s*"reported"/

// rowReported is whether a line is one a client reported rather than one
// magpie wrote when it happened.
export function rowReported(line) {
  return LEDGER_REPORTED.test(line)
}

// rowAccount is the account a line was written under, or null when the line
// names none (another record, or one cut short).
export function rowAccount(line) {
  const m = LEDGER_ACCOUNT.exec(line)
  if (!m) return null
  try {
    return JSON.parse(`"${m[1]}"`)
  } catch {
    return null
  }
}

// ofAccount is whether a row belongs to the chain read for account: this
// account's own row of the window's model, either id. A refusal of another
// account's, of the other build, or of another model says nothing about
// where this chain opens.
export function ofAccount(row, account, win = FREE_WINDOW_AI) {
  return (
    row?.provider === win.provider &&
    row.providerAccount === account &&
    typeof row.model === "string" &&
    windowModel(row.model, win)
  )
}

// readLedgerTail is ledgerBack (which see) for one account and window,
// read through at once: a test's way in.
export function readLedgerTail(path, st, now, chunks, account, win = FREE_WINDOW_AI) {
  return drained(ledgerBack(path, st, now, [win], account, chunks), (got) => ({ rows: got.rows.get(ledgerKey(win, account)) ?? [], bad: got.bad }))
}

// drained runs a reader to its end at once, for a test
export function drained(reader, then) {
  for (;;) {
    const step = reader.next()
    if (step.done) return then(step.value)
  }
}

// LEDGER_TRACKS are the windows the ledger is read for, all in one read
export const LEDGER_TRACKS = [FREE_WINDOW_AI, ...CN_WINDOWS]

export function trackOf(win) {
  return `${win.provider}|${win.model}`
}

export function ledgerKey(win, account) {
  return `${trackOf(win)}\n${String(account ?? "").trim().toLowerCase()}`
}

// ledgerLine is the account a line can be a row of one of tracks for, read
// without decoding it: its account, when it names a track's provider and
// model. Go writes neither with an escape in it. null for any other line.
export function ledgerLine(line, tracks) {
  const account = rowAccount(line)
  if (account === null) return null
  for (const win of tracks) {
    if (!line.includes(win.provider)) continue
    if (line.includes(win.model) || win.aliases.some((alias) => line.includes(alias))) return account
  }
  return null
}

// ledgerRow is the few fields of a row the window is counted from: the
// three counts summed into in, and a refusal's words, which name its reset.
// A decoded line holds every field of the call — its price, conversation,
// client and error text — and a server's ledger holds millions of them.
export const ledgerModels = new Map()
export function ledgerRow(row, win, account) {
  let model = ledgerModels.get(row.model)
  if (model === undefined) {
    model = row.model
    if (ledgerModels.size < 64) ledgerModels.set(model, model)
  }
  const kept = {
    provider: win.provider,
    providerAccount: account,
    model,
    t: row.t,
    status: row.status,
    in: (row.in ?? 0) + (row.cache_read ?? 0) + (row.out ?? 0),
  }
  if (Number(row.status) === 429) {
    if (row.err) kept.err = row.err
    if (row.restUntil !== undefined) kept.restUntil = row.restUntil
  }
  return kept
}

// ledgerOf decodes line as a row of one of tracks for account, or answers
// null for a line of no window's; undefined is a line that would not decode.
export function ledgerOf(line, account, tracks) {
  let row
  try {
    row = JSON.parse(line)
  } catch {
    return undefined
  }
  for (const win of tracks) if (ofAccount(row, account, win)) return { win, row: ledgerRow(row, win, account) }
  return null
}

// ledgerBack decodes the ledger from its end backwards, every account's rows
// of each of tracks at once (or only's alone), and stops where each chain can
// still be read from. chunks is a test's way of counting reads; nothing else
// passes it. It yields after every chunk, so that a read of a large ledger
// can give the thread back (freeWindowIndex), and returns the rows of each
// track and account oldest first, the lines that would not decode, and the
// offset the file is read on from when it grows.
//
// Why it cannot stop at 48h: the window is a chain — each one starts at the
// first request answered after the previous one ended — so where the window
// now began depends on every window before it. A first row that is not an
// edge opens the window in the middle of a real one and every window after
// it is shifted: 4% on an account two hours from its cap, or 100% on one
// still served, which routing would then pass over. So the read goes back
// until the rows it keeps read the window now as the whole ledger does:
//
//   - a refusal of this account's, whose reset can be read: the window it
//     named ended there, and the next request opened another;
//   - a gap of 24h or more between two of this account's answered rows: the
//     window holding the earlier one has ended by then, and the later one
//     opens one;
//   - and with neither, it reads to the file's start, where the chain has no
//     earlier window to be shifted by.
//
// Each edge is passed by a day (FREE_WINDOW_LEAD), the window opening at the
// request after it, minutes to hours into the day.
//
// Two bounds keep that from being a whole file, and neither depends on how
// busy an account is:
//
//   - the ledger is appended in time order, so a line whose time is under an
//     account's edge — of whatever provider, of whatever account — ends that
//     account's read;
//   - a read that is past now - 24h with no answered free-model row of an
//     account has nothing to report for it: the window has lapsed, and
//     freeWindowOf says null. Its read stops there rather than going on to
//     the edges, and an account first met under that line is not read at
//     all. Should it be used again, the ledger has a day's gap before its
//     next row, which opens a window of its own.
//
// The whole read stops once it is past now - 24h and every account's read
// has stopped.
//
// Every line's time is read from its "t" before the line is decoded, so a
// line of another provider, model or finished account costs a match or two
// and no JSON.parse.
//
// What is not covered: magpie's providerAccount is the account's label, and a
// label two accounts share gets its slot added to it (pluginLabels,
// plugin_accounts.go). The label then no longer equals the accountId rows are
// written under, no row is found for this account at all, and the card
// reports no free window.
export function readAt(fd, buf, len, pos) {
  let got = 0
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, pos + got)
    if (n <= 0) break
    got += n
  }
  return got
}

export function* ledgerBack(path, st, now, tracks, only, chunks) {
  const CHUNK = 1 << 16
  const lapsed = now - FREE_WINDOW_SPAN // a read past this holds no window now
  const fd = openSync(path, "r")
  try {
    // A ledger whose last byte does not end a line has a call being written
    // at its end. That line is passed over, and read whole from where it
    // starts (offset) once it ends.
    let end = st.size
    if (end > 0) {
      const one = Buffer.allocUnsafe(1)
      if (readAt(fd, one, 1, end - 1) !== 1 || one[0] !== 0x0a) end = lineStart(fd, end)
    }
    const offset = end
    const reads = new Map() // each track and account's read
    const live = new Map() // how many reads of each account are not stopped
    let active = 0
    let past = false // past now - 24h
    let bound = 0 // the highest edge of a read not stopped yet
    let bad = 0
    const open = (win, account) => {
      const read = { win, account, edge: pinning(), reach: 0, answered: false, done: false, rev: [] }
      reads.set(ledgerKey(win, account), read)
      live.set(account, (live.get(account) ?? 0) + 1)
      active++
      return read
    }
    const stop = (read) => {
      read.done = true
      live.set(read.account, live.get(read.account) - 1)
      active--
    }
    if (only !== undefined) for (const win of tracks) open(win, only)

    // one line, latest first: false when the whole read is done
    const take = (line) => {
      if (!line.trim()) return true
      const t = rowTime(line)
      // Under an edge or the bound, by time alone: nothing below it can be
      // kept, whatever wrote it — but a line a client reported is dated
      // where the client's call happened, not where the file has got to.
      if (Number.isFinite(t) && !rowReported(line)) {
        if (t < bound) {
          bound = 0
          for (const read of reads.values()) {
            if (read.done || !read.reach) continue
            if (t < read.reach) stop(read)
            else bound = Math.max(bound, read.reach)
          }
        }
        // A day back: an account with nothing answered and no edge in reach
        // is spending no window now, and nothing below can open one
        if (!past && t < lapsed) {
          past = true
          for (const read of reads.values()) if (!read.done && !read.reach && !read.answered) stop(read)
        }
        if (past && !active) return false
      }
      const account = ledgerLine(line, tracks)
      if (account === null) return true
      if (only !== undefined && account !== only) return true
      if (past && !live.get(account)) return true
      const got = ledgerOf(line, account, tracks)
      if (got === undefined) {
        bad++
        return true
      }
      if (got === null) return true
      let read = reads.get(ledgerKey(got.win, account))
      if (!read) {
        if (past) return true
        read = open(got.win, account)
      }
      if (read.done) return true
      read.rev.push(got.row)
      if (Number(got.row.status) === 200) read.answered = true
      if (!read.reach) {
        read.reach = read.edge(got.row)
        if (read.reach) bound = Math.max(bound, read.reach)
      }
      return true
    }

    // Lines are cut from bytes, not text, so that a character split across
    // two chunks is decoded whole.
    let pos = end
    let carry = Buffer.alloc(0)
    let going = true
    while (pos > 0 && going) {
      const len = Math.min(CHUNK, pos)
      pos -= len
      const buf = Buffer.allocUnsafe(len)
      const n = readAt(fd, buf, len, pos)
      if (!n) break
      if (n < len) pos += n
      if (chunks) chunks(1)
      const data = carry.length ? Buffer.concat([buf.subarray(0, n), carry]) : buf.subarray(0, n)
      const first = pos > 0 ? data.indexOf(0x0a) : -1
      // the first line is begun in an earlier chunk, all but at the file's start
      if (pos > 0 && first < 0) {
        carry = data.length > (4 << 20) ? Buffer.alloc(0) : data
        continue
      }
      carry = pos > 0 ? Buffer.from(data.subarray(0, first)) : Buffer.alloc(0)
      const lines = data.toString("utf8", first + 1).split("\n")
      for (let i = lines.length - 1; i >= 0 && going; i--) going = take(lines[i])
      if (going) yield
    }

    const rows = new Map()
    for (const [key, read] of reads) rows.set(key, read.rev.reverse())
    return { rows, bad, offset }
  } finally {
    closeSync(fd)
  }
}

// ledgerOn decodes what was appended to the ledger from offset to size, every
// account's rows of each of tracks, onto rows. It yields after every chunk,
// and returns where the next read goes on from: the start of a line still
// being written.
export function* ledgerOn(path, offset, size, tracks, rows) {
  const CHUNK = 1 << 20
  const fd = openSync(path, "r")
  let bad = 0
  try {
    let pos = offset
    let carry = Buffer.alloc(0)
    while (pos < size) {
      const len = Math.min(CHUNK, size - pos)
      const buf = Buffer.allocUnsafe(len)
      const n = readAt(fd, buf, len, pos)
      if (n <= 0) break
      const from = pos - carry.length // where data starts in the file
      const data = carry.length ? Buffer.concat([carry, buf.subarray(0, n)]) : buf.subarray(0, n)
      pos += n
      const end = data.lastIndexOf(0x0a)
      if (end < 0) {
        carry = Buffer.from(data)
        continue
      }
      for (const line of data.toString("utf8", 0, end).split("\n")) {
        if (!line.trim()) continue
        const account = ledgerLine(line, tracks)
        if (account === null) continue
        const got = ledgerOf(line, account, tracks)
        if (got === undefined) {
          bad++
          continue
        }
        if (got === null) continue
        const key = ledgerKey(got.win, account)
        let own = rows.get(key)
        if (!own) rows.set(key, (own = []))
        own.push(got.row)
      }
      carry = Buffer.from(data.subarray(end + 1))
      offset = from + end + 1
      yield
    }
    return { offset, bad }
  } finally {
    closeSync(fd)
  }
}

// ledgerPrune drops the rows of a chain under where it is read from (pinned),
// once it has doubled since the last time: the rows a read from the file's
// end would keep, so that an index read on for weeks holds days of rows.
// LEDGER_PRUNE.least is the rows a chain grows by before the first time; a
// test lowers it.
export const LEDGER_PRUNE = { least: 4096 }
export function ledgerPrune(held) {
  for (const [key, own] of held.rows) {
    const was = held.pruned.get(key) ?? 0
    if (own.length < 2 * was + LEDGER_PRUNE.least) continue
    const account = key.slice(key.indexOf("\n") + 1)
    const reach = pinned([...own].reverse(), account)
    const kept = reach ? own.filter((r) => !(Date.parse(r.t) < reach)) : own
    held.rows.set(key, kept)
    held.pruned.set(key, kept.length)
  }
}

// freeWindowIndex is the ledger at path read for win's track, as far as the
// file goes now: read on from where it stopped while the file has only
// grown, and read again from its end when it was replaced, cut or written
// over. A read already under way is shared. Its reads give the thread back
// every few MiB.
export async function freeWindowIndex(path, st, now, win) {
  const tracks = LEDGER_TRACKS.some((w) => trackOf(w) === trackOf(win)) ? LEDGER_TRACKS : [win]
  const key = tracks === LEDGER_TRACKS ? path : `${path}|${trackOf(win)}`
  const going = ledgerReading.get(key)
  if (going) return going
  const read = (async () => {
    const held = ledgerHeld.get(key)
    const step = async (reader) => {
      let n = 0
      for (;;) {
        const next = reader.next()
        if (next.done) return next.value
        if (++n % 64 === 0) await new Promise((resolve) => setImmediate(resolve))
      }
    }
    const said = (bad) => {
      if (!bad) return
      console.error(
        `workbuddy: ${bad} whole line${bad === 1 ? "" : "s"} of ${path} could not be decoded ` +
          `(not the last line, so not a write in progress); the free-token window may read short`,
      )
    }
    if (held && held.ino === st.ino && st.size >= held.offset && lastByte(path, held.offset) === held.last) {
      if (st.size === held.offset) return held
      ledgerReads.appended++
      const got = await step(ledgerOn(path, held.offset, st.size, held.tracks, held.rows))
      held.offset = got.offset
      held.last = lastByte(path, got.offset)
      said(got.bad)
      ledgerPrune(held)
      return held
    }
    ledgerReads.count++
    const got = await step(ledgerBack(path, st, now, tracks, undefined, undefined))
    said(got.bad)
    const fresh = { ino: st.ino, offset: got.offset, last: lastByte(path, got.offset), tracks, rows: got.rows, pruned: new Map() }
    for (const [k, own] of fresh.rows) fresh.pruned.set(k, own.length)
    ledgerHeld.delete(key)
    ledgerHeld.set(key, fresh)
    // a ledger in another folder (a test's, or magpie's after a move) is
    // let go of once a few more are held
    while (ledgerHeld.size > 4) ledgerHeld.delete(ledgerHeld.keys().next().value)
    return fresh
  })()
  ledgerReading.set(key, read)
  try {
    return await read
  } finally {
    ledgerReading.delete(key)
  }
}

// lineStart is where the line that ends at end begins: just past the
// newline before it, or the file's start.
export function lineStart(fd, end) {
  const CHUNK = 1 << 16
  let pos = end
  while (pos > 0) {
    const len = Math.min(CHUNK, pos)
    pos -= len
    const buf = Buffer.allocUnsafe(len)
    const n = readAt(fd, buf, len, pos)
    if (n < len) return 0
    const nl = buf.lastIndexOf(0x0a)
    if (nl >= 0) return pos + nl + 1
  }
  return 0
}

// lastByte is the byte before offset in the file, which a file that has
// only grown still has: -1 at the file's start or when it cannot be read.
export function lastByte(path, offset) {
  if (!(offset > 0)) return -1
  try {
    const fd = openSync(path, "r")
    try {
      const one = Buffer.allocUnsafe(1)
      return readAt(fd, one, 1, offset - 1) === 1 ? one[0] : -1
    } finally {
      closeSync(fd)
    }
  } catch {
    return -1
  }
}

// pinned is where the chain of account's own rows (latest first) is read
// from: the time below which nothing is kept. 0 while the rows say nothing
// about it yet, and the read then goes to the file's start.
//
// A row whose time cannot be read is passed over rather than ending the
// chain there: one corrupt line used to cut it wherever it sat.
export function pinned(rows, account) {
  // Use the same streaming rule as ledgerBack so pruning and reading can
  // never disagree about which edge is the newest.
  const step = pinning()
  for (const row of rows) {
    const reach = step(row)
    if (reach) return reach
  }
  return 0
}

// pinning is pinned read a row at a time: it is handed the account's own
// rows latest first, as ledgerBack reads them, and answers each with what
// pinned would answer for every row handed so far — in constant time.
//
// The ledger's reader used to call pinned on its whole chain after each row, and
// pinned walks the chain, so a chain with no edge in it cost the square of
// its rows: 10.5 s for 16,000 rows on mote, a minute and more for an account
// a server spends on all day (a call a minute is 43,000 rows in a month).
// That ran on the plugin host's one thread at every usage read, and the
// ledger changes with every call, so nothing held it over: the host sat at
// 99% CPU and every session through it stalled (xmoon76 on Discord, the
// China build's window being read since 0.2.12).
//
// It holds because the rows only ever grow at their oldest end, and pinned
// was asked only while it answered 0 — no readable refusal and no day's gap
// among the rows so far — so the one new thing a row can bring is:
//
//   - a refusal with a readable reset: the newest such is the first read,
//     and pinned answers it whatever else the rows hold, once a row that is
//     not a refusal follows (the reader asked pinned for those alone);
//   - a day's gap between it and the oldest answered row before it, the only
//     pair of answered rows not already looked at. pinned answers that with
//     the older row of the pair, this one.
export function pinning() {
  let denied = null // the newest readable refusal's reset
  let oldest = null // the oldest answered row's time so far
  return (row) => {
    const status = Number(row?.status)
    if (status === 429) {
      if (denied === null) {
        const reset = resetOf(row)
        if (Number.isFinite(reset)) denied = reset
      }
      return 0
    }
    if (denied !== null) return denied - FREE_WINDOW_LEAD
    if (status !== 200) return 0
    const t = Date.parse(row?.t)
    if (!Number.isFinite(t)) return 0
    if (oldest !== null && oldest - t >= FREE_WINDOW_GAP) return t - FREE_WINDOW_LEAD
    oldest = t
    return 0
  }
}

// _internal is where these are handed to a test: magpie's host calls every
// exported function of a plugin as one of its own factories (host.js,
// servers()), so freeWindowRows et al. must not be exports of the plugin.

// usageOf is the account's credits, from its resource summary: the plan's
// credits used against what the cycle grants, as magpie's built-in said —
// the count itself too (amount of limit, in credits), for magpie to say it
// as used or left beside the share (magpie#659). The free plan is said as a
// plan: "Free" alone beside the account read as the model being free, and
// routing as preferring it for that (#337).
//
// A package with no CycleTotalCapacity has no denominator: it is sent as
// magpie's balance-shaped window (#3950), {balance, unit} with no used,
// limit or aside, and routing ranks it by what is left. A literal "0" total
// is still a total, not a wallet: it stays on the old path, so a lapsed or
// placeholder package adds nothing. A literal "0" remainder is a reading
// of nothing left, not an absent field; only a package with no
// CycleRemainCapacity at all leaves the window out. TotalCredits is not a
// fallback: an account with no packages at all keeps its unknown allowance,
// as before, so its free models are not skipped.
//
// The plan's own credits and the rest are two windows (akic404 on
// Discord): summed, the gifted and activity packages' credits used long
// ago put the card at most of its allowance on the first day of the
// month, and the plan's pace line said nothing. "Credits" is the plan's
// base credits and "Extra credits" every other kind, as WorkBuddy's own
// usage panel breaks them down (Jiabubu on Discord: a plan's bonus and
// bought credits were nowhere on the card). The summary's CreditGroups
// say it in WorkBuddy's words: plan_base ("Plan Base Credits") is the
// plan's, plan_bonus, addon ("Top-up Credits") and benefit ("Platform
// Reward Credits") are extra. A summary without them is split by code as
// the client's resolveCreditGroup does (PLAN_CODES, see planCodes). A
// summary with only one kind keeps the one "Credits" window, as before.
//
// Neither of the two stops the account: WorkBuddy serves it while any
// credits are left, of either kind. Both are set aside, and the account's
// whole is a third window, "Total credits", which stops it (totalOf).
// Before, the one that stopped it was the plan's until its credits were
// spent and the extra one's after, so magpie's Routing page said the
// plan's "500 / 500" alone on one account and the extra credits on
// another, and an account at 90% of its plan's credits was kept for last
// with its extra ones untouched (ferock on Discord, 0.2.22).
export function usageOf(sum, plan, site) {
  const out = { plan: plan || (sum?.IsPaidUser ? "Pro" : "Free plan"), windows: [] }
  const { plan: mine, extra, left, bags } = kindsOf(sum, site)
  if (mine.total > 0 && extra.total > 0) {
    const credits = creditWindow("Credits", { ...mine, usedKnown: mine.count === 0 || mine.known === mine.count }), more = creditWindow("Extra credits", { ...extra, usedKnown: extra.count === 0 || extra.known === extra.count })
    out.windows.push(credits, more, totalOf(credits, more))
  } else {
    const total = mine.total + extra.total, used = mine.used + extra.used
    const known = mine.count + extra.count, seen = mine.known + extra.known
    if (total > 0) out.windows.push(creditWindow("Credits", { used, total, usedKnown: known === 0 || seen === known }))
  }
  const total = mine.total + extra.total
  if (bags > 0 && (total === 0 || left > 0)) out.windows.push({ name: "Prepaid credits", balance: left, display: `${compact(left)} credits`, unit: "credits" })
  return out
}

// creditWindow is a window of credits used of a total.
export const creditWindow = (name, { used, total, usedKnown = true }) => {
  if (!usedKnown) return { name, display: `? / ${compact(total)}`, limit: total, unit: "credits", usedKnown: false, aside: true }
  const safeTotal = Number.isFinite(total) && total > 0 ? total : 0
  const safeUsed = Number.isFinite(used) && used >= 0 ? Math.min(used, safeTotal) : 0
  return { name, used: safeTotal > 0 ? Math.min(100, (100 * safeUsed) / safeTotal) : 0, display: `${compact(safeUsed)} / ${compact(safeTotal)}`, amount: safeUsed, limit: safeTotal, unit: "credits" }
}

// totalOf is the account's whole credits, the plan's and the extra ones,
// as the window that stops it, and sets the two aside (see usageOf). It
// renews with the plan's (its cycle, resetsAt and span), and says the
// soonest of the two to lapse (runsOutAt, runsOut), as routing reads no
// window set aside.
//
// The extra credits don't renew with it: each package ends on its own day.
// lasting is how many of them the lists show ending after the plan's
// reset (outlastsOf), and the window says them as outlasts, at most the
// extra credits left, so magpie's Use before expiry spreads only the rest
// over the hours to the reset (yegetables, #1731: a free account with its
// plan's 500 spent and 2,137.83 extra credits left, the soonest 37.83
// ending eight days after the reset, went first all day at 2.26%/h). With
// no reset, or none shown to outlast it, it says none, and magpie takes
// all that is left as lost at the reset, as before.
export function totalOf(plan, extra, lasting = 0) {
  plan.aside = extra.aside = true
  const total = plan.limit + extra.limit
  const usedKnown = plan.usedKnown !== false && extra.usedKnown !== false
  const w = creditWindow("Total credits", { used: usedKnown ? (plan.amount ?? 0) + (extra.amount ?? 0) : 0, total, usedKnown })
  if (plan.resetsAt) w.resetsAt = plan.resetsAt
  if (plan.span) w.span = plan.span
  const at = (x) => (x.runsOutAt ? Date.parse(x.runsOutAt) : 0)
  const [a, b] = [at(plan), at(extra)]
  const soon = a > 0 && (!(b > 0) || a <= b) ? plan : b > 0 ? extra : null
  if (soon) Object.assign(w, { runsOutAt: soon.runsOutAt, runsOut: soon.runsOut + (a > 0 && a === b ? extra.runsOut : 0) })
  const outlasts = Math.min(lasting, extra.limit - (extra.amount ?? 0))
  if (w.resetsAt && outlasts > 0) w.outlasts = outlasts
  return w
}

// kindsOf is the summary's credits, the plan's and the extra ones (see
// usageOf), and what is left in its packages with no total (a prepaid
// balance).
export function kindsOf(sum, site) {
  const ofPlan = planCodes(sum, site)
  const kinds = { plan: { total: 0, used: 0, known: 0, count: 0 }, extra: { total: 0, used: 0, known: 0, count: 0 }, left: 0, bags: 0 }
  const hasTotal = (p) => p?.CycleTotalCapacity != null && p.CycleTotalCapacity !== ""
  const hasUsed = (p) => p?.CycleUsedCapacity != null && p.CycleUsedCapacity !== ""
  const add = (k, p) => {
    k.total += capacity(p.CycleTotalCapacity)
    k.count++
    if (hasUsed(p)) { k.used += capacity(p.CycleUsedCapacity); k.known++ }
  }
  const groups = (Array.isArray(sum?.CreditGroups) ? sum.CreditGroups : []).filter(hasTotal)
  for (const g of groups) add(kinds[g?.Kind === "plan_base" ? "plan" : "extra"], g)
  for (const p of sum?.Packages ?? []) {
    if (hasTotal(p)) {
      if (!groups.length) add(kinds[ofPlan(p?.PackageCode) ? "plan" : "extra"], p)
    } else if (p?.CycleRemainCapacity != null && p.CycleRemainCapacity !== "") {
      kinds.left += capacity(p.CycleRemainCapacity)
      kinds.bags++
    }
  }
  return kinds
}

// listedExtra is the extra credits of the detail lists (packagesOf) that
// the summary doesn't list at all, as WorkBuddy's own usage panel counts
// them (jiabubu on Discord, magpie 0.1.2774, a China-site free account:
// magpie's card read "0 / 500" alone, while the panel shows the extra
// kinds beside the plan's). The panel's groups come from the detail
// lists, not the summary (buildCreditGroups over fetchUserResources' paid
// and free lists), and leave out a package past its end; a slice package
// (CapacityType 4) counts the day's slice, as resolveResourceCapacity
// does. null when there are none with credits.
export function listedExtra(sum, packages, site, now = Date.now()) {
  const summed = new Set((sum?.Packages ?? []).map((p) => p?.PackageCode))
  const codes = site?.ai ? [...EXTRA_CODES, ...EXTRA_AI] : EXTRA_CODES
  let total = 0, left = 0, at = 0, lapsing = 0, usedKnown = true
  for (const p of packages ?? []) {
    const code = p?.PackageCode
    if (!codes.includes(code) || summed.has(code)) continue
    const end = endOf(p)
    if (end > 0 && end <= now) continue
    const slice = String(p?.CapacityType) === SLICE ? p?.SlicePeriodUsageDetails?.[0] : null
    const of = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0 }
    const t = of(slice ? slice.SlicePeriodCapacitySizePrecise : p?.CycleCapacitySizePrecise)
    if (!(t > 0)) continue
    const rawRemain = slice ? slice.SlicePeriodCapacityRemainPrecise : p?.CycleCapacityRemainPrecise
    const l = rawRemain == null || rawRemain === "" ? (usedKnown = false, 0) : Math.min(t, of(rawRemain))
    total += t
    left += l
    if (l > 0 && end > 0 && !slice) {
      if (!at || end < at) at = end, lapsing = l
      else if (end === at) lapsing += l
    }
  }
  if (!(total > 0)) return null
  return { total, used: total - left, usedKnown, ...(at ? { runsOutAt: new Date(at).toISOString(), runsOut: lapsing } : {}) }
}

// enterpriseUsageOf is an enterprise (team) account's credits, from
// /billing/meter/get-enterprise-user-usage, the meter WorkBuddy's own usage
// page (www.workbuddy.cn/profile/usage) reads for one (magpie #1904,
// CnsMaple): the resource summary answers such an account with no
// packages at all. It counts the cycle's credits flat — credit used of
// limitNum — and when the cycle began and resets (UTC+8). null when it
// grants none.
export function enterpriseUsageOf(u) {
  const limit = capacity(u?.limitNum)
  if (!(limit > 0)) return null
  const usedKnown = u?.credit != null && u?.credit !== ""
  const used = usedKnown ? capacity(u.credit) : 0
  const w = creditWindow("Credits", { used, total: limit, usedKnown })
  const at = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v.trim()) ? Date.parse(v.trim().replace(" ", "T") + "+08:00") : 0)
  const reset = at(u?.cycleResetTime), start = at(u?.cycleStartTime)
  if (reset > 0) w.resetsAt = new Date(reset).toISOString()
  if (reset > start && start > 0) w.span = (reset - start) / 1000
  return w
}

// spareFree has the credits windows not count the models that cost none
// (notModels): a model at x0.00 draws no credits, and with the credits
// used up WorkBuddy still serves it (deepseek-v4.1-flash at 560 / 560,
// magpie-community/plugins#138, hheei). Counted, the window at 100% put
// the account last, and behind every other, for its free models too. A
// model free only some hours (a night promotion) is not free here, as in
// the list (priceOf). A list that can't be read leaves the windows as they
// are: every model counted, as before. It gives back the list it read
// (null when the read failed, undefined with no windows to mark), so a
// caller that needs the list too costs the poll no second config request.
export async function spareFree(outFetch, site, a, windows, list) {
  if (!windows.length) return undefined
  if (list === undefined) {
    list = null
    try {
      list = await usageDeps.liveModels(outFetch, site, a)
    } catch {}
  }
  const free = (list ?? []).filter((m) => m.free).map((m) => m.id)
  // A 0-credit account is refused with 14018 even for a 0-rate model
  // (`kimi-k3.2-flash`, measured 2026-12-24): there is no active credit
  // package to serve it from. Only spare the free models while some credits
  // remain; once the account is empty the credits window must keep counting
  // them so routing does not send a free chat into a guaranteed refusal.
  const total = windows.find((w) => w.name === "Total credits") ?? windows.find((w) => /credits/i.test(String(w.name ?? "")))
  const left = Number(total?.limit) - Number(total?.amount)
  if (free.length && Number.isFinite(left) && left > 0) for (const w of windows) w.notModels = free
  return list
}

// The packages' codes, as WorkBuddy's own client lists them when it asks
// for each package's credits (its COMMODITY_CODES): the API refuses a
// detail list without them (10001 "PackageCodes required").
export const CODE = (n, s) => `TCACA_code_${n}_${s}`
export const PAID_CODES = [CODE("002", "AkiJS3ZHF5"), CODE("005", "maRGyrHhw1"), CODE("003", "FAnt7lcmRT"), CODE("023", "4xbGhMrE6q"),
  CODE("026", "BaESVICNoi"), CODE("027", "0FCGVA6vSa"), CODE("043", "6oIkxT7Z0S"), CODE("009", "0XmEQc2xOf"), CODE("038", "OhvqZtiPKr"), CODE("036", "lupO5WgNdG")]
export const DAILY_CODE = CODE("001", "PqouKr6QWV")
export const FREE_CODES = [DAILY_CODE, CODE("008", "cfWoLwvjU4"), CODE("035", "ArVxJcGDsm"), CODE("006", "DbXS0lrypC"), CODE("039", "KRcQj7wUat"),
  CODE("040", "mi9rCYg46x"), CODE("007", "nzdH5h4Nl0"), CODE("028", "NtpWi0jzXs"), CODE("037", "WxOD3MpI2o"), CODE("029", "6wCGEWquYy"),
  CODE("030", "BjSt89qTvr")]
// a slice package (CapacityType 4) is refreshed each day: its credits are
// lost at the same midnight on every account, so they tell none apart
export const SLICE = "4"

// PLAN_CODES are the plan's base credits, as WorkBuddy's client (WorkBuddy
// AI 5.9.4) groups them in its usage panel (resolveCreditGroup's
// planBase): Pro monthly, Pro monthly plus, Pro yearly, youth, advanced,
// flagship, buddyOneVip, the international free plan (freeMonIntl), the
// Pro trials, and on the China build alone the free plan's monthly base
// (freeMon, 套餐基础积分). The plan's bonus (bonus28; bonusIntl, "Plan
// Bonus Quota") comes back each cycle too, but the client says it apart
// (planBonus), as it does the credit packs (009, 036, 038: addon) and
// activity, bonus29/30 and gift (benefit).
export const PLAN_CODES = [CODE("002", "AkiJS3ZHF5"), CODE("005", "maRGyrHhw1"), CODE("003", "FAnt7lcmRT"), CODE("023", "4xbGhMrE6q"),
  CODE("026", "BaESVICNoi"), CODE("027", "0FCGVA6vSa"), CODE("043", "6oIkxT7Z0S"), CODE("035", "ArVxJcGDsm"),
  CODE("039", "KRcQj7wUat"), CODE("040", "mi9rCYg46x")]
export const FREE_MON = CODE("008", "cfWoLwvjU4")

// EXTRA_CODES are the kinds of extra credits WorkBuddy's own usage panel
// shows beside the plan's base (WorkBuddy 5.5.6, the China build's
// resolveCreditGroup): the plan's bonus (bonus28, bonusIntl), top-ups
// (extra 009, extra38 038, extraIntl 036) and platform rewards (activity
// 007, bonus29, bonus30), and on WorkBuddy AI the free month (008) and
// gift (006) too. The China build puts gift in no group, so it shows none.
export const EXTRA_CODES = [CODE("028", "NtpWi0jzXs"), CODE("037", "WxOD3MpI2o"), CODE("009", "0XmEQc2xOf"), CODE("038", "OhvqZtiPKr"),
  CODE("036", "lupO5WgNdG"), CODE("007", "nzdH5h4Nl0"), CODE("029", "6wCGEWquYy"), CODE("030", "BjSt89qTvr")]
export const EXTRA_AI = [FREE_MON, CODE("006", "DbXS0lrypC")]

// planCodes says whether a package of the summary is the plan's own: one
// of PLAN_CODES on that site, or the subscription the summary names.
export function planCodes(sum, site) {
  const sub = sum?.SubscriptionPackageCode
  return (code) => !!code && (code === sub || PLAN_CODES.includes(code) || (!site?.ai && code === FREE_MON))
}

// beijing is WorkBuddy's own time ("2026-10-13 00:39:27" is UTC+8, as its
// DeductionEndTime for the same package says).
export const beijing = (ms) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " ")

// packagesOf is every package of the account with credits, paid and free,
// as WorkBuddy's client asks for them: active and used-up (Status 0, 3),
// up to 10 pages of 200.
export async function packagesOf(outFetch, site, a, now = Date.now()) {
  const day = beijing(now).slice(0, 10)
  const lists = [
    ["/billing/meter/get-user-resource-paid-packages", { PackageCodes: PAID_CODES, NeedRenewInfo: true }],
    ["/billing/meter/get-user-resource-free-packages", { PackageCodes: FREE_CODES, SlicePeriodStartTime: day + " 00:00:00", SlicePeriodEndTime: day + " 23:59:59" }],
  ]
  const out = []
  for (const [path, extra] of lists) {
    let fetched = 0
    for (let page = 1; page <= 10; page++) {
      const d = await usageDeps.meter(outFetch, site, a, path, { PageNumber: page, PageSize: 200, Status: [0, 3], ...extra })
      const got = d?.Accounts ?? []
      out.push(...got)
      fetched += got.length
      if (got.length < 200 || fetched >= (d?.TotalCount ?? 0)) break
    }
  }
  return out
}

// endOf is when a package's credits are lost: its DeductionEndTime, else
// ExpiredTime, else the cycle's end (UTC+8), as WorkBuddy's client reads it.
export function endOf(p) {
  const ms = Number(p?.DeductionEndTime)
  if (ms > 0) return ms
  for (const v of [p?.ExpiredTime, p?.CycleEndTime]) {
    if (typeof v !== "string" || !v.trim()) continue
    const t = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v.trim()) ? Date.parse(v.trim().replace(" ", "T") + "+08:00") : Date.parse(v)
    if (t > 0) return t
  }
  return 0
}

// runsOutOf is the soonest moment credits left in one of the account's
// packages are lost, and how many (cdredfox on X): smart routing spends
// the account whose credits expire first. Only packages the summary
// counts, with credits left, and not the daily slice; null when none.
// only narrows it to the packages of one window (the split's, usageOf).
//
// A reward the summary doesn't list but the detail lists do (a daily
// check-in's credits, each with its own end) is counted too when site is
// given, as WorkBuddy's own panel counts them (see listedExtra): the
// account serves them like any others, so an account whose check-in
// credits lapse first is spent first (cdredfox on X).
export function runsOutOf(sum, packages, now = Date.now(), only = () => true, site = null) {
  let at = 0, amount = 0
  for (const { left, end } of lapsing(sum, packages, only, site)) {
    if (end <= now) continue
    if (!at || end < at) at = end, amount = left
    else if (end === at) amount += left
  }
  return at ? { runsOutAt: new Date(at).toISOString(), runsOut: amount } : null
}

// outlastsOf is how many credits left the packages runsOutOf counts hold
// that are lost only after by (the plan's reset, totalOf). A package with
// no end it can read, the daily slice and the day's grant are not counted:
// they are taken as lost at the reset, as magpie took all of them before.
export function outlastsOf(sum, packages, by, only = () => true, site = null) {
  if (!(by > 0)) return 0
  let n = 0
  for (const { left, end } of lapsing(sum, packages, only, site)) if (end > by) n += left
  return n
}

// lapsing is each package runsOutOf and outlastsOf count, with credits
// left, and when they are lost (endOf, 0 when it can't be read).
export function lapsing(sum, packages, only, site) {
  const counted = new Set((sum?.Packages ?? []).map((p) => p?.PackageCode))
  if (site) for (const c of site.ai ? [...EXTRA_CODES, ...EXTRA_AI] : EXTRA_CODES) counted.add(c)
  const out = []
  for (const p of packages ?? []) {
    if (!counted.has(p?.PackageCode) || !only(p?.PackageCode) || p?.PackageCode === DAILY_CODE || String(p?.CapacityType) === SLICE) continue
    const left = capacity(p?.CycleCapacityRemainPrecise ?? p?.CycleCapacityRemain)
    if (left > 0) out.push({ left, end: endOf(p) })
  }
  return out
}

// cycleOf is when the plan's credits start again, as WorkBuddy's own client
// says it (getCurrentPlan's refreshAt): the cycle end of the package the
// summary names as the subscription (SubscriptionPackageCode), in UTC+8,
// with how long the cycle is. Without it the card had used credits and no
// reset, and magpie said "Not used yet" beside 46% (windy on Discord,
// 2026-10-26). null when the subscription isn't in the lists, or its cycle
// is over.
export function cycleOf(sum, packages, now = Date.now()) {
  const code = sum?.SubscriptionPackageCode
  const at = (v) => (typeof v === "string" && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v.trim()) ? Date.parse(v.trim().replace(" ", "T") + "+08:00") : 0)
  const of = (p) => {
    const end = at(p?.CycleEndTime), start = at(p?.CycleStartTime)
    if (!(end > now)) return null
    return { resetsAt: new Date(end).toISOString(), ...(start > 0 && start < end ? { span: (end - start) / 1000 } : {}) }
  }
  // A summary that does name one goes by it alone: named and not listed, or
  // its cycle over, is unknown — a paid plan's cycle is its subscription's,
  // never the slice's (yetone, #415).
  if (code) {
    for (const p of packages ?? []) if (p?.PackageCode === code) return of(p)
    return null
  }
  // A free account's summary names no subscription at all: both sites answer
  // SubscriptionPackageCode "" (copilot.tencent.com and www.workbuddy.ai,
  // measured 2026-10-26 on eight CN accounts and one AI one), so this
  // returned null and the card of an account whose credits are being spent
  // said nothing of when they come back — the one thing cycleOf is for.
  //
  // Its plan's own credits are the slice (CapacityType 4): packagesOf's
  // free list returns a month's plan_base with it, 00:00:00 to 23:59:59
  // UTC+8, the same cycle on every account on both sites (500 credits on
  // the CN site, 100 on the international), and its CycleEndTime is when
  // the plan gives the next month's back. A slice tells no account apart,
  // which is why runsOutOf keeps it out: which account to spend first is a
  // different question from when the plan refills.
  for (const p of packages ?? []) if (String(p?.CapacityType) === SLICE) return of(p)
  return null
}
