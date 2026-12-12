// Helpers for app mode (relay/src/apps.ts): a local app host that serves a
// manifest (and, optionally, a directory), and an MCP client for
// /apps/<host>/mcp (or /mcp) in both protocol eras. The harness relay runs with
// APP_DEV_LOCALHOST=1, so an app host may be 127.0.0.1:<port> over http.

import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { RELAY_HTTP } from "./relay.mjs"

export const MODERN = "2026-07-28"
export const TASK_META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }

/** A manifest that passes validation; `over` replaces top-level keys. */
export function goodManifest(over = {}) {
  return {
    name: "counter",
    title: "Counter",
    agentsMd: "# Counter\nA counter the person and you share. Its page tool increment adds to it.",
    card: { title: "Counter", subtitle: "A shared counter", icon: '<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg>' },
    script: "/app.js",
    csp: { connectDomains: ["https://api.example.com"], resourceDomains: ["https://cdn.example.com"] },
    open: { description: "Open the counter in the chat.", inputSchema: { type: "object", properties: { start: { type: "integer" } } } },
    ...over,
  }
}

/**
 * An app host on 127.0.0.1:<free port>. manifest: an object (sent as JSON), a
 * string (sent as is), or {status, headers?, body?} for a raw answer; left out,
 * the directory's own file. dir: a directory served for every other path. Returns {host, origin, hits(),
 * setManifest(m), close()}; hits() counts manifest fetches.
 */
export async function serveApp({ manifest, dir } = {}) {
  let current = manifest
  let hits = 0
  const server = http.createServer((req, res) => {
    const p = new URL(req.url, "http://x").pathname
    if (p === "/.well-known/agent-socket-app.json" && current !== undefined) {
      hits++
      const m = current
      if (m && typeof m === "object" && "status" in m) { res.writeHead(m.status, m.headers ?? {}); res.end(m.body ?? ""); return }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(typeof m === "string" ? m : JSON.stringify(m))
      return
    }
    if (dir) {
      const file = path.join(dir, p === "/" ? "index.html" : p.replace(/^\/+/, ""))
      if (file.startsWith(dir + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        const type = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" }[path.extname(file)] ?? "application/octet-stream"
        res.writeHead(200, { "content-type": type, "cache-control": "no-store", "access-control-allow-origin": "*" })
        res.end(fs.readFileSync(file))
        return
      }
    }
    res.writeHead(404); res.end("not found")
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const host = `127.0.0.1:${server.address().port}`
  return {
    host, origin: `http://${host}`,
    hits: () => hits,
    setManifest: (m) => { current = m },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()) }),
  }
}

/** The page origin claude.ai gives the app at this connector URL. */
export function sandboxOrigin(serverUrl) {
  return `https://${createHash("sha256").update(serverUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`
}

// Methods whose Mcp-Name header carries params.name (resources/read: params.uri).
const NAMED = new Set(["tools/call", "prompts/get", "events/poll", "events/stream", "events/subscribe", "events/unsubscribe"])

/** An MCP client for /apps/<host>/mcp (base: another relay's http base). */
export const appClient = (host, base = RELAY_HTTP) => mcpClient(`${base}/apps/${host}/mcp`)

/** An MCP client for any of the relay's MCP endpoints. post() also returns the reply's headers. */
export function mcpClient(url) {
  let nextId = 1
  const post = async (body, headers = {}) => {
    const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) })
    const text = await res.text()
    let json = null
    try { json = JSON.parse(text) } catch {}
    return { status: res.status, json, text, headers: res.headers }
  }
  /** One request of the initialize-based era: the JSON-RPC answer. */
  const legacy = async (method, params = {}) => (await post({ jsonrpc: "2.0", id: nextId++, method, params })).json
  /** One request of 2026-07-28: {status, json}. meta: extra _meta; headers: override the MCP headers. */
  const modern = (method, params = {}, { meta = {}, headers = {} } = {}) => {
    const name = method === "resources/read" ? params.uri : NAMED.has(method) ? params.name : undefined
    const h = { "mcp-protocol-version": MODERN, "mcp-method": method, ...(name !== undefined ? { "mcp-name": name } : {}), ...headers }
    return post({ jsonrpc: "2.0", id: nextId++, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, ...meta } } }, h)
  }
  return {
    url, pageOrigin: sandboxOrigin(url), post, legacy, modern,
    /** tools/call on 2026-07-28; tasks: offer the tasks extension; meta: other _meta. Returns the result (or throws on a JSON-RPC error). */
    async call(name, args = {}, { tasks = false, meta = {} } = {}) {
      const r = await modern("tools/call", { name, arguments: args }, { meta: tasks ? { ...meta, ...TASK_META } : meta })
      if (!r.json?.result) throw new Error(`${name}: ${r.status} ${r.text.slice(0, 300)}`)
      return r.json.result
    },
  }
}

/** Posts a page event for a session (origin defaults to the app's page origin; base: another relay). Returns {status, json, headers}. */
export async function postEvent(host, session, event, { origin, raw, ip, base = RELAY_HTTP } = {}) {
  const url = `${base}/apps/${host}/s/${session}/event`
  const headers = { "content-type": "text/plain;charset=UTF-8" }
  const o = origin === undefined ? sandboxOrigin(`${base}/apps/${host}/mcp`) : origin
  if (o) headers.origin = o
  if (ip) headers["cf-connecting-ip"] = ip
  const res = await fetch(url, { method: "POST", headers, body: raw ?? JSON.stringify(event) })
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers }
}

/** GET a session's state the way its page does. */
export async function sessionState(host, session, { origin, base = RELAY_HTTP } = {}) {
  const o = origin === undefined ? sandboxOrigin(`${base}/apps/${host}/mcp`) : origin
  const res = await fetch(`${base}/apps/${host}/s/${session}/state`, { headers: o ? { origin: o } : {} })
  return { status: res.status, json: await res.json().catch(() => null), headers: res.headers }
}

/** The _meta of a 2026-07-28 request from a client that shows MCP Apps (tasks: also offers MCP tasks). */
export const uiMeta = ({ tasks = false } = {}) => ({ "io.modelcontextprotocol/clientCapabilities": { extensions: {
  "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] }, ...(tasks ? { "io.modelcontextprotocol/tasks": {} } : {}),
} } })

export const textOf = (result) => (result?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n")
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
