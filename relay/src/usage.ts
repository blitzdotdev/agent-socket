// Anonymous usage events for app mode, so the operator sees which steps of an
// app inside an AI chat work and which fail. One data point per step in Workers
// Analytics Engine (the USAGE binding, the hosted relay's only: opt-in; a relay without it writes nothing):
//
//   blob1  serving host   the host the request came to (a connector domain, or the relay's own)
//   blob2  door           app_mcp (/apps/<host>/mcp), mcp (/mcp: approved or connector apps), page (the page's endpoints)
//   blob3  app host       also index1, the sampling key
//   blob4  app name       the manifest's name, when known
//   blob5  step           open, card, listen, woken, listen_end, page_event, fallback, state, events, request; for an
//                         app in a browser tab: tab_page (the page), tab (it hands the relay its link), call (<name>_call)
//   blob6  detail         the page event's kind; the listen's mode (task, wait, at_once); the Events method; the MCP method
//   blob7  outcome        ok, started, stored, sent, or the error code answered
//   blob8  client         MCP clientInfo name/version, else "ua:" and the User-Agent's first product token;
//                         the page's endpoints: the chat its origin belongs to (claude.ai), "tab" for an app in a
//                         browser tab (its page is on the host it calls), else "page"
//   blob9  MCP era        the request's protocol version (2026-07-28, or the MCP-Protocol-Version header), else ""
//   double1               how long a listen waited, in ms
//   double2               how many events a wake or a fallback carried
//   double3               1 when a page event came while an agent listened
//
// Never content, event text or data, session or task ids, tokens, IP addresses
// or full user agents. With DEBUG=1 the last RECENT_MAX are also kept in memory
// for GET /_debug/usage (worker.ts), with or without the binding.

import type { Env } from "./types"
import type { Json, Rpc } from "./mcp-core"

export type Door = "app_mcp" | "mcp" | "page"
export type Step = "open" | "card" | "listen" | "woken" | "listen_end" | "page_event" | "fallback" | "state" | "events" | "request"
  | "tab_page" | "tab" | "call"

export interface UsageEvent {
  step: Step
  outcome: string
  detail?: string
  host: string
  name?: string
  ms?: number
  count?: number
  listening?: boolean
}

/** Records one event; m: the MCP request it answers (its client and era). */
export type Usage = (e: UsageEvent, m?: Rpc) => void

const META_VERSION = "io.modelcontextprotocol/protocolVersion"
const META_CLIENT = "io.modelcontextprotocol/clientInfo"
const RECENT_MAX = 200
const recent: object[] = []

/** What this isolate wrote last (DEBUG=1 only). */
export const recentUsage = () => recent.slice()

// Letters, digits and a few separators only, cut short: a name, never free text.
const clean = (v: unknown, max: number) => typeof v === "string" ? v.replace(/[^A-Za-z0-9 ._@/+:-]/g, "_").slice(0, max) : ""
const metaOf = (m: Rpc | undefined) => (m?.params?._meta && typeof m.params._meta === "object" && !Array.isArray(m.params._meta) ? m.params._meta : {}) as { [k: string]: Json }

function clientOf(req: Request, door: Door, m: Rpc | undefined): string {
  if (door === "page") {
    const origin = req.headers.get("origin") ?? ""
    return origin.endsWith(".claudemcpcontent.com") ? "claude.ai" : origin === new URL(req.url).origin ? "tab" : "page"
  }
  const info = metaOf(m)[META_CLIENT] as { name?: unknown; version?: unknown } | undefined
  if (info && typeof info === "object" && typeof info.name === "string") return `${clean(info.name, 40)}/${clean(info.version, 20)}`
  const ua = (req.headers.get("user-agent") ?? "").match(/^[A-Za-z][A-Za-z0-9._-]{0,39}(?:\/[A-Za-z0-9._-]{1,20})?/)?.[0]
  return ua ? `ua:${ua}` : ""
}

function eraOf(req: Request, m: Rpc | undefined): string {
  const v = metaOf(m)[META_VERSION] ?? req.headers.get("mcp-protocol-version")
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : ""
}

/** The recorder for one request: to the USAGE binding, and with DEBUG=1 to memory; a no-op with neither. */
export function usage(req: Request, env: Env, door: Door): Usage {
  const out = env.USAGE
  if (!out && env.DEBUG !== "1") return () => {}
  const serving = new URL(req.url).host.slice(0, 100)
  return (e, m) => {
    const host = e.host.slice(0, 96)
    const point = {
      blobs: [serving, door, host, clean(e.name, 64), e.step, clean(e.detail, 40), clean(e.outcome, 40), clientOf(req, door, m), eraOf(req, m)],
      doubles: [Math.max(0, Math.round(e.ms ?? 0)), e.count ?? 0, e.listening ? 1 : 0],
      indexes: [host],
    }
    // Analytics must never fail a request.
    try { out?.writeDataPoint(point) } catch (err) { console.error(`usage event not written: ${err instanceof Error ? err.message : String(err)}`) }
    if (env.DEBUG === "1") {
      recent.push(point)
      if (recent.length > RECENT_MAX) recent.shift()
    }
  }
}
