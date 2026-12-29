import assert from "node:assert/strict"
import { notificationId, notificationLive, parseNotificationId, sessionKey, sessionOfNotification } from "../lib/notify-ids.js"

const ts = { tabId: 7, sessionIds: ["s1"], session: { sessionId: "s1" } }
const other = { tabId: 9, sessionIds: ["s2"] }

// A message and a question.
const msg = notificationId(sessionKey(ts), null, 1)
const ask = notificationId(sessionKey(ts), "say_abc", 2)
assert.deepEqual(parseNotificationId(msg), { key: "s1", askId: null })
assert.deepEqual(parseNotificationId(ask), { key: "s1", askId: "say_abc" })
assert.equal(parseNotificationId("other-extension-id"), null)
assert.equal(parseNotificationId("as||-|1"), null)

// Chrome replaces the tab (new tab id) and the link changes (another session id): still found.
ts.tabId = 12
ts.sessionIds.push("s1b")
ts.session = { sessionId: "s1b" }
assert.equal(sessionOfNotification(ask, [other, ts]), ts)
assert.equal(sessionOfNotification(msg, [other, ts]).tabId, 12)
// The session ended: no one.
assert.equal(sessionOfNotification(ask, [other]), null)

// Live: the session is there and, for a question, the question is still open.
ts.talk = { asks: [{ id: "say_abc" }] }
assert.equal(notificationLive(ask, [ts]), true)
assert.equal(notificationLive(msg, [ts]), true)
ts.talk = { asks: [] }  // answered, or a refused resume started the talk afresh
assert.equal(notificationLive(ask, [ts]), false)
assert.equal(notificationLive(msg, [ts]), true)
assert.equal(notificationLive(msg, []), false)

console.log("notify-ids: ok")
