// AppSession: one Durable Object per session of an app inside an AI chat
// (apps.ts), SQLite-backed, named by the session id (sealed by the relay:
// apps.ts checks it before it reaches this object). Open and listen store
// nothing; the table is made by the page's first event (the worker counts it
// against the page's address; a listen before it waits in memory), or by an
// Events webhook subscription or stream, which must be stored (event-hooks.ts:
// its own tables, wiped with the session). It holds the session's event stream
// in one table:
//
//   events (seq INTEGER PRIMARY KEY, kind TEXT, data TEXT, at INTEGER)
//
//   open                          the first row: {host, paged?, opened?, trimmed?} (the options stay in the open tool's result);
//                                 paged: the page's first event was admitted (counted against its address);
//                                 opened: the page posted "opened" (kept here: the window may drop that event);
//                                 trimmed: the latest wake event the window dropped (an Events cursor before it has a gap);
//                                 unheard: the first wake event nobody heard yet (it came while nobody listened); every
//                                 wake event before it was heard or told
//
//   told (seq INTEGER PRIMARY KEY): the wake events the page sent another way (ui/message), which no listen hears; kept
//   while the window keeps the event, so a told the page retries gets the same answer
//   listen                        the listen tool: {until, task, seqs?}; its seq is the listen's id (in its task id); it hears
//                                 the wake events in seqs: the first one posted while it listened, or, when it is made,
//                                 the ones nobody heard (up to MAX_WAKE_EVENTS); the latest few are kept
//   host                          the page: what its host told it (debug)
//   opened, action, message,      the page: what the agent should hear ("wake" events)
//   result                        the page: an async tool call finished
//
// Everything else is read from it: a listen task completes once a wake event
// with a higher seq exists (reads only, nothing is marked as taken), and
// "The agent listens" means the last listen has no wake event after it and its
// `until` hasn't passed. The poller runs on Anthropic's side and keeps polling
// when the person's tab closes, so no poll writes anything. The wake events are
// also the Events extension's app.event (events.ts): a cursor is a seq, a poll
// reads, and each new one goes to the session's webhooks and streams.
//
// Limits (vars; 0 turns one off): APP_EVENTS_PER_MIN page events a minute;
// a rolling window of APP_EVENTS_MAX page events (200) and APP_SESSION_MAX_BYTES
// in all (1 MiB): the oldest go first, so a long session never stops. The
// alarm deletes the session APP_SESSION_TTL_MS (7 days) after its last event,
// or APP_UNOPENED_TTL_MS (1 hour) after it was made if the page never opened.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"
import type { Json } from "./mcp-core"
import { envNum } from "./app-manifest"
import { CallCounter, GLOBAL_KEY, addressKey, busySeconds, globalLimits } from "./limits"
import { EventSubs, type WebhookRequest } from "./event-hooks"
import type { StreamStart } from "./event-streams"
import { APP_EVENT, type EventLog, type EventParams, type EventsFailure, type LoggedEvent, type PollResult, busyPoll, failure, pollLog, replayLog } from "./events"

export const WAKE_KINDS = ["opened", "action", "message", "result"] as const
export const PAGE_KINDS = ["host", ...WAKE_KINDS] as const
const WAKE_SQL = WAKE_KINDS.map((k) => `'${k}'`).join(", ")
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
export const MAX_WAKE_EVENTS = 20

/** data: the event's JSON text (kept as text across the RPC boundary). */
export type AppEvent = { seq: number; kind: string; data: string; at: number }
type Meta = { host?: string; paged?: boolean; opened?: boolean; trimmed?: number; unheard?: number }
// A listen row: until, task; seqs: the wake events it hears (set once it is woken); early: it came before the page's first event
type ListenData = { until: number; task?: boolean; seqs?: number[]; woken?: boolean; early?: boolean; superseded?: boolean }
// The latest listens kept: an older listen's task may still be read once more after the agent listens again.
const LISTENS_KEPT = 20

export type PostResult = { ok: true; seq: number; listening: boolean } | { ok: false; status: number; code: "not_found" | "rate_limited"; message: string; retryAfter?: number }
export type ListenResult = { ok: true; seq: number } | { ok: false; message: string }

type Row = { seq: number; kind: string; data: string; at: number }

// An app.event's payload: {kind, text?, data?}.
const eventData = (kind: string, data: string): { [k: string]: Json } => ({ kind, ...(JSON.parse(data) as { [k: string]: Json }) })
const ENDED = failure("Forbidden", "this app session has ended (or the id is wrong): open the app again")
const busy = () => failure("ResourceExhausted", `the relay is busy: retry in ${busySeconds()} s`, { limit: "requests", retryAfterMs: busySeconds() * 1000 })

/**
 * A new app session (the page's first event, or an Events subscription or stream that starts the session's storage):
 * counted against the caller's address (APP_SESSIONS_PER_ADDRESS_HOUR), then relay-wide (GLOBAL_SESSIONS_PER_MIN),
 * in that order as for a link session (worker.ts), so what the address limit refuses doesn't use up the relay-wide
 * count. Null when admitted, else why not.
 */
type Refusal = { limit: "app_sessions_per_address" | "sessions"; max: number; message: string }
async function admitAppSession(env: Env, ip: string, session: string): Promise<Refusal | null> {
  const cap = envNum(env.APP_SESSIONS_PER_ADDRESS_HOUR, 60)
  const address = cap > 0 ? env.LIMITS.get(env.LIMITS.idFromName(await addressKey(ip))) : null
  const got = address ? await address.startAppSession(cap, session) : "new"
  if (got === "full") return { limit: "app_sessions_per_address", max: cap, message: `too many new app sessions from this address: at most ${cap} an hour` }
  const perMin = globalLimits(env)?.sessionsPerMin
  // Counted once: the page's first events can arrive together.
  if (got === "known" || !perMin) return null
  let ok = true
  try {
    ok = await env.LIMITS.get(env.LIMITS.idFromName(GLOBAL_KEY)).countGlobal("sessions", 1, perMin)
  } catch (e) {
    // A failing limits object mustn't stop apps opening.
    console.error(`global limits check failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (ok) return null
  // The session never started: give the address its place back.
  if (address) await address.forgetAppSession(session).catch(() => {})
  return { limit: "sessions", max: perMin, message: "the relay is busy: too many new sessions right now; try again in a minute" }
}

export class AppSession extends DurableObject<Env> {
  private host: string | null = null
  private recent: number[] = []
  // A listen before the page's first event: kept in memory, so a session
  // stores nothing until that event, which is counted per client address
  // (open and listen are called from the chat's servers). A listen task's
  // polls keep the object, and so this, in memory; a listen without tasks
  // waits on a hibernating socket, which doesn't, so its deadline is also in
  // that socket's attachment (earlyListen()). A listen task waits from seq 0.
  private early: { until: number; task: boolean } | null = null
  // The session's count as a new session (admitAppSession), shared by requests that arrive together, so they all
  // get one answer; cleared when refused, so a later request may try again.
  private admitting: Promise<Refusal | null> | null = null
  // The page's events and state requests, and Events polls, subscriptions and streams, count against the relay-wide
  // request count (webhook deliveries against their own).
  private readonly counter = new CallCounter(this.env)
  // Webhook subscriptions and the stream marker. One principal: the session (its id is the credential).
  private readonly subs = new EventSubs({
    sql: this.ctx.storage.sql, env: this.env, ctx: this.ctx, deliveries: new CallCounter(this.env, "deliveries"), name: APP_EVENT,
    log: () => this.eventLog(),
    streamKey: () => `app:${this.ctx.id.toString()}`,
    arm: () => this.arm(),
  })

  private get sql(): SqlStorage { return this.ctx.storage.sql }

  // Read without creating anything: a session that ended (or never was) keeps no storage.
  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").toArray().length > 0
  }

  /** Whose session this is: null when it holds nothing yet. */
  private owner(): string | null {
    if (this.host === null) {
      if (!this.exists()) return null
      const row = this.sql.exec<Row>("SELECT data FROM events WHERE kind = 'open' ORDER BY seq LIMIT 1").toArray()[0]
      this.host = row ? (JSON.parse(row.data) as { host: string }).host : ""
    }
    return this.host
  }

  // The first row's flags: kept apart from the event history, which the window trims.
  private meta(): Meta {
    const row = this.sql.exec<Row>("SELECT data FROM events WHERE kind = 'open' ORDER BY seq LIMIT 1").toArray()[0]
    return row ? (JSON.parse(row.data) as Meta) : {}
  }
  private toldTable(): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS told (seq INTEGER PRIMARY KEY)")
  }
  private setMeta(flags: Partial<Meta>): void {
    this.sql.exec("UPDATE events SET data = ? WHERE kind = 'open'", JSON.stringify({ ...this.meta(), ...flags }))
  }

  // The first write: the table and its first row.
  private start(host: string): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)")
    this.host = host
    this.append("open", JSON.stringify({ host }))
  }

  // The session's storage starts, with a listen that came before it.
  private begin(host: string): void {
    if (this.owner() !== null) return
    this.start(host)
    const early = this.earlyListen()
    if (early) this.append("listen", JSON.stringify({ ...early, early: true }))
    this.early = null
  }

  // The rolling window: the oldest page events go once there are more than
  // APP_EVENTS_MAX of them or the session holds more than APP_SESSION_MAX_BYTES.
  // The first row and the latest listen stay.
  private trim(): void {
    const keep = "kind NOT IN ('open', 'listen')"
    // The latest wake event dropped, kept so an Events cursor before it reports the gap.
    let dropped = 0
    const rows = envNum(this.env.APP_EVENTS_MAX, 200)
    if (rows > 0) {
      const over = `${keep} AND seq NOT IN (SELECT seq FROM events WHERE ${keep} ORDER BY seq DESC LIMIT ${Math.floor(rows)})`
      dropped = this.sql.exec<{ s: number | null }>(`SELECT max(seq) AS s FROM events WHERE ${over} AND kind IN (${WAKE_SQL})`).one().s ?? 0
      this.sql.exec(`DELETE FROM events WHERE ${over}`)
    }
    const bytes = envNum(this.env.APP_SESSION_MAX_BYTES, 1024 * 1024)
    if (bytes > 0) {
      let total = this.sql.exec<{ b: number }>("SELECT coalesce(sum(length(CAST(data AS BLOB))), 0) AS b FROM events").one().b
      while (total > bytes) {
        const old = this.sql.exec<{ seq: number; kind: string; n: number }>(`SELECT seq, kind, length(CAST(data AS BLOB)) AS n FROM events WHERE ${keep} ORDER BY seq LIMIT 1`).toArray()[0]
        if (!old) break
        this.sql.exec("DELETE FROM events WHERE seq = ?", old.seq)
        if ((WAKE_KINDS as readonly string[]).includes(old.kind)) dropped = Math.max(dropped, old.seq)
        total -= old.n
      }
    }
    if (dropped > (this.meta().trimmed ?? 0)) this.setMeta({ trimmed: dropped })
    // The told marks of events the window dropped
    if (dropped && this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'told'").toArray().length) {
      this.sql.exec("DELETE FROM told WHERE seq NOT IN (SELECT seq FROM events)")
    }
  }

  // data: JSON text
  private append(kind: string, data: string): number {
    const now = Date.now()
    const row = this.sql.exec<{ seq: number }>("INSERT INTO events (kind, data, at) VALUES (?, ?, ?) RETURNING seq", kind, data, now).one()
    this.setAlarm(this.deadline(now))
    return row.seq
  }

  // The one alarm: the session's end, or a webhook retry if one is due sooner.
  private setAlarm(at: number): void {
    void this.ctx.storage.setAlarm(Math.min(at, this.subs.nextDue() ?? Infinity))
  }
  private arm(): void {
    if (this.exists()) this.setAlarm(this.deadline(this.sql.exec<{ at: number }>("SELECT max(at) AS at FROM events").one().at))
  }

  // When the session ends: after its last event once the page opened, else a while after it was made.
  private deadline(last: number): number {
    const opened = !!this.meta().opened
    if (opened) return last + envNum(this.env.APP_SESSION_TTL_MS, 7 * DAY_MS)
    const made = this.sql.exec<{ at: number }>("SELECT at FROM events ORDER BY seq LIMIT 1").one().at
    return made + envNum(this.env.APP_UNOPENED_TTL_MS, HOUR_MS)
  }

  // The listen made before the page's first event, if it still runs: in memory, or (after a hibernation)
  // a wait socket's deadline.
  private earlyListen(): { until: number; task: boolean } | null {
    const now = Date.now()
    if (this.early && now < this.early.until) return this.early
    let until = 0
    for (const ws of this.ctx.getWebSockets("wait")) until = Math.max(until, (ws.deserializeAttachment() as { until?: number } | null)?.until ?? 0)
    return until > now ? { until, task: false } : null
  }

  private isListening(): boolean {
    if (!this.exists()) return this.earlyListen() !== null
    const listen = this.sql.exec<Row>("SELECT seq, data FROM events WHERE kind = 'listen' ORDER BY seq DESC LIMIT 1").toArray()[0]
    if (!listen) return false
    const d = JSON.parse(listen.data) as ListenData
    // woken and seqs are kept on the listen row: the window may trim the wake event itself.
    return !d.woken && !d.seqs && Date.now() < d.until
  }

  /**
   * An event from the page. `listening`: whether the agent was listening when it came (so it hears this one).
   * The first one counts as a new session for the page's address `ip` and relay-wide (admitAppSession).
   */
  async post(host: string, kind: (typeof PAGE_KINDS)[number], data: string, session: string, ip: string): Promise<PostResult> {
    const owner = this.owner()
    if (owner !== null && owner !== host) return { ok: false, status: 404, code: "not_found", message: "no such session (it ended, or the id is wrong)" }
    // Counted as a request before anything else, so a request the relay-wide count refuses spends no session count.
    if (!(await this.counter.take())) return { ok: false, status: 429, code: "rate_limited", message: `the relay is busy: retry in ${busySeconds()} s`, retryAfter: busySeconds() }
    // The page's first event starts the session's storage: a new session, even when a listen already made the
    // table (open → listen → the page's first event is the usual order).
    if (this.owner() === null || !this.meta().paged) {
      const refused = await this.admit(session, ip)
      if (refused) return { ok: false, status: 429, code: "rate_limited", message: refused.message, ...(refused.limit === "sessions" ? { retryAfter: busySeconds() } : {}) }
      this.begin(host)
      this.setMeta({ paged: true })
    }
    // Counted in memory, not from the rows: the rolling window deletes rows. An evicted object forgets, which lets a few more through.
    const perMin = envNum(this.env.APP_EVENTS_PER_MIN, 60)
    const now = Date.now()
    this.recent = this.recent.filter((t) => t > now - 60_000)
    if (perMin > 0 && this.recent.length >= perMin) {
      return { ok: false, status: 429, code: "rate_limited", message: `at most ${perMin} events a minute per session` }
    }
    this.recent.push(now)
    const listening = this.isListening()
    if (kind === "opened" && !this.meta().opened) this.setMeta({ opened: true })
    const seq = this.append(kind, data)
    if ((WAKE_KINDS as readonly string[]).includes(kind)) {
      // A wake event ends the latest listen, which hears this one (its task completes on it). Nobody listening: kept for
      // the next listen (the page waits a little for one, then tells the agent another way: told()).
      if (listening) {
        this.sql.exec("UPDATE events SET data = json_set(data, '$.woken', json('true'), '$.seqs', json_array(?)) WHERE seq = (SELECT max(seq) FROM events WHERE kind = 'listen')", seq)
      } else if (!this.meta().unheard) this.setMeta({ unheard: seq })
    }
    this.trim()
    if ((WAKE_KINDS as readonly string[]).includes(kind)) {
      this.answerWaits()
      this.subs.emit("", null, { seq, at: now, data: eventData(kind, data) })
    }
    return { ok: true, seq, listening }
  }

  // ── Waits (a listen without MCP tasks) ──
  // The Worker holds the agent's call and waits on a WebSocket to this object
  // (GET /wait?host=&after=&made=&until=). The socket hibernates, so a waiting session
  // costs nothing; a wake event answers it at once. The Worker closes it at its
  // own deadline.
  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname !== "/wait" || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 404 })
    const wait = { host: url.searchParams.get("host") ?? "", after: Number(url.searchParams.get("after")), made: Number(url.searchParams.get("made")), until: Number(url.searchParams.get("until")) || 0 }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, ["wait"])
    server.serializeAttachment(wait)
    // Already something (or the session is gone): answer now.
    const events = this.wake(wait.host, wait.after, wait.made)
    if (events === null || events.length) this.answer(server, events)
    return new Response(null, { status: 101, webSocket: client })
  }

  private answerWaits(): void {
    for (const ws of this.ctx.getWebSockets("wait")) {
      const w = ws.deserializeAttachment() as { host: string; after: number; made: number } | null
      if (!w) continue
      const events = this.wake(w.host, w.after, w.made)
      if (events === null || events.length) this.answer(ws, events)
    }
  }

  private answer(ws: WebSocket, events: AppEvent[] | null): void {
    try { ws.send(JSON.stringify({ events })); ws.close(1000, "answered") } catch { /* the Worker already gave up */ }
  }

  webSocketClose(ws: WebSocket): void {
    try { ws.close() } catch {}
  }

  /** The agent listens from here on, until `until` (or a wake event). Only the latest listen is kept. */
  listen(host: string, until: number, task: boolean): ListenResult {
    const owner = this.owner()
    if (owner === null) { this.early = { until, task }; return { ok: true, seq: 0 } }
    if (owner !== host) return { ok: false, message: "no such session: it ended, or the id is wrong. Open the app again." }
    this.sql.exec(`DELETE FROM events WHERE kind = 'listen' AND seq NOT IN (SELECT seq FROM events WHERE kind = 'listen' ORDER BY seq DESC LIMIT ${LISTENS_KEPT - 1})`)
    // A listen still waiting (the client listened again, as on a retry) ends now: the new one hears what comes next.
    this.sql.exec("UPDATE events SET data = json_set(data, '$.woken', json('true'), '$.superseded', json('true')) WHERE kind = 'listen' AND coalesce(json_extract(data, '$.woken'), 0) = 0")
    const data: ListenData = { until, task }
    const m = this.meta()
    if (m.unheard) {
      // Events came while nobody listened (between one listen's answer and the next): this listen hears them at once
      // (the first MAX_WAKE_EVENTS; the next listen the rest), so it is woken already. Told ones aren't heard again.
      this.toldTable()
      const waiting = this.sql.exec<{ seq: number }>(`SELECT seq FROM events WHERE seq >= ? AND kind IN (${WAKE_SQL}) AND seq NOT IN (SELECT seq FROM told) ORDER BY seq LIMIT ${MAX_WAKE_EVENTS + 1}`, m.unheard)
        .toArray().map((r) => r.seq)
      const batch = waiting.slice(0, MAX_WAKE_EVENTS)
      if (batch.length) { data.seqs = batch; data.woken = true }
      this.setMeta({ unheard: waiting[MAX_WAKE_EVENTS] ?? 0 })
    }
    const seq = this.append("listen", JSON.stringify(data))
    this.answerWaits() // a waiting older listen (one without tasks) ends now too
    return { ok: true, seq }
  }

  /**
   * The page told the agent about the wake event `seq` another way (ui/message), as no listen heard it in time. heard:
   * true when a listen heard it first (the page then sends nothing); else no listen hears it from now on.
   */
  async told(host: string, seq: number): Promise<{ heard: boolean } | null | "busy"> {
    const owner = this.owner()
    if (owner === null || owner !== host) return null
    if (!(await this.counter.take())) return "busy"
    this.toldTable()
    // Told already (the page retried after a lost answer): the same answer.
    if (this.sql.exec("SELECT 1 FROM told WHERE seq = ?", seq).toArray().length) return { heard: false }
    const unheard = this.meta().unheard ?? 0
    // Before unheard every wake event was heard or told, and told ones are in the table.
    if (!unheard || seq < unheard) return { heard: true }
    this.sql.exec("INSERT INTO told (seq) VALUES (?)", seq)
    if (seq === unheard) {
      const next = this.sql.exec<{ s: number | null }>(`SELECT min(seq) AS s FROM events WHERE seq > ? AND kind IN (${WAKE_SQL}) AND seq NOT IN (SELECT seq FROM told)`, seq).one().s
      this.setMeta({ unheard: next ?? 0 })
    }
    return { heard: false }
  }

  /**
   * The wake events the listen `id` hears (its seq; 0 for one made before the page's first event). Null when the
   * session ended or is another app's: one that stores nothing yet (no page event) ends APP_UNOPENED_TTL_MS after
   * `made`, when it was opened.
   */
  wake(host: string, id: number, made: number): AppEvent[] | null {
    const owner = this.owner()
    if (owner === null) return Date.now() < made + envNum(this.env.APP_UNOPENED_TTL_MS, HOUR_MS) ? [] : null
    if (owner !== host) return null
    const listen = (id === 0
      ? this.sql.exec<Row>("SELECT seq, data FROM events WHERE kind = 'listen' AND json_extract(data, '$.early') = 1 ORDER BY seq DESC LIMIT 1")
      : this.sql.exec<Row>("SELECT seq, data FROM events WHERE kind = 'listen' AND seq = ?", id)).toArray()[0]
    const d = listen ? JSON.parse(listen.data) as ListenData : null
    const pick = (rows: Row[]) => rows.map((r) => ({ seq: r.seq, kind: r.kind, data: r.data, at: r.at }))
    let events: AppEvent[]
    if (d?.superseded) return [{ seq: listen!.seq, kind: "superseded", data: JSON.stringify({ text: "A newer listen took this one's place: it hears what happens from now on." }), at: Date.now() }]
    if (d?.seqs) events = pick(this.sql.exec<Row>(`SELECT seq, kind, data, at FROM events WHERE seq IN (${d.seqs.map(Number).join(", ")}) AND kind IN (${WAKE_SQL}) ORDER BY seq`).toArray())
    else if (d && !d.woken) return [] // still listening
    // A listen from before this version (woken, no seqs) or one no longer kept: the wake events after it, as before.
    else events = pick(this.sql.exec<Row>(`SELECT seq, kind, data, at FROM events WHERE seq > ? AND kind IN (${WAKE_SQL}) ORDER BY seq LIMIT ${MAX_WAKE_EVENTS}`, id).toArray())
    if (events.length || !d) return events
    // This listen was woken, but the window has since dropped its events: still done.
    return [{ seq: listen!.seq, kind: "trimmed", data: JSON.stringify({ text: "Something happened, but the session's event window has dropped it since. Look at the app." }), at: Date.now() }]
  }

  /** Whether the agent listens now; null when the session is another app's; "busy" while the relay-wide count refuses. */
  /**
   * Whether the agent listens now, and unheard: the first wake event nobody heard yet (0: none). The page's event
   * before it, which the page didn't tell, was heard.
   */
  async listening(host: string): Promise<{ listening: boolean; unheard: number } | null | "busy"> {
    const owner = this.owner()
    if (owner !== null && owner !== host) return null
    if (!(await this.counter.take())) return "busy"
    return { listening: this.isListening(), unheard: owner === null ? 0 : this.meta().unheard ?? 0 }
  }

  async alarm(): Promise<void> {
    if (!this.exists()) { await this.ctx.storage.deleteAlarm(); return }
    const last = this.sql.exec<{ at: number }>("SELECT max(at) AS at FROM events").one().at
    const end = this.deadline(last)
    if (Date.now() < end) {
      await this.subs.runDue()
      this.setAlarm(end)
      return
    }
    this.host = null
    // Anyone still waiting hears that the session ended; so do its webhooks and streams.
    for (const ws of this.ctx.getWebSockets("wait")) this.answer(ws, null)
    this.subs.end(null, ENDED.error)
    // deleteAll() leaves the alarm in place before compatibility date 2026-02-24.
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.subs.reset()
  }

  // ── Events (app.event: events.ts) ──
  // Called by apps.ts with the session's host and when it was opened (from its sealed id).

  /** Why this session can't be used for Events (it ended, or is another app's), or null. */
  private gone(host: string, made: number): EventsFailure | null {
    const owner = this.owner()
    const ok = owner === null ? Date.now() < made + envNum(this.env.APP_UNOPENED_TTL_MS, HOUR_MS) : owner === host
    return ok ? null : ENDED
  }

  /** The wake events as Events' log. A cursor is a seq; the log is the rolling window. */
  private eventLog(): EventLog {
    const wake = `kind IN (${WAKE_SQL})`
    const rows = (q: string, ...args: (number | string)[]) => this.exists() ? this.sql.exec<Row>(q, ...args).toArray() : []
    const head = () => this.exists() ? this.sql.exec<{ s: number | null }>("SELECT max(seq) AS s FROM events").one().s ?? 0 : 0
    const logged = (r: Row): LoggedEvent => ({ seq: r.seq, at: r.at, data: eventData(r.kind, r.data) })
    return {
      head, now: head,
      floor: () => this.exists() ? this.meta().trimmed ?? 0 : 0,
      read: (after, since, limit, newest) => {
        const got = rows(`SELECT seq, kind, data, at FROM events WHERE seq > ? AND at >= ? AND ${wake} ORDER BY seq ${newest ? "DESC" : ""} LIMIT ?`, after, since, limit).map(logged)
        return newest ? got.reverse() : got
      },
      olderThan: (after, since) => rows(`SELECT seq FROM events WHERE seq > ? AND at < ? AND ${wake} LIMIT 1`, after, since).length > 0,
      get: (seq) => { const r = rows(`SELECT seq, kind, data, at FROM events WHERE seq = ? AND ${wake}`, seq)[0]; return r ? logged(r) : null },
    }
  }

  /** events/poll. Reads only. */
  async pollEvents(host: string, made: number, p: EventParams): Promise<PollResult | EventsFailure> {
    const gone = this.gone(host, made)
    if (gone) return gone
    if (!(await this.counter.take())) return busyPoll(p, busySeconds())
    return pollLog(this.eventLog(), APP_EVENT, p)
  }

  /**
   * A subscription or stream that would start the session's storage counts as a new session (admitAppSession), as
   * the page's first event does; once per session.
   */
  private async admit(session: string, ip: string): Promise<Refusal | null> {
    this.admitting ??= admitAppSession(this.env, ip, session).then((r) => { if (r) this.admitting = null; return r })
    return this.admitting
  }
  private async admitEvents(session: string, ip: string): Promise<EventsFailure | null> {
    if (this.owner() !== null) return null
    const refused = await this.admit(session, ip)
    return refused && failure("ResourceExhausted", refused.message, { limit: refused.limit, max: refused.max })
  }

  /** events/subscribe: stored here, so it starts the session's storage (deleted with the session). */
  async subscribeEvents(host: string, made: number, session: string, p: EventParams, hook: WebhookRequest, ip: string): Promise<object | EventsFailure> {
    const gone = this.gone(host, made)
    if (gone) return gone
    if (!(await this.counter.take())) return busy()
    const refused = await this.admitEvents(session, ip)
    if (refused) return refused
    return this.subs.subscribe("", null, { session }, p, hook, () => this.begin(host))
  }

  async unsubscribeEvents(host: string, made: number, session: string, url: string): Promise<object | EventsFailure> {
    const gone = this.gone(host, made)
    if (gone) return gone
    if (!(await this.counter.take())) return busy()
    return (await this.subs.unsubscribe("", url, { session })) ? {} : failure("NotFound", "no such subscription (it expired, or was never made)", { kind: "subscription" })
  }

  /** The shared stream object starts a stream (event-streams.ts): from here on, events go there too. */
  async streamStart(host: string, made: number, at: { cursor: number | null; maxAgeMs: number | null }, session: string, ip: string): Promise<StreamStart | EventsFailure> {
    const gone = this.gone(host, made)
    if (gone) return gone
    if (!(await this.counter.take())) return busy()
    const refused = await this.admitEvents(session, ip)
    if (refused) return refused
    const start = replayLog(this.eventLog(), at.cursor, at.maxAgeMs)
    if ("error" in start) return start
    this.begin(host)
    this.subs.markStream("")
    return start
  }
}
