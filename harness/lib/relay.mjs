// Helpers for talking to the relay: HTTP fetches and raw WebSocket clients.
//
// Reads RELAY_URL env var (defaults to http://localhost:8787).

import { WebSocket } from "ws"

export const RELAY_HTTP = process.env.RELAY_URL ?? "http://localhost:8787"
export const RELAY_WS = RELAY_HTTP.replace(/^http/, "ws")
export const RELAY_IS_LOCAL = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/.test(RELAY_HTTP)

/** Scenarios that drive /_debug/* or ?force_session= return this against a relay without DEBUG=1. */
export async function needsDebug() {
  const r = await fetch(`${RELAY_HTTP}/_debug/health`).catch(() => null)
  return r?.ok ? null : { skip: "needs a DEBUG=1 relay" }
}

/** GET against the relay. Returns { status, body } where body is text. */
export async function httpGet(path) {
  const r = await fetch(`${RELAY_HTTP}${path}`)
  const body = await r.text()
  return { status: r.status, body, headers: r.headers }
}

/** POST JSON. body is an object (or null). Returns { status, body, json }. */
export async function httpPost(path, body) {
  const r = await fetch(`${RELAY_HTTP}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body == null ? "" : JSON.stringify(body),
  })
  const text = await r.text()
  let json
  try { json = text ? JSON.parse(text) : null } catch { json = null }
  return { status: r.status, body: text, json }
}

/**
 * Open a raw WS to /v1/_ws. Returns an object with:
 *   send(frame)            — JSON-stringify and send
 *   waitFor(predicate, ms) — resolves with the first incoming frame
 *                            matching the predicate, rejects on timeout
 *   close()                — close the WS
 *   ws                     — the underlying ws instance
 *
 *   closed                 — promise of { code, reason } once the WS closes
 *
 * opts.headers — extra headers on the upgrade request (e.g. { origin: "..." })
 * opts.origin  — shorthand for setting the Origin header
 * opts.resumeSession — open /v1/_ws?session=<id> (a resume attempt)
 */
export function openRawWs(opts = {}) {
  const qs = opts.resumeSession ? `?session=${encodeURIComponent(opts.resumeSession)}`
    : opts.forceSession ? `?force_session=${encodeURIComponent(opts.forceSession)}` : ""
  // opts.base: another relay's http(s) base (68-hosted-limits boots its own).
  const url = `${opts.base ? opts.base.replace(/^http/, "ws") : RELAY_WS}/v1/_ws${qs}`
  const headers = { ...(opts.headers ?? {}) }
  if (opts.origin) headers.origin = opts.origin
  const ws = new WebSocket(url, { headers })

  const inbox = []
  const waiters = []
  const closed = new Promise((resolve) => ws.on("close", (code, reason) => resolve({ code, reason: reason?.toString() ?? "" })))

  ws.on("message", (data) => {
    let msg
    try { msg = JSON.parse(data.toString()) } catch { msg = { raw: data.toString() } }
    inbox.push(msg)
    // Try to satisfy waiters.
    for (let i = 0; i < waiters.length; i++) {
      const w = waiters[i]
      if (w.predicate(msg)) {
        waiters.splice(i, 1)
        w.resolve(msg)
        break
      }
    }
  })

  function send(frame) {
    ws.send(JSON.stringify(frame))
  }

  function waitFor(predicate, timeoutMs = 5000) {
    // Check inbox first
    for (let i = 0; i < inbox.length; i++) {
      if (predicate(inbox[i])) {
        return Promise.resolve(inbox[i])
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = waiters.findIndex((w) => w.resolve === resolve)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`waitFor timeout after ${timeoutMs}ms`))
      }, timeoutMs)
      const wrappedResolve = (v) => { clearTimeout(timer); resolve(v) }
      waiters.push({ predicate, resolve: wrappedResolve })
    })
  }

  function waitOpen(timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`ws open timeout after ${timeoutMs}ms`)), timeoutMs)
      ws.once("open", () => { clearTimeout(timer); resolve() })
      ws.once("error", (e) => { clearTimeout(timer); reject(e) })
    })
  }

  function close() {
    try { ws.close() } catch {}
  }

  return { ws, send, waitFor, waitOpen, close, inbox, closed }
}

/**
 * Force-close a session's app WS (DEBUG relay). end: also end the session.
 * holdMs: hold the session this long instead of the relay's RESUME_GRACE_MS.
 */
export async function killWs(sessionId, { end = false, holdMs } = {}) {
  const qs = end ? "?end=1" : holdMs !== undefined ? `?hold=${holdMs}` : ""
  return fetch(`${RELAY_HTTP}/_debug/kill-ws/${sessionId}${qs}`, { method: "POST" })
}

/** What a session's DO holds (DEBUG relay): { session, appConnected, heldUntil, alarm, tokens, tasks, storageKeys }. */
export async function debugState(sessionId) {
  return (await fetch(`${RELAY_HTTP}/_debug/state/${sessionId}`)).json()
}

/** Reset a session's DO as an eviction would: memory and sockets gone, storage kept (DEBUG relay). */
export async function evict(sessionId) {
  return fetch(`${RELAY_HTTP}/_debug/evict/${sessionId}`, { method: "POST" })
}

/** HEARTBEAT_TIMEOUT_MS of the relay under test (run.mjs exports it when it boots one). */
export function heartbeatTimeoutMs() {
  return parseInt(process.env.HEARTBEAT_TIMEOUT_MS ?? "50000", 10)
}

/**
 * SDK heartbeat options for the relay under test. The SDK pings every 25 s by
 * default, which only works against the production 50 s liveness window: the
 * harness relay drops an app after 6 s of silence, so an SDK session that sits
 * idle that long would be closed (4408) and resumed mid-scenario.
 */
export function sdkHeartbeat() {
  return { heartbeatIntervalMs: Math.max(500, Math.floor(heartbeatTimeoutMs() / 3)) }
}

/** Poll `cond` every 50 ms; throws with `what` if it isn't true within `ms`. */
export async function until(cond, what, ms = 10_000) {
  for (const end = Date.now() + ms; !(await cond());) {
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

/** RESUME_GRACE_MS of the relay under test (run.mjs exports it when it boots one). */
export function resumeGraceMs() {
  return parseInt(process.env.RESUME_GRACE_MS ?? "60000", 10)
}

// The served agents.md without the relay's own closing note (AGENTS_MD_NOTE, set by the production config) and
// trailing whitespace: what scenarios that compare it with the app's text should compare. 92 checks the note itself.
export function withoutRelayNote(body) {
  const m = /\n\n---\n\n_[^\n]*_\n$/.exec(body)
  // … and without the relay's section on messages (93 checks it).
  return (m ? body.slice(0, m.index) : body).trimEnd().replace(/\n\n## Other agents\n\n[^\n]*$/, "").trimEnd()
}

/** The relay's own tools, which every session's tools.json ends with (messages, 93). */
export const RELAY_TOOLS = ["POST /say", "GET /read", "POST /_as_files"]
export const RELAY_PATHS = RELAY_TOOLS.map((t) => t.split(" ")[1])
