import { test } from "node:test"
import assert from "node:assert/strict"
import { _internal as I } from "../index.mjs"

const site = I.SITES["workbuddy-ai"]
const list = [
  { id: "hy4flash-free", free: true },
  { id: "kimi-k3.2-flash", free: true },
  { id: "hy4flash", free: false },
]

test("spareFree keeps free models exempt while the account has credits left", async () => {
  const windows = [
    { name: "Credits", limit: 100, amount: 100 },
    { name: "Extra credits", limit: 390, amount: 336.06 },
    { name: "Total credits", limit: 490, amount: 436.06 },
  ]
  await I.spareFree(async () => { throw new Error("no fetch expected") }, site, {}, windows, list)
  for (const w of windows) assert.deepEqual(w.notModels, ["hy4flash-free", "kimi-k3.2-flash"])
})

test("spareFree stops exempting free models when the account has no credits left", async () => {
  const windows = [
    { name: "Credits", limit: 100, amount: 100 },
    { name: "Extra credits", limit: 330, amount: 330 },
    { name: "Total credits", limit: 430, amount: 430 },
  ]
  await I.spareFree(async () => { throw new Error("no fetch expected") }, site, {}, windows, list)
  for (const w of windows) assert.equal(w.notModels, undefined)
})

test("spareFree falls back to a single credits window and stays conservative when used is unknown", async () => {
  const enterprise = [{ name: "Credits", limit: 100, amount: 40 }]
  await I.spareFree(async () => { throw new Error("no fetch expected") }, site, {}, enterprise, list)
  assert.deepEqual(enterprise[0].notModels, ["hy4flash-free", "kimi-k3.2-flash"])
  const unknown = [{ name: "Total credits", limit: 100 }]
  await I.spareFree(async () => { throw new Error("no fetch expected") }, site, {}, unknown, list)
  assert.equal(unknown[0].notModels, undefined)
})
