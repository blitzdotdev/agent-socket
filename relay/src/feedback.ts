// Agent feedback: an agent tells the people who build an app, or Agent Socket,
// what went wrong, what was missing or confusing. Kept in a D1 database
// (binding FEEDBACK) for our analysis; a relay without the binding doesn't
// keep feedback and says so.
//
//   POST /v1/feedback                  about Agent Socket itself (no link)
//   POST /v1/t/<token>/_as_feedback    about the app behind a link (relay-do.ts):
//                                      its app id and the link's label are kept too
//   /mcp tool `feedback`               either of the two (mcp.ts); on a connector domain (connectors.ts),
//                                      about its apps, kept as "<hostname>: <app names>"
//
// The body is the feedback, as text (any content type), at most 1 MB (D1
// holds at most 2 MB a row). Per client address at most FEEDBACK_PER_ADDRESS_HOUR
// (100) in a rolling hour, counted in its LimitsServer, and relay-wide at most
// FEEDBACK_PER_HOUR (1,000), counted in the global one (a refusal alerts). Once
// the database is over FEEDBACK_MAX_DB_BYTES (2 GB; D1 reports its size after
// each write, so this costs no query) new feedback is refused (507) until old
// rows go. Rows are kept FEEDBACK_KEEP_DAYS (90); older ones are deleted with
// each new one. The client address is not stored.

import type { Env } from "./types"
import { GLOBAL_KEY, addressKey } from "./limits"
import { errorResponse } from "./errors"

export const FEEDBACK_MAX_BYTES = 1_000_000
const DAY_MS = 86_400_000
const USER_AGENT_MAX = 512

export interface FeedbackAbout {
  app?: string
  linkLabel?: string
}

let schemaReady: Promise<unknown> | null = null
// The database's size after this isolate's last write (D1's meta.size_after).
let dbBytes = 0

function schema(db: D1Database): Promise<unknown> {
  // Once per isolate; a failure is retried by the next request.
  schemaReady ??= db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, app TEXT, link_label TEXT, user_agent TEXT, content_type TEXT, text TEXT NOT NULL)"),
    db.prepare("CREATE INDEX IF NOT EXISTS feedback_at ON feedback (at)"),
  ]).catch((e) => {
    schemaReady = null
    throw e
  })
  return schemaReady
}

function envNum(v: string | undefined, dflt: number): number {
  const n = parseInt(v ?? "", 10)
  return Number.isFinite(n) && n >= 0 ? n : dflt
}

/** Stores one feedback; `about` names the app and link when it came through a link. */
export async function saveFeedback(req: Request, env: Env, body: string, about: FeedbackAbout): Promise<Response> {
  const db = env.FEEDBACK
  if (!db) return errorResponse("not_found", "this relay doesn't keep feedback", 404)
  if (req.method !== "POST") return errorResponse("protocol_error", "send feedback with POST, the feedback as the body", 405, { allow: "POST" })
  const sfs = req.headers.get("sec-fetch-site")
  if (sfs && sfs !== "none") return errorResponse("csrf_denied", "feedback can't be sent from a web page", 403)
  const text = body.trim()
  if (!text) return errorResponse("protocol_error", "the body is the feedback: it's empty", 400)
  if (new TextEncoder().encode(text).byteLength > FEEDBACK_MAX_BYTES) {
    return errorResponse("body_too_large", `feedback is at most ${FEEDBACK_MAX_BYTES} bytes`, 413)
  }
  const maxDb = envNum(env.FEEDBACK_MAX_DB_BYTES, 2_000_000_000)
  if (maxDb > 0 && dbBytes > maxDb) {
    await env.LIMITS.get(env.LIMITS.idFromName(GLOBAL_KEY)).alertOnce("feedback:db", `⛔ agent-socket relay: the feedback database is over ${maxDb} bytes; new feedback is refused until old rows go.`).catch(() => {})
    return errorResponse("storage_full", "the relay's feedback store is full: try again later", 507)
  }
  const cap = envNum(env.FEEDBACK_PER_ADDRESS_HOUR, 100)
  if (cap > 0) {
    const key = await addressKey(req.headers.get("cf-connecting-ip") ?? "")
    if (!(await env.LIMITS.get(env.LIMITS.idFromName(key)).countFeedback(cap))) {
      return errorResponse("rate_limited", `too much feedback from this address: at most ${cap} an hour`, 429)
    }
  }
  // Relay-wide, after the address's own cap, so an address it refuses doesn't use up the relay's hour.
  const all = envNum(env.FEEDBACK_PER_HOUR, 1000)
  if (all > 0 && !(await env.LIMITS.get(env.LIMITS.idFromName(GLOBAL_KEY)).countFeedbackGlobal(all))) {
    return errorResponse("rate_limited", "the relay has had too much feedback this hour: try again later", 429)
  }
  const now = Date.now()
  await schema(db)
  const done = await db.batch([
    db.prepare("DELETE FROM feedback WHERE at < ?").bind(now - envNum(env.FEEDBACK_KEEP_DAYS, 90) * DAY_MS),
    db.prepare("INSERT INTO feedback (at, app, link_label, user_agent, content_type, text) VALUES (?, ?, ?, ?, ?, ?)").bind(
      now,
      about.app ?? null,
      about.linkLabel ?? null,
      (req.headers.get("user-agent") ?? "").slice(0, USER_AGENT_MAX) || null,
      (req.headers.get("content-type") ?? "").slice(0, 200) || null,
      text,
    ),
  ])
  dbBytes = done[1]?.meta.size_after ?? dbBytes
  return Response.json({ ok: true, message: "Thanks: your feedback is kept for the people who build this." }, { status: 201 })
}
