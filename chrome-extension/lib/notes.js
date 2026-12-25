// What the AI says it is doing, shown on the page in the bar: a `note` on any
// tool call, or /say on its own, and with it `by`, the name of who says it ("Claude"). The name belongs to
// that one note: several agents can share a tab's link. Text written by the AI: it is always shown as
// the AI's words, as text, and never decides anything.

export const NOTE_MAX = 160
export const NAME_MAX = 24
// A note stays while the AI works, and this long after its last call.
export const NOTE_MS = 30_000

/** Whether a note { at, stays } still shows. One from /say stays until the AI does something else: it may be the last word. */
export function noteShows(note, lastCallAt, now) {
  const later = (lastCallAt ?? 0) > note.at
  return (note.stays && !later) || now - Math.max(note.at, lastCallAt ?? 0) < NOTE_MS
}

export const NAME_SCHEMA = { type: "string", maxLength: NAME_MAX, description: "Your name (\"Claude\"), shown with this note. Send it with every note: other agents may be using the tab too." }
const NOTE_SCHEMA = { type: "string", maxLength: NOTE_MAX, description: "What this step is for, in a short sentence for the person watching the page." }

/** One line of plain text at most `max` long, or null. */
export function cleanNote(v, max = NOTE_MAX) {
  if (typeof v !== "string") return null
  // Control and direction characters could garble the bar. (Not the two joiners: Hindi and Persian words, and emoji, need them.)
  const s = v.replace(/(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim()
  if (!s) return null
  const chars = [...s]
  return chars.length > max ? `${chars.slice(0, max - 1).join("").trimEnd()}…` : s
}

/** The name to show with a note, or null ("AI" shows then). It can't pass for the extension itself. */
export function cleanName(v) {
  const s = cleanNote(v, NAME_MAX)?.replace(/[:\s]+$/, "")
  return s && !/agent\s*socket/i.test(s) ? s : null
}

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v)

/** The tool with `note` and `by` among its inputs, unless it has its own or takes no body. */
export function withNote(t) {
  const schema = isObject(t.input_schema) ? t.input_schema : { type: "object" }
  if (t.path === "/say" || (t.method ?? "POST").toUpperCase() === "GET" || isObject(schema.properties) && ["note", "by"].some((k) => Object.hasOwn(schema.properties, k))) return t
  return { ...t, takesNote: true, input_schema: { ...schema, properties: { ...schema.properties, note: NOTE_SCHEMA, by: NAME_SCHEMA } } }
}

/** → { note, by, ctx }: the call's note and name, and the call without them (the tool never sees them). */
export function takeNote(t, ctx) {
  if (!t.takesNote || typeof ctx?.body !== "string" || !/"(note|by)"/.test(ctx.body)) return { note: null, by: null, ctx }
  let args
  try { args = JSON.parse(ctx.body) } catch { return { note: null, by: null, ctx } }
  if (!isObject(args)) return { note: null, by: null, ctx }
  const { note, by, ...rest } = args
  return { note: cleanNote(note), by: cleanName(by), ctx: Object.create(ctx, { body: { value: JSON.stringify(rest), enumerable: true } }) }
}
