// Per-address session limits: one LimitsServer per client address
// (idFromName(addressKey(ip))), SQLite-backed. The worker asks it before a new
// session's socket reaches its RelayServer (a resume isn't counted again); the
// RelayServer tells it when the session ends.
//
//   SESSIONS_PER_IP_DAY   new sessions per address in a rolling 24 h
//   LIVE_SESSIONS_PER_IP  sessions per address open at once (connected or held for resume)
//   APP_SESSIONS_PER_ADDRESS_HOUR  app mode: new app sessions per address in a rolling hour (apps.ts)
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

  private table(): SqlStorage {
    const sql = this.ctx.storage.sql
    if (!this.ready) {
      sql.exec("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, opened INTEGER NOT NULL, live_until INTEGER NOT NULL)")
      sql.exec("CREATE TABLE IF NOT EXISTS app_starts (session TEXT PRIMARY KEY, at INTEGER NOT NULL)")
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

  /** The session ended: it no longer counts as open (it still counts for the day). */
  closeSession(sessionId: string): void {
    this.table().exec("UPDATE sessions SET live_until = 0 WHERE id = ?", sessionId)
  }

  /** App mode: counts a new app session; false when the address has had `cap` in the last hour. */
  startAppSession(cap: number, session: string): boolean {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM app_starts WHERE at <= ?", now - HOUR_MS)
    // Counted once per session: the page's first events can arrive together.
    if (sql.exec("SELECT 1 FROM app_starts WHERE session = ?", session).toArray().length) return true
    if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM app_starts").one().n >= cap) return false
    sql.exec("INSERT INTO app_starts (session, at) VALUES (?, ?)", session, now)
    void this.ctx.storage.setAlarm(now + HOUR_MS + 60_000)
    return true
  }


  async alarm(): Promise<void> {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM sessions WHERE opened < ? AND live_until < ?", now - DAY_MS, now)
    sql.exec("DELETE FROM app_starts WHERE at <= ?", now - HOUR_MS)
    const left = sql.exec<{ n: number }>("SELECT (SELECT count(*) FROM sessions) + (SELECT count(*) FROM app_starts) AS n").one().n
    if (left > 0) {
      await this.ctx.storage.setAlarm(now + HOUR_MS)
      return
    }
    await this.ctx.storage.deleteAll()
    this.ready = false
  }
}
