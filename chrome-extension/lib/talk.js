// What the person writes back in a connected tab, and the questions /say asks
// them. Pure state, saved with the session; background.js does the rest.
//
// A question answers 202 with a task that the extension finishes when the
// person replies, so it outlives a dropped connection and a restarted worker.
// Anything else they write goes along with the replies to the AI's calls.

export const TEXT_MAX = 2000
export const OPTION_MAX = 60
export const OPTIONS_MAX = 6
export const ASKS_MAX = 5
export const ANSWERS_KEPT = 10
const KEEP = 30
// A message goes with every reply until this long after the first one that
// carried it: agents can share a link, and each should see it.
export const RIDE_MS = 60_000

// The conversation, both sides, in order, for the popup's Messages page: the AI's messages and questions (with
// which agent sent them: several can share a link), and the person's messages and answers.
export const THREAD_KEEP = 100

export const newTalk = () => ({ messages: [], asks: [], done: [], thread: [] })

const addToThread = (talk, entry) => { talk.thread = [...(talk.thread ?? []), entry].slice(-THREAD_KEEP) }

/** The AI said something on its own (/say without a question). */
export function aiSays(talk, text, by, now) {
  addToThread(talk, { from: "ai", by: by || null, text, at: now })
}

/** The AI asked question `id` (its options, or none for a typed reply). */
export function aiAsks(talk, id, text, by, options, now) {
  addToThread(talk, { from: "ai", by: by || null, text, at: now, ask: id, options })
}

/** Plain text (line breaks kept), cut to `max`, or null. */
export function cleanText(v, max = TEXT_MAX) {
  if (typeof v !== "string") return null
  const s = v.replace(/\r\n?/g, "\n").replace(/(?![\n\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim()
  if (!s) return null
  const chars = [...s]
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : s
}

/** The options of a question, as shown: → { options } or { error }. */
export function cleanOptions(v) {
  if (v === undefined || v === null) return { options: [] }
  if (!Array.isArray(v)) return { error: "options must be a list of strings" }
  const options = v.map((o) => cleanText(o, OPTION_MAX)?.replace(/\n+/g, " "))
  if (options.some((o) => !o) || options.length < 2 || options.length > OPTIONS_MAX || new Set(options).size !== options.length) {
    return { error: `give 2 to ${OPTIONS_MAX} different options, each at most ${OPTION_MAX} characters` }
  }
  return { options }
}

const remember = (talk, m) => { talk.messages = [...talk.messages, m].slice(-KEEP) }

/** The person wrote something that isn't an answer. */
export function personSays(talk, text, now) {
  const t = cleanText(text)
  if (!t) return false
  const id = `m${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`
  remember(talk, { id, text: t, at: now })
  addToThread(talk, { from: "you", id, text: t, at: now })
  return true
}

/** The person's reply to question `id`: an option's index, typed text, or neither (skipped). → the task's body, or null. */
export function answer(talk, id, { index, text } = {}, now) {
  const a = talk.asks.find((x) => x.id === id)
  if (!a) return null
  const given = index != null || text != null
  const reply = index != null ? (Number.isInteger(index) ? a.options[index] : null) : cleanText(text)
  if (given && !reply) return null
  talk.asks = talk.asks.filter((x) => x !== a)
  if (reply) remember(talk, { text: reply, at: now, to: a.text })
  addToThread(talk, reply ? { from: "you", text: reply, at: now, answers: id } : { from: "you", text: null, at: now, answers: id, skipped: true })
  return reply ? { answer: reply } : { answer: null, skipped: true }
}

/** The person's messages to send along with a reply now. */
export function riding(talk, now) {
  const ms = talk.messages.filter((m) => !m.to && (m.sent == null || now - m.sent < RIDE_MS))
  for (const m of ms) {
    m.sent ??= now
    // The thread shows when it reached the AI.
    const e = m.id && talk.thread?.find((x) => x.id === m.id)
    if (e) e.sent ??= m.sent
  }
  return ms.map((m) => ({ text: m.text, at: new Date(m.at).toISOString() }))
}

const plain = (v) => !!v && typeof v === "object" && !Array.isArray(v) && typeof v.sealed !== "string"
/** Whether a reply has an object to put messages in. */
export const canCarry = (result) => plain(result) && (typeof result.status !== "number" || (result.taskId === undefined && plain(result.body)))
export const withMessages = (result, messages) => (!messages.length ? result
  : typeof result.status !== "number" ? { ...result, person_says: messages }
    : { ...result, body: { ...result.body, person_says: messages } })

/** Tasks a resumed session still has to finish, or may have to finish again. */
export const openTasks = (talk) => [...talk.asks, ...talk.done].map((x) => x.id)
