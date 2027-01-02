// Helpers for the MCP Events extension (relay/src/events.ts): a webhook
// endpoint on 127.0.0.1 that checks Standard Webhooks signatures and answers
// the verification challenge, a reader for an events/stream SSE response, and
// a 2026-07-28 client for /mcp. The harness relay runs with
// APP_DEV_LOCALHOST=1, so a webhook URL may be http://127.0.0.1:<port>.

import http from "node:http"
import { createHmac, randomBytes } from "node:crypto"

export const MODERN = "2026-07-28"
export const EVENTS_EXT = "io.modelcontextprotocol/events"
export const SUB_META = "io.modelcontextprotocol/subscriptionId"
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
 * {status?, body?, delayMs?} or undefined for the default. maxOpen(path): the most requests to `path` it held
 * open at once. Returns {url(path), requests, events(), waitFor(pred, ms), plan, maxOpen, close}.
 */
export async function catcher() {
  const requests = []
  const open = new Map(), most = new Map()
  let plan = () => undefined
  const server = http.createServer((req, res) => {
    let raw = ""
    req.on("data", (d) => { raw += d })
    req.on("end", () => {
      let body = null
      try { body = JSON.parse(raw) } catch {}
      const r = { path: req.url, headers: req.headers, raw, body, at: Date.now() }
      requests.push(r)
      open.set(r.path, (open.get(r.path) ?? 0) + 1)
      most.set(r.path, Math.max(most.get(r.path) ?? 0, open.get(r.path)))
      const out = plan(r)
      const answer = () => {
        open.set(r.path, open.get(r.path) - 1)
        if (out?.status) { res.writeHead(out.status, { "content-type": "application/json", ...(out.location ? { location: out.location } : {}) }); res.end(out.body ?? ""); return }
        res.writeHead(200, { "content-type": "application/json" })
        res.end(body?.type === "verification" ? JSON.stringify({ challenge: body.challenge }) : "{}")
      }
      if (out?.delayMs) setTimeout(answer, out.delayMs)
      else answer()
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
    maxOpen: (path) => most.get(path) ?? 0,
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

/** Reads an SSE response's data frames as JSON: {next(pred, ms), frames, closed, abort()}. */
export function sse(res, controller) {
  const frames = []
  let closed = false
  const reader = res.body.getReader()
  const done = (async () => {
    let buf = ""
    const dec = new TextDecoder()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf("\n\n")) >= 0) {
          const frame = buf.slice(0, i)
          buf = buf.slice(i + 2)
          const data = frame.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n")
          if (data) frames.push(JSON.parse(data))
        }
      }
    } catch {}
    closed = true
  })()
  return {
    frames,
    get closed() { return closed },
    done,
    /** The first frame (after `from`) matching pred, or null after ms. */
    async next(pred, ms = 5000, from = 0) {
      for (const end = Date.now() + ms; Date.now() < end;) {
        const hit = frames.slice(from).find(pred)
        if (hit) return hit
        if (closed) return frames.slice(from).find(pred) ?? null
        await new Promise((r) => setTimeout(r, 50))
      }
      return null
    },
    abort: () => controller.abort(),
  }
}

/**
 * A 2026-07-28 request to an MCP endpoint, with the headers the transport wants. Returns {status, json, res}
 * (res unread when the reply is an SSE stream; then `stream` reads it).
 */
export async function mcp(url, method, params = {}, { headers = {}, meta = {}, id = Math.floor(Math.random() * 1e9) } = {}) {
  const name = ["events/poll", "events/stream", "events/subscribe", "events/unsubscribe", "tools/call"].includes(method) ? params.name : undefined
  const controller = new AbortController()
  const send = () => fetch(url, {
    method: "POST", signal: controller.signal,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": MODERN, "mcp-method": method, ...(name !== undefined ? { "mcp-name": name } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": MODERN, ...meta } } }),
  })
  let res = await send()
  // wrangler dev's own 503, not the relay's: a POST on a connection that was idle for just under 5 s, as it closes.
  if (res.status === 503 && (await res.clone().text()).startsWith("Your worker restarted mid-request")) res = await send()
  if ((res.headers.get("content-type") ?? "").startsWith("text/event-stream")) return { status: res.status, id, stream: sse(res, controller) }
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
