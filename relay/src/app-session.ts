// AppSession: one Durable Object per session of an app inside an AI chat
// (apps.ts), SQLite-backed, named by the session id (16 random bytes,
// base64url). It holds the session's event stream in one table:
//
//   events (seq INTEGER PRIMARY KEY, kind TEXT, data TEXT, at INTEGER)
//
//   open                          the open tool: {host, options}
//   listen                        the listen tool: the agent listens from this seq on, {until, task}
//   host                          the page: what its host told it (debug)
//   opened, action, message,      the page: what the agent should hear ("wake" events)
//   result                        the page: an async tool call finished
//
// Everything else is read from it: a listen task completes once a wake event
// with a higher seq exists (reads only, nothing is marked as taken), and
// "The agent listens" means the last listen has no wake event after it and its
// `until` hasn't passed. The poller runs on Anthropic's side and keeps polling
// when the person's tab closes, so no poll writes anything.
//
// Limits (vars; 0 turns one off): APP_EVENTS_PER_MIN page events a minute,
// APP_EVENTS_MAX rows in all (listens included). The alarm deletes the
// session APP_SESSION_TTL_MS (7 days) after its last event, or
// APP_UNOPENED_TTL_MS (1 day) after it was made if the page never opened.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"
import { envNum } from "./app-manifest"

export const WAKE_KINDS = ["opened", "action", "message", "result"] as const
export const PAGE_KINDS = ["host", ...WAKE_KINDS] as const
const WAKE_SQL = WAKE_KINDS.map((k) => `'${k}'`).join(", ")
const PAGE_SQL = PAGE_KINDS.map((k) => `'${k}'`).join(", ")
const DAY_MS = 86_400_000
export const MAX_WAKE_EVENTS = 20

/** data: the event's JSON text (kept as text across the RPC boundary). */
export type AppEvent = { seq: number; kind: string; data: string; at: number }
export type PostResult = { ok: true; seq: number; listening: boolean } | { ok: false; status: number; code: "not_found" | "rate_limited" | "too_many_events"; message: string }
export type ListenResult = { ok: true; seq: number } | { ok: false; message: string }

type Row = { seq: number; kind: string; data: string; at: number }

export class AppSession extends DurableObject<Env> {
  private host: string | null = null

  private get sql(): SqlStorage { return this.ctx.storage.sql }

  // Read without creating anything: a session that ended (or never was) keeps no storage.
  private exists(): boolean {
    return this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").toArray().length > 0
  }

  /** This session belongs to that app (and exists). */
  private owns(host: string): boolean {
    if (this.host === null) {
      if (!this.exists()) return false
      const row = this.sql.exec<Row>("SELECT data FROM events WHERE kind = 'open' ORDER BY seq LIMIT 1").toArray()[0]
      this.host = row ? (JSON.parse(row.data) as { host: string }).host : ""
    }
    return this.host === host
  }

  // data: JSON text
  private append(kind: string, data: string): number {
    const now = Date.now()
    const row = this.sql.exec<{ seq: number }>("INSERT INTO events (kind, data, at) VALUES (?, ?, ?) RETURNING seq", kind, data, now).one()
    void this.ctx.storage.setAlarm(this.deadline(now))
    return row.seq
  }

  // When the session ends: after its last event once the page opened, else a while after it was made.
  private deadline(last: number): number {
    const opened = this.sql.exec("SELECT 1 FROM events WHERE kind = 'opened' LIMIT 1").toArray().length > 0
    if (opened) return last + envNum(this.env.APP_SESSION_TTL_MS, 7 * DAY_MS)
    const made = this.sql.exec<{ at: number }>("SELECT at FROM events ORDER BY seq LIMIT 1").one().at
    return made + envNum(this.env.APP_UNOPENED_TTL_MS, DAY_MS)
  }

  private full(): boolean {
    const max = envNum(this.env.APP_EVENTS_MAX, 1000)
    return max > 0 && this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM events").one().n >= max
  }

  private isListening(): boolean {
    const listen = this.sql.exec<Row>("SELECT seq, data FROM events WHERE kind = 'listen' ORDER BY seq DESC LIMIT 1").toArray()[0]
    if (!listen) return false
    if (Date.now() >= (JSON.parse(listen.data) as { until: number }).until) return false
    return this.sql.exec(`SELECT 1 FROM events WHERE seq > ? AND kind IN (${WAKE_SQL}) LIMIT 1`, listen.seq).toArray().length === 0
  }

  /** The open tool made this session. */
  open(host: string, options: string): void {
    this.sql.exec("CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)")
    this.host = host
    this.append("open", `{"host":${JSON.stringify(host)},"options":${options}}`)
  }

  /** An event from the page. `listening`: whether the agent was listening when it came (so it hears this one). */
  post(host: string, kind: (typeof PAGE_KINDS)[number], data: string): PostResult {
    if (!this.owns(host)) return { ok: false, status: 404, code: "not_found", message: "no such session (it ended, or the id is wrong)" }
    const perMin = envNum(this.env.APP_EVENTS_PER_MIN, 60)
    if (perMin > 0 && this.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM events WHERE at > ? AND kind IN (${PAGE_SQL})`, Date.now() - 60_000).one().n >= perMin) {
      return { ok: false, status: 429, code: "rate_limited", message: `at most ${perMin} events a minute per session` }
    }
    if (this.full()) return { ok: false, status: 429, code: "too_many_events", message: "this session holds as many events as it may; open a new one" }
    const listening = this.isListening()
    return { ok: true, seq: this.append(kind, data), listening }
  }

  /** the agent listens from here on, until `until` (or a wake event). */
  listen(host: string, until: number, task: boolean): ListenResult {
    if (!this.owns(host)) return { ok: false, message: "no such session: it ended, or the id is wrong. Open the app again." }
    if (this.full()) return { ok: false, message: "this session holds as many events as it may: open the app again for a new session." }
    return { ok: true, seq: this.append("listen", JSON.stringify({ until, task })) }
  }

  /** The wake events after seq `after` (at most 20), or null when there's no such session. */
  wake(host: string, after: number): AppEvent[] | null {
    if (!this.owns(host)) return null
    return this.sql.exec<Row>(`SELECT seq, kind, data, at FROM events WHERE seq > ? AND kind IN (${WAKE_SQL}) ORDER BY seq LIMIT ${MAX_WAKE_EVENTS}`, after)
      .toArray().map((r) => ({ seq: r.seq, kind: r.kind, data: r.data, at: r.at }))
  }

  /** Whether the agent listens now; null when there's no such session. */
  listening(host: string): boolean | null {
    return this.owns(host) ? this.isListening() : null
  }

  async alarm(): Promise<void> {
    if (!this.exists()) { await this.ctx.storage.deleteAlarm(); return }
    const last = this.sql.exec<{ at: number }>("SELECT max(at) AS at FROM events").one().at
    const end = this.deadline(last)
    if (Date.now() < end) { await this.ctx.storage.setAlarm(end); return }
    this.host = null
    // deleteAll() leaves the alarm in place before compatibility date 2026-02-24.
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }
}
