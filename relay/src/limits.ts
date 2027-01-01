// Per-address session limits: one LimitsServer per client address
// (idFromName(addressKey(ip))), SQLite-backed. The worker asks it before a new
// session's socket reaches its SessionServer (a resume isn't counted again); the
// SessionServer tells it when the session ends.
//
//   SESSIONS_PER_IP_DAY   new sessions per address in a rolling 24 h
//   LIVE_SESSIONS_PER_IP  sessions per address open at once (connected or held for resume)
//   APP_SESSIONS_PER_ADDRESS_HOUR  app mode: new app sessions per address in a rolling hour (apps.ts)
//   FEEDBACK_PER_ADDRESS_HOUR      agent feedback per address in a rolling hour (feedback.ts);
//                                  FEEDBACK_PER_HOUR counts it relay-wide in the global object
//   LINKS_PER_ADDRESS_HOUR         new links with no app per address in a rolling hour (worker.ts)
//   FILE_BYTES_PER_ADDRESS_HOUR    bytes of files agents send each other per address in a rolling hour (worker.ts)
//
// Unset or 0 turns a limit off. An entry stops counting as open after LIVE_MS
// (longer than the 24 h resume hold), so a lost "ended" call can't lock an
// address out for good. Cost: one DO request and about two row writes per new
// session.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"

const DAY_MS = 86_400_000
const LIVE_MS = 25 * 3_600_000
const HOUR_MS = 3_600_000

// Global caps, counted in one LimitsServer named GLOBAL_KEY (unset or 0 = off):
//   GLOBAL_SESSIONS_PER_MIN  new sessions on the whole relay in a minute: link sessions (worker.ts) and app
//                            sessions (app-session.ts, admitAppSession). Links with no app (worker.ts, newLink) have the
//                            same cap, counted on their own, so they never use up what apps may use
//   GLOBAL_CALLS_PER_MIN     agent requests on the whole relay in a minute: the link door's (relay-do.ts) and app
//                            mode's MCP requests (AppHost) and page requests (AppSession)
//   GLOBAL_DELIVERIES_PER_MIN  MCP Events webhook POSTs on the whole relay in a minute (their
//                            own count, so deliveries never use up what agents' calls may use)
// Half the number and the number send an alert (ALERT_WEBHOOK_URL, a Discord
// webhook); twice the number pauses: refused until the minute ends. Calls are
// counted in leases (callLease), so the global object sees one request per
// lease. A lease starts at 1 in each object and doubles with each refill in
// the same minute, so a fresh object (a made-up app host, a session nobody
// uses) takes only what it uses, and the count runs ahead by at most a lease
// per busy object.
export const GLOBAL_KEY = "global"

export interface GlobalLimits {
  sessionsPerMin: number
  callsPerMin: number
  deliveriesPerMin: number
}

export function globalLimits(env: Env): GlobalLimits | null {
  const num = (v: string | undefined) => Math.max(0, parseInt(v || "0", 10) || 0)
  const sessionsPerMin = num(env.GLOBAL_SESSIONS_PER_MIN), callsPerMin = num(env.GLOBAL_CALLS_PER_MIN), deliveriesPerMin = num(env.GLOBAL_DELIVERIES_PER_MIN)
  return sessionsPerMin || callsPerMin || deliveriesPerMin ? { sessionsPerMin, callsPerMin, deliveriesPerMin } : null
}

/** The most calls an object takes from the global count at a time: 20 at 3,000 a minute, 1 for small caps. */
export function callLease(callsPerMin: number): number {
  return Math.min(20, Math.max(1, Math.floor(callsPerMin / 150)))
}

export type GlobalKind = "sessions" | "links" | "calls" | "deliveries"

/**
 * One object's share of a relay-wide count, taken a lease at a time: agent requests (GLOBAL_CALLS_PER_MIN)
 * or Events webhook POSTs (GLOBAL_DELIVERIES_PER_MIN). A failing global object lets requests through.
 */
export class CallCounter {
  private left = 0
  // The lease grows with use: 1, 2, 4, … up to callLease(limit), and starts again at 1 each minute.
  private lease = { minute: -1, size: 0 }
  // One lease at a time per object: requests arriving together wait for it and share it.
  private fetching: Promise<boolean> | null = null

  constructor(private readonly env: Env, private readonly kind: "calls" | "deliveries" = "calls") {}

  async take(): Promise<boolean> {
    const g = globalLimits(this.env)
    const limit = this.kind === "calls" ? g?.callsPerMin : g?.deliveriesPerMin
    if (!limit) return true
    for (;;) {
      if (this.left > 0) { this.left--; return true }
      this.fetching ??= (async () => {
        const minute = Math.floor(Date.now() / 60_000)
        this.lease = this.lease.minute === minute ? { minute, size: Math.min(this.lease.size * 2, callLease(limit)) } : { minute, size: 1 }
        const lease = this.lease.size
        try {
          const ok = await this.env.LIMITS.get(this.env.LIMITS.idFromName(GLOBAL_KEY)).countGlobal(this.kind, lease, limit)
          if (ok) this.left += lease
          return ok
        } catch {
          this.left += lease
          return true
        } finally {
          this.fetching = null
        }
      })()
      if (!(await this.fetching)) return false
    }
  }
}

/** Seconds until the global count's minute ends: the Retry-After of a request it refused. */
export const busySeconds = () => 60 - new Date().getUTCSeconds()

/** Worker → session object only: the address key a new session counts against. */
export const LIMIT_KEY_HEADER = "x-as-limit-key"

export type OpenResult = { ok: true } | { ok: false; reason: string }

export interface SessionLimits {
  perDay: number
  live: number
}

/** The limits configured in `env`, or null when both are off. */
export function sessionLimits(env: Env): SessionLimits | null {
  const perDay = Math.max(0, parseInt(env.SESSIONS_PER_IP_DAY || "0", 10) || 0)
  const live = Math.max(0, parseInt(env.LIVE_SESSIONS_PER_IP || "0", 10) || 0)
  return perDay || live ? { perDay, live } : null
}

/**
 * The counting key for a client address: IPv4 as is, IPv6 by its /64 (one
 * customer usually gets a whole /64), an IPv4-mapped IPv6 address as its IPv4. Hashed, so session storage never holds
 * the address itself.
 */
export async function addressKey(ip: string): Promise<string> {
  let prefix = ip
  // An IPv6 address wrapping an IPv4 one (::ffff:1.2.3.4) counts as that IPv4;
  // by /64 every such address would share one key.
  const v4 = ip.match(/:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (v4) prefix = v4[1]!
  else if (ip.includes(":")) {
    const [head = "", tail] = ip.toLowerCase().split("::")
    const h = head ? head.split(":") : []
    const t = tail ? tail.split(":") : []
    const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
    prefix = groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64"
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`agent-socket-limits:${prefix}`))
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
}

export class LimitsServer extends DurableObject<Env> {
  private ready = false
  // The global object's current minute (memory only: an eviction mid-minute only lets a few more through).
  private window = { minute: 0, sessions: 0, links: 0, calls: 0, deliveries: 0 }
  private alerted = new Map<string, number>()

  /** The global object: counts `n` of `kind`; false while this minute is past twice `limit`. */
  async countGlobal(kind: GlobalKind, n: number, limit: number): Promise<boolean> {
    if (!(limit > 0)) return true
    const minute = Math.floor(Date.now() / 60_000)
    if (this.window.minute !== minute) this.window = { minute, sessions: 0, links: 0, calls: 0, deliveries: 0 }
    const before = this.window[kind]
    if (before >= 2 * limit) return false
    const after = before + n
    this.window[kind] = after
    for (const [level, at] of [["half", limit / 2], ["full", limit], ["paused", 2 * limit]] as const) {
      if (before < at && after >= at) await this.alert(kind, level, limit)
    }
    return true
  }

  // At most one alert per kind and level every 10 minutes.
  private async alert(kind: GlobalKind, level: "half" | "full" | "paused", limit: number): Promise<void> {
    const what = kind === "sessions" ? "new sessions" : kind === "links" ? "new links with no app" : kind === "calls" ? "agent requests" : "Events webhook deliveries"
    const content = level === "paused"
      ? `⛔ agent-socket relay: ${what} passed ${2 * limit} a minute (twice the cap of ${limit}); refusing more until the minute ends.`
      : `⚠️ agent-socket relay: ${what} reached ${level === "half" ? limit / 2 : limit} a minute (${level === "half" ? "half the" : "the"} cap of ${limit}; it pauses at ${2 * limit}).`
    await this.alertOnce(`${kind}:${level}`, content)
  }

  /** Logs `content` and posts it to ALERT_WEBHOOK_URL, at most once per `key` every 10 minutes. */
  async alertOnce(key: string, content: string): Promise<void> {
    const now = Date.now()
    if ((this.alerted.get(key) ?? 0) > now - 10 * 60_000) return
    this.alerted.set(key, now)
    console.warn(content)
    if (!this.env.ALERT_WEBHOOK_URL) return
    await fetch(this.env.ALERT_WEBHOOK_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ content }) }).catch(() => {})
  }

  /** The global object: relay-wide feedback in a rolling hour; a refusal alerts (once in 10 minutes). */
  async countFeedbackGlobal(cap: number): Promise<boolean> {
    if (this.countFeedback(cap)) return true
    await this.alertOnce("feedback:full", `⛔ agent-socket relay: feedback reached ${cap} in an hour (the relay-wide cap); refusing more until the hour's oldest age out.`)
    return false
  }

  private table(): SqlStorage {
    const sql = this.ctx.storage.sql
    if (!this.ready) {
      sql.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, opened INTEGER NOT NULL, live_until INTEGER NOT NULL)")
      sql.exec("CREATE TABLE IF NOT EXISTS app_starts (session TEXT PRIMARY KEY, at INTEGER NOT NULL)")
      sql.exec("CREATE TABLE IF NOT EXISTS feedback_at (at INTEGER NOT NULL)")
      sql.exec("CREATE TABLE IF NOT EXISTS links_at (at INTEGER NOT NULL)")
      sql.exec("CREATE TABLE IF NOT EXISTS files_at (at INTEGER NOT NULL, bytes INTEGER NOT NULL)")
      this.ready = true
    }
    return sql
  }

  /** Records a new session if the address is under both limits (0 = no limit). */
  openSession(sessionId: string, limits: SessionLimits): OpenResult {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM sessions WHERE opened < ? AND live_until < ?", now - DAY_MS, now)
    const day = sql.exec<{ n: number }>("SELECT count(*) AS n FROM sessions WHERE opened >= ?", now - DAY_MS).one().n
    const live = sql.exec<{ n: number }>("SELECT count(*) AS n FROM sessions WHERE live_until >= ?", now).one().n
    if (limits.perDay > 0 && day >= limits.perDay) {
      return { ok: false, reason: `too many sessions: ${limits.perDay} a day per address; try again later` }
    }
    if (limits.live > 0 && live >= limits.live) {
      return { ok: false, reason: `too many sessions: ${limits.live} open at once per address; end one first` }
    }
    sql.exec("INSERT OR REPLACE INTO sessions (id, opened, live_until) VALUES (?, ?, ?)", sessionId, now, now + LIVE_MS)
    // Clears the table once the address has been quiet for a day.
    void this.ctx.storage.setAlarm(now + LIVE_MS + 60_000)
    return { ok: true }
  }

  /** The session never started (the relay-wide cap refused it): it doesn't count at all. */
  forgetSession(sessionId: string): void {
    this.table().exec("DELETE FROM sessions WHERE id = ?", sessionId)
  }

  /** The session ended: it no longer counts as open (it still counts for the day). */
  closeSession(sessionId: string): void {
    this.table().exec("UPDATE sessions SET live_until = 0 WHERE id = ?", sessionId)
  }

  /**
   * App mode: counts a new app session. "new" when counted now, "known" when it already was (the page's first events
   * can arrive together), "full" when the address has had `cap` in the last hour.
   */
  startAppSession(cap: number, session: string): "new" | "known" | "full" {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM app_starts WHERE at <= ?", now - HOUR_MS)
    if (sql.exec("SELECT 1 FROM app_starts WHERE session = ?", session).toArray().length) return "known"
    if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM app_starts").one().n >= cap) return "full"
    sql.exec("INSERT INTO app_starts (session, at) VALUES (?, ?)", session, now)
    void this.ctx.storage.setAlarm(now + HOUR_MS + 60_000)
    return "new"
  }

  /** The app session never started (the relay-wide cap refused it): it doesn't count at all. */
  forgetAppSession(session: string): void {
    this.table().exec("DELETE FROM app_starts WHERE session = ?", session)
  }

  /** Counts one feedback if the address sent fewer than `cap` in the last hour. */
  countFeedback(cap: number): boolean {
    return this.countHour("feedback_at", cap)
  }

  /** Counts one new link with no app if the address made fewer than `cap` in the last hour. */
  countLink(cap: number): boolean {
    return this.countHour("links_at", cap)
  }

  /** Counts a file of `bytes` if the address's files of the last hour stay within `cap` bytes. */
  countFile(bytes: number, cap: number): boolean {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM files_at WHERE at <= ?", now - HOUR_MS)
    if (sql.exec<{ n: number }>("SELECT coalesce(sum(bytes), 0) AS n FROM files_at").one().n + bytes > cap) return false
    sql.exec("INSERT INTO files_at (at, bytes) VALUES (?, ?)", now, bytes)
    void this.ctx.storage.setAlarm(now + HOUR_MS + 60_000)
    return true
  }

  private countHour(table: "feedback_at" | "links_at", cap: number): boolean {
    const sql = this.table()
    const now = Date.now()
    sql.exec(`DELETE FROM ${table} WHERE at <= ?`, now - HOUR_MS)
    if (sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n >= cap) return false
    sql.exec(`INSERT INTO ${table} (at) VALUES (?)`, now)
    void this.ctx.storage.setAlarm(now + HOUR_MS + 60_000)
    return true
  }

  async alarm(): Promise<void> {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM sessions WHERE opened < ? AND live_until < ?", now - DAY_MS, now)
    sql.exec("DELETE FROM app_starts WHERE at <= ?", now - HOUR_MS)
    sql.exec("DELETE FROM feedback_at WHERE at <= ?", now - HOUR_MS)
    sql.exec("DELETE FROM links_at WHERE at <= ?", now - HOUR_MS)
    sql.exec("DELETE FROM files_at WHERE at <= ?", now - HOUR_MS)
    const left = sql.exec<{ n: number }>("SELECT (SELECT count(*) FROM sessions) + (SELECT count(*) FROM app_starts) + (SELECT count(*) FROM feedback_at) + (SELECT count(*) FROM links_at) + (SELECT count(*) FROM files_at) AS n").one().n
    if (left > 0) {
      await this.ctx.storage.setAlarm(now + HOUR_MS)
      return
    }
    await this.ctx.storage.deleteAll()
    this.ready = false
  }
}
