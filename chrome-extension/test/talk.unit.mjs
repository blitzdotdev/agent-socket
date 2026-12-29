// Unit tests for the tab's conversation (lib/talk.js).
// Run: node --test chrome-extension/test/talk.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { RIDE_MS, THREAD_KEEP, aiAsks, aiSays, answer, canCarry, cleanOptions, cleanText, newTalk, openTasks, personSays, riding, withMessages } from "../lib/talk.js"

test("questions: options, typed answers, skipping", () => {
  const t = newTalk()
  const put = (id, options = []) => t.asks.push({ id, text: `${id}?`, options, by: null, at: 1 })
  put("q1", ["Yes", "No"])
  assert.deepEqual(openTasks(t), ["q1"])
  assert.equal(answer(t, "q1", { index: 7 }, 2), null, "no such option")
  assert.equal(answer(t, "q1", { text: "  " }, 2), null)
  assert.deepEqual(answer(t, "q1", { index: 1 }, 2), { answer: "No" })
  assert.equal(answer(t, "q1", { index: 1 }, 2), null, "answered once")
  put("q2", ["Yes", "No"])
  assert.deepEqual(answer(t, "q2", { text: "Only on Friday" }, 3), { answer: "Only on Friday" })
  put("q3")
  assert.deepEqual(answer(t, "q3", {}, 4), { answer: null, skipped: true })
  assert.deepEqual(openTasks(t), [])
  assert.deepEqual(t.messages.map((m) => [m.to, m.text]), [["q1?", "No"], ["q2?", "Only on Friday"]])
  assert.deepEqual(riding(t, 5), [], "answers went to whoever asked")
  assert.deepEqual(cleanOptions(["Yes", " No "]), { options: ["Yes", "No"] })
  assert.deepEqual(cleanOptions(undefined), { options: [] })
  for (const bad of ["x", [], ["one"], ["a", "a"], ["a", ""], ["a", 3], [..."abcdefg"]]) assert.ok(cleanOptions(bad).error, JSON.stringify(bad))
})

test("what the person writes goes with the next replies, however late, and for a minute more", () => {
  const t = newTalk()
  assert.equal(personSays(t, " \n ", 1), false)
  assert.equal(personSays(t, "Use the other address", 1000), true)
  const late = 9_000_000
  assert.deepEqual(riding(t, late).map((m) => m.text), ["Use the other address"])
  assert.equal(riding(t, late + RIDE_MS - 1).length, 1)
  assert.deepEqual(riding(t, late + RIDE_MS), [])
  const m = [{ text: "x", at: "" }]
  assert.deepEqual(withMessages({ clicked: true }, m), { clicked: true, person_says: m })
  assert.deepEqual(withMessages({ status: 403, body: { error: {} } }, m), { status: 403, body: { error: {}, person_says: m } })
  assert.ok(canCarry({ a: 1 }) && canCarry({ status: 200, body: {} }))
  for (const v of ["text", null, [1], { sealed: "x" }, { status: 202, taskId: "t" }, { status: 200, body: "s" }]) assert.equal(canCarry(v), false)
})

test("cleanText keeps line breaks and the letters languages need", () => {
  assert.equal(cleanText(`a\r\nb${String.fromCodePoint(0x202e)}c\n\n\n\nd`), "a\nb c\n\nd")
  assert.equal([...cleanText("x".repeat(50), 10)].length, 10)
})

test("thread: both sides in order, who said it, and when each message reached the AI", () => {
  const t = newTalk()
  aiSays(t, "Found 3 trains.", "Claude", 1)
  aiAsks(t, "q1", "Book the 10:30?", "Claude", ["Yes", "No"], 2)
  t.asks.push({ id: "q1", text: "Book the 10:30?", options: ["Yes", "No"], by: "Claude", at: 2 })
  personSays(t, "Use my work email", 3)
  assert.deepEqual(answer(t, "q1", { index: 0 }, 4), { answer: "Yes" })
  aiSays(t, "Booked.", "Codex", 5)
  const shape = t.thread.map((e) => [e.from, e.by ?? null, e.text, e.ask ?? e.answers ?? null])
  assert.deepEqual(shape, [
    ["ai", "Claude", "Found 3 trains.", null],
    ["ai", "Claude", "Book the 10:30?", "q1"],
    ["you", null, "Use my work email", null],
    ["you", null, "Yes", "q1"],
    ["ai", "Codex", "Booked.", null],
  ])
  const mine = t.thread[2]
  assert.equal(mine.sent, undefined)  // not sent yet
  riding(t, 10)
  assert.equal(mine.sent, 10)  // it went with the next reply
  riding(t, 20)
  assert.equal(mine.sent, 10)  // the first time counts
  // a skipped question shows as skipped
  t.asks.push({ id: "q2", text: "Anything else?", options: [], by: null, at: 30 })
  aiAsks(t, "q2", "Anything else?", null, [], 30)
  answer(t, "q2", {}, 31)
  assert.deepEqual([t.thread.at(-1).skipped, t.thread.at(-1).answers], [true, "q2"])
})

test("thread: keeps the newest THREAD_KEEP entries; an older saved talk without a thread still works", () => {
  const t = newTalk()
  for (let i = 0; i < THREAD_KEEP + 5; i++) aiSays(t, `m${i}`, null, i)
  assert.equal(t.thread.length, THREAD_KEEP)
  assert.equal(t.thread[0].text, "m5")
  const old = { messages: [], asks: [], done: [] }  // saved by a version before the thread
  assert.equal(personSays(old, "hi", 1), true)
  assert.equal(old.thread.length, 1)
})
