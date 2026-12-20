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
//   open                          the first row: {host, paged?, opened?, trimmed?, delivered, messaged?, lost?} (the options
//                                 stay in the open tool's result); paged: the page's first event was admitted (counted
//                                 against its address); opened: the page posted "opened" (kept here: the window may drop
//                                 that event); trimmed: the latest wake event the window dropped (an Events cursor before it
//                                 has a gap); delivered: the latest wake event a listen returned; messaged: wake events after
//                                 it that the page sent to the chat itself (ui/message), which no listen returns; lost: the
//                                 latest wake event the window dropped before any listen returned it or the page sent it;
//                                 tab: the browser tab the app is open in ({link, id, at, seen}: its agent-socket token; that
//                                 link's session id; when it registered; when it last asked for the state), the latest only;
//                                 replaced: how many tabs a newer one replaced; gone: the ids of the latest of those (a
//                                 replaced tab learns it from the state even after the newer tab left)
//   listen                        the listen tool: {until, task, from, early?, woken?, wokenAt?, took?}; the agent hears the
//                                 wake events after `from` (the delivered cursor when it listened); early: the id of a listen
//                                 made before the page's first event; took: the ones it returned. Only the latest is kept
//   host                          the page: what its host told it (debug)
//   opened, action, message,      the page: what the agent should hear ("wake" events)
//   result                        the page: an async tool call finished
//   tab_replaced                  the relay: a newer browser tab took the session over (a wake event no page may post)
//
// Each wake event reaches the agent once: by a listen, or by the page as a chat
// message when no listen took it in time. A listen returns the wake events
// after the delivered cursor that weren't sent as messages: at once when there
// are some (what came while the agent wasn't listening), else the first time
// a task poll or a wait finds some, which is written then (`took`, the cursor)
// so later polls of that task return the same. "The agent listens" means the
// last listen has no wake event after it and its `until` hasn't passed. The
// wake events are also the Events extension's app.event (events.ts), with its
// own cursors: a poll reads, and each new one goes to the session's webhooks
// and streams.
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

export const WAKE_KINDS = ["opened", "action", "message", "result", "tab_replaced"] as const
// What a page may post: tab_replaced is the relay's own.
export const PAGE_KINDS = ["host", "opened", "action", "message", "result"] as const
const WAKE_SQL = WAKE_KINDS.map((k) => `'${k}'`).join(", ")
const DAY_MS = 86_400_000
const HOUR_MS = 3_600_000
export const MAX_WAKE_EVENTS = 20

/** data: the event's JSON text (kept as text across the RPC boundary). */
export type AppEvent = { seq: number; kind: string; data: string; at: number }
/** hold: the agent isn't listening but is likely to listen again soon, so the page waits for that (else it sends the event as a message now). */
export type PostResult = { ok: true; seq: number; listening: boolean; hold: boolean } | { ok: false; status: number; code: "not_found" | "rate_limited"; message: string; retryAfter?: number }
/** seq: the listen's (0 before the page's first event); events: what it returns at once (came since the last delivery). */
/** replaced: this listen replaced a live one (not woken, before its deadline) that ran as a task or a wait. */
export type ListenResult = { ok: true; seq: number; events?: AppEvent[]; replaced?: "task" | "wait" } | { ok: false; message: string }
/** took: this call took the events (the first after one came); later polls of the same listen return them again. */
export type WakeResult = { events: AppEvent[] | null; took: boolean }

type Row = { seq: number; kind: string; data: string; at: number }
type Meta = {
  host?: string; paged?: boolean; opened?: boolean; trimmed?: number; delivered?: number; messaged?: number[]; lost?: number
  tab?: Tab; replaced?: number; gone?: string[]
}
// The browser tab the app is open in: its link's token, the link's session id, when
// it registered, and when it last asked for the state (it does every 15 s, also in the background).
// was: the id of the link it renewed (a renewal's retry is told apart by it).
type Tab = { link: string; id: string; at: number; seen: number; was?: string }
// A tab that hasn't asked for the state this long is taken for gone: the state no longer names it (a card un-pauses).
// Longer than a background tab's throttled timers (a minute in Chrome).
const TAB_ALIVE_MS = 150_000
/** A tab handing in its link: replaced, whether another tab had the session; else why not. */
export type TabResult = { ok: true; replaced: boolean }
  | { ok: false; status: number; code: "not_found" | "rate_limited" | "tab_replaced"; message: string; retryAfter?: number }
/** What the page's state endpoint answers: whether the agent listens, and the id of the tab the app is open in. */
export type StateResult = { listening: boolean; tab: string | null; replaced?: true }
// How many replaced tabs' ids a session remembers.
const MAX_GONE_TABS = 20
// A listen row's data. from is missing on a row written before the delivered cursor: it listened from its own seq.
type Listen = { until: number; task: boolean; from?: number; early?: number; woken?: boolean; wokenAt?: number; took?: number[] }
// A listen before the page's first event: id tells two of them apart (its task's created time).
type Early = { until: number; task: boolean; id: number }
// At most how long the page may hold an event for the next listen.
const MAX_HOLD_MS = 600_000

// A notice a listen returns in place of events.
const note = (seq: number, kind: string, text: string): AppEvent => ({ seq, kind, data: JSON.stringify({ text }), at: Date.now() })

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
  private early: Early | null = null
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
  private setMeta(flags: Omit<Meta, "host">): void {
    this.sql.exec("UPDATE events SET data = ? WHERE kind = 'open'", JSON.stringify({ ...this.meta(), ...flags }))
  }

  // The delivered cursor. A session started before it existed had every wake event so far heard or sent as a message.
  private delivered(): number {
    const d = this.meta().delivered
    if (d !== undefined) return d
    const head = this.sql.exec<{ s: number | null }>(`SELECT max(seq) AS s FROM events WHERE kind IN (${WAKE_SQL})`).one().s ?? 0
    this.setMeta({ delivered: head })
    return head
  }

  // The first write: the table and its first row.
  private start(host: string): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)")
    this.host = host
    this.append("open", JSON.stringify({ host, delivered: 0 }))
  }

  // The session's storage starts, with a listen that came before it.
  private begin(host: string): void {
    if (this.owner() !== null) return
    this.start(host)
    const early = this.earlyListen()
    if (early) this.append("listen", JSON.stringify({ until: early.until, task: early.task, from: 0, early: early.id } satisfies Listen))
    this.early = null
  }

  // The rolling window: the oldest page events go once there are more than
  // APP_EVENTS_MAX of them or the session holds more than APP_SESSION_MAX_BYTES.
  // The first row and the latest listen stay.
  private trim(): void {
    const keep = "kind NOT IN ('open', 'listen')"
    // The latest wake event dropped, kept so an Events cursor before it reports the gap; and the latest that hadn't
    // reached the agent (no listen returned it, the page didn't send it), so the next listen says so.
    let dropped = 0
    let lost = 0
    const { delivered = 0, messaged = [] } = this.meta()
    const unheard = (seq: number) => seq > delivered && !messaged.includes(seq)
    const rows = envNum(this.env.APP_EVENTS_MAX, 200)
    if (rows > 0) {
      const over = `${keep} AND seq NOT IN (SELECT seq FROM events WHERE ${keep} ORDER BY seq DESC LIMIT ${Math.floor(rows)})`
      for (const { seq } of this.sql.exec<{ seq: number }>(`SELECT seq FROM events WHERE ${over} AND kind IN (${WAKE_SQL})`).toArray()) {
        dropped = Math.max(dropped, seq)
        if (unheard(seq)) lost = Math.max(lost, seq)
      }
      this.sql.exec(`DELETE FROM events WHERE ${over}`)
    }
    const bytes = envNum(this.env.APP_SESSION_MAX_BYTES, 1024 * 1024)
    if (bytes > 0) {
      let total = this.sql.exec<{ b: number }>("SELECT coalesce(sum(length(CAST(data AS BLOB))), 0) AS b FROM events").one().b
      while (total > bytes) {
        const old = this.sql.exec<{ seq: number; kind: string; n: number }>(`SELECT seq, kind, length(CAST(data AS BLOB)) AS n FROM events WHERE ${keep} ORDER BY seq LIMIT 1`).toArray()[0]
        if (!old) break
        this.sql.exec("DELETE FROM events WHERE seq = ?", old.seq)
        if ((WAKE_KINDS as readonly string[]).includes(old.kind)) {
          dropped = Math.max(dropped, old.seq)
          if (unheard(old.seq)) lost = Math.max(lost, old.seq)
        }
        total -= old.n
      }
    }
    if (dropped > (this.meta().trimmed ?? 0)) this.setMeta({ trimmed: dropped })
    if (lost > (this.meta().lost ?? 0)) this.setMeta({ lost })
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
  private earlyListen(): Early | null {
    const now = Date.now()
    if (this.early && now < this.early.until) return this.early
    let latest: Early | null = null
    for (const ws of this.ctx.getWebSockets("wait")) {
      const w = ws.deserializeAttachment() as { until?: number; id?: number } | null
      if (w?.until && w.until > (latest?.until ?? now)) latest = { until: w.until, task: false, id: w.id ?? 0 }
    }
    return latest
  }

  // When the latest listen ended (woken, or its time was up), or null when there is none or it still runs.
  private listenEnded(): number | null {
    const row = this.sql.exec<Row>("SELECT data FROM events WHERE kind = 'listen' ORDER BY seq DESC LIMIT 1").toArray()[0]
    if (!row) return null
    const d = JSON.parse(row.data) as Listen
    return d.woken ? d.wokenAt ?? null : d.until <= Date.now() ? d.until : null
  }

  private isListening(): boolean {
    if (!this.exists()) return this.earlyListen() !== null
    const listen = this.sql.exec<Row>("SELECT seq, data FROM events WHERE kind = 'listen' ORDER BY seq DESC LIMIT 1").toArray()[0]
    if (!listen) return false
    const d = JSON.parse(listen.data) as Listen
    // woken is kept on the listen row: the window may trim the wake event itself.
    return !d.woken && Date.now() < d.until
  }

  /**
   * An event from the page. `listening`: whether the agent was listening when it came (so it hears this one).
   * The first one counts as a new session for the page's address `ip` and relay-wide (admitAppSession).
   */
  async post(host: string, kind: (typeof PAGE_KINDS)[number], data: string, session: string, ip: string, holdMs: number | null = null): Promise<PostResult> {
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
    // A session from before the delivered cursor gets it now, before this event.
    this.delivered()
    const listening = this.isListening()
    if (kind === "opened" && !this.meta().opened) this.setMeta({ opened: true })
    const wake = (WAKE_KINDS as readonly string[]).includes(kind)
    // A wake event ends the latest listen (its task completes on it); remembered on the listen row.
    if (listening && wake) {
      this.sql.exec("UPDATE events SET data = json_set(data, '$.woken', json('true'), '$.wokenAt', ?) WHERE kind = 'listen'", now)
    }
    // Not listening: the page may hold the event for the agent's next listen (holdMs, the SDK's waitForListenMs) when
    // the latest listen ended within that time (the agent is answering, and listens again after); else it sends it to
    // the chat now, and says so (fallback()). holdMs null: a page that doesn't hold (SDK 0.2.4 and earlier) sends every
    // unheard event to the chat at once and never says so: no listen returns those.
    const ended = wake && !listening && holdMs ? this.listenEnded() : null
    const hold = ended !== null && now - ended <= Math.min(holdMs!, MAX_HOLD_MS)
    const seq = this.append(kind, data)
    if (wake && !listening && holdMs === null) this.markMessaged([seq])
    this.trim()
    if (wake) {
      this.answerWaits()
      this.subs.emit("", null, { seq, at: now, data: eventData(kind, data) })
    }
    return { ok: true, seq, listening, hold }
  }

  // ── Waits (a listen without MCP tasks) ──
  // The Worker holds the agent's call and waits on a WebSocket to this object
  // (GET /wait?host=&after=&made=&until=&id=). The socket hibernates, so a waiting session
  // costs nothing; a wake event answers it at once. The Worker closes it at its
  // own deadline.
  override async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname !== "/wait" || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response(null, { status: 404 })
    const q = (k: string) => Number(url.searchParams.get(k)) || 0
    const wait = { host: url.searchParams.get("host") ?? "", after: q("after"), made: q("made"), until: q("until"), id: q("id") }
    const { 0: client, 1: server } = new WebSocketPair()
    this.ctx.acceptWebSocket(server, ["wait"])
    server.serializeAttachment(wait)
    // Already something (or the session is gone): answer now.
    const { events } = this.wake(wait.host, wait.after, wait.made, wait.id)
    if (events === null || events.length) this.answer(server, events)
    return new Response(null, { status: 101, webSocket: client })
  }

  private answerWaits(): void {
    for (const ws of this.ctx.getWebSockets("wait")) {
      const w = ws.deserializeAttachment() as { host: string; after: number; made: number; id?: number } | null
      if (!w) continue
      const { events } = this.wake(w.host, w.after, w.made, w.id ?? 0)
      if (events === null || events.length) this.answer(ws, events)
    }
  }

  private answer(ws: WebSocket, events: AppEvent[] | null): void {
    try { ws.send(JSON.stringify({ events })); ws.close(1000, "answered") } catch { /* the Worker already gave up */ }
  }

  webSocketClose(ws: WebSocket): void {
    try { ws.close() } catch {}
  }

  /**
   * The agent listens from here on, until `until` (or a wake event). Only the latest listen is kept. The wake events
   * that came since the last delivery (while nobody listened) it returns at once. id: the listen's task created time,
   * which names a listen made before the page's first event.
   */
  listen(host: string, until: number, task: boolean, id: number): ListenResult {
    const owner = this.owner()
    if (owner === null) { this.early = { until, task, id }; return { ok: true, seq: 0 } }
    if (owner !== host) return { ok: false, message: "no such session: it ended, or the id is wrong. Open the app again." }
    const from = this.delivered()
    const prev = this.sql.exec<Row>("SELECT data FROM events WHERE kind = 'listen'").toArray()[0]
    const old = prev ? JSON.parse(prev.data) as Listen : null
    const replaced = old && !old.woken && old.until > Date.now() ? { replaced: old.task ? "task" as const : "wait" as const } : {}
    const events = this.pending(from)
    // Events the window dropped before they reached the agent: it hears that something did.
    const lost = (this.meta().lost ?? 0) > from
    const done = events.length > 0 || lost
    // Written before the older one goes: a seq freed at the top would be given again, and a listen's seq names its task.
    const seq = this.append("listen", JSON.stringify({ until, task, from, ...(done ? { woken: true, wokenAt: Date.now(), took: events.map((e) => e.seq) } : {}) } satisfies Listen))
    this.sql.exec("DELETE FROM events WHERE kind = 'listen' AND seq <> ?", seq)
    if (!done) return { ok: true, seq, ...replaced }
    this.advance(events)
    return { ok: true, seq, ...replaced, events: lost ? [...events, note(seq, "trimmed", "Some of what happened since your last listen was dropped by the session's event window before it reached you. Look at the app.")] : events }
  }

  // The wake events after `from` that the page didn't send as a message (at most MAX_WAKE_EVENTS).
  private pending(from: number): AppEvent[] {
    return this.sql.exec<Row>(`SELECT seq, kind, data, at FROM events WHERE seq > ? AND kind IN (${WAKE_SQL}) AND seq NOT IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT ${MAX_WAKE_EVENTS}`,
      from, JSON.stringify(this.meta().messaged ?? [])).toArray().map((r) => ({ seq: r.seq, kind: r.kind, data: r.data, at: r.at }))
  }

  // A listen returned these: the cursor moves past them, and `lost` is cleared (reported with them, or before them).
  private advance(events: AppEvent[]): void {
    const last = events.at(-1)?.seq
    const m = this.meta()
    const moved = last !== undefined && last > (m.delivered ?? 0)
    this.setMeta({ lost: undefined, ...(moved ? { delivered: last, messaged: (m.messaged ?? []).filter((s) => s > last) } : {}) })
  }

  // The page sends these to the chat itself: no listen returns them.
  private markMessaged(seqs: number[]): void {
    const m = this.meta()
    const keep = (s: number) => s > (m.delivered ?? 0) && s > (m.trimmed ?? 0)
    this.setMeta({ messaged: [...new Set([...(m.messaged ?? []), ...seqs])].filter(keep).sort((x, y) => x - y) })
  }

  // The latest listen, and whether it is the listen `after` (its seq; 0 and id for one made before the page's first event).
  private latest(after: number, id: number): { seq: number; listen: Listen } | null {
    const row = this.sql.exec<Row>("SELECT seq, data FROM events WHERE kind = 'listen'").toArray()[0]
    if (!row) return null
    const listen = JSON.parse(row.data) as Listen
    // A row written before the delivered cursor (no `from`) is the only one an early listen can be.
    return row.seq === after || (after === 0 && (listen.early === id || listen.from === undefined)) ? { seq: row.seq, listen } : null
  }

  /**
   * What the listen `after` returns (its seq; 0 and its id for one made before the page's first event): the wake
   * events it took (at most 20), taken at the first call after one came while it listened; [] while there are none. A
   * listen a newer one replaced returns nothing, and once a newer one has returned something, a "replaced" note. Null
   * when the session ended or is another app's: one that stores nothing yet (no page event) ends APP_UNOPENED_TTL_MS
   * after `made`, when it was opened. took: this call took them.
   */
  wake(host: string, after: number, made: number, id: number): WakeResult {
    const none = (events: AppEvent[] | null): WakeResult => ({ events, took: false })
    const owner = this.owner()
    if (owner === null) return none(Date.now() < made + envNum(this.env.APP_UNOPENED_TTL_MS, HOUR_MS) ? [] : null)
    if (owner !== host) return none(null)
    const cur = this.latest(after, id)
    if (!cur) return none(this.delivered() > after ? [note(after, "replaced", "A newer listen on this session is the live one.")] : [])
    const { seq, listen } = cur
    if (!listen.woken) return none([])
    let events: AppEvent[]
    const took = !listen.took
    if (!took) {
      events = this.sql.exec<Row>(`SELECT seq, kind, data, at FROM events WHERE seq IN (SELECT value FROM json_each(?)) AND kind IN (${WAKE_SQL}) ORDER BY seq`, JSON.stringify(listen.took))
        .toArray().map((r) => ({ seq: r.seq, kind: r.kind, data: r.data, at: r.at }))
    } else {
      // Taken once, at the first call that finds them: later polls of its task return the same.
      events = this.pending(listen.from ?? seq)
      this.sql.exec("UPDATE events SET data = json_set(data, '$.took', json(?)) WHERE seq = ?", JSON.stringify(events.map((e) => e.seq)), seq)
      this.advance(events)
    }
    // This listen was woken, but the window has since dropped the event: still done.
    return { events: events.length ? events : [note(seq, "trimmed", "Something happened, but the session's event window has dropped it since. Look at the app.")], took }
  }

  /** Whether a newer listen replaced the listen `after` (as in wake()). */
  replaced(host: string, after: number, id: number): boolean {
    return this.owner() === host && !this.latest(after, id)
  }

  /**
   * The page sends these wake events to the chat itself (ui/message): no listen returned them while it waited. Returns
   * the ones no listen has returned, which the page sends; no listen returns them after this. Null when the session is
   * another app's; "busy" while the relay-wide count refuses.
   */
  async fallback(host: string, seqs: number[]): Promise<number[] | null | "busy"> {
    if (this.owner() !== null && this.owner() !== host) return null
    if (!(await this.counter.take())) return "busy"
    // Read after the wait: the alarm may have ended the session meanwhile.
    const owner = this.owner()
    if (owner !== null && owner !== host) return null
    // Nothing stored (the session ended): no listen can return them.
    if (owner === null) return seqs
    const delivered = this.delivered()
    const head = this.sql.exec<{ s: number | null }>("SELECT max(seq) AS s FROM events").one().s ?? 0
    const was = this.meta().messaged ?? []
    const sent = [...new Set(seqs)].filter((s) => s > delivered && s <= head && !was.includes(s))
    if (sent.length) this.markMessaged(sent)
    return sent
  }

  /**
   * Whether the agent listens now, and the tab the app is open in (its link's session id, while that tab still asks for
   * the state: TAB_ALIVE_MS); null when the session is another app's; "busy" while the relay-wide count refuses. from:
   * the id of the tab asking, which is alive then, or told it was replaced.
   */
  async listening(host: string, from?: string): Promise<StateResult | null | "busy"> {
    const owner = this.owner()
    if (owner !== null && owner !== host) return null
    if (!(await this.counter.take())) return "busy"
    if (owner === null) return { listening: this.isListening(), tab: null }
    const { tab, gone } = this.meta()
    const now = Date.now()
    if (tab && from === tab.id) this.setMeta({ tab: { ...tab, seen: now } })
    // replaced: the tab asking was replaced by a newer one (which may have left since).
    return { listening: this.isListening(), tab: tab && (from === tab.id || now - tab.seen < TAB_ALIVE_MS) ? tab.id : null, ...(from && gone?.includes(from) ? { replaced: true as const } : {}) }
  }

  /**
   * A browser tab hands in its link (`link`, its token; `id`, that link's session id): from now on the agent's calls go
   * there. A tab that held the session before (`was`, its earlier link's id, after its link session was renewed) gets it
   * back only if no newer tab took it meanwhile, so two tabs don't take it from each other. Another tab replaces the one
   * before: the agent hears it (a tab_replaced event), and the older tab learns it from the state. Starting the
   * session's storage counts as a new session for `ip`, as the page's first event does.
   */
  async registerTab(host: string, link: string, id: string, was: string | null, session: string, ip: string): Promise<TabResult> {
    const ended: TabResult = { ok: false, status: 404, code: "not_found", message: "no such session: it ended. Ask the AI to open the app again." }
    const owner = this.owner()
    if (owner !== null && owner !== host) return ended
    if (!(await this.counter.take())) return { ok: false, status: 429, code: "rate_limited", message: `the relay is busy: retry in ${busySeconds()} s`, retryAfter: busySeconds() }
    const before = this.owner() === null ? undefined : this.meta().tab
    // A renewal handed in again (its answer was lost): the stored tab is that renewal already.
    if (was !== null && before && before.id === id && before.link === link && before.was === was) {
      this.setMeta({ tab: { ...before, seen: Date.now() } })
      return { ok: true, replaced: false }
    }
    if (was !== null && before?.id !== was) return { ok: false, status: 409, code: "tab_replaced", message: "another tab has this app now: this one no longer runs it" }
    if (this.owner() === null || !this.meta().paged) {
      const refused = await this.admit(session, ip)
      if (refused) return { ok: false, status: 429, code: "rate_limited", message: refused.message, ...(refused.limit === "sessions" ? { retryAfter: busySeconds() } : {}) }
      this.begin(host)
      this.setMeta({ paged: true })
    }
    const now = Date.now()
    // Replaced: another tab held it, and not this tab's own earlier link.
    const replaced = !!before && before.id !== id && was === null
    this.setMeta({ tab: { link, id, at: now, seen: now, ...(was !== null ? { was } : {}) }, ...(replaced ? { replaced: (this.meta().replaced ?? 0) + 1, gone: [...(this.meta().gone ?? []), before!.id].slice(-MAX_GONE_TABS) } : {}) })
    if (replaced) {
      this.relayEvent("tab_replaced", JSON.stringify({ text: "The app moved to a newer browser tab (a reload, another device, or someone else with the tab link): the tab before no longer runs it, and calls go to the new one." }))
    }
    return { ok: true, replaced }
  }

  /** The tab `id` went away (the page closed): the session has no tab then, unless a newer one took it. */
  leaveTab(host: string, id: string): void {
    if (this.owner() === host && this.meta().tab?.id === id) this.setMeta({ tab: undefined })
  }

  /** The token of the tab the app is open in, and how many tabs were replaced; null when the session is another app's or ended. */
  tabLink(host: string): { link: string | null; replaced: number } | null {
    if (this.owner() !== host) return null
    const m = this.meta()
    return { link: m.tab?.link ?? null, replaced: m.replaced ?? 0 }
  }

  // An event of the relay's own (not a page's): a wake event, heard as a page's is.
  private relayEvent(kind: (typeof WAKE_KINDS)[number], data: string): void {
    const now = Date.now()
    this.delivered()
    if (this.isListening()) this.sql.exec("UPDATE events SET data = json_set(data, '$.woken', json('true'), '$.wokenAt', ?) WHERE kind = 'listen'", now)
    const seq = this.append(kind, data)
    this.trim()
    this.answerWaits()
    this.subs.emit("", null, { seq, at: now, data: eventData(kind, data) })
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
