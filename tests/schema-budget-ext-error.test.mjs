import { test } from "node:test"
import assert from "node:assert/strict"

import { _internal as I } from "../index.mjs"

const clone = (v) => structuredClone(v)

test("normal fitSchema/fitShape/fitTools output is preserved", () => {
  const body = {
    tools: [
      {
        type: "function",
        function: {
          name: "bad.name",
          parameters: {
            anyOf: [
              { type: "object", properties: { a: { type: "string", pattern: "foo\\0bar" } }, required: ["a"] },
              { $ref: "#/$defs/more" },
            ],
            $defs: {
              more: {
                type: "object",
                properties: {
                  tags: { items: [{ type: "string" }, { type: "number" }] },
                  choice: { enum: ["x", "y"] },
                  nested: true,
                },
                required: ["tags", 42],
              },
            },
          },
        },
      },
    ],
  }
  const raw = JSON.stringify(body)
  const { body: out, names } = I.fitted(raw)
  assert.notEqual(out, raw)
  assert.equal(names.get("bad_name"), "bad.name")
  const b = JSON.parse(out)
  const p = b.tools[0].function.parameters
  assert.equal(p.type, "object")
  assert.equal(p.properties.a.pattern, "foo\\u0000bar", "fitSchema still escapes NUL")
  assert.equal(p.properties.choice.type, "string", "fitShape still types enums")
  assert.deepEqual(p.properties.nested, {}, "fitShape still mends boolean subschemas")
  assert.deepEqual(p.properties.tags.items, { anyOf: [{ type: "string" }, { type: "number" }] }, "fitSchema still mends tuples")
  assert.equal(p.required, undefined, "no common required across differing branches")
  const common = { anyOf: [{ type: "object", properties: { a: { type: "string" }, b: { type: "number" } }, required: ["a"] }, { type: "object", properties: { a: { type: "string" } }, required: ["a"] }] }
  assert.equal(I.objectRoot(common), true)
  assert.deepEqual(common.required, ["a"])
  const shape = { required: ["tags", 42] }
  assert.equal(I.fitShape(shape), true)
  assert.deepEqual(shape.required, ["tags"], "fitShape still filters non-string required")
})

test("foldRoom and folding charge shared budget for a request's tools", () => {
  const room = I.foldRoom()
  assert.equal(room.left, 16 << 20)
  const out = I.folding(room, 1000, (work) => {
    work.left -= 100_000
    return "done"
  })
  assert.equal(out, "done")
  assert.ok(room.left < 16 << 20 && room.left >= 0, `room left ${room.left}`)
  const before = room.left
  I.folding(room, 1000, (work) => {
    work.left = -10_000_000
  })
  assert.ok(room.left < before, "a schema over budget cannot give room back")
})

test("a huge $defs union tree cannot hang or blow up the chat body", () => {
  const defs = {}
  for (let i = 0; i < 8; i++) {
    defs["d" + i] = i === 7
      ? { type: "object", properties: { leaf: { type: "string" } } }
      : { anyOf: Array.from({ length: 5 }, () => ({ $ref: "#/$defs/d" + (i + 1) })) }
  }
  const body = {
    tools: Array.from({ length: 40 }, (_, i) => ({
      type: "function",
      function: { name: "tool_" + i, parameters: { anyOf: [{ $ref: "#/$defs/d0" }], $defs: clone(defs) } },
    })),
  }
  const t0 = performance.now()
  const { changed } = I.fitTools(body)
  const ms = performance.now() - t0
  assert.equal(changed, true)
  assert.ok(ms < 3000, `foldTools took ${ms} ms`)
  const out = JSON.stringify(body)
  assert.ok(out.length < 1 << 20, `chat body grew to ${out.length} bytes`)
  for (const t of body.tools) assert.equal(t.function.parameters.type, "object")
})

test("saidOf preserves extError msg/param/vendor code and never Request or Response", () => {
  const v = {
    code: 11133,
    msg: "Invalid request parameters",
    requestId: "req-42",
    extError: {
      message: "tool schema rejected: bad pattern",
      param: "tools[2].parameters",
      code: 400001,
      Request: "SECRET-REQUEST-BODY",
      Response: "SECRET-RESPONSE-BODY",
    },
  }
  const said = I.saidOf(v)
  assert.equal(said, "Invalid request parameters: tool schema rejected: bad pattern (param tools[2].parameters, model provider's code 400001)")
  assert.ok(!said.includes("SECRET-REQUEST-BODY") && !said.includes("SECRET-RESPONSE-BODY"))
  assert.equal(I.saidOf({ code: 11153, msg: "same", extError: { message: "same", code: 400001 } }), null)
  assert.match(I.saidOf({ msg: "bad", extError: { msg: "vendor says no", code: 400001 } }), /vendor says no \(model provider's code 400001\)/)
  const long = I.saidOf({ msg: "bad", extError: { message: "x".repeat(500) } })
  assert.ok(long.includes("x".repeat(I.SAID_MAX) + "…"))
  assert.ok(!long.includes("x".repeat(I.SAID_MAX + 2)))
})

test("explained keeps the code/requestId envelope and never leaks extError Request/Response", async () => {
  const v = {
    code: 11133,
    msg: "Invalid request parameters",
    requestId: "req-77",
    extError: {
      message: "invalid tool_choice value",
      param: "tool_choice",
      code: 400001,
      Request: "SECRET-REQUEST-BODY",
      Response: "SECRET-RESPONSE-BODY",
    },
  }
  const plain = await I.explained(new Response(JSON.stringify(v), { status: 400, headers: { "content-type": "application/json" } }))
  assert.equal(plain.status, 400)
  const body = await plain.json()
  assert.equal(body.code, 11133)
  assert.equal(body.requestId, "req-77")
  assert.match(body.msg, /invalid tool_choice value \(param tool_choice, model provider's code 400001\)/)
  assert.ok(!body.msg.includes("SECRET-REQUEST-BODY") && !body.msg.includes("SECRET-RESPONSE-BODY"))

  const refused = { ...v, msg: "Illegal API invocation from an unapproved channel" }
  const hinted = await I.explained(new Response(JSON.stringify(refused), { status: 400, headers: { "content-type": "application/json" } }))
  assert.equal(hinted.status, 400)
  const err = (await hinted.json()).error
  assert.equal(err.request_id, "req-77")
  assert.match(err.message, /invalid tool_choice value \(param tool_choice, model provider's code 400001\)/)
  assert.ok(err.message.endsWith(I.REFUSED_HINT))
  assert.ok(!err.message.includes("SECRET-REQUEST-BODY") && !err.message.includes("SECRET-RESPONSE-BODY"))
})
