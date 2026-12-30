// The conversation in a connected tab: what the agents say, their questions, and what the person writes and answers.
// Pure state, saved with the session; background.js does the rest.
//
// The messages themselves go through the relay (its /say and /read; docs/protocol.md): it sends the extension what the
// agents say, and gives them what the person writes. This is the copy the person sees. A question is a task that the
// extension finishes when the person replies, so it outlives a dropped connection and a restarted worker.

export const TEXT_MAX = 2000
export const OPTION_MAX = 60
export const OPTIONS_MAX = 6
export const ASKS_MAX = 5
export const ANSWERS_KEPT = 10

// The conversation, both sides, in order, for the popup's Messages page: the AI's messages and questions (with
// which agent sent them: several can be on a tab), and the person's messages and answers. The newest, within both:
// a message can be long, and all of it is saved again with every change.
export const THREAD_KEEP = 100
export const THREAD_CHARS = 300_000

// seen: the number of the last message from the relay. heard: of the last one of the person's that an agent has read.
// before: the conversation of the session this one replaces, for what the person wrote and it never sent.
export const newTalk = (before) => ({ asks: [], done: [], thread: before?.thread.filter(waiting) ?? [], seen: 0, heard: 0 })

function addToThread(talk, entry) {
  const all = [...talk.thread, entry], kept = new Set([entry])
  let chars = entry.text?.length ?? 0
  for (const e of all.slice(-THREAD_KEEP, -1).reverse()) {
    if ((chars += e.text?.length ?? 0) > THREAD_CHARS) break
    kept.add(e)
  }
  talk.thread = all.filter((e) => kept.has(e) || pending(talk, e))
}
// Stays, however much came after it: what the person wrote until the relay has it, and a question until it is answered.
const pending = (talk, e) => waiting(e) || (!!e.ask && talk.asks.some((a) => a.id === e.ask))
/** What the popup shows: the newest, and whatever is pending. */
export const shownThread = (talk) => talk.thread.filter((e, i, all) => i >= all.length - 60 || pending(talk, e))

/** Whether the relay's message `n` is new here: it may send one again after a reconnect. */
export function firstSeen(talk, n) {
  if (n <= talk.seen) return false
  talk.seen = n
  return true
}

/** The AI said something on its own (/say without a question). */
export function aiSays(talk, text, by, now) {
  addToThread(talk, { from: "ai", by: by || null, text, at: now })
}

/** The AI asked question `id` (its options, or none for a typed reply). */
export function aiAsks(talk, id, text, by, options, now) {
  addToThread(talk, { from: "ai", by: by || null, text, at: now, ask: id, options })
}

/** What an agent wrote, as shown: control and direction characters out, its lines and indents kept. Or null. */
export function plainText(v) {
  if (typeof v !== "string") return null
  return v.replace(/\r\n?/g, "\n").replace(/(?![\n\t\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/^\s*\n/, "").trimEnd() || null
}

/** Plain text (line breaks kept), cut to `max`, or null. */
export function cleanText(v, max = TEXT_MAX) {
  const s = plainText(v)?.replace(/[^\S\n]+/g, " ").replace(/\n{3,}/g, "\n\n").trim()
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

/** The person wrote something that isn't an answer. → its entry, `waiting` until the relay has it. */
export function personSays(talk, text, now) {
  const t = cleanText(text)
  if (!t) return null
  const id = `m${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`
  addToThread(talk, { from: "you", id, text: t, at: now })
  return talk.thread.at(-1)
}
const waiting = (e) => e.from === "you" && !!e.id && e.n === undefined && !e.failed
/** The person's oldest message the relay doesn't have yet. */
export const nextWaiting = (talk) => talk.thread.find(waiting) ?? null
/** The relay has message `id`, as number `n`. */
export function relayHas(talk, id, n, now) {
  const e = talk.thread.find((x) => x.id === id)
  if (e) e.n = n ?? null  // null: a relay that doesn't tell the number
  hasHeard(talk, talk.heard, now)
}
/** The relay won't ever take message `id`: it stays on show, with why. */
export function wontSend(talk, id, why) {
  const e = talk.thread.find((x) => x.id === id)
  if (e) e.failed = why
}
/** Takes back message `id`: the person still has it as a draft. */
export const takeBack = (talk, id) => { talk.thread = talk.thread.filter((e) => e.id !== id) }
/** An agent has read message `n`, and so those before it. */
export function hasHeard(talk, n, now) {
  talk.heard = Math.max(talk.heard, n)
  for (const e of talk.thread) if (e.id && e.n != null && e.n <= talk.heard) e.sent ??= now
}
/** What the person sent last, a message or an answer (`to`: the question's text). */
export function lastOf(talk) {
  const e = talk.thread.findLast((x) => x.from === "you" && !x.skipped)
  if (!e) return null
  const q = e.answers && talk.thread.find((x) => x.ask === e.answers)
  return { text: e.text, at: e.at, ...(e.answers ? { to: q?.text ?? "" } : { sent: e.sent, waiting: waiting(e), failed: e.failed }) }
}

/** The person's reply to question `id`: an option's index, typed text, or neither (skipped). → the task's body, or null. */
export function answer(talk, id, { index, text } = {}, now) {
  const a = talk.asks.find((x) => x.id === id)
  if (!a) return null
  const given = index != null || text != null
  const reply = index != null ? (Number.isInteger(index) ? a.options[index] : null) : cleanText(text)
  if (given && !reply) return null
  talk.asks = talk.asks.filter((x) => x !== a)
  addToThread(talk, reply ? { from: "you", text: reply, at: now, answers: id } : { from: "you", text: null, at: now, answers: id, skipped: true })
  return reply ? { answer: reply } : { answer: null, skipped: true }
}

/** Tasks a resumed session still has to finish, or may have to finish again. */
export const openTasks = (talk) => [...talk.asks, ...talk.done].map((x) => x.id)
