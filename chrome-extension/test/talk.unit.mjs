// Unit tests for the tab's conversation (lib/talk.js).
// Run: node --test chrome-extension/test/talk.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { RIDE_MS, answer, canCarry, cleanOptions, cleanText, newTalk, openTasks, personSays, riding, withMessages } from "../lib/talk.js"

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

test("listen wakes on unsolicited text only, keeps order and deduplicates across reconnects", async () => {
  const { inbox, waitForPerson } = await import("../lib/talk.js")
  const t = newTalk(), now = Date.now()
  const listeners = [waitForPerson(t, 0), waitForPerson(t, 0)]
  t.asks.push({ id: "q", text: "private?", options: [] })
  answer(t, "q", { text: "private" }, now)
  assert.deepEqual(inbox(t, 0, now), [])
  personSays(t, "again", now)
  personSays(t, "again", now)
  await Promise.all(listeners)
  assert.deepEqual(inbox(t, 0, now).map(m => m.seq), [1, 2])
  assert.equal(waitForPerson(t, 1), undefined)
  riding(t, now)
  const resumed = structuredClone(t)
  assert.deepEqual(inbox(resumed, undefined, now), [])
  assert.deepEqual(inbox(resumed, 1, now).map(m => m.seq), [2])
  assert.deepEqual(inbox(resumed, 2, now), [])
  assert.deepEqual(inbox(resumed, 0, now + RIDE_MS), [])
  await waitForPerson(resumed, 2, 5)
})
