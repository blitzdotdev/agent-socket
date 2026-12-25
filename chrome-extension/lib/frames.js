// Pages embedded in the connected tab (iframes). /page_info lists them; the
// page tools take `frame` to act inside one. The site lock holds for them as
// for the tab: a frame is usable only on a site the user allowed.

export const FRAME_TOOLS = new Set(["/eval", "/page_info", "/dom_query", "/click", "/fill", "/wait_for", "/scroll", "/get_text", "/get_html"])
const FRAME_SCHEMA = { type: "integer", description: "Act inside an embedded page: its `frame` from /page_info's `frames`." }
const MIN_SIZE = 40, MAX_FRAMES = 20

export const withFrame = (t) => (FRAME_TOOLS.has(t.path) ? { ...t, takesFrame: true, input_schema: { ...t.input_schema, properties: { ...t.input_schema?.properties, frame: FRAME_SCHEMA } } } : t)

/** → { frame, ctx }: the frame asked for (null: the page itself; undefined: not a frame number), and the call without it. */
export function takeFrame(t, ctx) {
  if (!t.takesFrame || typeof ctx?.body !== "string" || !ctx.body.includes('"frame"')) return { frame: null, ctx }
  let args
  try { args = JSON.parse(ctx.body) } catch { return { frame: null, ctx } }
  if (!args || typeof args !== "object" || Array.isArray(args) || !Object.hasOwn(args, "frame")) return { frame: null, ctx }
  const { frame, ...rest } = args
  const n = frame === null || frame === 0 ? null : Number.isSafeInteger(frame) && frame > 0 ? frame : undefined
  return { frame: n, ctx: Object.create(ctx, { body: { value: JSON.stringify(rest), enumerable: true } }) }
}

/** /page_info's list, from what each frame said about itself: `usable(origin)` → whether tools may act in it. */
export function frameList(results, usable) {
  return results
    .filter((r) => r?.frameId > 0 && r.result && r.result.w >= MIN_SIZE && r.result.h >= MIN_SIZE)
    .sort((a, b) => b.result.w * b.result.h - a.result.w * a.result.h)
    .slice(0, MAX_FRAMES)
    .map(({ frameId, result: { url, origin, title, w, h } }) => (usable(origin)
      ? { frame: frameId, url: String(url).slice(0, 300), title: String(title ?? "").slice(0, 100), w, h, usable: true }
      : { frame: frameId, url: origin, w, h, usable: false }))
}

/** Embedded pages Safari keeps the extension out of (it allows site by site), from what the pages around them say. No number: no tool can act there. */
export function closedFrames(results) {
  const reached = new Set(results.map((r) => r?.result?.origin))
  const out = new Map()
  for (const { src, w, h } of results.flatMap((r) => r?.result?.embeds ?? [])) {
    let u
    try { u = new URL(src) } catch { continue }
    if (!/^https?:$/.test(u.protocol) || w < MIN_SIZE || h < MIN_SIZE || reached.has(u.origin) || out.has(u.origin)) continue
    out.set(u.origin, { url: u.origin, w, h, usable: false, reason: `Safari hasn't let Agent Socket into ${u.host}. The user can open that site in Safari and allow Agent Socket there, then reload this page.` })
  }
  return [...out.values()].slice(0, MAX_FRAMES)
}
