// Events webhooks (events/subscribe), and the stream markers, kept in a
// session's own object (AppSession, SessionServer) in two tables, made at the
// first subscription and wiped with the session:
//
//   event_subs        a webhook subscription: id (derived from principal, url, name,
//                     arguments), url, the client's whsec_ secret (and the one it
//                     replaced, for the rotation grace), expiry; or a stream marker
//                     ("stream:<principal>", `starts` counting its streams' starts):
//                     events of that principal go to the shared stream object
//                     (event-streams.ts) while it has a stream
//   event_deliveries  a delivery to retry: (subscription, position, webhook-id, attempt, due)
//
// A delivery is a POST from the session's object when the event is written,
// signed per Standard Webhooks (HMAC-SHA256 over "<webhook-id>.<timestamp>.<body>"),
// with X-MCP-Subscription-Id. A failure is retried with backoff, 5 times over
// about 13 minutes, by the object's alarm; 410, 413 and redirects are not
// retried. Each attempt counts against the subscription's
// EVENTS_DELIVERIES_PER_MIN, the object's EVENTS_SESSION_DELIVERIES_PER_MIN and
// the relay-wide GLOBAL_DELIVERIES_PER_MIN (a count of its own, so deliveries
// never take what agents' calls may use); past any it waits, uncounted as an
// attempt. At most 6 POSTs are open at once per object (Workers' connection
// limit; a POST waiting for a connection would spend its timeout waiting). A body's cursor is a watermark: never past an event still being
// retried. The principal is what the relay knows the caller by: the link (its id)
// on /mcp, the session (sealed, in the arguments) in app mode; whoever holds it
// may subscribe, as whoever holds a link may call its tools.
//
// A new (principal, url) is verified first: the endpoint must echo a challenge.
// Target URLs pass the manifest-fetch address checks (app-manifest.ts) and may
// not be the relay itself (a delivery to a link could loop); delivery never
// follows a redirect.

import type { Env } from "./types"
import { type Json, RELAY_HOSTS } from "./mcp-core"
import { envNum, publicUrlProblem } from "./app-manifest"
import { readBodyCapped } from "./body"
import { isConnectorHost } from "./connectors"
import { type CallCounter, busySeconds } from "./limits"
import { type EventLog, type EventParams, type EventsFailure, type LoggedEvent, failure, occurrence, replayLog } from "./events"
import { type Published, endStreams, streamObject } from "./event-streams"

const DEFAULT_TTL_MS = 3_600_000
const MIN_TTL_MS = 60_000
// The longest grant, also for a request with no expiry (ttlMs: null): the spec lets a server refuse that.
const MAX_TTL_MS = 24 * 3_600_000
// After each failed attempt: 5 retries over about 13 minutes (the spec suggests 3-5 within 10-15).
const RETRY_MS = [5_000, 30_000, 60_000, 180_000, 480_000]
const TIMEOUT_MS = 5_000
// A replaced secret signs too for this long, so a delivery still being retried verifies under either.
const ROTATION_GRACE_MS = 15 * 60_000
// Deliveries waiting for a retry per object; past it an event is given up (the client recovers by cursor).
const MAX_QUEUED = 500
const MAX_CHALLENGE_REPLY = 4096
const DEFAULT_SUBS_PER_PRINCIPAL = 50
// All principals of one object together (a link session's links): bounds its storage.
const DEFAULT_SUBS_PER_SESSION = 200
const DEFAULT_PER_MIN = 600
const DEFAULT_SESSION_PER_MIN = 600
// Workers let one invocation hold 6 connections open; more wait, with their timeout running.
const MAX_OPEN_POSTS = 6

export type Category = "connection_refused" | "timeout" | "tls_error" | "http_4xx" | "http_5xx" | "challenge_failed"
export type WebhookRequest = { url: string; secret: string; ttlMs: number | null | undefined }

/** delivery.url of an events/unsubscribe. `relayHost`: the host the request came to (the relay's own). */
export function webhookUrl(delivery: unknown, env: Env, relayHost: string): string | EventsFailure {
  const d = delivery as { url?: unknown } | undefined
  const bad = publicUrlProblem(d?.url, env)
  if (bad) return failure("InvalidParams", `delivery.url ${bad}`)
  const u = new URL(d!.url as string)
  // Connector hostnames and the fallback origin are this relay too (connectors.ts).
  if (RELAY_HOSTS.has(u.hostname) || u.host === relayHost || /(^|\.)(agentsocket|aisocket)\.dev$/.test(u.hostname) || isConnectorHost(env, u.hostname)) {
    return failure("InvalidParams", "delivery.url can't be this relay")
  }
  return d!.url as string
}

/** delivery and ttlMs of an events/subscribe, checked. */
export function webhookRequest(delivery: unknown, ttlMs: unknown, env: Env, relayHost: string): WebhookRequest | EventsFailure {
  if (!delivery || typeof delivery !== "object") return failure("InvalidParams", "delivery must be {mode: \"webhook\", url, secret}")
  const d = delivery as { mode?: unknown; url?: unknown; secret?: unknown }
  if (d.mode !== "webhook") return failure("InvalidParams", "delivery.mode must be \"webhook\"")
  const url = webhookUrl(d, env, relayHost)
  if (typeof url !== "string") return url
  if (!secretBytes(d.secret)) return failure("InvalidParams", "delivery.secret must be whsec_ followed by the base64 of 24 to 64 random bytes")
  if (ttlMs !== undefined && ttlMs !== null && !(typeof ttlMs === "number" && Number.isSafeInteger(ttlMs) && ttlMs >= 0)) return failure("InvalidParams", "ttlMs must be null or a non-negative integer")
  return { url, secret: d.secret as string, ttlMs: ttlMs as number | null | undefined }
}

function secretBytes(s: unknown): Uint8Array | null {
  if (typeof s !== "string" || !/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(s)) return null
  try {
    const b = Uint8Array.from(atob(s.slice(6)), (c) => c.charCodeAt(0))
    return b.length >= 24 && b.length <= 64 ? b : null
  } catch { return null }
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes))
const random = (n: number) => b64(crypto.getRandomValues(new Uint8Array(n))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
/** A webhook-id: per message, kept across its retries, never derived from the event. */
const messageId = (type?: string) => `msg_${type ? `${type}_` : ""}${random(16)}`

/** sub_ + 32 hex of SHA-256 over the subscription key, with the arguments' keys sorted. */
export async function subscriptionId(principal: string, url: string, name: string, args: Json): Promise<string> {
  const canon = (v: Json): Json => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k]!)])) : v
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([principal, url, name, canon(args)]))))
  return "sub_" + [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

async function signature(secrets: string[], msg: string, ts: number, body: string): Promise<string> {
  const data = new TextEncoder().encode(`${msg}.${ts}.${body}`)
  const sigs = await Promise.all(secrets.map(async (s) => {
    const key = await crypto.subtle.importKey("raw", secretBytes(s)!, { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
    return "v1," + b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)))
  }))
  return sigs.join(" ")
}

type PostResult = { ok: true; text: string } | { ok: false; error: Category; retry: boolean }

// One signed POST. The reason for a failure is only ever a category: never the
// endpoint's body or status line (the spec: no response oracle for chosen URLs).
async function post(url: string, secrets: string[], subId: string, msg: string, body: string, read = false): Promise<PostResult> {
  const ts = Math.floor(Date.now() / 1000)
  let res: Response
  try {
    res = await fetch(url, {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(TIMEOUT_MS), body,
      headers: { "content-type": "application/json", "webhook-id": msg, "webhook-timestamp": String(ts), "webhook-signature": await signature(secrets, msg, ts, body), "x-mcp-subscription-id": subId },
    })
  } catch (e) {
    const name = e instanceof Error ? e.name : ""
    const text = e instanceof Error ? e.message : String(e)
    return { ok: false, retry: true, error: name === "TimeoutError" || name === "AbortError" ? "timeout" : /tls|ssl|certificate/i.test(text) ? "tls_error" : "connection_refused" }
  }
  if (res.status >= 200 && res.status < 300) {
    const raw = read && res.body ? await readBodyCapped(res.body, MAX_CHALLENGE_REPLY).catch(() => null) : (await res.body?.cancel(), null)
    return { ok: true, text: raw ? new TextDecoder().decode(raw) : "" }
  }
  await res.body?.cancel()
  // A redirect isn't followed, so it fails like a client error, and isn't retried: the URL is wrong.
  const final = res.status === 410 || res.status === 413 || (res.status >= 300 && res.status < 400)
  return { ok: false, retry: !final, error: res.status >= 500 ? "http_5xx" : "http_4xx" }
}

// Before the first delivery to a (principal, url): the endpoint proves it wants them by echoing a nonce.
async function verify(url: string, secret: string, subId: string): Promise<Category | null> {
  const challenge = random(24)
  const r = await post(url, [secret], subId, messageId("verification"), JSON.stringify({ type: "verification", challenge }), true)
  if (!r.ok) return r.error
  let echoed: unknown
  try { echoed = (JSON.parse(r.text) as { challenge?: unknown }).challenge } catch { return "challenge_failed" }
  const a = new TextEncoder().encode(String(echoed)), b = new TextEncoder().encode(challenge)
  return a.byteLength === b.byteLength && crypto.subtle.timingSafeEqual(a, b) ? null : "challenge_failed"
}

type SubRow = {
  id: string; kind: string; principal: string; match: string | null; url: string; secret: string
  old_secret: string | null; old_until: number | null; expires: number; last_error: string | null; failed_since: number | null; starts: number
}

/** What a session's object gives its subscriptions. */
export interface HookHost {
  readonly sql: SqlStorage
  readonly env: Env
  readonly ctx: DurableObjectState
  /** The relay-wide count of webhook POSTs (GLOBAL_DELIVERIES_PER_MIN). */
  readonly deliveries: CallCounter
  /** The one event type this object's subscriptions are for. */
  readonly name: string
  /** The log a subscription sees. */
  log(principal: string, match: string | null): EventLog
  /** The shared stream object's key for a principal's streams. */
  streamKey(principal: string): string
  /** Set the object's alarm again: its own deadline or nextDue(), whichever is sooner. */
  arm(): void
}

/** A session object's webhook subscriptions and stream markers. */
export class EventSubs {
  private ready: boolean | null = null
  // Attempts per subscription in the last minute; memory only, so an evicted object lets a few more through.
  private recent = new Map<string, number[]>()
  // Attempts by all of this object's subscriptions in the last minute (memory only, as above).
  private recentAll: number[] = []
  // Positions being POSTed now, per subscription: part of the watermark.
  private inflight = new Map<string, Set<number>>()
  // POSTs open now, and those waiting for one of the MAX_OPEN_POSTS places.
  private open = 0
  private waiting: (() => void)[] = []
  // Publishes to the stream object go one at a time, in order, through one stub: a later event
  // must never reach a stream before an earlier one (the stream would skip the earlier one).
  private streams: ReturnType<typeof streamObject> | null = null
  private publishing: Promise<void> = Promise.resolve()

  constructor(private readonly host: HookHost) {}

  /** Whether the tables exist: false until the first subscription or stream, so other events cost one lookup. */
  private exists(): boolean {
    this.ready ??= this.host.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'event_subs'").toArray().length > 0
    return this.ready
  }

  private ensure(): SqlStorage {
    const sql = this.host.sql
    if (!this.exists()) {
      sql.exec(`CREATE TABLE IF NOT EXISTS event_subs (
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, principal TEXT NOT NULL, match TEXT,
        url TEXT NOT NULL DEFAULT '', secret TEXT NOT NULL DEFAULT '', old_secret TEXT, old_until INTEGER,
        expires INTEGER NOT NULL, last_error TEXT, failed_since INTEGER, starts INTEGER NOT NULL DEFAULT 0
      )`)
      sql.exec("CREATE TABLE IF NOT EXISTS event_deliveries (sub TEXT NOT NULL, seq INTEGER NOT NULL, msg TEXT NOT NULL, attempt INTEGER NOT NULL, due INTEGER NOT NULL, PRIMARY KEY (sub, seq))")
      sql.exec("CREATE INDEX IF NOT EXISTS event_deliveries_due ON event_deliveries (due)")
      this.ready = true
    }
    return sql
  }

  /** The object's storage was wiped (the session ended). */
  reset(): void {
    this.ready = null
    this.recent.clear()
    this.recentAll = []
    this.inflight.clear()
  }

  // Reads make nothing: an object without subscriptions keeps no tables.
  private row(id: string): SubRow | undefined {
    return this.exists() ? this.ensure().exec<SubRow>("SELECT * FROM event_subs WHERE id = ?", id).toArray()[0] : undefined
  }

  // Expired subscriptions go, with their retries.
  private purge(): void {
    if (!this.exists()) return
    const now = Date.now()
    this.ensure().exec("DELETE FROM event_deliveries WHERE sub IN (SELECT id FROM event_subs WHERE kind = 'webhook' AND expires <= ?)", now)
    this.ensure().exec("DELETE FROM event_subs WHERE kind = 'webhook' AND expires <= ?", now)
  }

  /**
   * events/subscribe: a new subscription (verified, then replayed from the cursor) or a refresh of one.
   * `onStore` runs before anything is stored (an app session starts its storage, so it gets its lifetime).
   */
  async subscribe(principal: string, match: string | null, args: Json, p: EventParams, hook: WebhookRequest, onStore: () => void = () => {}): Promise<object | EventsFailure> {
    const { env, name } = this.host
    const id = await subscriptionId(principal, hook.url, name, args)
    const log = this.host.log(principal, match)
    const check = replayLog(log, p.cursor, p.maxAgeMs)
    if ("error" in check) return check
    const ttl = Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, hook.ttlMs ?? (hook.ttlMs === null ? MAX_TTL_MS : DEFAULT_TTL_MS)))
    this.purge()
    const live = this.row(id)
    if (!live) {
      const perPrincipal = envNum(env.EVENTS_SUBS_PER_PRINCIPAL, DEFAULT_SUBS_PER_PRINCIPAL)
      const perSession = envNum(env.EVENTS_SUBS_PER_SESSION, DEFAULT_SUBS_PER_SESSION)
      const count = (only: boolean) => !this.exists() ? 0 : this.ensure().exec<{ n: number }>(`SELECT count(*) AS n FROM event_subs WHERE kind = 'webhook'${only ? " AND principal = ?" : ""}`, ...(only ? [principal] : [])).one().n
      const full = (): EventsFailure | null =>
        perPrincipal > 0 && count(true) >= perPrincipal ? failure("ResourceExhausted", `at most ${perPrincipal} webhook subscriptions per ${principal ? "link" : "session"}`, { limit: "subscriptions", max: perPrincipal })
        : perSession > 0 && count(false) >= perSession ? failure("ResourceExhausted", `at most ${perSession} webhook subscriptions per session, all its links together`, { limit: "session_subscriptions", max: perSession })
        : null
      const over = full()
      if (over) return over
      // Verified once per (principal, url), as long as one of its subscriptions lives.
      const known = this.exists() && this.ensure().exec("SELECT 1 FROM event_subs WHERE kind = 'webhook' AND principal = ? AND url = ? LIMIT 1", principal, hook.url).toArray().length > 0
      if (!known) {
        if (!(await this.host.deliveries.take())) return failure("ResourceExhausted", `the relay is busy: retry in ${busySeconds()} s`, { limit: "deliveries", retryAfterMs: busySeconds() * 1000 })
        const bad = await this.slot(() => verify(hook.url, hook.secret, id))
        if (bad) return failure("CallbackEndpointError", bad === "challenge_failed" ? "the endpoint didn't echo the verification challenge" : `the endpoint couldn't be reached (${bad})`, { reason: bad })
        // Other requests ran during the challenge.
        const late = this.row(id) ? null : full()
        if (late) return late
      }
    }
    const now = Date.now()
    const refreshBefore = new Date(now + ttl).toISOString()
    const existing = this.row(id)
    if (existing) {
      // A refresh: a new secret replaces the old one, which keeps signing through the grace window.
      const rotated = existing.secret !== hook.secret
      this.ensure().exec("UPDATE event_subs SET expires = ?, secret = ?, old_secret = ?, old_until = ? WHERE id = ?",
        now + ttl, hook.secret, rotated ? existing.secret : existing.old_secret, rotated ? now + ROTATION_GRACE_MS : existing.old_until, id)
      const head = log.head()
      return {
        id, refreshBefore, cursor: String(Math.min(head, this.watermark(id, head + 1))), truncated: false,
        deliveryStatus: { active: true, lastError: existing.last_error, ...(existing.failed_since ? { failedSince: new Date(existing.failed_since).toISOString() } : {}) },
      }
    }
    // New (or lapsed): start from the cursor now, after the challenge, so nothing that happened meanwhile is lost.
    const start = replayLog(log, p.cursor, p.maxAgeMs)
    if ("error" in start) return start
    onStore()
    this.ensure().exec("INSERT INTO event_subs (id, kind, principal, match, url, secret, expires) VALUES (?, 'webhook', ?, ?, ?, ?, ?)", id, principal, match, hook.url, hook.secret, now + ttl)
    const row = this.row(id)!
    for (const e of start.events) this.later(this.send(row, e, 0, messageId()))
    return { id, refreshBefore, cursor: String(start.cursor), truncated: start.truncated }
  }

  /** events/unsubscribe: false when there is no such subscription. */
  async unsubscribe(principal: string, url: string, args: Json): Promise<boolean> {
    if (!this.exists()) return false
    const id = await subscriptionId(principal, url, this.host.name, args)
    this.ensure().exec("DELETE FROM event_deliveries WHERE sub = ?", id)
    return this.ensure().exec("DELETE FROM event_subs WHERE id = ? AND kind = 'webhook' RETURNING id", id).toArray().length > 0
  }

  /** A new event of `principal` (matching `match`): to its webhooks now, and to the shared stream object if it has a stream. */
  emit(principal: string, match: string | null, e: LoggedEvent): void {
    if (!this.exists()) return
    const now = Date.now()
    // A stream marker has no match: the stream object filters each stream.
    const rows = this.ensure().exec<SubRow>("SELECT * FROM event_subs WHERE principal = ? AND (match IS NULL OR match = ?) AND (kind = 'stream' OR expires > ?)", principal, match, now).toArray()
    for (const row of rows) {
      if (row.kind === "webhook") this.later(this.send(row, e, 0, messageId()))
      else this.later(this.toStreams(principal, row.starts, [{ seq: e.seq, match, event: e }]))
    }
  }

  private toStreams(principal: string, starts: number, events: Published[]): Promise<void> {
    this.streams ??= streamObject(this.host.env)
    const stub = this.streams
    this.publishing = this.publishing.then(async () => {
      // No stream for it any more (closed, or the stream object restarted): stop sending. Unless a stream
      // started meanwhile (its start counted after this was sent): then the marker is that stream's.
      if (!(await stub.publish(this.host.streamKey(principal), events)) && this.exists()) {
        this.ensure().exec("DELETE FROM event_subs WHERE id = ? AND starts = ?", `stream:${principal}`, starts)
      }
    }).catch((err) => {
      // A failed call breaks the stub for good: the next publish gets a new one.
      this.streams = null
      console.error("[events] publish failed:", err)
    })
    return this.publishing
  }

  /** A stream starts for `principal`: its events go to the shared stream object from now on. */
  markStream(principal: string): void {
    // Stream markers have no expiry of their own: they go when the stream object says it has no stream, or with the session.
    this.ensure().exec("INSERT INTO event_subs (id, kind, principal, expires, starts) VALUES (?, 'stream', ?, 0, 1) ON CONFLICT (id) DO UPDATE SET starts = starts + 1", `stream:${principal}`, principal)
  }

  /**
   * The subscriptions of `principal` (null: all) end: a signed terminated envelope to each webhook, best
   * effort, and the stream object ends their streams. Synchronous up to the sends, so it can run before a wipe.
   */
  end(principal: string | null, error: { code: number; message: string }): void {
    if (!this.exists()) return
    const rows = this.ensure().exec<SubRow>(`SELECT * FROM event_subs WHERE ${principal === null ? "1" : "principal = ?"}`, ...(principal === null ? [] : [principal])).toArray()
    if (!rows.length) return
    const body = JSON.stringify({ type: "terminated", error })
    const keys: string[] = []
    for (const row of rows) {
      if (row.kind === "stream") { keys.push(this.host.streamKey(row.principal)); continue }
      if (row.expires <= Date.now()) continue
      this.later((async () => { if (await this.host.deliveries.take()) await this.slot(() => post(row.url, this.secrets(row), row.id, messageId("terminated"), body)) })())
    }
    if (keys.length) this.later(endStreams(this.host.env, keys, error))
    for (const row of rows) {
      this.ensure().exec("DELETE FROM event_deliveries WHERE sub = ?", row.id)
      this.ensure().exec("DELETE FROM event_subs WHERE id = ?", row.id)
    }
  }

  /** When the next retry is due, if any. */
  nextDue(): number | null {
    if (!this.exists()) return null
    return this.ensure().exec<{ t: number | null }>("SELECT min(due) AS t FROM event_deliveries").one().t
  }

  /** From the object's alarm: the retries that are due. */
  async runDue(): Promise<void> {
    if (!this.exists()) return
    const now = Date.now()
    const due = this.ensure().exec<{ sub: string; seq: number; msg: string; attempt: number }>("SELECT sub, seq, msg, attempt FROM event_deliveries WHERE due <= ? ORDER BY due LIMIT 100", now).toArray()
    await Promise.all(due.map(async (d) => {
      const row = this.row(d.sub)
      if (!row || row.expires <= now) { this.ensure().exec("DELETE FROM event_deliveries WHERE sub = ? AND seq = ?", d.sub, d.seq); return }
      const e = this.host.log(row.principal, row.match).get(d.seq)
      if (!e) {
        // The log dropped it while it waited: tell the endpoint about the gap instead.
        this.ensure().exec("DELETE FROM event_deliveries WHERE sub = ? AND seq = ?", d.sub, d.seq)
        if (await this.host.deliveries.take()) {
          const head = this.host.log(row.principal, row.match).head()
          await this.slot(() => post(row.url, this.secrets(row), row.id, messageId("gap"), JSON.stringify({ type: "gap", cursor: String(Math.min(head, this.watermark(row.id, head + 1))) })))
        }
        return
      }
      await this.send(row, e, d.attempt, d.msg)
    }))
    this.host.arm()
  }

  private secrets(row: SubRow): string[] {
    return row.old_secret && (row.old_until ?? 0) > Date.now() ? [row.secret, row.old_secret] : [row.secret]
  }

  // A position safe to persist: `upTo`, unless an earlier one is still waiting for its endpoint.
  private watermark(sub: string, upTo: number): number {
    const queued = !this.exists() ? null : this.ensure().exec<{ s: number | null }>("SELECT min(seq) AS s FROM event_deliveries WHERE sub = ? AND seq < ?", sub, upTo).one().s
    let low = queued ?? Infinity
    for (const s of this.inflight.get(sub) ?? []) if (s < upTo && s < low) low = s
    return low === Infinity ? upTo : low - 1
  }

  // Queue a retry (or a wait for the rate), unless too many wait already: then the event is given up.
  private queue(sub: string, seq: number, msg: string, attempt: number, due: number): void {
    const sql = this.ensure()
    const waiting = sql.exec<{ n: number }>("SELECT count(*) AS n FROM event_deliveries").one().n
    const exists = sql.exec("SELECT 1 FROM event_deliveries WHERE sub = ? AND seq = ?", sub, seq).toArray().length > 0
    if (!exists && waiting >= MAX_QUEUED) return
    sql.exec("INSERT OR REPLACE INTO event_deliveries (sub, seq, msg, attempt, due) VALUES (?, ?, ?, ?, ?)", sub, seq, msg, attempt, due)
    this.host.arm()
  }

  // One attempt at delivering event `e` to a subscription.
  private async send(row: SubRow, e: LoggedEvent, attempt: number, msg: string): Promise<void> {
    const now = Date.now()
    const perMin = envNum(this.host.env.EVENTS_DELIVERIES_PER_MIN, DEFAULT_PER_MIN)
    const sessionPerMin = envNum(this.host.env.EVENTS_SESSION_DELIVERIES_PER_MIN, DEFAULT_SESSION_PER_MIN)
    const recent = (this.recent.get(row.id) ?? []).filter((t) => t > now - 60_000)
    this.recent.set(row.id, recent)
    this.recentAll = this.recentAll.filter((t) => t > now - 60_000)
    if (perMin > 0 && recent.length >= perMin) return this.queue(row.id, e.seq, msg, attempt, recent[0]! + 60_000)
    if (sessionPerMin > 0 && this.recentAll.length >= sessionPerMin) return this.queue(row.id, e.seq, msg, attempt, this.recentAll[0]! + 60_000)
    recent.push(now)
    this.recentAll.push(now)
    const flying = this.inflight.get(row.id) ?? new Set<number>()
    this.inflight.set(row.id, flying.add(e.seq))
    try {
      if (!(await this.host.deliveries.take())) return this.queue(row.id, e.seq, msg, attempt, Date.now() + busySeconds() * 1000)
      // Unsubscribed or renewed meanwhile: use what's there now.
      const cur = this.row(row.id)
      if (!cur) return
      const body = JSON.stringify(occurrence(this.host.name, e, this.watermark(row.id, e.seq)))
      const r = await this.slot(() => post(cur.url, this.secrets(cur), cur.id, msg, body))
      if (!this.row(row.id)) return
      if (r.ok) {
        this.ensure().exec("DELETE FROM event_deliveries WHERE sub = ? AND seq = ?", row.id, e.seq)
        if (cur.last_error !== null) this.ensure().exec("UPDATE event_subs SET last_error = NULL, failed_since = NULL WHERE id = ?", row.id)
        return
      }
      this.ensure().exec("UPDATE event_subs SET last_error = ?, failed_since = coalesce(failed_since, ?) WHERE id = ?", r.error, Date.now(), row.id)
      if (r.retry && attempt < RETRY_MS.length) this.queue(row.id, e.seq, msg, attempt + 1, Date.now() + RETRY_MS[attempt]!)
      else this.ensure().exec("DELETE FROM event_deliveries WHERE sub = ? AND seq = ?", row.id, e.seq)
    } finally {
      flying.delete(e.seq)
    }
  }

  // One of the MAX_OPEN_POSTS places, for the POST (its timeout starts once it has one).
  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.open >= MAX_OPEN_POSTS) await new Promise<void>((r) => this.waiting.push(r))
    else this.open++
    try {
      return await fn()
    } finally {
      // A waiter takes this place over; otherwise it's free.
      const next = this.waiting.shift()
      if (next) next()
      else this.open--
    }
  }

  private later(p: Promise<unknown>): void {
    this.host.ctx.waitUntil(p.catch((err) => console.error("[events] delivery failed:", err)))
  }
}
