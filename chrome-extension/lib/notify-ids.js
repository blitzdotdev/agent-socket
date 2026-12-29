// System notification ids (/notify). An id names the session by its first relay
// session id, which stays the same for the session's life (a changed link adds
// ids, Chrome replacing the tab changes only its tab id), and the question it
// asks, if any: "as|<session>|<question id or ->|<n>". So a click finds its
// session after a worker restart or a tab replacement.

export function notificationId(sessionKey, askId, now = Date.now()) {
  return `as|${sessionKey}|${askId ?? "-"}|${now.toString(36)}`
}

export function parseNotificationId(nid) {
  const [tag, key, ask] = String(nid).split("|")
  return tag === "as" && key ? { key, askId: ask === "-" ? null : ask } : null
}

/** The key of a session: its first relay session id. */
export const sessionKey = (ts) => ts.sessionIds?.[0] ?? ts.session?.sessionId ?? null

/** The live session a notification belongs to, or null. */
export function sessionOfNotification(nid, sessions) {
  const n = parseNotificationId(nid)
  if (!n) return null
  for (const ts of sessions) if (sessionKey(ts) === n.key) return ts
  return null
}

/** Whether a notification still means something: its session is live and, for a
 *  question, the question is still open (a refused resume starts the talk afresh). */
export function notificationLive(nid, sessions) {
  const ts = sessionOfNotification(nid, sessions)
  const askId = parseNotificationId(nid)?.askId
  return !!ts && (!askId || !!ts.talk?.asks?.some((a) => a.id === askId))
}
