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

export const newTalk = () => ({ messages: [], asks: [], done: [] })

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
  if (t) {
    talk.seq = (talk.seq ?? 0) + 1
    remember(talk, { text: t, at: now, seq: talk.seq })
    waiters.get(talk)?.forEach(done => done())
  }
  return !!t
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
  return reply ? { answer: reply } : { answer: null, skipped: true }
}

/** The person's messages to send along with a reply now. */
export function riding(talk, now) {
  const ms = talk.messages.filter((m) => !m.to && (m.sent == null || now - m.sent < RIDE_MS))
  for (const m of ms) m.sent ??= now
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

// /listen shares the delivery window with person_says. Never expose a /say
// answer here. A fresh listener starts with unsent messages only, so restarting
// a channel cannot normally run a recently delivered instruction a second time.
const waiters = new WeakMap()
export function inbox(talk, after, now) {
  return talk.messages.filter(m => !m.to && m.seq != null && (after == null
    ? m.sent == null
    : m.seq > after && (m.sent == null || now - m.sent < RIDE_MS)))
}

export function waitForPerson(talk, after, ms = 3500) {
  if (inbox(talk, after, Date.now()).length) return
  return new Promise(resolve => {
    const pending = waiters.get(talk) ?? new Set()
    waiters.set(talk, pending)
    const done = () => {
      clearTimeout(timer)
      pending.delete(done)
      resolve()
    }
    const timer = setTimeout(done, ms)
    pending.add(done)
  })
}
