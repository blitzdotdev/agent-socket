// The MCP Events extension (SEP-3415, io.modelcontextprotocol/events) on the
// relay's two MCP servers, protocol 2026-07-28 only (mcp-core.ts declares it
// in server/discover and routes events/* there; the older era never sees it):
//
//   app.event        /apps/<host>/mcp  a session's page events (opened, action, message, result):
//                                      the Events way to hear what <name>_listen hears (apps.ts, app-session.ts)
//   task.completed   /mcp              a link's async call finished: the Events way to learn what
//                                      polling tasks/get or task_result learns (mcp.ts, relay-do.ts)
//
// Each event comes from a log a session's object already keeps (AppSession's
// events table, SessionServer's task_done table), and a cursor is a position in
// it (its seq, as a decimal string), so a poll reads and writes nothing else.
// Webhooks are event-hooks.ts (subscriptions in the session's object, POSTs
// from it); streams are event-streams.ts (one shared object holds them all).
// This file: the methods' params and errors, reading a log for a poll or a
// replay, and the one handler both servers use.

import type { Env } from "./types"
import { type Json, type Rpc, TASK_POLL_MS, rpcError, rpcResult } from "./mcp-core"
import { type WebhookRequest, webhookRequest, webhookUrl } from "./event-hooks"
import { type StreamSource, openStream } from "./event-streams"

export const SUBSCRIPTION_META = "io.modelcontextprotocol/subscriptionId"

// The event types: app mode's (apps.ts) and the link door's (mcp.ts).
export const APP_EVENT = "app.event"
export const TASK_EVENT = "task.completed"

// The spec's error codes (its "Error Handling" table).
const CODES = { InvalidParams: -32602, NotFound: -32023, Forbidden: -32024, ResourceExhausted: -32025, Unsupported: -32026, CallbackEndpointError: -32027 } as const
export type EventsErrorName = keyof typeof CODES

/** An Events error, as plain data: it crosses Durable Object RPC (a thrown class wouldn't). */
export type EventsFailure = { error: { code: number; message: string; data?: { [k: string]: Json } } }
export const failure = (name: EventsErrorName, detail: string, data?: { [k: string]: Json }): EventsFailure =>
  ({ error: { code: CODES[name], message: `${name}: ${detail}`, ...(data ? { data } : {}) } })
/** The spec's name for an Events error code (Forbidden, CallbackEndpointError, …), if it is one. */
export const errorName = (code: unknown): EventsErrorName | undefined => (Object.keys(CODES) as EventsErrorName[]).find((k) => CODES[k] === code)
export const isFailure = (v: unknown): v is EventsFailure => !!v && typeof v === "object" && "error" in v

// A poll returns this many events at most (maxEvents is clamped to it); a
// stream or a new webhook subscription replays at most this many, the newest.
const MAX_EVENTS = 100
const DEFAULT_EVENTS = 50

export const streamsOn = (env: Env) => env.EVENTS_STREAM === "1"
export const deliveryModes = (env: Env) => ["poll", "webhook", ...(streamsOn(env) ? ["push"] : [])]

/** An event type, as events/list describes it (delivery is added from the relay's settings). */
export interface EventType {
  name: string
  title: string
  description: string
  inputSchema: { [k: string]: Json }
  payloadSchema: { [k: string]: Json }
}

/** One event in a session's log. */
export interface LoggedEvent { seq: number; at: number; data: { [k: string]: Json } }

/** A session's log as one subscription sees it: only the events it matches. Positions are the session's seqs. */
export interface EventLog {
  /** The latest position in the session's log (0: none yet). */
  head(): number
  /** Events at or before this position may have been dropped (a rolling window, an expiry). */
  floor(): number
  /** "Start from now" for a new subscription. */
  now(): number
  /** Events after `after` that happened at or after `since`: the first `limit`, or the last with `newest`. */
  read(after: number, since: number, limit: number, newest?: boolean): LoggedEvent[]
  /** Whether an event after `after` happened before `since` (skipped by maxAgeMs). */
  olderThan(after: number, since: number): boolean
  /** One event by its position, or null once it's gone (or it isn't one this subscription matches). */
  get(seq: number): LoggedEvent | null
}

/**
 * A poll the relay can't serve right now (the link's rate, the relay-wide count): no events, the same
 * cursor, and when to poll again. Polls carry no state, so backing off is all there is to it.
 */
export function busyPoll(p: EventParams, retryAfterS: number): PollResult | EventsFailure {
  if (p.cursor === null) return failure("ResourceExhausted", `too many requests: retry in ${retryAfterS} s`, { limit: "requests", retryAfterMs: retryAfterS * 1000 })
  return { events: [], cursor: String(p.cursor), truncated: false, hasMore: false, nextPollMs: retryAfterS * 1000 }
}

/** The params every events/* method but events/list shares. */
export interface EventParams {
  name: string
  args: { [k: string]: Json }
  cursor: number | null
  maxAgeMs: number | null
  maxEvents: number
  heartbeatMs: number | null
}

const isObj = (v: unknown): v is { [k: string]: Json } => !!v && typeof v === "object" && !Array.isArray(v)
const nonNegInt = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0

export function eventParams(params: Rpc["params"]): EventParams | EventsFailure {
  const p = params ?? {}
  if (typeof p.name !== "string" || !p.name) return failure("InvalidParams", "name must be an event name from events/list")
  if (p.arguments !== undefined && !isObj(p.arguments)) return failure("InvalidParams", "arguments must be an object")
  // Absent means null (the spec's Cursor Lifecycle); a cursor is one this relay gave out: a position.
  const c = p.cursor
  if (c !== undefined && c !== null && (typeof c !== "string" || !/^\d{1,15}$/.test(c))) return failure("InvalidParams", "cursor must be null or a cursor this server returned")
  for (const k of ["maxAgeMs", "maxEvents", "heartbeatMs"] as const) {
    if (p[k] !== undefined && p[k] !== null && !nonNegInt(p[k])) return failure("InvalidParams", `${k} must be a non-negative integer`)
  }
  return {
    name: p.name,
    args: (p.arguments ?? {}) as { [k: string]: Json },
    cursor: typeof c === "string" ? Number(c) : null,
    maxAgeMs: typeof p.maxAgeMs === "number" ? p.maxAgeMs : null,
    maxEvents: typeof p.maxEvents === "number" && p.maxEvents > 0 ? Math.min(p.maxEvents, MAX_EVENTS) : DEFAULT_EVENTS,
    heartbeatMs: typeof p.heartbeatMs === "number" ? p.heartbeatMs : null,
  }
}

/** An occurrence as poll results (no cursor: the result carries it), notifications and webhook bodies send it. */
export function occurrence(name: string, e: LoggedEvent, cursor?: number): { [k: string]: Json } {
  return { eventId: String(e.seq), name, timestamp: new Date(e.at).toISOString(), data: e.data, ...(cursor !== undefined ? { cursor: String(cursor) } : {}) }
}

export type PollResult = { events: { [k: string]: Json }[]; cursor: string; truncated: boolean; hasMore: boolean; nextPollMs: number }

/** events/poll over a log. Reads only. */
export function pollLog(log: EventLog, name: string, p: EventParams): PollResult | EventsFailure {
  const base = { nextPollMs: TASK_POLL_MS }
  // null: start from now, with no events (the spec); for one task's log "now" is before its completion (mcp.ts).
  if (p.cursor === null) return { events: [], cursor: String(log.now()), truncated: false, hasMore: false, ...base }
  const head = log.head()
  if (p.cursor > head) return failure("InvalidParams", "cursor must be null or a cursor this server returned")
  const { start, since, truncated } = startAt(log, p.cursor, p.maxAgeMs)
  const rows = log.read(start, since, p.maxEvents + 1)
  const hasMore = rows.length > p.maxEvents
  const batch = rows.slice(0, p.maxEvents)
  // Nothing more matched up to the head, so that's where the next poll starts.
  return { events: batch.map((e) => occurrence(name, e)), cursor: String(hasMore ? batch[batch.length - 1]!.seq : head), truncated, hasMore, ...base }
}

/**
 * Where a stream or a new webhook subscription starts, and the events it replays from there (the newest
 * MAX_EVENTS; more is a gap). Fails for a cursor this relay never gave out.
 */
export function replayLog(log: EventLog, cursor: number | null, maxAgeMs: number | null): { cursor: number; truncated: boolean; events: LoggedEvent[] } | EventsFailure {
  if (cursor !== null && cursor > log.head()) return failure("InvalidParams", "cursor must be null or a cursor this server returned")
  // maxAgeMs is ignored with a null cursor (the spec): null already means now.
  let { start, since, truncated } = cursor === null ? { start: log.now(), since: 0, truncated: false } : startAt(log, cursor, maxAgeMs)
  let events = log.read(start, since, MAX_EVENTS + 1)
  if (events.length > MAX_EVENTS) {
    events = log.read(start, since, MAX_EVENTS, true)
    start = events[0]!.seq - 1
    truncated = true
  }
  return { cursor: start, truncated, events }
}

// A client's cursor → where reading starts, and whether events were skipped:
// dropped by the log, or older than maxAgeMs.
function startAt(log: EventLog, cursor: number, maxAgeMs: number | null): { start: number; since: number; truncated: boolean } {
  const floor = log.floor()
  const since = maxAgeMs === null ? 0 : Date.now() - maxAgeMs
  const start = Math.max(cursor, floor)
  return { start, since, truncated: cursor < floor || (since > 0 && log.olderThan(start, since)) }
}

/** What a server does for one subscription's (name, arguments), once it has checked them. */
export interface EventTarget {
  poll(p: EventParams): Promise<PollResult | EventsFailure>
  subscribe(p: EventParams, hook: WebhookRequest): Promise<object | EventsFailure>
  unsubscribe(url: string): Promise<object | EventsFailure>
  /** How the shared stream object reaches the session to start a stream. */
  stream: StreamSource
}

/** Who sent the request: the host it came to (the relay's own: no webhook may point there) and the client's address. */
export type Caller = { host: string; ip: string }

/**
 * Every events/* request of one server: events/list from `types`, the rest
 * through `target`, which checks the arguments (and who may use them). A JSON-RPC
 * result or error, or for events/stream the SSE response.
 */
export async function answerEvents(m: Rpc, env: Env, types: EventType[], target: (name: string, args: { [k: string]: Json }) => Promise<EventTarget | EventsFailure>, caller: Caller): Promise<object | Response> {
  const id = m.id ?? null
  const reply = (r: object | EventsFailure) => isFailure(r) ? rpcError(id, r.error.code, r.error.message, r.error.data) : rpcResult(id, r)
  if (m.method === "events/list") return rpcResult(id, { events: types.map((t) => ({ ...t, delivery: deliveryModes(env) })) })
  if (!["events/poll", "events/stream", "events/subscribe", "events/unsubscribe"].includes(m.method!)) return rpcError(id, -32601, `method not found: ${m.method}`)
  const p = eventParams(m.params)
  if (isFailure(p)) return reply(p)
  if (!types.some((t) => t.name === p.name)) return reply(failure("NotFound", `no event type ${JSON.stringify(p.name.slice(0, 80))} here (see events/list)`, { kind: "event" }))
  // Checked before the arguments, so a relay without streams says so whatever they are.
  if (m.method === "events/stream" && !streamsOn(env)) return reply(failure("Unsupported", "this relay doesn't offer push delivery (events/stream); use events/poll or events/subscribe", { feature: "deliveryMode", value: "push" }))
  const t = await target(p.name, p.args)
  if (isFailure(t)) return reply(t)
  switch (m.method) {
    case "events/poll":
      return reply(await t.poll(p))
    case "events/subscribe": {
      const hook = webhookRequest(m.params?.delivery, m.params?.ttlMs, env, caller.host)
      return reply(isFailure(hook) ? hook : await t.subscribe(p, hook))
    }
    case "events/unsubscribe": {
      const url = webhookUrl(m.params?.delivery, env, caller.host)
      return reply(isFailure(url) ? url : await t.unsubscribe(url))
    }
    default:
      return openStream(env, { rpcId: id, name: p.name, source: t.stream, cursor: p.cursor, maxAgeMs: p.maxAgeMs, heartbeatMs: p.heartbeatMs, ip: caller.ip })
  }
}

/**
 * The link door's session answers its Events paths (/_as_events/…) with {result} or {error}; anything else
 * is the relay's own HTTP error before the path was reached: the link's rate limit, a revoked link, an ended
 * session. Those as Events errors.
 */
export async function linkEventsReply<T>(res: Response): Promise<T | EventsFailure> {
  const body = await res.json().catch(() => null) as { result?: T; error?: { code?: unknown; message?: unknown } } | null
  if (res.ok && body && "result" in body) return body.result as T
  if (res.ok && body?.error && typeof body.error.code === "number") return body as EventsFailure
  const code = typeof body?.error?.code === "string" ? body.error.code : ""
  if (res.status === 429) return failure("ResourceExhausted", `too many requests: retry in ${res.headers.get("retry-after") ?? "a few"} s`, { limit: "requests", retryAfterMs: Number(res.headers.get("retry-after") ?? 1) * 1000 })
  if (code === "token_invalid") return failure("Forbidden", "this link was revoked, or isn't one")
  if (code === "app_offline") return failure("Forbidden", "this link's session has ended: ask the user for a new link")
  return failure("Forbidden", `the link's relay answered HTTP ${res.status}`)
}
