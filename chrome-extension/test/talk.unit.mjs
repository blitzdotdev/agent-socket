// Unit tests for the tab's conversation (lib/talk.js).
// Run: node --test chrome-extension/test/talk.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { THREAD_CHARS, THREAD_KEEP, aiAsks, aiSays, answer, cleanOptions, cleanText, firstSeen, hasHeard, lastOf, newTalk, nextWaiting, openTasks, personSays, plainText, relayHas, shownThread, takeBack, wontSend } from "../lib/talk.js"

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
  assert.equal(lastOf(t).text, "Only on Friday", "a skipped one is nothing said")
  assert.equal(nextWaiting(t), null, "answers go to whoever asked, not to the relay as messages")
  assert.deepEqual(cleanOptions(["Yes", " No "]), { options: ["Yes", "No"] })
  assert.deepEqual(cleanOptions(undefined), { options: [] })
  for (const bad of ["x", [], ["one"], ["a", "a"], ["a", ""], ["a", 3], [..."abcdefg"]]) assert.ok(cleanOptions(bad).error, JSON.stringify(bad))
})

test("what the person writes waits for the relay, in order, then for an agent to read it", () => {
  const t = newTalk()
  assert.equal(personSays(t, " \n ", 1), null)
  const a = personSays(t, "Use the other address", 1000), b = personSays(t, "And call first", 1001)
  assert.deepEqual([nextWaiting(t), lastOf(t).waiting], [a, true])
  relayHas(t, a.id, 4, 1100)
  assert.deepEqual([nextWaiting(t), a.n, a.sent], [b, 4, undefined])
  relayHas(t, b.id, 6, 1200)
  assert.deepEqual([nextWaiting(t), lastOf(t).waiting, lastOf(t).sent], [null, false, undefined])
  hasHeard(t, 4, 2000)
  assert.deepEqual([a.sent, b.sent], [2000, undefined])
  hasHeard(t, 6, 3000)
  hasHeard(t, 4, 4000)  // another agent
  assert.deepEqual([a.sent, b.sent], [2000, 3000], "the first reading counts")
  // Read before the extension learnt its number.
  const c = personSays(t, "Quick", 5000)
  hasHeard(t, 7, 5001)
  assert.equal(c.sent, undefined)
  relayHas(t, c.id, 7, 5002)
  assert.equal(c.sent, 5002)
  const d = personSays(t, "Refused", 6000)
  takeBack(t, d.id)
  assert.equal(lastOf(t).text, "Quick")
  const h = personSays(t, "No number", 6500)
  relayHas(t, h.id, undefined, 6501)
  assert.deepEqual([nextWaiting(t), h.sent], [null, undefined], "a relay that doesn't tell the number has it too")
  const f = personSays(t, "Too long", 7000), g = personSays(t, "After it", 7001)
  wontSend(t, f.id, "why")
  assert.equal(nextWaiting(t), g, "one that can't be sent doesn't hold up the next")
  assert.equal(t.thread.includes(f), true)
})

test("a new session keeps what the person wrote and the old one never sent", () => {
  const t = newTalk()
  aiSays(t, "Hello", null, 1)
  relayHas(t, personSays(t, "sent", 2).id, 2, 3)
  personSays(t, "not sent", 4)
  t.seen = 5
  const n = newTalk(t)
  assert.deepEqual([n.thread.map((e) => e.text), n.seen, n.asks], [["not sent"], 0, []])
  assert.equal(nextWaiting(n).text, "not sent")
})

test("a message the relay sends twice counts once", () => {
  const t = newTalk()
  assert.deepEqual([1, 2, 2, 1, 5].map((n) => firstSeen(t, n)), [true, true, false, false, true])
})

test("plainText: what an agent wrote, whole, with its indents, without what could garble the page", () => {
  assert.equal(plainText(`\n  \n  a\r\n    b\tc${String.fromCodePoint(0x202e)}  \n\n`), "  a\n    b\tc")
  assert.equal(plainText("x".repeat(60_000)).length, 60_000)
  for (const v of [" \n ", "", null, 4]) assert.equal(plainText(v), null)
  const t0 = Date.now()
  plainText("\n".repeat(200_000) + "x")
  assert.ok(Date.now() - t0 < 1000)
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
  assert.deepEqual(lastOf(t), { text: "Yes", at: 4, to: "Book the 10:30?" })
  // a skipped question shows as skipped
  t.asks.push({ id: "q2", text: "Anything else?", options: [], by: null, at: 30 })
  aiAsks(t, "q2", "Anything else?", null, [], 30)
  answer(t, "q2", {}, 31)
  assert.deepEqual([t.thread.at(-1).skipped, t.thread.at(-1).answers], [true, "q2"])
})

test("thread: keeps the newest, by number and by size, and whatever still waits to be sent", () => {
  const t = newTalk()
  personSays(t, "still here", 0)
  for (let i = 0; i < THREAD_KEEP + 5; i++) aiSays(t, `m${i}`, null, i)
  assert.deepEqual([t.thread.length, t.thread[0].text, t.thread[1].text], [THREAD_KEEP + 1, "still here", "m5"])
  takeBack(t, t.thread[0].id)
  aiSays(t, "a".repeat(THREAD_CHARS - 10), null, 1)
  aiSays(t, "b".repeat(9), null, 2)
  assert.deepEqual(t.thread.map((e) => e.text[0]), ["a", "b"])
  aiSays(t, "c".repeat(THREAD_CHARS + 1), null, 3)
  assert.deepEqual(t.thread.map((e) => e.text[0]), ["c"], "the newest stays, however long")
  // An open question, whole, until it is answered.
  const long = `Delete these? ${"file ".repeat(100)}`
  t.asks.push({ id: "q", text: long, options: [], by: null, at: 4 })
  aiAsks(t, "q", long, null, [], 4)
  for (let i = 0; i < 6; i++) aiSays(t, "d".repeat(60_000), null, 5)
  for (let i = 0; i < 70; i++) aiSays(t, "e", null, 6)
  assert.deepEqual([shownThread(t)[0].text, shownThread(t).length], [long, 61])
  answer(t, "q", { text: "No" }, 7)
  for (let i = 0; i < 100; i++) aiSays(t, "f", null, 8)
  assert.equal(t.thread.some((e) => e.ask === "q"), false)
})
