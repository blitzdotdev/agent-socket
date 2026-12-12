// Helpers for the MCP Events extension (relay/src/events.ts): a webhook
// endpoint on 127.0.0.1 that checks Standard Webhooks signatures and answers
// the verification challenge, and a 2026-07-28 client for both MCP servers. The harness relay runs with
// APP_DEV_LOCALHOST=1, so a webhook URL may be http://127.0.0.1:<port>.

import http from "node:http"
import { createHmac, randomBytes } from "node:crypto"

export const MODERN = "2026-07-28"
export const EVENTS_EXT = "io.modelcontextprotocol/events"
export const CODES = { InvalidParams: -32602, NotFound: -32023, Forbidden: -32024, ResourceExhausted: -32025, Unsupported: -32026, CallbackEndpointError: -32027 }

/** A Standard Webhooks secret: whsec_ + base64 of 32 random bytes. */
export const newSecret = () => "whsec_" + randomBytes(32).toString("base64")

/** Whether any v1 signature in `header` is HMAC-SHA256(secret, "<id>.<ts>.<body>"). */
export function signedBy(secret, id, ts, body, header) {
  const want = createHmac("sha256", Buffer.from(secret.slice(6), "base64")).update(`${id}.${ts}.${body}`).digest("base64")
  return String(header ?? "").split(" ").some((s) => s === `v1,${want}`)
}

/**
 * A webhook endpoint. Each request is recorded as {path, headers, raw, body, at}. By default it echoes a
 * verification challenge and answers 200; `plan(fn)` sets how the next requests are answered: fn(req) →
 * {status, body?} or undefined for the default. Returns {url(path), requests, events(), waitFor(pred, ms), plan, close}.
 */
export async function catcher() {
  const requests = []
  let plan = () => undefined
  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (d) => { raw += d })
    req.on("end", () => {
      let body = null
      try { body = JSON.parse(raw) } catch {}
      const r = { path: req.url, headers: req.headers, raw, body, at: Date.now() }
      requests.push(r)
      const out = plan(r)
      if (out) { res.writeHead(out.status, { "content-type": "application/json" }); res.end(out.body ?? ""); return }
      res.writeHead(200, { "content-type": "application/json" })
      res.end(body?.type === "verification" ? JSON.stringify({ challenge: body.challenge }) : "{}")
    })
  })
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  const base = `http://127.0.0.1:${server.address().port}`
  return {
    url: (path = "/hook") => base + path,
    requests,
    /** Event deliveries (bodies without a type) to `path`. */
    events: (path) => requests.filter((r) => r.body && !r.body.type && (!path || r.path === path)),
    plan: (fn) => { plan = fn },
    async waitFor(pred, ms = 5000) {
      for (const end = Date.now() + ms; Date.now() < end;) {
        const hit = requests.find(pred)
        if (hit) return hit
        await new Promise((r) => setTimeout(r, 50))
      }
      return null
    },
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()) }),
  }
}

/** Whether a recorded request carries the headers and a signature `secret` verifies. */
export function wellSigned(r, secret) {
  const h = r.headers
  return !!h["webhook-id"] && /^[A-Za-z0-9_-]+$/.test(h["webhook-id"]) && Math.abs(Number(h["webhook-timestamp"]) - Date.now() / 1000) < 300 &&
    signedBy(secret, h["webhook-id"], h["webhook-timestamp"], r.raw, h["webhook-signature"]) && h["content-type"] === "application/json"
}

/** A 2026-07-28 request to an MCP endpoint, with the headers the transport wants. Returns {status, json, text, id}. */
export async function mcp(url, method, params = {}, { headers = {}, meta = {}, id = Math.floor(Math.random() * 1e9) } = {}) {
  const name = ["events/poll", "events/stream", "events/subscribe", "events/unsubscribe", "tools/call"].includes(method) ? params.name : undefined
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MODERN, "mcp-method": method, ...(name !== undefined ? { "mcp-name": name } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, ...meta } } }),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: res.status, json, text, id }
}

/** The initialize-based era: one JSON-RPC answer. */
export async function legacy(url, method, params = {}) {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
  return res.json()
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
