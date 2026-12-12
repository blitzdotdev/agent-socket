// Events push delivery (events/stream): every open stream of the relay is held
// by ONE object, EventStreams (idFromName("all"); memory only), so streams cost
// one awake object, not one per stream or per session. Off unless
// EVENTS_STREAM=1. At most EVENTS_MAX_STREAMS (10,000) open at once,
// EVENTS_STREAMS_PER_PRINCIPAL (10) per link or app session and
// EVENTS_STREAMS_PER_ADDRESS (100) per client address. What is written and not
// yet read is held in memory, so it is capped: EVENTS_STREAM_MAX_BYTES (1 MiB)
// per stream and EVENTS_STREAMS_MAX_BYTES (64 MiB) in all, under the object's
// 128 MB; a stream past either ends (terminated, ResourceExhausted) and its
// client reconnects from its cursor.
//
// Opening: the worker passes the request here; this object registers the
// stream first, then asks the session's object to start it (startSource). The
// session marks itself (event-hooks.ts) and answers where the stream starts and
// what to replay; events it sends meanwhile are buffered, so none fall between.
// Then: the active notification, the replay, events as the session's object
// sends them (publish), a heartbeat when heartbeatMs passes without a message.
// A session's object is only called when it has an event, so a held stream
// never keeps one awake. The session's end, or its link's revocation, ends its
// streams: a terminated notification, then the StreamEventsResult.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"
import { type Json, rpcError, rpcReply } from "./mcp-core"
import { envNum } from "./app-manifest"
import { parseAgentToken, verifierId } from "./tokens"
import { addressKey } from "./limits"
import type { AppSession } from "./app-session"
import { type EventsFailure, type LoggedEvent, SUBSCRIPTION_META, failure, linkEventsReply, occurrence } from "./events"

const DEFAULT_MAX_STREAMS = 10_000
const DEFAULT_HEARTBEAT_MS = 30_000   // the spec's recommendation
const MIN_HEARTBEAT_MS = 5_000
const MAX_HEARTBEAT_MS = 60_000       // under the idle timeouts of common proxies (60-100 s)
const DEFAULT_PER_PRINCIPAL = 10
const DEFAULT_PER_ADDRESS = 100
const DEFAULT_STREAM_BYTES = 1024 * 1024
const DEFAULT_ALL_BYTES = 64 * 1024 * 1024
// A stream ended for its unread bytes gets this long to read its last frames; then it is cut.
const DRAIN_MS = 10_000

/** How the stream object reaches a stream's session. */
export type StreamSource =
  | { kind: "app"; session: string; host: string; made: number }
  | { kind: "link"; origin: string; token: string; task: string | null }

/** A session's answer to a new stream: where it starts, and the events to replay from there. */
export type StreamStart = { cursor: number; truncated: boolean; events: LoggedEvent[] }

/** One event as a session's object sends it here. match: the task it is about (task.completed). */
export type Published = { seq: number; match: string | null; event: LoggedEvent }

/** ip: the client's address (cf-connecting-ip), for the per-address cap. */
type OpenRequest = { rpcId: Json; name: string; source: StreamSource; cursor: number | null; maxAgeMs: number | null; heartbeatMs: number | null; ip: string }

/** The one stream object. */
export const streamObject = (env: Env) => env.EVENT_STREAMS.get(env.EVENT_STREAMS.idFromName("all"))

/** The key a session's object publishes a principal's events under (event-hooks.ts streamKey). */
export function streamKey(env: Env, source: StreamSource): string | null {
  if (source.kind === "app") return `app:${env.APP_SESSION.idFromName(source.session).toString()}`
  const t = parseAgentToken(source.token)
  return t ? `link:${t.sessionId}:${verifierId(t.verifier)}` : null
}

/** events/stream: the SSE response, or a JSON-RPC error when no stream opens. */
export function openStream(env: Env, o: OpenRequest): Promise<Response> {
  return streamObject(env).fetch("https://event-streams/open", { method: "POST", body: JSON.stringify(o) })
}

/** Ends the streams of these keys (a session ended, a link was revoked). */
export function endStreams(env: Env, keys: string[], error: { code: number; message: string }): Promise<void> {
  return streamObject(env).end(keys, error)
}

// The session's object starts the stream: marks itself and answers where it starts.
async function startSource(env: Env, o: OpenRequest): Promise<StreamStart | EventsFailure> {
  const s = o.source
  const at = { cursor: o.cursor, maxAgeMs: o.maxAgeMs }
  if (s.kind === "app") {
    // Typed by hand: the RPC stub's type of a Json-carrying result is too deep for tsc.
    const stub = env.APP_SESSION.get(env.APP_SESSION.idFromName(s.session)) as unknown as Pick<AppSession, "streamStart">
    return stub.streamStart(s.host, s.made, at, s.session, o.ip)
  }
  // The link's own path, so its checks apply (a revoked link, the link's rate). SQLite-backed sessions only,
  // so not RELAY_OLD's: those keep no task log.
  const sessionId = parseAgentToken(s.token)!.sessionId
  const res = await env.RELAY.get(env.RELAY.idFromName(sessionId)).fetch(new Request(`${s.origin}/v1/t/${s.token}/_as_events/stream`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ params: { name: o.name, cursor: o.cursor === null ? null : String(o.cursor), maxAgeMs: o.maxAgeMs }, task: s.task }),
  }))
  return linkEventsReply<StreamStart>(res)
}

interface Stream {
  rpcId: Json
  name: string
  key: string
  match: string | null
  heartbeatMs: number
  /** The last position sent or passed over: a heartbeat's cursor. */
  cursor: number
  last: number
  writer: WritableStreamDefaultWriter<Uint8Array> | null
  /** While the session starts the stream: what it publishes meanwhile. */
  buffer: Published[] | null
  /** The client's address key (per-address cap). */
  address: string
  /** Bytes written and not yet read by the client. */
  unread: number
}

export class EventStreams extends DurableObject<Env> {
  private byKey = new Map<string, Set<Stream>>()
  private byAddress = new Map<string, number>()
  private count = 0
  // Bytes written to all streams and not yet read.
  private unread = 0
  private ticker: ReturnType<typeof setInterval> | null = null

  override async fetch(req: Request): Promise<Response> {
    const o = await req.json() as OpenRequest
    const max = envNum(this.env.EVENTS_MAX_STREAMS, DEFAULT_MAX_STREAMS)
    const refuse = (f: EventsFailure) => rpcReply(rpcError(o.rpcId as string | number | null, f.error.code, f.error.message, f.error.data))
    if (max > 0 && this.count >= max) return refuse(failure("ResourceExhausted", `this relay holds its limit of ${max} open streams; poll (events/poll) or use a webhook (events/subscribe)`, { limit: "streams", max }))
    const key = streamKey(this.env, o.source)
    if (!key) return refuse(failure("InvalidParams", "not a link"))
    const who = o.source.kind === "link" ? "link" : "session"
    const perPrincipal = envNum(this.env.EVENTS_STREAMS_PER_PRINCIPAL, DEFAULT_PER_PRINCIPAL)
    if (perPrincipal > 0 && (this.byKey.get(key)?.size ?? 0) >= perPrincipal) return refuse(failure("ResourceExhausted", `at most ${perPrincipal} open streams per ${who}`, { limit: `streams_per_${who}`, max: perPrincipal }))
    const address = await addressKey(o.ip)
    const perAddress = envNum(this.env.EVENTS_STREAMS_PER_ADDRESS, DEFAULT_PER_ADDRESS)
    if (perAddress > 0 && (this.byAddress.get(address) ?? 0) >= perAddress) return refuse(failure("ResourceExhausted", `at most ${perAddress} open streams per client address`, { limit: "streams_per_address", max: perAddress }))
    const hb = Math.min(MAX_HEARTBEAT_MS, Math.max(MIN_HEARTBEAT_MS, o.heartbeatMs ?? DEFAULT_HEARTBEAT_MS))
    const s: Stream = { rpcId: o.rpcId, name: o.name, key, match: o.source.kind === "link" ? o.source.task : null, heartbeatMs: hb, cursor: 0, last: Date.now(), writer: null, buffer: [], address, unread: 0 }
    this.add(s)
    let start: StreamStart | EventsFailure
    try {
      start = await startSource(this.env, o)
    } catch (e) {
      start = failure("Forbidden", `the session couldn't be reached: ${e instanceof Error ? e.message : String(e)}`)
    }
    if ("error" in start) { this.remove(s); return refuse(start) }
    // The session ended (or the link was revoked) while the stream started: end() already took it.
    if (!this.byKey.get(key)?.has(s)) return refuse(failure("Forbidden", "the session ended while the stream started"))
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
    s.writer = writable.getWriter()
    // The client left (its read side was cancelled): free the place now, not at the next write.
    s.writer.closed.catch(() => this.remove(s))
    s.cursor = start.cursor
    this.send(s, "notifications/events/active", { cursor: String(start.cursor), truncated: start.truncated, heartbeatMs: hb })
    const buffered = s.buffer!
    s.buffer = null
    for (const e of start.events) this.deliver(s, { seq: e.seq, match: s.match, event: e })
    for (const p of buffered) this.deliver(s, p)
    this.tick()
    return new Response(readable, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" } })
  }

  /** Events for a key's streams; false when it has none. */
  publish(key: string, events: Published[]): boolean {
    const set = this.byKey.get(key)
    if (!set?.size) return false
    for (const s of set) {
      if (s.buffer) s.buffer.push(...events)
      else for (const p of events) this.deliver(s, p)
    }
    return true
  }

  /** The streams of these keys end: terminated, then the final result. */
  end(keys: string[], error: { code: number; message: string }): void {
    for (const key of keys) for (const s of [...this.byKey.get(key) ?? []]) this.finish(s, error)
  }

  // A stream ends: terminated and the StreamEventsResult (written whatever its unread bytes), then closed.
  private finish(s: Stream, error: { code: number; message: string; data?: Json }): void {
    const w = s.writer
    if (w) {
      this.send(s, "notifications/events/terminated", { error }, true)
      this.write(s, { jsonrpc: "2.0", id: s.rpcId, result: { resultType: "complete", _meta: { [SUBSCRIPTION_META]: s.rpcId } } }, true)
      w.close().catch(() => {})
      // A client that doesn't read them within DRAIN_MS is cut, so its bytes are freed.
      if (s.unread > 0) setTimeout(() => { if (s.unread > 0) w.abort().catch(() => {}) }, DRAIN_MS)
    }
    this.remove(s)
  }

  // Each event once, in order; one the stream doesn't match only moves its cursor.
  private deliver(s: Stream, p: Published): void {
    if (p.seq <= s.cursor) return
    if (s.match === null || s.match === p.match) this.send(s, "notifications/events/event", occurrence(s.name, p.event, p.seq))
    s.cursor = p.seq
  }

  private send(s: Stream, method: string, params: { [k: string]: Json }, last = false): void {
    this.write(s, { jsonrpc: "2.0", method, params: { ...params, _meta: { [SUBSCRIPTION_META]: s.rpcId } } }, last)
  }

  // A write is held until the client reads it (the stream's write resolves then), so its bytes count as
  // unread until then. Past a cap the stream ends instead; `last`: the ending's own frames, written anyway.
  private write(s: Stream, msg: object, last = false): void {
    const w = s.writer
    if (!w) return
    const bytes = new TextEncoder().encode(`data: ${JSON.stringify(msg)}\n\n`)
    const n = bytes.byteLength
    if (!last) {
      const perStream = envNum(this.env.EVENTS_STREAM_MAX_BYTES, DEFAULT_STREAM_BYTES)
      const all = envNum(this.env.EVENTS_STREAMS_MAX_BYTES, DEFAULT_ALL_BYTES)
      const over = perStream > 0 && s.unread + n > perStream ? { limit: "stream_unread_bytes", max: perStream }
        : all > 0 && this.unread + n > all ? { limit: "streams_unread_bytes", max: all } : null
      if (over) {
        this.finish(s, failure("ResourceExhausted", "this stream's client is too far behind in reading it: reconnect with your cursor", over).error)
        return
      }
    }
    s.last = Date.now()
    s.unread += n
    this.unread += n
    // Read, or failed (the client left: that frees the stream too).
    w.write(bytes).catch(() => this.remove(s)).finally(() => { s.unread -= n; this.unread -= n })
  }

  private add(s: Stream): void {
    let set = this.byKey.get(s.key)
    if (!set) this.byKey.set(s.key, set = new Set())
    set.add(s)
    this.count++
    this.byAddress.set(s.address, (this.byAddress.get(s.address) ?? 0) + 1)
  }

  private remove(s: Stream): void {
    const set = this.byKey.get(s.key)
    if (!set?.delete(s)) return
    if (!set.size) this.byKey.delete(s.key)
    this.count--
    const left = (this.byAddress.get(s.address) ?? 1) - 1
    if (left > 0) this.byAddress.set(s.address, left)
    else this.byAddress.delete(s.address)
    s.writer = null
  }

  // Heartbeats: one timer for every stream, running while any is open.
  private tick(): void {
    if (this.ticker) return
    this.ticker = setInterval(() => {
      if (!this.count) { clearInterval(this.ticker!); this.ticker = null; return }
      const now = Date.now()
      for (const set of this.byKey.values()) {
        for (const s of set) if (s.writer && now - s.last >= s.heartbeatMs) this.send(s, "notifications/events/heartbeat", { cursor: String(s.cursor) })
      }
    }, 1000)
  }
}
