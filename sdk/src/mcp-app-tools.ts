// The MCP App transport's page tools (mcp-app.ts), without the DOM: how a link
// door tool becomes a tool the page offers inside an MCP Apps host, and how its result
// becomes an MCP tool result. Unit-tested on their own (test/mcp-app.test.mjs).

import type { Tool } from "./types.js"

export interface PageTool {
  /** The name the agent calls it by: from the path (/page_info → page_info, /a/b.c → a_b_c), the method in front when two tools share a path. */
  name: string
  tool: Tool
}

/** The page tool name for a path: /page_info → page_info, /a/b.c → a_b_c. */
export function pageToolName(path: string): string {
  return path.replace(/^\/+/, "").replace(/[^A-Za-z0-9_]/g, "_") || "index"
}

/**
 * Names for every tool. Tools whose paths map to one name (the same path
 * under two methods, or /a.b and /a_b) get the method in front: get_info,
 * post_info. Throws if names still collide.
 */
export function pageTools(tools: Tool[]): PageTool[] {
  const byName = new Map<string, Tool[]>()
  for (const t of tools) {
    const n = pageToolName(t.path)
    byName.set(n, [...(byName.get(n) ?? []), t])
  }
  const out: PageTool[] = []
  for (const [n, group] of byName) {
    for (const t of group) out.push({ name: group.length > 1 ? `${(t.method ?? "POST").toLowerCase()}_${n}` : n, tool: t })
  }
  const seen = new Set<string>()
  for (const p of out) {
    if (seen.has(p.name)) throw new Error(`two tools would both be called ${p.name} inside a host; give them different paths`)
    seen.add(p.name)
  }
  return out
}

/** What tools/list answers for a page tool. */
export function listedTool(p: PageTool): { name: string; description: string; inputSchema: unknown } {
  return { name: p.name, description: p.tool.description, inputSchema: p.tool.input_schema ?? { type: "object" } }
}

export { normalizeResult } from "./result.js"

export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

const IMAGE_TYPES = /^image\/(?:png|jpeg|webp|gif)$/

/**
 * A body in MCP's tool-result shape, {content: [{type: "text", text}, {type: "image", data, mimeType}, …]},
 * as its content, or null for any other body. Such a body reaches the agent as it is: its text as text, not
 * inside JSON, and its images as images. Other keys (isError, structuredContent) are allowed and ignored.
 */
export function mcpContent(body: unknown): Content[] | null {
  const c = (body as { content?: unknown } | null)?.content
  if (!body || typeof body !== "object" || Array.isArray(body) || !Array.isArray(c) || !c.length) return null
  const ok = c.every((x: any) => x && typeof x === "object" && (
    (x.type === "text" && typeof x.text === "string") ||
    (x.type === "image" && typeof x.data === "string" && typeof x.mimeType === "string" && IMAGE_TYPES.test(x.mimeType) && /^[A-Za-z0-9+/=]*$/.test(x.data))))
  return ok ? c.map((x: any) => x.type === "text" ? { type: "text", text: x.text } : { type: "image", data: x.data, mimeType: x.mimeType }) : null
}

/**
 * A finished call as an MCP tool result: a body in MCP's tool-result shape as
 * it is (mcpContent), any other body as text (JSON unless it is a string) with
 * data-URL images in it as image content; isError from 400 up.
 */
export function callResult(status: number, body: unknown): { content: Content[]; isError: boolean } {
  const native = mcpContent(body)
  if (native) {
    const isError = status >= 400 || (body as { isError?: unknown }).isError === true
    if (status >= 400) native.unshift({ type: "text", text: `Error ${status}` })
    return { content: native, isError }
  }
  const images: Content[] = []
  let text: string
  if (body === undefined || body === null) text = ""
  else if (typeof body === "string") text = pullImages(body, images) as string
  // Through JSON first, as the link door sends it (toJSON: a Date stays its ISO string).
  else text = JSON.stringify(pullImages(JSON.parse(JSON.stringify(body)), images))
  if (status >= 400) text = `Error ${status}${text ? `: ${text}` : ""}`
  else if (!text) text = `Done (${status}).`
  return { content: [{ type: "text", text }, ...images], isError: status >= 400 }
}

function pullImages(v: unknown, out: Content[]): unknown {
  if (typeof v === "string") {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(v)
    if (!m) return v
    out.push({ type: "image", mimeType: m[1]!, data: m[2]! })
    return `[image ${out.length}, attached]`
  }
  if (Array.isArray(v)) return v.map((x) => pullImages(x, out))
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pullImages(x, out)]))
  return v
}

/**
 * Tells the relay that the page sent the wake event `seq` by ui/message (POST <events>/told), retrying a refused or
 * failed request (honouring Retry-After). confirmed: the relay answered; heard: a listen heard the event first, so the
 * page should send nothing.
 */
export async function toldRelay(events: string, seq: number, opts: { fetch?: typeof fetch; tries?: number; waitMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<{ confirmed: boolean; heard: boolean }> {
  const f = opts.fetch ?? fetch
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const tries = opts.tries ?? 4
  for (let i = 0; i < tries; i++) {
    if (i) await sleep(opts.waitMs ?? 1000)
    try {
      const res = await f(`${events}/told`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ seq }) })
      if (res.ok) return { confirmed: true, heard: !!((await res.json()) as { heard?: boolean }).heard }
      if (res.status === 429) { const after = Number(res.headers.get("retry-after")); if (after > 0 && i < tries - 1) await sleep(Math.min(after, 10) * 1000) }
      else if (res.status < 500) return { confirmed: false, heard: false } // not retried: a 4xx other than 429 won't change
    } catch { /* out of reach: try again */ }
  }
  return { confirmed: false, heard: false }
}
