// The MCP App transport's page tools (mcp-app.ts), without the DOM: how a link
// door tool becomes a tool the page offers inside an MCP Apps host, and how its result
// becomes an MCP tool result. Unit-tested on their own (test/mcp-app.test.mjs).

import type { Tool, ToolResult } from "./types.js"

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

/** A handler's return value as status, body and task id (a bare value is a 200 body), as the link door reads it. */
export function normalizeResult(result: ToolResult): { status: number; body: unknown; taskId?: string } {
  const r = result as { status?: unknown; body?: unknown; taskId?: unknown } | null
  if (r && typeof r === "object" && typeof r.status === "number") {
    return { status: r.status, body: r.body, ...(typeof r.taskId === "string" ? { taskId: r.taskId } : {}) }
  }
  return { status: 200, body: result }
}

export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }

/**
 * A finished call as an MCP tool result: the body as text (JSON unless it is
 * a string), data-URL images in it as image content, isError from 400 up.
 */
export function callResult(status: number, body: unknown): { content: Content[]; isError: boolean } {
  const images: Content[] = []
  let text: string
  if (body === undefined || body === null) text = ""
  else if (typeof body === "string") text = body
  else text = JSON.stringify(pullImages(body, images))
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
