// AppAddress: one Durable Object per client address (idFromName(addressKey(ip))),
// memory only. App mode asks it before a page's first event starts a session's
// storage (apps.ts): at most APP_SESSIONS_PER_ADDRESS_HOUR (60) a rolling hour
// per address, 0 = no limit. Page events come from the person's browser, so an
// address limit means something there (the open and listen tools are called
// from the chat's servers, and store nothing or one row).
//
// Memory only: an evicted object forgets its count, which only lets a few more
// through. A stand-in for the hosted relay's per-address limits (LimitsServer,
// PR #4) until both are on master; then this counter can move there.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"

const HOUR_MS = 3_600_000

export class AppAddress extends DurableObject<Env> {
  private starts: number[] = []

  /** Counts a new session for this address; false when it has had `cap` this hour. */
  allow(cap: number): boolean {
    const now = Date.now()
    this.starts = this.starts.filter((t) => t > now - HOUR_MS)
    if (this.starts.length >= cap) return false
    this.starts.push(now)
    return true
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
