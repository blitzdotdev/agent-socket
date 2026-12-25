// Unit tests for the AI's notes (lib/notes.js). Run: node --test chrome-extension/test/notes.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { NAME_MAX, NOTE_MAX, NOTE_MS, cleanName, cleanNote, noteShows, takeNote, withNote } from "../lib/notes.js"

test("cleanNote: one line of plain text, cut to size", () => {
  assert.equal(cleanNote("  Filling in\n the   address "), "Filling in the address")
  assert.equal(cleanNote(`a${String.fromCodePoint(0x202e)}b${String.fromCodePoint(0)}c`), "a b c")
  const hindi = "क्" + String.fromCodePoint(0x200d) + "ष"
  assert.equal(cleanNote(hindi), hindi)
  assert.equal(cleanNote("<b>hi</b>"), "<b>hi</b>")  // shown as text
  for (const v of ["", "  \n", null, undefined, 5, {}, ["x"]]) assert.equal(cleanNote(v), null)
  const long = cleanNote("🙂".repeat(300))
  assert.equal([...long].length, NOTE_MAX)
  assert.ok(long.endsWith("🙂…"))
})

test("cleanName: short, plain, and not the extension's own", () => {
  assert.equal(cleanName(" Claude: "), "Claude")
  assert.equal(cleanName("GPT-6.1"), "GPT-6.1")
  assert.equal([...cleanName("x".repeat(80))].length, NAME_MAX)
  for (const v of ["", " : ", null, 4, "Agent Socket", "agentsocket says"]) assert.equal(cleanName(v), null)
})

test("noteShows: a step's note fades after the last call; the last word stays", () => {
  const step = { at: 1000, stays: false }, word = { at: 1000, stays: true }
  assert.ok(noteShows(step, 900, 1000 + NOTE_MS - 1))
  assert.ok(!noteShows(step, 900, 1000 + NOTE_MS))
  assert.ok(noteShows(step, 20_000, 20_000 + NOTE_MS - 1), "the AI is still at it")
  assert.ok(noteShows(word, 1000, 3_600_000), "nothing since")
  assert.ok(!noteShows(word, 5000, 5000 + NOTE_MS), "it went on with something else")
  assert.ok(noteShows(word, null, 3_600_000))
})

test("withNote: added to a tool's inputs, never over its own", () => {
  const fill = withNote({ path: "/fill", input_schema: { type: "object", required: ["selector"], properties: { selector: { type: "string" } } } })
  assert.deepEqual(Object.keys(fill.input_schema.properties), ["selector", "note", "by"])
  assert.deepEqual(fill.input_schema.required, ["selector"])
  assert.equal(withNote({ path: "/x" }).input_schema.properties.note.type, "string")
  const own = { path: "/add_order", input_schema: { type: "object", properties: { note: { type: "string", description: "Order note" } } } }
  assert.equal(withNote(own), own)
  const get = { path: "/list", method: "GET" }
  assert.equal(withNote(get), get)
})

test("takeNote: the tool gets the call without the note", () => {
  const t = withNote({ path: "/click" })
  const sealed = () => "s"
  const ctx = { method: "POST", headers: { a: "1" }, seal: sealed, body: JSON.stringify({ selector: "#a", note: " Opening  it " }) }
  const got = takeNote(t, ctx)
  assert.equal(got.note, "Opening it")
  assert.deepEqual(JSON.parse(got.ctx.body), { selector: "#a" })
  assert.equal(got.ctx.seal, sealed)
  assert.equal(got.ctx.headers.a, "1")
  // Nothing to take: the very same call.
  for (const body of ['{"selector":"#a"}', "", undefined, "not json \"note\"", '["note"]']) assert.equal(takeNote(t, { body }).ctx.body, body)
  // A tool with its own `note` keeps it.
  const own = withNote({ path: "/o", input_schema: { properties: { note: {} } } })
  assert.deepEqual(takeNote(own, ctx), { note: null, by: null, ctx })
  // The name goes with its note; alone it is only taken off the call.
  const named = takeNote(t, { body: '{"selector":"#a","by":"Claude"}' })
  assert.deepEqual([named.note, named.by, named.ctx.body], [null, "Claude", '{"selector":"#a"}'])
})
