// AppAddress: one Durable Object per client address (idFromName(addressKey(ip))),
// SQLite-backed. App mode asks it before a page's first event starts a session's
// storage (apps.ts): at most APP_SESSIONS_PER_ADDRESS_HOUR (60) a rolling hour
// per address, 0 = no limit. Page events come from the person's browser, so an
// address limit means something there (the open and listen tools are called
// from the chat's servers, and store nothing or one row).
//
// The starts are kept in storage, not memory: an idle object is evicted within
// minutes, and a memory count would reset for anyone who pauses between
// bursts. An alarm clears the table once the address has been quiet for an
// hour. A stand-in for the hosted relay's per-address limits (LimitsServer,
// PR #4) until both are on master; then this counter can move there.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"

const HOUR_MS = 3_600_000

export class AppAddress extends DurableObject<Env> {
  private ready = false

  private table(): SqlStorage {
    const sql = this.ctx.storage.sql
    if (!this.ready) {
      sql.exec("CREATE TABLE IF NOT EXISTS starts (at INTEGER NOT NULL)")
      this.ready = true
    }
    return sql
  }

  /** Counts a new session for this address; false when it has had `cap` in the last hour. */
  allow(cap: number): boolean {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM starts WHERE at <= ?", now - HOUR_MS)
    if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM starts").one().n >= cap) return false
    sql.exec("INSERT INTO starts (at) VALUES (?)", now)
    void this.ctx.storage.setAlarm(now + HOUR_MS + 60_000)
    return true
  }

  async alarm(): Promise<void> {
    const sql = this.table()
    const now = Date.now()
    sql.exec("DELETE FROM starts WHERE at <= ?", now - HOUR_MS)
    const newest = sql.exec<{ at: number | null }>("SELECT max(at) AS at FROM starts").one().at
    if (newest) { await this.ctx.storage.setAlarm(newest + HOUR_MS + 60_000); return }
    // deleteAll() leaves the alarm in place before compatibility date 2026-02-24.
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    this.ready = false
  }
}

/**
 * The counting key for a client address: IPv4 as is, an IPv4-mapped IPv6
 * address as its IPv4, other IPv6 by its /64. Hashed, so no object is named by
 * an address. The same rule as PR #4's limits.ts.
 */
export async function addressKey(ip: string): Promise<string> {
  let prefix = ip
  const v4 = ip.match(/:(\d{1,3}(?:\.\d{1,3}){3})$/)
  if (v4) prefix = v4[1]!
  else if (ip.includes(":")) {
    const [head = "", tail] = ip.toLowerCase().split("::")
    const h = head ? head.split(":") : []
    const t = tail ? tail.split(":") : []
    const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t]
    prefix = groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, "")).join(":") + "::/64"
  }
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`agent-socket-app-address:${prefix}`))
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")
}
