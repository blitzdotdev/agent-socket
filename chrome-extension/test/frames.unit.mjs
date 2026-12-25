// Unit tests for pages embedded in the tab (lib/frames.js).
// Run: node --test chrome-extension/test/frames.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { frameList, takeFrame, withFrame } from "../lib/frames.js"

test("frames: taken off the call, listed with only the host where they can't be used", () => {
  const t = withFrame({ path: "/click", input_schema: { type: "object", required: ["selector"], properties: { selector: {} } } })
  assert.ok(t.input_schema.properties.frame && t.input_schema.required.length === 1)
  assert.equal(withFrame({ path: "/navigate" }).takesFrame, undefined)
  const got = takeFrame(t, { body: '{"selector":"a","frame":7}' })
  assert.deepEqual([got.frame, got.ctx.body], [7, '{"selector":"a"}'])
  assert.equal(takeFrame(t, { body: '{"frame":0}' }).frame, null)
  for (const v of ["-1", '"7"', "1.5", "{}"]) assert.equal(takeFrame(t, { body: `{"frame":${v}}` }).frame, undefined, v)
  const f = (frameId, origin, w = 300, h = 200) => ({ frameId, result: { url: `${origin}/a?secret=1`, origin, title: "T", w, h } })
  assert.deepEqual(frameList([f(0, "https://a.example"), f(3, "https://ads.example"), f(4, "https://g.a.example", 390, 600), f(5, "https://g.a.example", 1, 1), { frameId: 6 }], (o) => o === "https://g.a.example"), [
    { frame: 4, url: "https://g.a.example/a?secret=1", title: "T", w: 390, h: 600, usable: true },
    { frame: 3, url: "https://ads.example", w: 300, h: 200, usable: false },
  ])
})
