// SessionServer — one Durable Object instance per session (SQLite-backed). It
// was RelayServer; production's RelayServer was key-value-backed, so its
// sessions moved to this class (v4) and the old class was deleted (v6).
//
// Holds:
//   - the app's WebSocket connection
//   - the registered app-id (a label), agentsMd, tools list
//   - the session's agent-tokens (as verifier hashes + sealed tokens)
//   - the pending-request correlation map for in-flight tool calls
//   - async tasks
//
// Lifecycle: a fresh `register` starts the session and returns a resume
// secret. When the app socket drops (anything but a clean 1000 close) the
// session is held until `heldUntil` (RESUME_GRACE_MS, 24 h by default) so the
// app can reattach with `/v1/_ws?session=<id>` + a `resume` frame carrying the
// secret. In-flight tool calls still fail at the drop. A clean close, a
// protocol violation, an `end` frame, or the hold running out ends the session
// and wipes memory and storage.
//
// Durable: everything but in-flight calls is written to ctx.storage (the KV
// API, which both storage backends support) and reloaded in onStart, so a
// session survives hibernation, eviction and relay restarts. One alarm drives both deadlines:
// the hold's expiry while the app is away, and the liveness check while it is
// connected. Hibernation: the SDK's heartbeat ping is answered by the runtime
// (setWebSocketAutoResponse) without waking the object, and liveness counts
// those auto-responses (getWebSocketAutoResponseTimestamp).
//
// Storage layout (no "m" ⇒ no session ⇒ storage is empty):
//   "m"            SessionMeta: resume-secret check value, hold deadline, chunk count
//   "r:<i>"        the registration as JSON ({appId, appDescription, agentsMd,
//                  tools}), split into REG_CHUNK_CHARS-char chunks (a KV-backed
//                  value is capped at 128 KiB)
//   "t:<id>"       StoredToken; id = base64url SHA-256 of the verifier, so a
//                  request is checked by hashing its verifier. The token itself
//                  is kept only sealed (AES-256-GCM) under a key derived from the
//                  resume secret, which the relay holds only while the app's
//                  socket is open (in its attachment, not in storage).
//   "k:<taskId>"   StoredTask; body as UTF-8 JSON bytes (key-value-backed
//                  objects only: a SQLite-backed one keeps tasks and other
//                  stored results in its `results` table, see results())
// plus partyserver's own "__ps_name" record, which a wipe removes too.
//
// SQLite-backed objects also keep the Events extension's task.completed
// (events.ts): `task_done`, a log of finished tasks by the link that started
// them (a cursor is its seq), and the link's webhook subscriptions and stream
// markers (event-hooks.ts), served to /mcp under /v1/t/<token>/_as_events/;
// and what the agents say to each other (messages.ts: /say and /read, which
// the relay answers itself).

import { AI_PATH, ANSWER_PATH, NEXT_PATH, PROVIDER_APP, PROVIDER_TOOLS, Provider, providerAgentsMd } from "./provider"
import { APP_READER, END_PATH, FILES_PATH, INVITE_PATH, LINK_APP, MAX_QUESTIONS, MESSAGES_NOTE, MESSAGE_TOOLS, Messages, PERSON_MESSAGES_NOTE, PERSON_MESSAGE_TOOLS, READ_PATH, SAY_PATH, type Said, replyTo, cleanName, linkAgentsMd, linkTools, messageSettings, parseSaid, pasteText } from "./messages"
import { Server, type Connection } from "partyserver"
import type {
  Env,
  EndFrame,
  Frame,
  RegisterFrame,
  ResumeFrame,
  SayFrame,
  ToolDef,
  ToolReplyFrame,
  MintAgentTokenReplyFrame,
  RevokeAgentTokenReplyFrame,
  ListAgentTokensReplyFrame,
  UpdateToolsFrame,
  UpdateToolsReplyFrame,
} from "./types"
import {
  deriveResumeKeys,
  generateResumeSecret,
  generateVerifier,
  makeAgentToken,
  matchResumeSecret,
  generateMessageKey,
  messageWrapKey,
  openBytes,
  openToken,
  parseAgentToken,
  sealBytes,
  sealToken,
  verifierId,
} from "./tokens"
import { envNum, resultReadKeepMs } from "./app-manifest"
import { saveFeedback } from "./feedback"
import { errorResponse, type ErrorCode } from "./errors"
import { CallCounter, LIMIT_KEY_HEADER, busySeconds } from "./limits"
import { EventSubs, webhookRequest, webhookUrl } from "./event-hooks"
import { type Json, mapImages } from "./mcp-core"
import { type EventLog, type EventsFailure, type LoggedEvent, TASK_EVENT, eventParams, failure, isFailure, pollLog, replayLog } from "./events"
// Source of truth for the framework's "how to call tools" reference card
// lives in the SDK so the constant doesn't drift between served bytes and
// the doc the SDK template emits.
import { FRAMEWORK_PREAMBLE, hasFrameworkContract } from "../../sdk/src/preamble"
import { HEARTBEAT_PING, HEARTBEAT_PONG } from "../../sdk/src/heartbeat"

const RESERVED_PATHS = new Set(["/agents.md", "/tools.json"])
const RESERVED_PREFIX = "_as_"
// Sealed secrets: the app's public key, answered by the app's SDK (sdk/src/seal.ts), never stored here.
const SEAL_KEY_PATH = "/_as_seal_key"
const MAX_INFLIGHT = 100
const MAX_TOKENS_PER_SESSION = 50
const MAX_AGENTS_MD_BYTES = 64 * 1024
// Async-task caps. Without these a misbehaving (or hostile) app can flood
// `task_complete` frames with arbitrary IDs and bodies and grow the session's
// memory and storage without bound.
const MAX_TASKS_PER_SESSION = 100
// A finished task result stays readable this long after its first read, so a
// client that repeats a poll (a lost reply, an MCP tasks/get) still gets it.
// Read results don't count toward MAX_TASKS_PER_SESSION (on a SQLite-backed
// object, no finished one does); at most that many are kept, oldest read first out.
// Prefer: images=link: images linked per result at most; later ones stay inline.
const MAX_LINKED_IMAGES = 50
// UTF-8 bytes of the result body as JSON; also keeps a stored task under the
// 128 KiB value cap of a key-value-backed Durable Object.
const MAX_TASK_BODY_BYTES = 64 * 1024
// A task's content-type is stored with it; bounded like a token label.
const MAX_TASK_CONTENT_TYPE_CHARS = 256
const REGISTER_TIMEOUT_MS = 10_000
const MAX_FRAME_BYTES = 4 * 1024 * 1024
// Key-value-backed objects only (a relay self-hosted before 2026-10-05): how
// long a tool call waits for the app before 504 tool_timeout (MAX_SYNC_TOOL_MS).
const DEFAULT_SYNC_TOOL_MS = 30_000
// Stored results, on SQLite-backed objects. A call the app hasn't answered
// within ASYNC_AFTER_MS becomes a task the relay makes; its reply, whenever it
// comes, is the task's result.
const ASYNC_AFTER_MS = 5_000
// task.completed (Events): finished tasks kept in the log at most, and as long as a stored result.
const MAX_TASK_EVENTS = 1000
// results.via of a question an agent asked the person with /say. No task id an app gives can be this (TASK_ID_RE).
const ASK_VIA = "/say"
// … and of a file an agent sent the others (not a task).
const FILE_VIA = FILES_PATH
// Files a session holds at once (FILE_BYTES_HELD), within the stored results' own limits.
const DEFAULT_FILE_BYTES_HELD = 100 * 1024 * 1024
const QUESTION_LOST_MESSAGE = "The app restarted and no longer shows this question, so nobody will answer it. Ask again if you still need the answer."
// One stored result (a task's, or one answered as a link): the frame cap.
const MAX_RESULT_BYTES = MAX_FRAME_BYTES
// Kept in parts of this size: Cloudflare allows 8 MB per row, but workerd
// builds still in use (local dev) refuse a value over about 2 MB.
const PART_BYTES = 1024 * 1024
// A bigger result is answered as a link, so it never fills the agent's context.
const LINK_OVER_BYTES = 256 * 1024
// Per session in the last hour (RESULTS_PER_HOUR, RESULT_BYTES_PER_HOUR).
const DEFAULT_RESULTS_PER_HOUR = 1000
const DEFAULT_RESULT_BYTES_PER_HOUR = 1024 * 1024 * 1024
// All stored results a session holds at once (RESULT_BYTES_HELD): Cloudflare
// stops every write on an object past 10 GB, which would break the session.
const DEFAULT_RESULT_BYTES_HELD = 4 * 1024 * 1024 * 1024
// A stored result is deleted this long after it was stored at most
// (RESULT_KEEP_MS), or RESULT_READ_KEEP_MS after its first read if that's sooner. A
// task still waiting for its app this long ends with 504 (a hung call, or an
// approval nobody gave), so it doesn't hold a place in the cap for good.
const DEFAULT_RESULT_KEEP_MS = 24 * 3_600_000
const HOUR_MS = 3_600_000
const READ_WAIT_TAG = "read-wait"
// … and that wait for an app's AI request (provider.ts).
const NEXT_WAIT_TAG = "next-wait"
const DEFAULT_RESUME_GRACE_MS = 24 * 60 * 60 * 1000
// The hold of a session registered with `keep`: until the app ends it. An alarm needs a date, so 100 years.
const KEEP_MS = 36_500 * DEFAULT_RESUME_GRACE_MS
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 50_000
// Registration chunk size in UTF-16 code units: at most 64 KiB serialized,
// well under the 128 KiB value cap.
const REG_CHUNK_CHARS = 32 * 1024
// put()/delete() take at most 128 keys per call.
const STORAGE_BATCH = 128
// Sockets that arrived on /v1/_ws?session= and haven't presented the secret yet.
const MAX_RESUME_CANDIDATES = 4
// Retry-After (seconds) on a tool call that lands while the app is reconnecting.
const RECONNECTING_RETRY_AFTER_S = "2"
// Every request on a session with no app gets this, whether or not the session
// ever existed, so it tells the agent what to do without revealing which.
const APP_OFFLINE_MESSAGE =
  "Nothing is connected to this link. If it was for talking to another agent, that conversation has ended. If it was to a tab or an app and this keeps happening, the link is probably stale: ask the user to reconnect the app (in the Agent Socket extension: open it and copy the current link) and share the new link."
// A task that can never finish gets 410 task_lost as its result: unlike
// 503 app_offline, it tells the agent that polling again won't help.
// The app resumed without it (it restarted, so whatever ran the task is gone):
const TASK_LOST_MESSAGE = "The app restarted and no longer has this task, so it will never finish. Check whether it already took effect (it may have changed something), then call the tool again if needed."
// The app's socket dropped while the relay waited for the call's reply, and
// the app reconnected without the call (or without saying which it has):
const CALL_LOST_MESSAGE = "The app's connection dropped while this call was running, and the app came back without it, so its result won't come. Check whether it already took effect (it may have changed something), then call the tool again if needed."
// A resume's `tasks` and `calls`: the relay holds at most this many of either.
const MAX_REPORTED = 100
/** Session object → worker: this object holds no session (worker.ts strips it, so every such answer is the same). */
export const NO_SESSION_HEADER = "x-as-no-session"

const TOOL_PATH_RE = /^\/[a-zA-Z0-9_\-/.]+$/
const APP_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/
// Task IDs are app-supplied strings used as Map/storage keys and echoed in
// HTTP responses. Bound the shape so an app can't store control chars,
// oversized keys, or non-strings.
const TASK_ID_RE = /^[A-Za-z0-9_-]{1,64}$/

// FRAMEWORK_PREAMBLE + hasFrameworkContract are imported from sdk/src/preamble.

interface PendingRequest {
  /** An error the relay answers, or the app's reply. */
  resolve: (r: Response | StoredResult) => void
  timer: ReturnType<typeof setTimeout>
  /** The link the call came through (its id): a task it becomes is that link's. */
  linkId: string
}

/** A result as the relay serves it: the app's reply after toolResult(), or an error. */
interface StoredResult {
  status: number
  contentType: string
  body: ArrayBuffer
}

/** A row of the `results` table (see results()). */
type ResultRow = {
  task: number
  via: string | null
  status: number | null
  content_type: string | null
  bytes: number | null
  link: number
  at: number | null
  read_at: number | null
  expires: number | null
  sealed: number | null
}

interface Registration {
  appId: string
  appDescription: string
  agentsMd: string
  tools: ToolDef[]
  /** The app shows the session's messages to a person (messages.ts). */
  messages?: true
}

interface RegistrationError {
  code: string
  message?: string
  closeCode: number
  closeReason: string
}

interface PendingTask {
  status: number
  body: unknown
  completed: boolean
  /** Handler-supplied content-type for non-JSON responses (HTML, text, etc.). */
  contentType?: string
  /** When the finished result was first read; it stays readable for RESULT_READ_KEEP_MS after. */
  readAt?: number
}

interface SessionMeta {
  v: 1
  /** deriveResumeKeys(secret).check; the secret itself is never stored. */
  check: string
  /** Number of "r:<i>" registration chunks. */
  regChunks: number
  /** While the app is away: when the session ends. null while it is connected. */
  heldUntil: number | null
  /** When the app's socket went away (for the agent's "offline for" message). */
  detachedAt: number | null
  /** The app asked to be held until it ends the session (an always-on shell). */
  keep?: true
  /** The address key this session counts against (limits.ts), told to the limits object when it ends. */
  limitKey?: string
  /** The session's message key (messages.ts), wrapped under the app's token key. */
  messageKey?: string
  /** A link with no app (messages.ts): nothing ever attaches; heldUntil is when it ends. used: someone said something. */
  link?: { used: boolean; /** Made by POST /v1/provider: AI requests (provider.ts), not messages. */ provider?: true }
}

interface StoredToken {
  label: string
  mintedAt: number
  /** sealToken(token, tokenKey) */
  sealed: string
  /** The session's message key, wrapped under a key from this link's verifier. */
  messageKey?: string
  /** The name this link's agent gave last with a message, sealed with the message key. */
  by?: string
  /** Agents with different names have spoken on it, so it was given to several (messages.ts). */
  shared?: true
  /** A link with no app: its creator's own. */
  creator?: true
}

interface StoredTask {
  status: number
  completed: boolean
  contentType?: string
  body?: Uint8Array
  readAt?: number
}

// Per-socket state, kept by the runtime with the socket (survives
// hibernation, gone when the socket closes; never in storage).
interface SocketState {
  /** "app": the session's app socket (registered or about to register).
   *  "candidate": on /v1/_ws?session=, hasn't proven the secret yet. */
  role: "app" | "candidate"
  since: number
  /** Last frame from this socket (heartbeat auto-responses are tracked by the runtime). */
  seenAt?: number
  /** The session's token-sealing key, once registered or resumed. */
  key?: string
  /** The app asked for the session's messages (messages_read, send): live ones go to it from then on, not before, so
   *  none overtakes what came while it was away. */
  hears?: boolean
  /** Before register: the address key from the worker (limits.ts). */
  limitKey?: string
}

function stateOf(c: Connection): SocketState | null {
  try { return (c.state as SocketState | null) ?? null } catch { return null }
}

/** Worker → session object: a socket that hears when another link than `link` said something after `after` (readWait). */
export const READ_WAIT_PATH = "/_as_read_wait"
/** Worker → an empty session object: start a session with no app; answers {link, invite} as tokens, 409 if it isn't empty.
 *  With ?provider: one for AI requests (provider.ts); answers {link}. */
export const NEW_LINK_PATH = "/_as_new_link"
/** Session object → worker, never to the agent: it wants to wait and nothing came yet; the query for the wait's socket. */
export const READ_WAIT_HEADER = "x-as-read-wait"
/** Worker → session object: the read again, once its wait is over. Taken off a client's own request. */
export const READ_AGAIN_HEADER = "x-as-read-again"

export class SessionServer extends Server<Env> {
  static options = { hibernate: true }

  // ── Session state: mirrored in storage, reloaded by onStart ─────────
  /** null ⇔ no session. */
  meta: SessionMeta | null = null
  reg: Registration | null = null
  // Map "<METHOD> <path>" → ToolDef for fast routing
  toolByRoute: Map<string, ToolDef> = new Map()
  // verifierId(verifier) → token
  tokens: Map<string, StoredToken> = new Map()
  // For async / task polling
  tasks: Map<string, PendingTask> = new Map()
  // The registration JSON in storage, so an unchanged one isn't rewritten.
  regJson = ""

  // ── Memory only ─────────────────────────────────────────────────────
  // The app's socket; found again by its SocketState role after a wake.
  appWs: Connection | null = null
  pending: Map<string, PendingRequest> = new Map()
  // Register/resume deadlines by connection id. Cleared as soon as the socket
  // registers or resumes: a pending timer keeps the object from hibernating.
  deadlines: Map<string, ReturnType<typeof setTimeout>> = new Map()
  // LINK_CALLS_PER_SEC token buckets by verifierId. Lost when the object is
  // reset, which only ever lets a few more calls through.
  linkBuckets: Map<string, { tokens: number; at: number }> = new Map()
  // This object's share of the relay-wide count (GLOBAL_CALLS_PER_MIN).
  readonly calls: CallCounter
  // Null on a key-value-backed object (none in our configs since migration v6
  // deleted production's old class; kept for one set up that way), which keeps the path from before stored results: MAX_SYNC_TOOL_MS
  // and 504, task results in key-value storage up to 64 KiB, no links.
  readonly db: SqlStorage | null
  // The results table exists (results()); false again once storage is wiped.
  resultsReady = false
  // Events webhooks and stream markers (SQLite-backed objects only). One principal per link: its id.
  readonly subs: EventSubs | null
  // What the agents say to each other (SQLite-backed objects only).
  readonly messages: Messages | null
  // Apps' AI requests waiting for the agent (a link made by POST /v1/provider).
  readonly provider: Provider

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    let db: SqlStorage | null = null
    try {
      // Reading the size throws on a key-value-backed object, and writes nothing.
      void ctx.storage.sql.databaseSize
      db = ctx.storage.sql
    } catch {}
    this.db = db
    this.calls = new CallCounter(env)
    this.messages = db ? new Messages(db, env, (n) => {
      if (!this.appWs || !stateOf(this.appWs)?.hears) return false
      this.send({ type: "heard", n })
      return true
    }) : null
    this.provider = new Provider(env, () => ctx.getWebSockets(NEXT_WAIT_TAG).length > 0, () => this.wakeAll(NEXT_WAIT_TAG))
    this.subs = db ? new EventSubs({
      sql: db, env, ctx, deliveries: new CallCounter(env, "deliveries"), name: TASK_EVENT,
      log: (link, task) => this.taskLog(link, task),
      streamKey: (link) => `link:${this.sessionId}:${link}`,
      arm: () => this.rearm(),
    }) : null
    // The runtime answers the SDK's heartbeat itself, even while hibernated.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(HEARTBEAT_PING, HEARTBEAT_PONG))
  }

  // The worker routes with idFromName(sessionId), so the DO's name is the session-id.
  private get sessionId(): string {
    return this.name
  }

  private get debug(): boolean {
    return this.env.DEBUG === "1"
  }

  // ── Load (every cold start: first request, wake from hibernation, alarm) ──

  private loaded: Promise<void> | null = null

  // partyserver calls this before the first event; fetch() below may get there first.
  onStart(): Promise<void> {
    return this.loaded ??= this.load()
  }

  private async load(): Promise<void> {
    const all = await this.ctx.storage.list()
    const meta = all.get("m") as SessionMeta | undefined
    if (!meta) {
      // No session. Drop anything else (partyserver's name record, the rest
      // of an interrupted wipe) so an idle object holds no storage at all.
      if (all.size) await this.wipeStorage()
      return
    }
    let regJson = ""
    for (let i = 0; i < meta.regChunks; i++) regJson += (all.get(`r:${i}`) as string | undefined) ?? ""
    let reg: Registration
    try {
      reg = JSON.parse(regJson) as Registration
    } catch {
      console.error(`[DO] unreadable registration; ending session ${this.sessionId}`)
      await this.wipeStorage()
      return
    }
    this.meta = meta
    this.reg = reg
    this.regJson = regJson
    this.indexTools()
    for (const [k, v] of all) {
      if (k.startsWith("t:")) {
        this.tokens.set(k.slice(2), v as StoredToken)
      } else if (k.startsWith("k:")) {
        const t = v as StoredTask
        const body = t.body ? JSON.parse(new TextDecoder().decode(t.body)) : undefined
        this.tasks.set(k.slice(2), { status: t.status, completed: t.completed, body, contentType: t.contentType, ...(t.readAt ? { readAt: t.readAt } : {}) })
      }
    }
    // An app socket survives hibernation; a restart or eviction drops it.
    for (const c of this.getConnections()) {
      if (stateOf(c)?.role === "app") { this.appWs = c; break }
    }
    const now = Date.now()
    if (this.appWs) {
      if (meta.heldUntil !== null) this.markAttached(now)
    } else if (meta.heldUntil === null) {
      // The object lost its memory while the app was connected and the socket
      // went with it: start the hold now.
      this.detachApp()
    } else if (meta.heldUntil <= now) {
      this.endSession()
    }
    if (this.debug) console.log(`[DO] loaded sessionId=${this.sessionId} app=${this.appWs ? "attached" : "away"} tokens=${this.tokens.size} tasks=${this.tasks.size} heldUntil=${this.meta?.heldUntil ?? "-"}`)
  }

  // ── WS lifecycle ──────────────────────────────────────────────────

  // An upgrade this session will refuse gets a plain socket closed at once,
  // before partyserver accepts it as a hibernatable one: workerd completes the
  // server-side close of a hibernatable socket that never delivered a message
  // only when the object next goes idle (~10 s), so the client would sit in
  // CLOSING that long. onConnect re-checks for upgrades racing each other.
  //
  // An agent request to an object without a session is answered here too:
  // partyserver's setup stores the object's name, and this way such a request
  // (a stale link)
  // writes nothing.
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
      await this.onStart()
      if (url.pathname === READ_WAIT_PATH) return this.readWait(url)
      const refusal = this.upgradeRefusal(url)
      if (refusal) {
        const { 0: client, 1: server } = new WebSocketPair()
        server.accept()
        server.close(refusal.code, refusal.reason)
        return new Response(null, { status: 101, webSocket: client })
      }
    } else if (url.pathname.startsWith("/v1/t/") && !(await this.hasSession())) {
      return errorResponse("app_offline", APP_OFFLINE_MESSAGE, 503, { [NO_SESSION_HEADER]: "1" })
    }
    return super.fetch(request)
  }

  /** Reads one key, without loading the object. */
  async hasSession(): Promise<boolean> {
    return (await this.ctx.storage.get("m")) !== undefined
  }

  private upgradeRefusal(url: URL, self?: Connection): { code: number; reason: string } | null {
    // The worker only forwards upgrades from /v1/_ws; re-check so no other
    // route can ever attach a socket as the app.
    if (url.pathname !== "/v1/_ws") return { code: 4400, reason: "websocket only on /v1/_ws" }
    if (url.searchParams.has("session")) {
      let waiting = 0
      for (const o of this.getConnections()) if (o.id !== self?.id && stateOf(o)?.role === "candidate") waiting++
      return waiting >= MAX_RESUME_CANDIDATES ? { code: 4409, reason: "too many resume attempts" } : null
    }
    // A plain upgrade may only start a session on an empty DO: not while an
    // app is attached, nor while a dropped one's session is held.
    if (this.appWs || this.meta) return { code: 4409, reason: "already connected" }
    return null
  }

  onConnect(c: Connection, ctx: { request: Request }): void {
    const url = new URL(ctx.request.url)
    const refusal = this.upgradeRefusal(url, c)
    if (refusal) {
      rejectSocket(c, refusal.code, refusal.reason)
      return
    }
    // /v1/_ws?session=<id> is a resume (or end) attempt. The socket gets no
    // access until its first frame proves the secret, so it can't disturb the
    // live app.
    if (url.searchParams.has("session")) {
      c.setState({ role: "candidate", since: Date.now() } satisfies SocketState)
      this.setDeadline(c, () => {
        if (stateOf(c)?.role === "candidate") {
          try { c.close(4408, "resume timeout") } catch {}
        }
      })
      return
    }
    const limitKey = ctx.request.headers.get(LIMIT_KEY_HEADER) ?? undefined
    c.setState({ role: "app", since: Date.now(), limitKey } satisfies SocketState)
    this.appWs = c
    // Don't let a socket that never registers pin this DO.
    this.setDeadline(c, () => {
      if (this.appWs?.id === c.id && this.meta === null) this.endSession(4408, "register timeout")
    })
    if (this.debug) console.log(`[DO] WS connected sessionId=${this.sessionId}, awaiting register`)
  }

  // ── Messages (messages.ts) ────────────────────────────────────────

  // Whether the relay answers /say and /read here: an app with either tool of its own keeps both (the extension
  // before it showed the session's messages).
  private hasMessages(): boolean {
    return !!this.messages && !this.meta?.link?.provider && !!(this.reg?.messages || !this.reg?.tools.some((t) => t.path === SAY_PATH || t.path === READ_PATH))
  }

  // The message key, for the app: while its socket is open.
  private appMessageKey(): string | null {
    const key = this.tokenKey()
    return key && this.meta?.messageKey ? openToken(this.meta.messageKey, messageWrapKey(key)) : null
  }

  // …and for an agent: with its link's verifier. Null: a link older than the key, until the app attaches again.
  private linkMessageKey(link: StoredToken, verifier: string): string | null {
    return link.messageKey ? openToken(link.messageKey, messageWrapKey(verifier)) : null
  }

  // Whose messages are the link's own: its, or nobody's when several agents share it.
  private ownOf(link: string): string | null { return this.tokens.get(link)?.shared ? null : link }
  // The links a message from `sender` is for.
  private readersOf(sender: string): string[] {
    const own = this.ownOf(sender)
    return [...this.tokens.keys()].filter((id) => id !== own)
  }

  // The name to show with what is said on a link: the one given with it, which the link keeps, or else its last one. A
  // second name means that a second agent has the link.
  private nameOn(linkId: string, given: string | null, key: string): string | null {
    const link = this.tokens.get(linkId)!
    const known = link.by ? openToken(link.by, key) : null
    if (given === null || given === known) return known
    const stored: StoredToken = { ...link, by: sealToken(given, key), ...(known === null ? {} : { shared: true }) }
    this.tokens.set(linkId, stored)
    this.write(this.ctx.storage.put(`t:${linkId}`, stored))
    return given
  }

  // Sends the app what it hasn't confirmed yet (messages_read). It may get one twice; `n` tells.
  private sendMessages(): void {
    if (!this.reg?.messages) return
    const key = this.appMessageKey()
    if (key) for (const { row, said } of this.messages!.unreadBy(APP_READER, key)) this.sendMessage(row.n, said, row.at)
  }

  private sendMessage(n: number, said: Said, at: number): void {
    this.send({ type: "message", n, by: said.by, text: said.text, at: new Date(at).toISOString(), ...(said.ask ? { ask: said.ask } : {}), ...(said.reply_to ? { reply_to: said.reply_to } : {}) })
  }

  // The person using the app, or the app itself, says something to every agent; or (`call`) the app passes on what the
  // agent whose call it is handling says, to the others.
  private handleAppSay(msg: SayFrame): void {
    if (typeof msg.id !== "string") return
    const refuse = (code: string, message: string) => { this.send({ type: "say_reply", id: msg.id, ok: false, error: { code, message } }) }
    const key = this.reg?.messages ? this.appMessageKey() : null
    if (!key) return refuse("protocol_error", "register with messages: true to say something")
    if (typeof msg.text !== "string" || !msg.text.trim()) return refuse("protocol_error", "text is required")
    if (utf8(msg.text).byteLength > messageSettings(this.env).maxBytes) return refuse("body_too_large", "the message is too long")
    // Sent again, as the reply got lost: said once.
    const once = typeof msg.once === "string" && msg.once.length <= 64 ? msg.once : null
    const before = once && this.messages!.sentAs(once)
    if (before) {
      this.send({ type: "say_reply", id: msg.id, ok: true, n: before })
      return
    }
    const said: Said = { text: msg.text, by: cleanName(msg.by) }
    if (msg.reply_to !== undefined) {
      const r = replyTo(msg.reply_to)
      if (r === undefined) return refuse("protocol_error", "reply_to is the number of the message this one answers")
      said.reply_to = r
    }
    let sender = APP_READER
    if (msg.call === undefined) said.from = msg.from === "person" ? "person" : "app"
    else {
      const link = typeof msg.call === "string" ? this.linkOfCall(msg.call) : undefined
      if (link === undefined || !this.tokens.has(link)) return refuse("protocol_error", "call must be a tool call this app hasn't answered yet")
      sender = link
      said.by = this.nameOn(link, said.by, key)
    }
    const r = this.messages!.say(said, sender, this.readersOf(sender), key)
    if ("code" in r) return refuse(r.code, r.message)
    if (once) this.messages!.noteSent(once, r.n)
    this.rearm()
    this.wakeReaders(this.ownOf(sender))
    this.send({ type: "say_reply", id: msg.id, ok: true, n: r.n })
  }

  // What an agent hasn't read yet rides on the reply to its call, when that is a JSON object: person_says, agents_say.
  // The app's own text stays as it is; the fields go in before its last brace.
  private async withMessages(res: Response, verifier: string, linkId: string): Promise<Response> {
    const link = this.tokens.get(linkId)
    // Only the app's replies carry the sandbox header (resultResponse): the relay's own refusals don't.
    if (!link?.messageKey || !res.headers.has("content-security-policy") || !isJsonType(res.headers.get("content-type") ?? "") || res.headers.has("x-as-result") || res.headers.get("x-as-task-state") === "pending" || res.headers.has("x-as-task")) return res
    if (!this.messages!.unread(linkId) && !this.messages!.rides(linkId)) return res
    const text = await res.text()
    const rest = { status: res.status, headers: res.headers }
    let body: unknown
    try { body = JSON.parse(text) } catch {}
    const key = openToken(link.messageKey, messageWrapKey(verifier))
    if (!key || !body || typeof body !== "object" || Array.isArray(body) || typeof (body as { sealed?: unknown }).sealed === "string") return new Response(text, rest)
    const riding = this.messages!.ride(linkId, key)
    this.rearm()
    const person = riding.filter((m) => m.from === "person").map((m) => ({ n: m.n, text: m.text, at: m.at, ...(m.reply_to ? { reply_to: m.reply_to } : {}) }))
    const others = riding.filter((m) => m.from !== "person").map((m) => ({ n: m.n, by: m.by, ...(m.your_link ? { your_link: true } : {}), text: m.text, at: m.at, ...(m.reply_to ? { reply_to: m.reply_to } : {}) }))
    const left = this.messages!.unread(linkId)
    const added = JSON.stringify({ ...(person.length ? { person_says: person } : {}), ...(others.length ? { agents_say: others } : {}), ...(left ? { unread_messages: left } : {}) }).slice(1, -1)
    if (!added) return new Response(text, rest)
    const end = text.lastIndexOf("}")
    return new Response(`${text.slice(0, end)}${Object.keys(body).length ? "," : ""}${added}${text.slice(end)}`, rest)
  }

  // The message key, made when the app attaches and wrapped for it and for every link (a link made before this
  // relay had messages gets its copy here; only then can the relay see the links again, with the app's key).
  private ensureMessageKey(tokenKey: string): void {
    if (!this.messages || this.meta!.messageKey) return
    const key = generateMessageKey()
    this.meta = { ...this.meta!, messageKey: sealToken(key, messageWrapKey(tokenKey)) }
    for (const [id, t] of this.tokens) {
      const parsed = parseAgentToken(openToken(t.sealed, tokenKey) ?? "")
      if (!parsed) continue
      const stored = { ...t, messageKey: sealToken(key, messageWrapKey(parsed.verifier)) }
      this.tokens.set(id, stored)
      this.write(this.ctx.storage.put(`t:${id}`, stored))
    }
  }

  // A read waiting for a message: the worker holds the agent's request and waits on this socket, so that this object
  // can hibernate meanwhile, as with app mode's waits. It only hears that there is something; the worker reads again.
  private readWait(url: URL): Response {
    const { 0: client, 1: server } = new WebSocketPair()
    if (url.searchParams.has("next")) {
      // The same for POST /next: an app's request.
      this.ctx.acceptWebSocket(server, [NEXT_WAIT_TAG])
      if (!this.meta || this.provider.hasNext()) this.wakeReader(server)
      return new Response(null, { status: 101, webSocket: client })
    }
    const link = url.searchParams.get("link") ?? ""
    this.ctx.acceptWebSocket(server, [READ_WAIT_TAG])
    server.serializeAttachment({ link })
    if (!this.meta || !this.messages || this.messages.hasNews(this.ownOf(link), Number(url.searchParams.get("after")) || 0)) this.wakeReader(server)
    return new Response(null, { status: 101, webSocket: client })
  }

  private wakeReader(ws: WebSocket): void {
    try { ws.send("read"); ws.close(1000, "read") } catch { /* the worker already gave up */ }
  }

  // by: the link that said something (its own waits go on), or null: the session ended.
  private wakeReaders(by: string | null): void {
    for (const ws of this.ctx.getWebSockets(READ_WAIT_TAG)) {
      if (by === null || (ws.deserializeAttachment() as { link: string }).link !== by) this.wakeReader(ws)
    }
  }

  private wakeAll(tag: string): void {
    for (const ws of this.ctx.getWebSockets(tag)) this.wakeReader(ws)
  }

  // A session with no app: two links and the message key, wrapped for each. No resume secret exists for it, so no
  // app can ever attach.
  private startLink(provider: boolean): Response {
    if (this.meta || this.appWs || !this.messages) return new Response(null, { status: 409 })
    const now = Date.now()
    this.meta = { v: 1, check: deriveResumeKeys(generateResumeSecret()).check, regChunks: 0, heldUntil: now + messageSettings(this.env).linkUnusedMs, detachedAt: null, link: { used: false, ...(provider ? { provider } : {}) } }
    this.setRegistration({ ...(provider ? PROVIDER_APP : LINK_APP), agentsMd: "", tools: [] })
    const key = generateMessageKey()
    const link = this.mintLink(key, true)
    const invite = provider ? undefined : this.mintLink(key)
    this.setAlarm(this.holdAlarm())
    return Response.json({ link, invite })
  }

  private mintLink(messageKey: string, creator = false): string {
    const verifier = generateVerifier()
    const id = verifierId(verifier)
    const stored: StoredToken = { label: creator ? "creator" : "invite", mintedAt: Date.now(), sealed: "", messageKey: sealToken(messageKey, messageWrapKey(verifier)), ...(creator ? { creator } : {}) }
    this.tokens.set(id, stored)
    this.write(this.ctx.storage.put(`t:${id}`, stored))
    return makeAgentToken(this.sessionId, verifier)
  }

  // A link with no app lasts linkIdleMs from its last message or read. A read moves the end only now and then: a
  // waiting agent reads all the time, and each move is a write.
  private keepLink(said: boolean): void {
    const meta = this.meta!
    if (!meta.link || !(said || meta.link.used)) return
    const { linkIdleMs } = messageSettings(this.env)
    const until = Date.now() + linkIdleMs
    if (!said && until - meta.heldUntil! < Math.min(HOUR_MS, linkIdleMs / 10)) return
    this.meta = { ...meta, heldUntil: until, link: { ...meta.link, used: true } }
    this.write(this.ctx.storage.put("m", this.meta))
    this.setAlarm(this.holdAlarm())
  }

  // The name the creator of a link with no app gave, for an invite's agents.md.
  private inviter(verifier: string, link: StoredToken): string | null {
    const key = this.linkMessageKey(link, verifier)
    const by = [...this.tokens.values()].find((t) => t.creator)?.by
    return key && by ? openToken(by, key) : null
  }

  // A provider link's own tools (provider.ts), and the apps' requests from the worker (ai.ts). Null: another path.
  private handleProvider(req: Request, userPath: string, body: string): Response | null {
    if (userPath !== AI_PATH && userPath !== NEXT_PATH && userPath !== ANSWER_PATH) return null
    if (userPath === AI_PATH && req.method === "GET") return this.provider.status()
    if (userPath === AI_PATH && req.method === "DELETE") {
      this.endSession()
      return Response.json({ ok: true, ended: true })
    }
    if (req.method !== "POST") return errorResponse("not_found", `use POST ${userPath}`, 405, { allow: "POST" })
    this.keepLink(!this.meta!.link!.used)
    if (userPath === AI_PATH) return this.provider.take(body)
    if (userPath === ANSWER_PATH) return this.provider.answer(body)
    // Nothing yet: the worker waits, then asks again.
    return this.provider.next(body, !req.headers.has(READ_AGAIN_HEADER)) ?? this.provider.nothing({ [READ_WAIT_HEADER]: "next" })
  }

  // What only a link with no app has: /invite and /end. Null: another path.
  private handleLink(req: Request, userPath: string, origin: string, verifier: string, link: StoredToken): Response | null {
    if (userPath !== END_PATH && (userPath !== INVITE_PATH || this.meta!.link!.provider)) return null
    if (req.method !== "POST") return errorResponse("not_found", `use POST ${userPath}`, 405, { allow: "POST" })
    if (userPath === END_PATH) {
      if (!link.creator) return errorResponse("not_allowed", "Only the agent that made this session can end it. To leave, just stop reading.", 403)
      this.endSession()
      return Response.json({ ok: true, ended: true })
    }
    if (this.tokens.size >= MAX_TOKENS_PER_SESSION) return errorResponse("too_many_tokens", `a session has at most ${MAX_TOKENS_PER_SESSION} links`, 429)
    const invite = `${origin}/v1/t/${this.mintLink(openToken(link.messageKey!, messageWrapKey(verifier))!)}/agents.md`
    return Response.json({ invite, paste: pasteText(invite) }, { headers: { "cache-control": "no-store" } })
  }

  private handleMessages(req: Request, url: URL, body: string, verifier: string, linkId: string, link: StoredToken): Response {
    const json = (v: unknown, headers?: Record<string, string>) => new Response(JSON.stringify(v), { headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", "cache-control": "no-store", ...headers } })
    const messages = this.messages!
    const key = this.linkMessageKey(link, verifier)
    if (!key) return errorResponse("app_offline", "This session has no messages yet: they start once its app has reconnected.", 503)
    if (url.pathname.endsWith(READ_PATH)) {
      if (req.method !== "GET") return errorResponse("not_found", `use GET ${READ_PATH}`, 405, { allow: "GET" })
      const given = url.searchParams.get("after")
      const after = given === null || given === "" ? 0 : Number(given)
      if (!Number.isSafeInteger(after) || after < 0) return errorResponse("protocol_error", "after must be a message's number", 400)
      this.keepLink(false)
      const wait = ["true", "1"].includes(url.searchParams.get("wait") ?? "")
      if (wait && !messages.hasNews(this.ownOf(linkId), after)) {
        // Nothing from others yet: the worker waits, then asks again.
        return json({ messages: [], last: after }, req.headers.has(READ_AGAIN_HEADER) ? undefined : { [READ_WAIT_HEADER]: new URLSearchParams({ link: linkId, after: String(after) }).toString() })
      }
      const got = messages.read(linkId, after, key, !!link.shared)
      if (got.messages.length) this.rearm()
      return json(got)
    }
    if (req.method !== "POST") return errorResponse("not_found", `use POST ${SAY_PATH}`, 405, { allow: "POST" })
    const said = parseSaid(body, req.headers.get("content-type"), req.headers.get("x-by"), messageSettings(this.env).maxBytes, !!this.reg?.messages)
    if ("status" in said) return errorResponse(said.code, said.message, said.status)
    const { question, ...plain } = said
    plain.by = this.nameOn(linkId, plain.by, key)
    if (question) {
      this.purgeResults()
      const asked = this.results().exec<{ c: number }>("SELECT count(*) AS c FROM results WHERE via = ? AND status IS NULL", ASK_VIA).one().c
      if (asked >= MAX_QUESTIONS) return errorResponse("too_many_questions", `${MAX_QUESTIONS} questions are already waiting for the person.`, 429)
      plain.ask = { id: generateVerifier(), options: question }
    }
    const readers = this.readersOf(linkId)
    if (this.reg!.messages) readers.push(APP_READER)
    const r = messages.say(plain, linkId, readers, key)
    if ("code" in r) return errorResponse(r.code, r.message, 429, { "retry-after": String(r.retryAfter) })
    this.rearm()
    this.keepLink(true)
    this.wakeReaders(this.ownOf(linkId))
    if (this.reg!.messages && this.appWs && stateOf(this.appWs)?.hears) this.sendMessage(r.n, plain, r.at)
    if (plain.ask) {
      this.results().exec("INSERT INTO results (id, task, via, expires, link_id) VALUES (?, 1, ?, ?, ?)", plain.ask.id, ASK_VIA, Date.now() + Math.min(this.resultKeepMs(), messageSettings(this.env).keepMs), linkId)
      return taskPending(plain.ask.id, { "x-as-task": plain.ask.id }, this.awayMs())
    }
    // Not its number: waiting from there would skip what others said just before it.
    return json({ ok: true })
  }

  private setDeadline(c: Connection, onExpiry: () => void): void {
    this.deadlines.set(c.id, setTimeout(() => {
      this.deadlines.delete(c.id)
      onExpiry()
    }, REGISTER_TIMEOUT_MS))
  }

  private clearDeadline(c: Connection): void {
    const t = this.deadlines.get(c.id)
    if (t !== undefined) clearTimeout(t)
    this.deadlines.delete(c.id)
  }

  onClose(c: Connection, code: number): void {
    this.clearDeadline(c)
    // Resume candidates and replaced or rejected sockets don't affect the
    // session. A refused attempt on an empty object leaves partyserver's name
    // record behind: drop it, so an object without a session stores nothing.
    if (!this.appWs || c.id !== this.appWs.id) {
      if (this.meta === null && !this.appWs) this.write(this.wipeStorage())
      return
    }
    // 1000 is the SDK's close(): the app is done, so don't hold the session.
    if (code === 1000) this.endSession()
    else this.detachApp()
  }

  // The app socket is gone (or being closed with `code`). In-flight calls fail;
  // the session is held until meta.heldUntil so the app can resume.
  // Doesn't wait for onClose: a dead peer may never complete the handshake.
  private detachApp(code?: number, reason?: string, holdMs?: number): void {
    const base = parseInt(this.env.RESUME_GRACE_MS || String(DEFAULT_RESUME_GRACE_MS), 10)
    const graceMs = holdMs ?? (base > 0 && this.meta?.keep ? KEEP_MS : base)
    // Nothing to hold: end it while appWs still carries the socket's limit key.
    if (this.meta === null || !(graceMs > 0)) {
      this.endSession(code, reason)
      return
    }
    if (code !== undefined) {
      try { this.appWs?.close(code, reason) } catch {}
    }
    this.appWs = null
    this.failPending("App's WebSocket dropped")
    const now = Date.now()
    this.meta = { ...this.meta, heldUntil: now + graceMs, detachedAt: now }
    this.write(this.ctx.storage.put("m", this.meta))
    this.setAlarm(this.holdAlarm())
    if (this.debug) console.log(`[DO] app detached sessionId=${this.sessionId} (${code ?? "closed"}${reason ? ` ${reason}` : ""}); holding ${graceMs} ms for resume`)
  }

  // `c` becomes the session's app socket.
  private attachApp(c: Connection, tokenKey: string): void {
    this.clearDeadline(c)
    const now = Date.now()
    c.setState({ role: "app", since: now, seenAt: now, key: tokenKey } satisfies SocketState)
    this.appWs = c
    this.ensureMessageKey(tokenKey)
    this.markAttached(now)
  }

  // Session state for "app connected": no hold, liveness alarm armed.
  private markAttached(now: number): void {
    this.meta = { ...this.meta!, heldUntil: null, detachedAt: null }
    this.write(this.ctx.storage.put("m", this.meta))
    this.setAlarm(now + this.heartbeatTimeoutMs())
  }

  // End the session: close the app socket (if asked), fail in-flight calls,
  // and wipe memory and storage, so a later socket on this DO starts from scratch.
  private endSession(code?: number, reason?: string): void {
    const limitKey = this.meta?.limitKey ?? (this.appWs ? stateOf(this.appWs)?.limitKey : undefined)
    if (limitKey) {
      // Best effort: an entry that is never closed stops counting after 25 h.
      this.ctx.waitUntil(this.env.LIMITS.get(this.env.LIMITS.idFromName(limitKey)).closeSession(this.sessionId).catch(() => {}))
    }
    if (code !== undefined) {
      try { this.appWs?.close(code, reason) } catch {}
    }
    this.appWs = null
    this.linkBuckets.clear()
    // The links' webhooks and streams hear that the session ended, before the wipe takes them.
    this.subs?.end(null, SESSION_ENDED.error)
    this.meta = null
    this.failPending("App's WebSocket dropped")
    this.reg = null
    this.regJson = ""
    this.toolByRoute.clear()
    this.tokens.clear()
    this.tasks.clear()
    this.write(this.wipeStorage())
    this.resultsReady = false
    this.subs?.reset()
    this.messages?.reset()
    this.wakeReaders(null)
    this.provider.end()
    this.wakeAll(NEXT_WAIT_TAG)
    if (this.debug) console.log(`[DO] session ended sessionId=${this.sessionId}`)
  }

  private wipeStorage(): Promise<void> {
    // deleteAll() leaves the alarm in place before compatibility date 2026-02-24.
    this.write(this.ctx.storage.deleteAlarm())
    return this.ctx.storage.deleteAll()
  }

  // Storage writes aren't awaited: writes issued without an intervening await
  // commit together, and the runtime holds this object's outgoing messages
  // until they are durable (if a write fails, the object is reset instead).
  private write(p: Promise<unknown>): void {
    p.catch((e) => console.error(`[DO] storage write failed sessionId=${this.sessionId}:`, e))
  }

  private unreadTasks(): number {
    // SQLite: only tasks still running. Finished ones are results, which the
    // result limits bound; counting them let an agent that never polls its
    // 202s block every slow call for a day.
    if (this.db) return this.results().exec<{ n: number }>("SELECT count(*) AS n FROM results WHERE task = 1 AND status IS NULL").one().n
    let n = 0
    for (const t of this.tasks.values()) if (!t.readAt) n++
    return n
  }

  // Drops expired stored results. Key-value-backed: read results older than
  // RESULT_READ_KEEP_MS, and the oldest read ones beyond MAX_TASKS_PER_SESSION.
  private purgeResults(): void {
    if (this.db) {
      const now = Date.now()
      const overdue = errorResult("tool_timeout", `The app didn't answer within ${Math.round(this.resultKeepMs() / 3_600_000)} h.`, 504)
      for (const { id } of this.results().exec<{ id: string }>("SELECT id FROM results WHERE status IS NULL AND expires <= ?", now).toArray()) this.complete(id, overdue)
      this.results().exec("DELETE FROM result_parts WHERE id IN (SELECT id FROM results WHERE expires <= ?)", now)
      this.results().exec("DELETE FROM results WHERE expires <= ?", now)
      this.results().exec("DELETE FROM task_done WHERE at <= ? AND seq < (SELECT max(seq) FROM task_done)", now - this.resultKeepMs())
      return
    }
    const now = Date.now()
    const read = [...this.tasks.entries()].filter(([, t]) => t.readAt).sort((a, b) => a[1].readAt! - b[1].readAt!)
    const drop = read.filter(([, t]) => now - t.readAt! > resultReadKeepMs(this.env)).map(([id]) => id)
    const keep = read.length - drop.length
    if (keep > MAX_TASKS_PER_SESSION) drop.push(...read.filter(([id]) => !drop.includes(id)).slice(0, keep - MAX_TASKS_PER_SESSION).map(([id]) => id))
    for (const id of drop) {
      this.tasks.delete(id)
      this.write(this.ctx.storage.delete(`k:${id}`))
    }
  }

  private failPending(message: string, code: ErrorCode = "app_offline", status = 503): void {
    if (this.debug && this.pending.size) console.log("[DO] failing", this.pending.size, "pending")
    for (const p of this.pending.values()) {
      clearTimeout(p.timer)
      p.resolve(errorResponse(code, message, status))
    }
    this.pending.clear()
    // Relay-made tasks waiting for a reply keep waiting through a drop: their
    // agent polls, and the reply can still come after a resume (lateReply
    // finds it by call id on any socket); the resume says which calls the
    // app still has (endLostTasks). Not after an oversized frame: the reply
    // that reset the socket was one of them, and it won't come again.
    if (this.db && this.meta && code !== "app_offline") {
      const failed = errorResult(code, message, status)
      for (const { id } of this.results().exec<{ id: string }>("SELECT id FROM results WHERE call IS NOT NULL").toArray()) this.complete(id, failed)
    }
  }

  // ── Stored results (SQLite-backed objects) ─────────────────────────
  //
  // One row per stored result: a task (the relay's or the app's; pending
  // while status is null) or a result answered as a link; its bytes in
  // result_parts. Made at first use, so an object without a session never
  // gets them; endSession's wipe drops them.
  private results(): SqlStorage {
    const sql = this.db!
    if (!this.resultsReady) {
      sql.exec(`CREATE TABLE IF NOT EXISTS results (
        id TEXT PRIMARY KEY,
        task INTEGER NOT NULL,            -- 1: a task the agent polls; 0: a result kept for a link
        call TEXT,                        -- a relay-made task: the tool_call whose reply it waits for
        via TEXT,                         -- … or the app's own task id, once the app answered 202 itself; FILE_VIA: an agent's file
        link INTEGER NOT NULL DEFAULT 0,  -- the agent asked for the result as a link
        status INTEGER,
        content_type TEXT,
        bytes INTEGER,                    -- the body's size in bytes
        at INTEGER,                       -- when the result was stored
        read_at INTEGER,
        expires INTEGER,
        link_id TEXT,                     -- a task: the link whose call it is (task.completed goes to that link)
        sealed INTEGER                    -- 1: the body is encrypted with the session's message key
      )`)
      // A table made before one of these columns: add it (tasks without a link make no task.completed).
      const made = sql.exec<{ sql: string }>("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'results'").one().sql
      if (!/\blink_id\b/.test(made)) sql.exec("ALTER TABLE results ADD COLUMN link_id TEXT")
      if (!/\bsealed\b/.test(made)) sql.exec("ALTER TABLE results ADD COLUMN sealed INTEGER")
      // task.completed: each finished task of a link, in order. The newest row is never purged, so
      // max(seq) is always the head and AUTOINCREMENT never hands out a position twice.
      sql.exec("CREATE TABLE IF NOT EXISTS task_done (seq INTEGER PRIMARY KEY AUTOINCREMENT, link TEXT NOT NULL, task TEXT NOT NULL, status INTEGER NOT NULL, at INTEGER NOT NULL)")
      sql.exec("CREATE INDEX IF NOT EXISTS task_done_link ON task_done (link, seq)")
      sql.exec("CREATE TABLE IF NOT EXISTS result_parts (id TEXT NOT NULL, n INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY (id, n))")
      sql.exec("CREATE INDEX IF NOT EXISTS results_expires ON results (expires)")
      sql.exec("CREATE INDEX IF NOT EXISTS results_at ON results (at)")
      sql.exec("CREATE INDEX IF NOT EXISTS results_call ON results (call)")
      this.resultsReady = true
    }
    return sql
  }

  // The body of result `id` (its row is there), encrypted like the messages: a result can hold what the person answered.
  // No key only for the relay's own errors while the app is away, and in a session older than the key.
  private putBody(id: string, body: ArrayBuffer, key: string | null): void {
    const sql = this.results()
    const data = key ? sealBytes(new Uint8Array(body), key) : new Uint8Array(body)
    sql.exec("UPDATE results SET sealed = ? WHERE id = ?", key ? 1 : 0, id)
    sql.exec("DELETE FROM result_parts WHERE id = ?", id)
    for (let n = 0; n * PART_BYTES < data.byteLength; n++) {
      sql.exec("INSERT INTO result_parts (id, n, data) VALUES (?, ?, ?)", id, n, data.slice(n * PART_BYTES, (n + 1) * PART_BYTES).buffer as ArrayBuffer)
    }
  }

  private getBody(id: string): Uint8Array {
    const parts = this.results().exec<{ data: ArrayBuffer }>("SELECT data FROM result_parts WHERE id = ? ORDER BY n", id).toArray()
    const out = new Uint8Array(parts.reduce((n, p) => n + p.data.byteLength, 0))
    let at = 0
    for (const { data } of parts) {
      out.set(new Uint8Array(data), at)
      at += data.byteLength
    }
    return out
  }

  private resultKeepMs(): number {
    return parseInt(this.env.RESULT_KEEP_MS || String(DEFAULT_RESULT_KEEP_MS), 10)
  }

  // Stores `r` as task `id`'s result, and tells the link's Events subscribers it finished.
  private complete(id: string, r: StoredResult): void {
    const now = Date.now()
    const link = this.results().exec<{ link_id: string | null }>("SELECT link_id FROM results WHERE id = ?", id).toArray()[0]?.link_id ?? null
    this.results().exec(
      "UPDATE results SET call = NULL, via = NULL, status = ?, content_type = ?, bytes = ?, at = ?, expires = ? WHERE id = ?",
      r.status, r.contentType, r.body.byteLength, now, now + this.resultKeepMs(), id,
    )
    this.putBody(id, r.body, this.appMessageKey())
    if (link === null) return
    const sql = this.results()
    const seq = sql.exec<{ seq: number }>("INSERT INTO task_done (link, task, status, at) VALUES (?, ?, ?, ?) RETURNING seq", link, id, r.status, now).one().seq
    sql.exec("DELETE FROM task_done WHERE seq <= ?", seq - MAX_TASK_EVENTS)
    this.subs!.emit(link, id, { seq, at: now, data: taskEventData(id, r.status) })
  }

  // ── Events: task.completed (events.ts) ──────────────────────────────

  /**
   * A link's finished tasks (or one task's) as Events' log. A cursor is a task_done seq, numbered across the
   * whole session, so the gaps between a link's cursors tell how many tasks its session's other links finished
   * meanwhile (a count, nothing about them).
   */
  private taskLog(link: string, task: string | null): EventLog {
    const sql = () => this.results()
    const only = task === null ? "" : " AND task = ?"
    const extra = task === null ? [] : [task]
    type Done = { seq: number; task: string; status: number; at: number }
    const logged = (d: Done): LoggedEvent => ({ seq: d.seq, at: d.at, data: taskEventData(d.task, d.status) })
    const head = () => sql().exec<{ s: number | null }>("SELECT max(seq) AS s FROM task_done").one().s ?? 0
    return {
      head,
      floor: () => (sql().exec<{ s: number | null }>("SELECT min(seq) AS s FROM task_done").one().s ?? 1) - 1,
      // One task's "now" is just before it finished, if it has: a subscription made after a fast task
      // still gets its completion (otherwise there's a race between the call's 202 and the subscription).
      now: () => task === null ? head() : (sql().exec<{ s: number | null }>("SELECT max(seq) AS s FROM task_done WHERE link = ? AND task = ?", link, task).one().s ?? head() + 1) - 1,
      read: (after, since, limit, newest) => {
        const got = sql().exec<Done>(`SELECT seq, task, status, at FROM task_done WHERE link = ? AND seq > ? AND at >= ?${only} ORDER BY seq ${newest ? "DESC" : ""} LIMIT ?`, link, after, since, ...extra, limit).toArray().map(logged)
        return newest ? got.reverse() : got
      },
      olderThan: (after, since) => sql().exec(`SELECT 1 FROM task_done WHERE link = ? AND seq > ? AND at < ?${only} LIMIT 1`, link, after, since, ...extra).toArray().length > 0,
      get: (seq) => { const d = sql().exec<Done>(`SELECT seq, task, status, at FROM task_done WHERE seq = ? AND link = ?${only}`, seq, link, ...extra).toArray()[0]; return d ? logged(d) : null },
    }
  }

  // /v1/t/<token>/_as_events/<poll|subscribe|unsubscribe|stream>, POST {params, task}: what /mcp's events/*
  // (and the stream object) ask of a link. params are the MCP request's, checked again here (the path is
  // reachable with the link alone). Answers {result} or {error} (an Events error).
  private async handleEvents(op: string, body: string, linkId: string, relayHost: string): Promise<Response> {
    const reply = (r: object | EventsFailure) => Response.json(isFailure(r) ? r : { result: r }, { headers: { "x-content-type-options": "nosniff" } })
    if (!this.db || !this.subs) return reply(failure("Unsupported", "this link's session is older than task.completed: it ends with the app; a new session has it", { feature: "event", value: TASK_EVENT }))
    let q: { params?: { [k: string]: unknown }; task?: unknown }
    try { q = JSON.parse(body) as typeof q } catch { return reply(failure("InvalidParams", "the body must be JSON: {params, task}")) }
    const p = eventParams(q?.params as never)
    if (isFailure(p)) return reply(p)
    if (p.name !== TASK_EVENT) return reply(failure("NotFound", `a link has only ${TASK_EVENT}`, { kind: "event" }))
    const task = q.task ?? null
    if (task !== null) {
      if (typeof task !== "string" || !TASK_ID_RE.test(task)) return reply(failure("InvalidParams", "task_id must be a task id a call through this link returned"))
      const ours = this.results().exec("SELECT 1 FROM results WHERE id = ? AND task = 1 AND link_id = ? UNION ALL SELECT 1 FROM task_done WHERE task = ? AND link = ? LIMIT 1", task, linkId, task, linkId).toArray().length
      if (!ours) return reply(failure("InvalidParams", "task_id: no task with this id was started through this link (or it expired)"))
    }
    // No purge here: a poll only reads (the alarm and other requests purge).
    const log = this.taskLog(linkId, task)
    const args = (q.params?.arguments ?? {}) as Json
    switch (op) {
      case "poll":
        return reply(pollLog(log, TASK_EVENT, p))
      case "subscribe": {
        const hook = webhookRequest(q.params?.delivery, q.params?.ttlMs, this.env, relayHost)
        return reply(isFailure(hook) ? hook : await this.subs.subscribe(linkId, task, args, p, hook))
      }
      case "unsubscribe": {
        const url = webhookUrl(q.params?.delivery, this.env, relayHost)
        if (isFailure(url)) return reply(url)
        return reply(await this.subs.unsubscribe(linkId, url, args) ? {} : failure("NotFound", "no such subscription (it expired, or was never made)", { kind: "subscription" }))
      }
      case "stream": {
        const start = replayLog(log, p.cursor, p.maxAgeMs)
        if (!isFailure(start)) this.subs.markStream(linkId)
        return reply(start)
      }
      default:
        return errorResponse("not_found", "unknown internal path", 404)
    }
  }

  // `r`, or the error kept in its place: over MAX_RESULT_BYTES, or over the
  // session's results in the last hour.
  private storable(r: StoredResult): StoredResult {
    if (r.contentType.length > MAX_TASK_CONTENT_TYPE_CHARS) {
      return errorResult("protocol_error", `The app's content-type is over ${MAX_TASK_CONTENT_TYPE_CHARS} characters.`, 502)
    }
    if (r.body.byteLength > MAX_RESULT_BYTES) {
      return errorResult("result_too_large", `The app's result was ${r.body.byteLength} bytes; the relay keeps at most ${MAX_RESULT_BYTES / 1024 / 1024} MiB. Ask for less, or fetch it in parts.`, 413)
    }
    const perHour = parseInt(this.env.RESULTS_PER_HOUR || String(DEFAULT_RESULTS_PER_HOUR), 10)
    const bytesPerHour = parseInt(this.env.RESULT_BYTES_PER_HOUR || String(DEFAULT_RESULT_BYTES_PER_HOUR), 10)
    const last = this.results().exec<{ n: number; bytes: number }>(
      "SELECT count(*) AS n, coalesce(sum(bytes), 0) AS bytes FROM results WHERE at > ?", Date.now() - HOUR_MS,
    ).one()
    if (last.n >= perHour || last.bytes + r.body.byteLength > bytesPerHour) {
      return errorResult("too_many_results", `This session has stored its limit of ${perHour} results or ${bytesPerHour / 1024 / 1024} MiB in the last hour; each stops counting an hour after it was stored. Try again later, or ask for less.`, 429)
    }
    const heldMax = parseInt(this.env.RESULT_BYTES_HELD || String(DEFAULT_RESULT_BYTES_HELD), 10)
    const held = this.results().exec<{ bytes: number }>("SELECT coalesce(sum(bytes), 0) AS bytes FROM results").one().bytes
    if (held + r.body.byteLength > heldMax) {
      return errorResult("too_many_results", `This session holds its limit of ${heldMax / 1024 / 1024} MiB of stored results. Read them (each is deleted some time after its first read) or wait for older ones to expire.`, 429)
    }
    return r
  }

  // The call becomes a task the agent polls (202); lateReply() stores the
  // app's reply as its result. The call id is kept in the row, so the reply
  // finds its task after a hibernation too.
  private startRelayTask(callId: string, preferred: boolean, link: boolean, linkId: string): Response {
    if (this.unreadTasks() >= MAX_TASKS_PER_SESSION) {
      return errorResponse("too_many_tasks", `max ${MAX_TASKS_PER_SESSION} pending tasks per session`, 503)
    }
    const taskId = generateVerifier()
    this.results().exec("INSERT INTO results (id, task, call, link, expires, link_id) VALUES (?, 1, ?, ?, ?, ?)", taskId, callId, link ? 1 : 0, Date.now() + this.resultKeepMs(), linkId)
    return taskPending(taskId, { "x-as-task": taskId, ...(preferred ? { "preference-applied": "respond-async" } : {}) })
  }

  // The link a call came on, until the app has answered it; a slow one is a relay-made task by now.
  private linkOfCall(callId: string): string | undefined {
    return this.pending.get(callId)?.linkId
      ?? this.results().exec<{ link_id: string | null }>("SELECT link_id FROM results WHERE call = ? AND status IS NULL", callId).toArray()[0]?.link_id ?? undefined
  }

  // A tool_reply to a call that became a relay-made task.
  private lateReply(msg: ToolReplyFrame): void {
    const task = typeof msg.id === "string" ? this.results().exec<{ id: string }>("SELECT id FROM results WHERE call = ?", msg.id).toArray()[0] : undefined
    if (!task) {
      if (this.debug) console.log("[DO] tool_reply with unknown id:", msg.id)
      return
    }
    if (msg.status === 202 && msg.taskId) {
      // The app went async itself, after the relay did (the shell's and
      // Blender's own 25 s hold): its task_complete finishes this task.
      if (typeof msg.taskId === "string" && TASK_ID_RE.test(msg.taskId)) {
        this.results().exec("UPDATE results SET call = NULL, via = ? WHERE id = ?", msg.taskId, task.id)
      } else {
        this.complete(task.id, errorResult("protocol_error", "invalid taskId (use [A-Za-z0-9_-]{1,64})", 502))
      }
      return
    }
    this.complete(task.id, this.storable(toolResult(msg.status, msg.body, msg.headers)))
  }

  // A finished result to the agent: as is, or kept and answered as a link
  // when the agent asked for one or it is over LINK_OVER_BYTES.
  // `inline` (Prefer: return=representation, which /mcp sends) turns the
  // automatic link off: a chat that can't download gets the body.
  // `images` (Prefer: images=link) applies before the automatic link: once
  // its images are links, a screenshot's JSON is small enough to come inline.
  private answer(r: StoredResult, base: string, key: string | null, wantLink: boolean, inline: boolean, images = false): Response {
    let headers: Record<string, string> = {}
    if (images && this.db && !wantLink) {
      const linked = this.linkImages(r, base, key)
      if (linked) {
        r = linked.r
        headers = { ...headers, ...linked.headers }
      }
    }
    if (!this.db || !(wantLink || (!inline && r.body.byteLength > LINK_OVER_BYTES))) return resultResponse(r, headers)
    const kept = this.storable(r)
    // Can't be kept (the session's result limits): a link the agent asked for
    // gets the error; an automatic one gets the body, which is here anyway, so
    // the call's result isn't lost (a retry could repeat the action).
    if (kept !== r) return resultResponse(wantLink ? kept : r, headers)
    const id = generateVerifier()
    const expires = this.keep(id, r, key)
    return linkResponse(base, id, r.status, r.contentType, r.body.byteLength, expires, { ...headers, ...(wantLink ? { "preference-applied": "return=link" } : {}) })
  }

  // Stores `r` as result `id` (not a task); returns when it expires.
  private keep(id: string, r: StoredResult, key: string | null, via: string | null = null): number {
    const now = Date.now()
    const expires = now + this.resultKeepMs()
    this.results().exec("INSERT INTO results (id, task, via, status, content_type, bytes, at, expires) VALUES (?, 0, ?, ?, ?, ?, ?, ?)", id, via, r.status, r.contentType, r.body.byteLength, now, expires)
    this.putBody(id, r.body, key)
    return expires
  }

  // POST /_as_files: an agent's file, kept as a stored result for every link of the session. The answer is a path, not
  // a URL, so that an agent passes on no link of its own.
  private takeFile(req: Request, body: ArrayBuffer, key: string | null): Response {
    const sfs = req.headers.get("sec-fetch-site")
    if (sfs && sfs !== "none") return errorResponse("csrf_denied", "files can't be sent from a web page", 403)
    if (!key) return errorResponse("app_offline", "This session takes no files yet: it does once its app has reconnected.", 503)
    if (!body.byteLength) return errorResponse("protocol_error", "the body is empty: send the file's bytes (curl --data-binary @<file>)", 400)
    this.purgeResults()
    const max = envNum(this.env.FILE_BYTES_HELD, DEFAULT_FILE_BYTES_HELD)
    const held = this.results().exec<{ bytes: number }>("SELECT coalesce(sum(bytes), 0) AS bytes FROM results WHERE via = ?", FILE_VIA).one().bytes
    if (held + body.byteLength > max) return errorResponse("too_many_results", `This session holds its limit of ${max} bytes of files. Each is deleted some time after its first download: try again later, or put the file somewhere else and say the link.`, 429)
    const r: StoredResult = { status: 200, contentType: fileType(req.headers.get("content-type")), body }
    const kept = this.storable(r)
    if (kept !== r) return resultResponse(kept)
    const id = generateVerifier()
    const expires = this.keep(id, r, key, FILE_VIA)
    this.keepLink(true)
    this.rearm()
    return Response.json({ file: `${FILES_PATH}/${id}`, bytes: body.byteLength, expires_at: new Date(expires).toISOString() }, { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } })
  }

  // Prefer: images=link. Each data-URL image in a JSON result (a screenshot,
  // as /mcp's pullImages finds them) is kept as a result of its own, served
  // as its exact bytes and image type, and its string becomes that result's
  // URL; the rest of the JSON is the app's text (numbers keep their source
  // text). At most MAX_LINKED_IMAGES, and none after the first the session
  // can't keep (its result limits), so one gallery can't take the hour's
  // results and which images are kept doesn't depend on their sizes' order:
  // the rest stay inline, as for an automatic link, and then
  // Preference-Applied isn't sent, so the agent knows to look. A string that
  // isn't valid base64 isn't an image: it is left alone.
  // A task's images get ids from its result (`<taskId>.<stored at>.<n>`, which
  // no task or result id can be, and a task id the app uses again after the
  // first expired gets new ones), so a repeated poll stores nothing twice.
  // null: not JSON, or no image in it was linked.
  private linkImages(r: StoredResult, base: string, key: string | null, idPrefix?: string): { r: StoredResult; headers: Record<string, string> } | null {
    if (!isJsonType(r.contentType)) return null
    let json: Json
    try { json = parseExact(new TextDecoder().decode(r.body)) } catch { return null }
    let n = 0, linked = 0, inline = 0
    const out = mapImages(json, (mimeType, data) => {
      const original = `data:${mimeType};base64,${data}`
      const body = base64Bytes(data)
      if (!body.byteLength) return original
      const id = idPrefix ? `${idPrefix}.${++n}` : generateVerifier()
      const url = `${base}/_as_results/${id}`
      if (inline || linked >= MAX_LINKED_IMAGES) {
        inline++
        return original
      }
      if (idPrefix && this.results().exec("SELECT 1 FROM results WHERE id = ?", id).toArray().length) {
        linked++
        return url
      }
      const img: StoredResult = { status: 200, contentType: mimeType, body }
      if (this.storable(img) !== img) {
        inline++
        return original
      }
      this.keep(id, img, key)
      linked++
      return url
    })
    if (!linked) return null
    return { r: { ...r, body: utf8(JSON.stringify(out)) }, headers: inline ? {} : { "preference-applied": "images=link" } }
  }

  // GET /_as_tasks/<id> (task: true) or /_as_results/<id> on a SQLite-backed object.
  private serveStored(id: string, task: boolean, base: string, key: string | null, wantLink: boolean, inline = false, images = false): Response {
    this.purgeResults()
    const row = this.results().exec<ResultRow>("SELECT task, via, status, content_type, bytes, link, at, read_at, expires, sealed FROM results WHERE id = ?", id).toArray()[0]
    if (!task) {
      if (!row || row.status === null) return errorResponse("not_found", "result unknown or expired", 404)
      this.markRead(id, row)
      // A file is for an agent to save: a browser never shows it.
      return resultResponse(this.storedOf(id, row, key), row.via === FILE_VIA ? { "content-disposition": "attachment" } : undefined)
    }
    if (!row?.task) return errorResponse("not_found", "task unknown", 404, { "x-as-task-state": "unknown" })
    if (row.status === null) return taskPending(id, undefined, this.awayMs())
    // Prefer: images=link on the poll: the result inline with its images as
    // links, decided before the automatic link, as for a call.
    const result = images && !wantLink && !row.link && isJsonType(row.content_type!) ? this.storedOf(id, row, key) : null
    const linked = result && this.linkImages(result, base, key, `${id}.${row.at}`)
    // Handing out the link is the read: the download window is RESULT_READ_KEEP_MS from now.
    if (!linked && (wantLink || row.link || (!inline && row.bytes! > LINK_OVER_BYTES))) {
      this.markRead(id, row)
      const expires = this.results().exec<{ expires: number }>("SELECT expires FROM results WHERE id = ?", id).one().expires
      return linkResponse(base, id, row.status, row.content_type!, row.bytes!, expires, { "x-as-task-state": "done" })
    }
    this.markRead(id, row)
    if (linked) {
      const headers = { "x-as-task-state": "done", ...linked.headers }
      const r = linked.r
      if (inline || r.body.byteLength <= LINK_OVER_BYTES) return resultResponse(r, headers)
      // Still over 256 KiB: an automatic link, to one copy kept for every
      // such poll (or the body, if the session can't keep it).
      const copy = `${id}.${row.at}.json`
      const have = this.results().exec<{ expires: number }>("SELECT expires FROM results WHERE id = ?", copy).toArray()[0]
      if (have) return linkResponse(base, copy, r.status, r.contentType, r.body.byteLength, have.expires, headers)
      if (this.storable(r) !== r) return resultResponse(r, headers)
      return linkResponse(base, copy, r.status, r.contentType, r.body.byteLength, this.keep(copy, r, key), headers)
    }
    return resultResponse(result ?? this.storedOf(id, row, key), { "x-as-task-state": "done" })
  }

  private storedOf(id: string, row: ResultRow, key: string | null): StoredResult {
    const kept = this.getBody(id)
    const body = !row.sealed ? kept : key ? openBytes(kept, key) : null
    if (!body) return errorResult("internal_error", "The relay couldn't open this result.", 500)
    return { status: row.status!, contentType: row.content_type!, body: body.buffer as ArrayBuffer }
  }

  // Delivered: the result stays RESULT_READ_KEEP_MS more, and a task's slot is freed
  // for the cap (read results don't count).
  private markRead(id: string, row: ResultRow): void {
    if (row.read_at !== null) return
    const now = Date.now()
    this.results().exec("UPDATE results SET read_at = ?, expires = min(expires, ?) WHERE id = ?", now, now + resultReadKeepMs(this.env), id)
    // While the app is away the alarm waits for the hold's end: bring it forward.
    if (this.meta!.heldUntil !== null) this.setAlarm(this.holdAlarm())
  }

  // While the app is away: the hold's end, or a stored result's or message's
  // expiry if sooner (the alarm deletes it).
  private holdAlarm(): number {
    const next = this.db ? this.results().exec<{ t: number | null }>("SELECT min(expires) AS t FROM results").one().t : null
    return Math.min(this.meta!.heldUntil!, next ?? Infinity, this.messages?.nextExpiry() ?? Infinity)
  }

  // How long the app has been away (its session held for a resume), or null
  // while it is connected: a running task can finish only if it comes back.
  private awayMs(): number | null {
    return this.appWs || !this.meta?.detachedAt ? null : Date.now() - this.meta.detachedAt
  }

  private heartbeatTimeoutMs(): number {
    return parseInt(this.env.HEARTBEAT_TIMEOUT_MS || String(DEFAULT_HEARTBEAT_TIMEOUT_MS), 10)
  }

  // Last sign of life from `c`: its last frame or the runtime's last
  // auto-response to its heartbeat, whichever is later.
  private lastSeen(c: Connection): number {
    const st = stateOf(c)
    let t = st?.seenAt ?? st?.since ?? 0
    try {
      const auto = this.ctx.getWebSocketAutoResponseTimestamp(c)
      if (auto) t = Math.max(t, auto.getTime())
    } catch {}
    return t
  }

  // The one alarm also wakes the object for an Events webhook retry that is due sooner.
  private setAlarm(at: number): void {
    this.write(this.ctx.storage.setAlarm(Math.min(at, this.subs?.nextDue() ?? Infinity)))
  }

  // The alarm again, for what the session is waiting on now (a retry was queued or done).
  private rearm(): void {
    if (!this.meta) return
    if (this.meta.heldUntil !== null) this.setAlarm(this.holdAlarm())
    else if (this.appWs) this.setAlarm(this.lastSeen(this.appWs) + this.heartbeatTimeoutMs())
  }

  // The one alarm: hold expiry while the app is away, liveness while it's here.
  async onAlarm(): Promise<void> {
    if (this.meta === null) {
      await this.wipeStorage()
      return
    }
    // Webhook retries that are due; a failure there mustn't stop the session's own checks.
    await this.subs?.runDue().catch((e) => console.error(`[DO] event retries failed sessionId=${this.sessionId}:`, e))
    if (this.db) this.purgeResults()
    const now = Date.now()
    this.messages?.purge(now)
    if (this.meta.heldUntil !== null) {
      if (now >= this.meta.heldUntil) {
        if (this.debug) console.log(`[DO] alarm: hold expired sessionId=${this.sessionId}`)
        this.endSession()
      } else this.setAlarm(this.holdAlarm())
      return
    }
    if (!this.appWs) {
      this.detachApp()
      return
    }
    // The app pings every 25 s; silent for HEARTBEAT_TIMEOUT_MS ⇒ a half-open
    // socket that mustn't keep the session "live".
    const timeoutMs = this.heartbeatTimeoutMs()
    const last = this.lastSeen(this.appWs)
    if (now - last >= timeoutMs) this.detachApp(4408, "heartbeat timeout")
    else this.setAlarm(last + timeoutMs)
  }

  onError(_c: Connection, error: unknown): void {
    if (this.debug) console.log("[DO] WS error:", error)
  }

  // ── Frame dispatch ────────────────────────────────────────────────

  onMessage(c: Connection, raw: string | ArrayBuffer): void {
    const candidate = stateOf(c)?.role === "candidate"
    if (!candidate && c.id !== this.appWs?.id) return
    // workerd's own limit is 32 MiB; parsing frames that big risks OOM for
    // every session sharing this isolate.
    if ((typeof raw === "string" ? raw.length : raw.byteLength) > MAX_FRAME_BYTES) {
      if (candidate) {
        try { c.close(1009, "frame too large") } catch {}
      } else {
        // One oversized message (a full-size screenshot, a big eval result)
        // shouldn't cost the link: fail the calls in flight with a reason the
        // agent can act on, reset this socket, and hold the session so the app
        // resumes on the same link.
        // detachApp holds the session only with a registration and a hold
        // time; say what will actually happen.
        const graceMs = parseInt(this.env.RESUME_GRACE_MS || String(DEFAULT_RESUME_GRACE_MS), 10)
        const held = this.meta !== null && graceMs > 0
        this.failPending(`The app sent a message over the relay's ${MAX_FRAME_BYTES / 1024 / 1024} MiB limit, so its connection was reset${held ? "; it reconnects on the same link" : " and the session ended; ask the user to reconnect the app and share the new link"}. Ask for less at once: a smaller or JPEG screenshot, or the data in parts.`, "reply_too_large", 502)
        this.detachApp(1009, "frame too large")
      }
      return
    }
    const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw)
    let msg: Frame
    try { msg = JSON.parse(text) as Frame } catch {
      if (this.debug) console.log("[DO] dropped non-JSON frame")
      return
    }
    if (!msg || typeof msg !== "object") return

    // A resume socket's only allowed frames are `resume` and `end`; anything
    // else is dropped (the resume timeout bounds how long it can sit there).
    if (candidate) {
      if (msg.type === "resume") this.handleResume(c, msg)
      else if (msg.type === "end") this.handleEnd(c, msg)
      return
    }

    c.setState({ ...stateOf(c)!, seenAt: Date.now() })

    // Pre-register gate: only `register`, `ping`, `pong` allowed before app
    // is fully registered. Everything else returns a protocol_error reply
    // (or is dropped silently for tool_reply / task_complete since those
    // don't have a request id we can echo).
    const registered = this.meta !== null
    if (msg.type === "resume") {
      this.send({ type: "register_reply", ok: false, error: { code: "protocol_error", message: registered ? "already registered" : "resume needs /v1/_ws?session=<id>" } })
      if (!registered) this.endSession(4400, "resume needs ?session=")
      return
    }
    if (!registered && msg.type !== "register" && msg.type !== "ping" && msg.type !== "pong") {
      if ("id" in msg && typeof msg.id === "string") {
        // Best-effort error reply on the matching reply type
        const replyType = msg.type === "mint_agent_token" ? "mint_agent_token_reply"
          : msg.type === "revoke_agent_token" ? "revoke_agent_token_reply"
          : msg.type === "list_agent_tokens" ? "list_agent_tokens_reply"
          : msg.type === "update_tools" ? "update_tools_reply"
          : null
        if (replyType) {
          this.send({ type: replyType, id: msg.id, ok: false, error: { code: "protocol_error", message: "register first" } } as unknown as Frame)
        }
      }
      return
    }

    switch (msg.type) {
      case "register":
        this.handleRegister(c, msg)
        return
      case "mint_agent_token":
        this.handleMint(msg)
        return
      case "revoke_agent_token":
        this.handleRevoke(msg)
        return
      case "list_agent_tokens":
        this.handleList(msg)
        return
      case "update_tools":
        this.handleUpdateTools(msg)
        return
      case "tool_reply":
        this.handleToolReply(msg)
        return
      case "messages_read":
        if (!this.reg?.messages || !this.messages) return
        if (Number.isSafeInteger(msg.n)) this.messages.readUpTo(APP_READER, msg.n)
        if (msg.send === true) {
          c.setState({ ...stateOf(c)!, hears: true })
          this.sendMessages()
          const heard = this.messages.heardAway()
          if (heard) this.send({ type: "heard", n: heard })
        }
        return
      case "say":
        this.handleAppSay(msg)
        return
      case "task_complete":
        this.handleTaskComplete(msg.taskId, msg.status, msg.body, msg.headers)
        return
      case "ping":
        // The exact heartbeat frame never gets here (the runtime answers it);
        // any other ping does.
        this.send({ type: "pong", id: msg.id })
        return
      case "pong":
        // No-op for now; we don't track outgoing ping ids in v0
        return
      default:
        // Unknown frame type — ignore in v0 (forward-compat)
        return
    }
  }

  // ── Register / Resume / End ───────────────────────────────────────

  private handleRegister(c: Connection, msg: RegisterFrame): void {
    // Already-registered guard. A second register can't change app-id /
    // tools mid-session (a resume can).
    if (this.meta !== null) {
      this.send({ type: "register_reply", ok: false, error: { code: "protocol_error", message: "already registered" } })
      return
    }
    const v = validateRegistration(msg)
    if (!v.ok) {
      this.send({ type: "register_reply", ok: false, error: { code: v.error.code, message: v.error.message } })
      this.endSession(v.error.closeCode, v.error.closeReason)
      return
    }
    const resumeSecret = generateResumeSecret()
    const keys = deriveResumeKeys(resumeSecret)
    const limitKey = stateOf(c)?.limitKey
    this.meta = { v: 1, check: keys.check, regChunks: 0, heldUntil: null, detachedAt: null, ...(limitKey ? { limitKey } : {}) }
    this.setKeep(msg.keep)
    this.setRegistration(v.registration)
    this.attachApp(c, keys.tokenKey)
    this.send({ type: "register_reply", ok: true, sessionId: this.sessionId, resumeSecret, ...(this.reg!.messages && this.messages ? { messages: true } : {}) })
    if (this.debug) console.log(`[DO] registered appId=${this.reg!.appId} sessionId=${this.sessionId} tools=${this.reg!.tools.length}`)
  }

  // Stored with the next write of the meta (attachApp).
  private setKeep(keep: unknown): void {
    const { keep: _, ...meta } = this.meta!
    this.meta = keep === true ? { ...meta, keep } : meta
  }

  // The secret's derived keys if `secret` is this session's, else null. Same
  // answer for a wrong secret, an ended session and an empty DO.
  private checkSecret(sessionId: unknown, secret: unknown) {
    if (this.meta === null || sessionId !== this.sessionId) return null
    return matchResumeSecret(secret, this.meta.check)
  }

  // A socket from /v1/_ws?session=<id> claims the session. It must carry the
  // secret from register_reply; on success it becomes the app socket (closing
  // a still-attached old one, which is usually half-dead), the registration is
  // replaced by the frame's, and tokens + tasks carry over.
  private handleResume(c: Connection, msg: ResumeFrame): void {
    const reject = (code: string, message: string, closeCode: number, closeReason: string) => {
      this.clearDeadline(c)
      sendTo(c, { type: "register_reply", ok: false, error: { code, message } })
      try { c.close(closeCode, closeReason) } catch {}
    }
    const v = validateRegistration(msg)
    if (!v.ok) return reject(v.error.code, v.error.message ?? "", v.error.closeCode, v.error.closeReason)
    const keys = this.checkSecret(msg.sessionId, msg.secret)
    if (!keys) return reject("resume_failed", "unknown session or bad secret", 4401, "resume rejected")

    const old = this.appWs
    this.setKeep(msg.keep)
    this.attachApp(c, keys.tokenKey)
    if (old) {
      // Calls sent down the old socket will never be answered.
      this.failPending("App reconnected")
      try { old.close(4410, "replaced by a resumed connection") } catch {}
    }
    this.setRegistration(v.registration)
    // Revokes the app made while it was offline, applied before it goes live.
    if (Array.isArray(msg.revokeTokens)) {
      for (const t of msg.revokeTokens.slice(0, MAX_TOKENS_PER_SESSION)) {
        const parsed = typeof t === "string" ? parseAgentToken(t) : null
        if (parsed && parsed.sessionId === this.sessionId) this.revoke(parsed.verifier)
      }
    }
    this.endLostTasks(msg.tasks, msg.calls)
    this.send({ type: "register_reply", ok: true, sessionId: this.sessionId, resumeSecret: msg.secret, resumed: true, ...(this.reg!.messages && this.messages ? { messages: true } : {}) })
    if (this.debug) console.log(`[DO] resumed sessionId=${this.sessionId} tools=${this.reg!.tools.length} tokens=${this.tokens.size}`)
  }

  // A resume names the app's tasks it still has (`tasks`) and the calls it is
  // still running or holds a reply for (`calls`). Any other task can never
  // finish (the app restarted, or the call went with the old socket), so it
  // ends now instead of answering "still running" until RESULT_KEEP_MS.
  // Without `tasks` the app's own tasks are left alone (older apps don't
  // send it). Without `calls` every relay-made task still waiting on a call
  // ends: such an app's replies were meant for the socket that went.
  private endLostTasks(tasks: unknown, calls: unknown): void {
    const ids = (v: unknown) => new Set((Array.isArray(v) ? v : []).slice(0, MAX_REPORTED).filter((t) => typeof t === "string" && TASK_ID_RE.test(t)))
    if (this.db) {
      this.endLostQuestions(Array.isArray(tasks) ? ids(tasks) : null)
      if (Array.isArray(tasks)) {
        const has = ids(tasks)
        const lost = errorResult("task_lost", TASK_LOST_MESSAGE, 410)
        // `via`: a relay-made task the app took over with its own 202.
        for (const t of this.results().exec<{ id: string; via: string | null }>("SELECT id, via FROM results WHERE task = 1 AND status IS NULL AND call IS NULL AND coalesce(via, '') <> ?", ASK_VIA).toArray()) {
          if (!has.has(t.via ?? t.id)) this.complete(t.id, lost)
        }
      }
      const running = ids(calls)
      const gone = errorResult("task_lost", CALL_LOST_MESSAGE, 410)
      for (const t of this.results().exec<{ id: string; call: string }>("SELECT id, call FROM results WHERE call IS NOT NULL").toArray()) {
        if (!running.has(t.call)) this.complete(t.id, gone)
      }
      return
    }
    if (!Array.isArray(tasks)) return
    const has = ids(tasks)
    const body = { error: { code: "task_lost", message: TASK_LOST_MESSAGE } }
    for (const [id, t] of this.tasks) {
      if (t.completed || has.has(id)) continue
      this.tasks.set(id, { status: 410, body, completed: true })
      this.write(this.ctx.storage.put(`k:${id}`, { status: 410, completed: true, body: new TextEncoder().encode(JSON.stringify(body)) } satisfies StoredTask))
    }
  }

  // The questions agents asked the person: one the app took and no longer names (has) was lost with the app that asked
  // it, and nobody would answer it; one it hasn't taken yet goes on, the app hears of it now. All of them end when the
  // app no longer shows messages.
  private endLostQuestions(has: Set<string> | null): void {
    const open = this.results().exec<{ id: string }>("SELECT id FROM results WHERE via = ? AND status IS NULL", ASK_VIA).toArray()
    if (!open.length || (this.reg!.messages && !has)) return
    const key = this.reg!.messages ? this.appMessageKey() : null
    const coming = new Set(key ? this.messages!.unreadBy(APP_READER, key).map(({ said }) => said.ask?.id) : [])
    for (const { id } of open) if (!coming.has(id) && !(this.reg!.messages && has!.has(id))) this.complete(id, errorResult("task_lost", QUESTION_LOST_MESSAGE, 410))
  }

  // Ends the session from a socket that proves the secret (the app went away
  // and wants its links dead now rather than when the hold runs out).
  private handleEnd(c: Connection, msg: EndFrame): void {
    this.clearDeadline(c)
    if (!this.checkSecret(msg.sessionId, msg.secret)) {
      sendTo(c, { type: "end_reply", ok: false, error: { code: "resume_failed", message: "unknown session or bad secret" } })
      try { c.close(4401, "end rejected") } catch {}
      return
    }
    this.endSession(1000, "session ended")
    sendTo(c, { type: "end_reply", ok: true })
    try { c.close(1000, "session ended") } catch {}
  }

  // Replace the registration (memory + storage).
  private setRegistration(r: Registration): void {
    this.reg = r
    this.indexTools()
    const json = JSON.stringify(r)
    if (json === this.regJson) return
    const meta = this.meta!
    const n = Math.max(1, Math.ceil(json.length / REG_CHUNK_CHARS))
    const entries: Record<string, unknown> = {}
    for (let i = 0; i < n; i++) entries[`r:${i}`] = json.slice(i * REG_CHUNK_CHARS, (i + 1) * REG_CHUNK_CHARS)
    const stale: string[] = []
    for (let i = n; i < meta.regChunks; i++) stale.push(`r:${i}`)
    this.meta = { ...meta, regChunks: n }
    entries.m = this.meta
    const keys = Object.keys(entries)
    for (let i = 0; i < keys.length; i += STORAGE_BATCH) {
      const batch: Record<string, unknown> = {}
      for (const k of keys.slice(i, i + STORAGE_BATCH)) batch[k] = entries[k]
      this.write(this.ctx.storage.put(batch))
    }
    for (let i = 0; i < stale.length; i += STORAGE_BATCH) this.write(this.ctx.storage.delete(stale.slice(i, i + STORAGE_BATCH)))
    this.regJson = json
  }

  private indexTools(): void {
    this.toolByRoute.clear()
    for (const t of this.reg?.tools ?? []) this.toolByRoute.set(`${t.method} ${t.path}`, t)
  }

  // Replaces the tool list (and agents.md, if the frame has one) on a live
  // session, so the same agent URLs serve the new tools. Validated exactly
  // like register; unlike register, a bad frame is answered with an error and
  // changes nothing, so the session keeps working with its current tools.
  // Calls already forwarded to the app are unaffected.
  private handleUpdateTools(msg: UpdateToolsFrame): void {
    if (typeof msg.id !== "string") return
    const reply = (r: Omit<UpdateToolsReplyFrame, "type" | "id">): void => { this.send({ type: "update_tools_reply", id: msg.id, ...r }) }
    if (msg.agentsMd !== undefined) {
      const md = validateAgentsMd(msg.agentsMd)
      if (md) return reply({ ok: false, error: { code: md.code, message: md.message } })
    }
    if (!Array.isArray(msg.tools)) {
      return reply({ ok: false, error: { code: "protocol_error", message: "tools must be an array" } })
    }
    const v = validateTools(msg.tools, !!this.reg!.messages)
    if (!v.ok) return reply({ ok: false, error: { code: v.error.code, message: v.error.message } })
    this.setRegistration({ ...this.reg!, tools: v.tools, ...(msg.agentsMd !== undefined ? { agentsMd: msg.agentsMd } : {}) })
    reply({ ok: true })
    if (this.debug) console.log(`[DO] update_tools sessionId=${this.sessionId} tools=${this.reg!.tools.length}`)
  }

  // ── Mint / Revoke / List agent-tokens ─────────────────────────────

  // The sealing key, held only while the app's socket is open.
  private tokenKey(): string | null {
    return (this.appWs && stateOf(this.appWs)?.key) || null
  }

  private handleMint(msg: { id: string; label: string }): void {
    if (this.tokens.size >= MAX_TOKENS_PER_SESSION) {
      this.send({ type: "mint_agent_token_reply", id: msg.id, ok: false, error: { code: "too_many_tokens" } })
      return
    }
    const key = this.tokenKey()
    if (!key) {
      this.send({ type: "mint_agent_token_reply", id: msg.id, ok: false, error: { code: "internal_error" } })
      return
    }
    const verifier = generateVerifier()
    const token = makeAgentToken(this.sessionId, verifier)
    const url = `__BASE__/v1/t/${token}/agents.md`  // SDK rewrites __BASE__ to actual host
    const label = typeof msg.label === "string" ? msg.label.slice(0, 256) : ""
    const messageKey = this.meta?.messageKey ? openToken(this.meta.messageKey, messageWrapKey(key)) : null
    const stored: StoredToken = { label, mintedAt: Date.now(), sealed: sealToken(token, key), ...(messageKey ? { messageKey: sealToken(messageKey, messageWrapKey(verifier)) } : {}) }
    const id = verifierId(verifier)
    this.tokens.set(id, stored)
    this.write(this.ctx.storage.put(`t:${id}`, stored))
    const reply: MintAgentTokenReplyFrame = {
      type: "mint_agent_token_reply",
      id: msg.id,
      ok: true,
      token,
      url,
      label,
      expiresAt: null,
    }
    this.send(reply)
  }

  // LINK_CALLS_PER_SEC (average) with bursts of LINK_CALL_BURST per link. Takes
  // one call from the link's bucket: 0 if it was there, else the seconds until
  // one is.
  private linkWait(linkId: string): number {
    const rate = parseFloat(this.env.LINK_CALLS_PER_SEC || "0")
    if (!(rate > 0)) return 0
    const burst = Math.max(1, parseInt(this.env.LINK_CALL_BURST || "0", 10) || Math.ceil(rate))
    const now = Date.now()
    const b = this.linkBuckets.get(linkId) ?? { tokens: burst, at: now }
    b.tokens = Math.min(burst, b.tokens + ((now - b.at) / 1000) * rate)
    b.at = now
    this.linkBuckets.set(linkId, b)
    if (b.tokens >= 1) {
      b.tokens -= 1
      return 0
    }
    return Math.max(1, Math.ceil((1 - b.tokens) / rate))
  }

  private revoke(verifier: string): boolean {
    const id = verifierId(verifier)
    if (!this.tokens.delete(id)) return false
    this.linkBuckets.delete(id)
    this.subs?.end(id, failure("Forbidden", "this link was revoked").error)
    this.messages?.revoked(id)
    this.write(this.ctx.storage.delete(`t:${id}`))
    return true
  }

  private handleRevoke(msg: { id: string; token: string }): void {
    const parsed = typeof msg.token === "string" ? parseAgentToken(msg.token) : null
    const revoked = !!parsed && parsed.sessionId === this.sessionId && this.revoke(parsed.verifier)
    const reply: RevokeAgentTokenReplyFrame = {
      type: "revoke_agent_token_reply",
      id: msg.id,
      ok: revoked,
    }
    this.send(reply)
  }

  private handleList(msg: { id: string }): void {
    const key = this.tokenKey()
    const tokens: ListAgentTokensReplyFrame["tokens"] = []
    for (const t of this.tokens.values()) {
      const token = key ? openToken(t.sealed, key) : null
      if (token) tokens.push({ token, url: `__BASE__/v1/t/${token}/agents.md`, label: t.label, mintedAt: t.mintedAt })
    }
    const reply: ListAgentTokensReplyFrame = {
      type: "list_agent_tokens_reply",
      id: msg.id,
      tokens,
    }
    this.send(reply)
  }

  // ── Tool call correlation ─────────────────────────────────────────

  private handleToolReply(msg: ToolReplyFrame): void {
    const p = this.pending.get(msg.id)
    if (!p) {
      if (this.db) this.lateReply(msg)
      else if (this.debug) console.log("[DO] tool_reply with unknown id:", msg.id)
      return
    }
    clearTimeout(p.timer)
    this.pending.delete(msg.id)

    if (msg.status === 202 && msg.taskId) {
      // Async: app reports the call started; agent should poll /_as_tasks/<id>.
      // Validate the taskId shape and cap the per-session task count before
      // accepting — both are app-controlled inputs that otherwise grow the
      // session without bound.
      if (typeof msg.taskId !== "string" || !TASK_ID_RE.test(msg.taskId)) {
        p.resolve(errorResponse("protocol_error", "invalid taskId (use [A-Za-z0-9_-]{1,64})", 502))
        return
      }
      this.purgeResults()
      if (this.unreadTasks() >= MAX_TASKS_PER_SESSION) {
        p.resolve(errorResponse("too_many_tasks", `max ${MAX_TASKS_PER_SESSION} pending tasks per session`, 503))
        return
      }
      if (this.db) {
        if (this.results().exec("SELECT 1 FROM results WHERE id = ?", msg.taskId).toArray().length) {
          p.resolve(errorResponse("protocol_error", "taskId already in use in this session", 502))
          return
        }
        this.results().exec("INSERT INTO results (id, task, expires, link_id) VALUES (?, 1, ?, ?)", msg.taskId, Date.now() + this.resultKeepMs(), p.linkId)
      } else {
        this.tasks.set(msg.taskId, { status: 0, body: undefined, completed: false })
        this.write(this.ctx.storage.put(`k:${msg.taskId}`, { status: 0, completed: false } satisfies StoredTask))
      }
      // x-as-task marks a real async start (the agent polls /_as_tasks/<id>),
      // as opposed to an app's own reply that happens to be a 202 with a taskId.
      p.resolve(new Response(JSON.stringify({ taskId: msg.taskId }), {
        status: 202,
        headers: { "content-type": "application/json; charset=utf-8", "x-as-task": msg.taskId },
      }))
      return
    }

    p.resolve(toolResult(msg.status, msg.body, msg.headers))
  }

  private handleTaskComplete(taskId: string, status: number, body: unknown, headers?: Record<string, string>): void {
    // task_complete is fire-and-forget (no reply frame), so unhealthy frames
    // are dropped silently with a debug-log breadcrumb. The protections below
    // prevent a hostile or buggy app from preloading the tasks Map with
    // arbitrary keys, oversized bodies, or invalid status codes.
    if (typeof taskId !== "string" || !TASK_ID_RE.test(taskId)) {
      if (this.debug) console.log("[DO] task_complete dropped: invalid taskId shape")
      return
    }
    if (this.db) {
      // The app's own task, or a relay-made one it answered 202 for (via).
      const task = this.results().exec<{ id: string }>("SELECT id FROM results WHERE task = 1 AND status IS NULL AND call IS NULL AND (id = ? OR via = ?)", taskId, taskId).toArray()[0]
      const contentType = extractContentType(headers)
      if (!task || !Number.isInteger(status) || status < 200 || status > 599 || (contentType?.length ?? 0) > MAX_TASK_CONTENT_TYPE_CHARS) {
        if (this.debug) console.log("[DO] task_complete dropped: not pending, or a bad status or content-type:", taskId)
        return
      }
      this.complete(task.id, this.storable(toolResult(status, body, headers)))
      return
    }
    // Only UPDATE an existing pending task — we never create entries here.
    // Combined with the cap on the 202 path, the Map size is bounded.
    if (!this.tasks.has(taskId)) {
      if (this.debug) console.log("[DO] task_complete dropped: taskId not pending:", taskId)
      return
    }
    // A result is final. The shell and Blender resend recent answers after a
    // reconnect; replacing one would lose its read marker (and its slot).
    if (this.tasks.get(taskId)!.completed) {
      if (this.debug) console.log("[DO] task_complete dropped: already completed:", taskId)
      return
    }
    if (typeof status !== "number" || !Number.isInteger(status) || status < 200 || status > 599) {
      if (this.debug) console.log("[DO] task_complete dropped: invalid status:", status)
      return
    }
    let serialized: Uint8Array
    try {
      serialized = new TextEncoder().encode(JSON.stringify(body ?? null))
    } catch {
      if (this.debug) console.log("[DO] task_complete dropped: body not JSON-serializable")
      return
    }
    if (serialized.byteLength > MAX_TASK_BODY_BYTES) {
      // Not dropped: the agent would poll "still running" forever. It gets
      // the reason as the task's result instead.
      if (this.debug) console.log(`[DO] task_complete too large: body ${serialized.byteLength} > ${MAX_TASK_BODY_BYTES} bytes`)
      status = 413
      body = { error: { code: "result_too_large", message: `The app's result was ${serialized.byteLength} bytes; async results are capped at ${MAX_TASK_BODY_BYTES / 1024} KiB. Ask for less, or fetch it in parts.` } }
      serialized = new TextEncoder().encode(JSON.stringify(body))
      headers = undefined
    }
    const contentType = extractContentType(headers)
    if (contentType !== undefined && contentType.length > MAX_TASK_CONTENT_TYPE_CHARS) {
      if (this.debug) console.log("[DO] task_complete dropped: content-type too long")
      return
    }
    this.tasks.set(taskId, { status, body, completed: true, contentType })
    const stored: StoredTask = { status, completed: true, body: serialized, ...(contentType !== undefined ? { contentType } : {}) }
    this.write(this.ctx.storage.put(`k:${taskId}`, stored))
  }

  // ── HTTP entry ────────────────────────────────────────────────────

  async onRequest(req: Request): Promise<Response> {
    let res = await this.answerRequest(req)
    // Any reply on a link says how many messages wait for its agent.
    const [, , , token = "", ...path] = new URL(req.url).pathname.split("/")
    const verifier = this.meta && this.hasMessages() ? parseAgentToken(token)?.verifier : null
    if (!verifier) return res
    const linkId = verifierId(verifier)
    // On the app's own replies (a call's, a finished task's), the messages themselves.
    const first = path[0] ?? ""
    const own = first !== "" && !["agents.md", "tools.json", "say", "read"].includes(first) && (!first.startsWith("_as_") || first === "_as_tasks")
    if (this.reg?.messages && own) res = await this.withMessages(res, verifier, linkId)
    const unread = res.status < 400 ? this.messages!.unread(linkId) : 0
    if (unread) res.headers.set("x-as-unread", String(unread))
    return res
  }

  private async answerRequest(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const pathname = url.pathname

    // Debug-only inner paths from worker.ts. Token validation does not apply
    // (the paths don't follow /v1/t/<token>/...).
    if (this.debug && pathname.startsWith("/_as_debug/")) return this.handleDebug(url)

    // Strip the routing prefix `/v1/t/<token>` to get the user-facing path.
    // Worker entry already validated the token format and routed here.
    if (pathname === NEW_LINK_PATH) return this.startLink(url.searchParams.has("provider"))
    const m = pathname.match(/^\/v1\/t\/[^/]+(\/.*)?$/)
    const userPath = m?.[1] ?? "/"

    // App-offline check FIRST — with no session registered, every request
    // returns the same code regardless of token validity. Avoids leaking
    // session-lifecycle info ("does this token exist anywhere?"). While a
    // dropped app's session is held for resume, tokens are still checked and
    // the relay-served paths keep working; tool calls get 503 below.
    if (this.meta === null || this.reg === null) {
      return errorResponse("app_offline", APP_OFFLINE_MESSAGE, 503)
    }

    // Token verifier check — re-parse and check against the session's tokens.
    const tokenMatch = pathname.match(/^\/v1\/t\/([^/]+)\//)
    if (!tokenMatch) return errorResponse("not_found", "malformed url", 404)
    const tokenStr = tokenMatch[1]!
    const parsed = parseAgentToken(tokenStr)
    if (!parsed || parsed.sessionId !== this.sessionId) {
      return errorResponse("token_invalid", "token format or session mismatch", 401)
    }
    const linkId = verifierId(parsed.verifier)
    if (!this.tokens.has(linkId)) {
      return errorResponse("token_invalid", "agent-token unknown or revoked", 401)
    }
    // The second half of a waiting read (worker.ts) was counted with the first.
    const again = req.headers.has(READ_AGAIN_HEADER)
    const waitS = again ? 0 : this.linkWait(linkId)
    if (waitS > 0) {
      return errorResponse("rate_limited", `too many calls on this link; retry in ${waitS} s`, 429, { "retry-after": String(waitS) })
    }
    if (!again && !(await this.calls.take())) {
      const left = busySeconds()
      return errorResponse("rate_limited", `the relay is busy: too many agent requests right now; retry in ${left} s`, 429, { "retry-after": String(left) })
    }

    // The worker already buffered (and capped) the body, so returning above
    // without reading it is safe; read it only once the token is known good.
    const file = userPath === FILES_PATH && req.method === "POST" ? await req.arrayBuffer() : null
    const body = file ? "" : await req.text()
    if (this.debug) await new Promise((r) => setTimeout(r, Number(req.headers.get("x-as-debug-delay")) || 0))
    // The session may have ended, or the link been revoked, during the awaits above.
    if (this.meta === null || this.reg === null) return errorResponse("app_offline", APP_OFFLINE_MESSAGE, 503)
    const link = this.tokens.get(linkId)
    if (!link) return errorResponse("token_invalid", "agent-token unknown or revoked", 401)
    // RFC 7240 preferences (SQLite-backed objects): respond-async,
    // return=link, return=representation, images=link.
    const prefer = new Set((req.headers.get("prefer") ?? "").split(",").map((p) => p.split(";")[0]!.trim().toLowerCase()))
    const base = `${url.origin}/v1/t/${tokenStr}`

    // Reserved meta paths
    if (userPath === "/agents.md") {
      const appMd = this.meta.link ? "" : this.reg.agentsMd || ""
      // Prepend the calling contract unless the app's own doc already ships
      // it. hasFrameworkContract checks for the explicit marker
      // (FRAMEWORK_CONTRACT_MARKER, emitted by defaultAgentsMd) first and
      // falls back to a "tools.json" substring match for legacy / hand-
      // written docs.
      const md = this.meta.link?.provider ? providerAgentsMd(base, url.origin, tokenStr) : this.meta.link ? linkAgentsMd(base, !!link.creator, this.inviter(parsed.verifier, link)) : hasFrameworkContract(appMd) ? appMd : FRAMEWORK_PREAMBLE + appMd
      // The relay's own note, last (production: a free public service, don't abuse it).
      const note = this.env.AGENTS_MD_NOTE?.trim()
      const said = this.hasMessages() && !this.meta.link ? `${md.replace(/\s+$/, "")}\n\n## ${this.reg.messages ? "Messages" : "Other agents"}\n\n${this.reg.messages ? PERSON_MESSAGES_NOTE : MESSAGES_NOTE}\n` : md
      const body = note ? `${said.replace(/\s+$/, "")}\n\n---\n\n_${note}_\n` : said
      return new Response(body, {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "x-content-type-options": "nosniff",
        },
      })
    }
    if (userPath === "/tools.json") {
      const body = {
        version: "1.0",
        app: {
          id: this.reg.appId,
          name: this.reg.appId,
          description: this.reg.appDescription,
        },
        tools: (this.meta.link?.provider ? PROVIDER_TOOLS : this.meta.link ? linkTools(!!link.creator) : [...this.reg.tools, ...(!this.hasMessages() ? [] : this.reg.messages ? PERSON_MESSAGE_TOOLS : MESSAGE_TOOLS)] as ToolDef[]).map((t: ToolDef) => ({
          method: t.method,
          path: t.path,
          description: t.description,
          ...(t.input_schema !== undefined ? { input_schema: t.input_schema } : {}),
        })),
      }
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-content-type-options": "nosniff",
        },
      })
    }
    const wantLink = prefer.has("return=link")
    const inline = prefer.has("return=representation")
    const images = prefer.has("images=link")
    if (userPath.startsWith("/_as_tasks/")) {
      const taskId = userPath.slice("/_as_tasks/".length)
      if (this.db) return this.serveStored(taskId, true, base, this.linkMessageKey(link, parsed.verifier), wantLink || url.searchParams.get("as") === "link", inline, images)
      this.purgeResults()
      const task = this.tasks.get(taskId)
      // x-as-task-state tells the relay's own answers apart from the app's
      // result (which can be any status, 202 and 404 included); /mcp reads it.
      if (!task) return errorResponse("not_found", "task unknown", 404, { "x-as-task-state": "unknown" })
      if (!task.completed) return taskPending(taskId, undefined, this.awayMs())
      // Honor the content-type the app set when it called task_complete
      // (carried through PendingTask.contentType), same as the sync path.
      const resp = buildToolResponse(
        task.status,
        task.body ?? null,
        task.contentType ? { "content-type": task.contentType } : undefined,
      )
      resp.headers.set("x-as-task-state", "done")
      // Delivered: the slot is freed for the cap (read results don't count),
      // and the result stays readable for RESULT_READ_KEEP_MS for a repeated poll.
      if (!task.readAt) {
        task.readAt = Date.now()
        const body = new TextEncoder().encode(JSON.stringify(task.body ?? null))
        this.write(this.ctx.storage.put(`k:${taskId}`, { status: task.status, completed: true, body, readAt: task.readAt, ...(task.contentType !== undefined ? { contentType: task.contentType } : {}) } satisfies StoredTask))
      }
      return resp
    }
    if (this.hasMessages() && userPath === FILES_PATH) return file ? this.takeFile(req, file, this.linkMessageKey(link, parsed.verifier)) : errorResponse("not_found", `use POST ${FILES_PATH}`, 405, { allow: "POST" })
    if (this.hasMessages() && userPath.startsWith(`${FILES_PATH}/`)) return this.serveStored(userPath.slice(FILES_PATH.length + 1), false, base, this.linkMessageKey(link, parsed.verifier), false)
    if (this.db && userPath.startsWith("/_as_results/")) return this.serveStored(userPath.slice("/_as_results/".length), false, base, this.linkMessageKey(link, parsed.verifier), false)
    if (userPath === "/_as_feedback") return saveFeedback(req, this.env, body, { app: this.reg.appId, linkLabel: link.label })
    if (userPath.startsWith("/_as_") && !userPath.startsWith("/_as_events/") && userPath !== SEAL_KEY_PATH && userPath !== AI_PATH) {
      return errorResponse("not_found", "unknown internal path", 404)
    }

    // CSRF defense on the user-tool surface. Tool paths run user-defined
    // handlers and can have arbitrary side effects, so a browser-initiated
    // cross-site request to one is a CSRF attempt. Browsers always send
    // Sec-Fetch-Site (Forbidden Header — JS can't spoof it); non-browser
    // HTTP clients (curl, Python requests, Node fetch, server-side AI
    // runtimes) don't send it. Block anything other than "none" (which is
    // user-initiated navigation: address-bar paste, bookmark, link from
    // a non-web context like a desktop app or terminal).
    //
    // Read-only meta paths (/agents.md, /tools.json, /_as_tasks/<id>) are
    // matched above and bypass this check — they're served by the relay
    // (no user code), have no side effects, and clicking the URL from
    // Gmail / web chat to "preview" is a normal user flow we want to
    // keep working.
    const sfs = req.headers.get("sec-fetch-site")
    if (sfs && sfs !== "none") {
      return errorResponse("csrf_denied", "tool calls not allowed from browser context", 403)
    }

    // Events (/mcp's task.completed): served while the app is away too, like the task results they're about.
    if (userPath.startsWith("/_as_events/")) {
      return req.method === "POST" ? this.handleEvents(userPath.slice("/_as_events/".length), body, linkId, url.host) : errorResponse("not_found", "POST only", 405, { allow: "POST" })
    }

    // The relay's own: also while the app is away.
    if ((userPath === SAY_PATH || userPath === READ_PATH) && this.hasMessages()) return this.handleMessages(req, url, body, parsed.verifier, linkId, link)
    if (userPath === AI_PATH && !this.meta.link?.provider) return errorResponse("not_allowed", "This key is an Agent Socket link for something else, not for AI requests. Ask your agent to be your AI provider with Agent Socket: it makes the right one.", 403)
    if (this.meta.link) return (this.meta.link.provider ? this.handleProvider(req, userPath, body) : null) ?? this.handleLink(req, userPath, url.origin, parsed.verifier, link) ?? errorResponse("not_found", `no tool for ${req.method} ${userPath}: this link has no app, only ${this.meta.link.provider ? "an app's AI requests" : "messages"} (see /tools.json)`, 404)

    // The app dropped and may resume while the session is held.
    if (!this.appWs) {
      const away = this.meta.detachedAt !== null ? ` (offline for ${formatDuration(Date.now() - this.meta.detachedAt)})` : ""
      return errorResponse(
        "app_offline",
        `The app is reconnecting${away}. Retry in a few seconds. If it stays offline, ask the user to check that the app is open and online; this link keeps working once it reconnects.`,
        503,
        { "retry-after": RECONNECTING_RETRY_AFTER_S },
      )
    }

    // User tool call
    if (this.pending.size >= MAX_INFLIGHT) {
      return errorResponse("too_many_inflight", `max ${MAX_INFLIGHT} concurrent calls`, 429)
    }

    const method = req.method.toUpperCase()
    // GET /_as_seal_key goes to every app: the SDK answers it with the app's public key.
    if (!this.toolByRoute.has(`${method} ${userPath}`) && !(method === "GET" && userPath === SEAL_KEY_PATH)) {
      return errorResponse("not_found", `no tool for ${method} ${userPath}`, 404)
    }

    const id = crypto.randomUUID()
    const headers: Record<string, string> = {}
    // Forward content-type and the agent's own X-* headers, but not the
    // proxy headers Cloudflare adds (x-real-ip, x-forwarded-*): they carry the
    // agent's IP. cf-* never matches the x- rule.
    for (const [k, v] of req.headers.entries()) {
      const lk = k.toLowerCase()
      if (lk === "x-real-ip" || lk.startsWith("x-forwarded-")) continue
      if (lk === "content-type" || lk.startsWith("x-")) headers[lk] = v
    }

    // SQLite-backed: an unanswered call becomes a task after ASYNC_AFTER_MS,
    // or at once with Prefer: respond-async. Key-value-backed: 504 after
    // MAX_SYNC_TOOL_MS, and a later reply is dropped.
    const respondAsync = prefer.has("respond-async")
    if (this.db && respondAsync) {
      this.purgeResults()
      if (this.unreadTasks() >= MAX_TASKS_PER_SESSION) return errorResponse("too_many_tasks", `max ${MAX_TASKS_PER_SESSION} pending tasks per session`, 503)
    }
    const waitMs = this.db ? (respondAsync ? 0 : ASYNC_AFTER_MS) : parseInt(this.env.MAX_SYNC_TOOL_MS || String(DEFAULT_SYNC_TOOL_MS), 10)
    const promise = new Promise<Response | StoredResult>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolve(this.db ? this.startRelayTask(id, respondAsync, wantLink, linkId) : errorResponse("tool_timeout", `tool exceeded ${waitMs}ms`, 504))
      }, waitMs)
      this.pending.set(id, { resolve, timer, linkId })
    })

    // Send the tool_call; if send() fails (WS closed mid-flight), reject the
    // pending entry immediately rather than waiting for the timeout.
    const sent = this.send({
      type: "tool_call",
      id,
      method,
      path: userPath,
      body,
      headers,
      link: { label: link.label, mintedAt: link.mintedAt },
    })
    if (!sent) {
      const p = this.pending.get(id)
      if (p) {
        clearTimeout(p.timer)
        this.pending.delete(id)
        p.resolve(errorResponse("app_offline", "WS unavailable mid-call", 503))
      }
    }

    const out = await promise
    return out instanceof Response ? out : this.answer(out, base, this.linkMessageKey(link, parsed.verifier), wantLink, inline, images)
  }

  // ── Debug (DEBUG=1 only; worker.ts forwards /_debug/<op>/<sessionId>) ──

  private async handleDebug(url: URL): Promise<Response> {
    const op = url.pathname.slice("/_as_debug/".length)
    if (op === "kill-ws") {
      // Close the app socket, leaving the session resumable (?hold=<ms>
      // overrides RESUME_GRACE_MS for this drop); ?end=1 ends the session
      // instead, as if the hold had run out.
      const hold = url.searchParams.get("hold")
      if (url.searchParams.get("end") === "1") this.endSession(1011, "killed by debug endpoint")
      else if (this.appWs) this.detachApp(1011, "killed by debug endpoint", hold ? parseInt(hold, 10) : undefined)
      return new Response("ok", { status: 200 })
    }
    if (op === "state") {
      // What this object holds, without any secret material.
      const keys = [...(await this.ctx.storage.list()).keys()]
      let autoResponseAt: number | null = null
      try { autoResponseAt = this.appWs ? this.ctx.getWebSocketAutoResponseTimestamp(this.appWs)?.getTime() ?? null : null } catch {}
      return Response.json({
        session: this.meta !== null,
        appConnected: !!this.appWs,
        lastFrameAt: this.appWs ? stateOf(this.appWs)?.seenAt ?? null : null,
        autoResponseAt,
        heldUntil: this.meta?.heldUntil ?? null,
        alarm: await this.ctx.storage.getAlarm(),
        tokens: this.tokens.size,
        tasks: this.tasks.size,
        // Rows of the results table (SQLite-backed), without making it.
        results: this.db?.exec<{ n: number }>("SELECT count(*) AS n FROM sqlite_master WHERE name = 'results'").one().n
          ? this.db.exec<{ n: number }>("SELECT count(*) AS n FROM results").one().n
          : null,
        messages: this.messages?.stored() ?? null,
        storageKeys: keys,
      })
    }
    if (op === "evict") {
      // Reset the object as an eviction or relay restart would: memory gone,
      // sockets dropped, storage and alarm kept.
      this.ctx.abort("evicted by debug endpoint")
    }
    return errorResponse("not_found", "unknown debug op", 404)
  }

  // ── Helpers ───────────────────────────────────────────────────────

  private send(frame: Frame): boolean {
    return this.appWs ? sendTo(this.appWs, frame) : false
  }
}

// Close a socket from onConnect (only reached when two upgrades race past
// fetch()'s check). Closed a tick later so the 101 response goes out first.
function rejectSocket(c: Connection, code: number, reason: string): void {
  setTimeout(() => {
    try { c.close(code, reason) } catch {}
  }, 0)
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s} s`
  if (s < 90 * 60) return `${Math.round(s / 60)} min`
  return `${Math.round(s / 3600)} h`
}

function sendTo(c: Connection, frame: Frame): boolean {
  try {
    c.send(JSON.stringify(frame))
    return true
  } catch {
    return false
  }
}

// Validates a register (or resume) frame's app-id, agentsMd and tools.
function validateRegistration(msg: RegisterFrame | ResumeFrame): { ok: true; registration: Registration } | { ok: false; error: RegistrationError } {
  // app-id is a free-form label shown in tools.json, not a credential:
  // any app can claim any id, so there's nothing to look up.
  if (typeof msg.appId !== "string" || !APP_ID_RE.test(msg.appId)) {
    return validationFailure("invalid_app_id", "use [A-Za-z0-9_.-]{1,64}", 4001, "invalid app_id")
  }
  const md = validateAgentsMd(msg.agentsMd)
  if (md) return { ok: false, error: md }
  if (msg.tools !== undefined && !Array.isArray(msg.tools)) {
    return validationFailure("protocol_error", "tools must be an array", 4400, "invalid tools")
  }
  const v = validateTools(msg.tools ?? [], msg.messages === true)
  if (!v.ok) return v
  return {
    ok: true,
    registration: {
      appId: msg.appId,
      appDescription: typeof msg.appDescription === "string" ? msg.appDescription.slice(0, 1024) : "",
      agentsMd: msg.agentsMd,
      tools: v.tools,
      ...(msg.messages === true ? { messages: true as const } : {}),
    },
  }
}

function validationFailure(code: string, message: string | undefined, closeCode: number, closeReason: string) {
  return { ok: false as const, error: { code, message, closeCode, closeReason } }
}

// null when valid. Shared by register, resume and update_tools.
function validateAgentsMd(agentsMd: unknown): RegistrationError | null {
  if (typeof agentsMd !== "string" || agentsMd.length > MAX_AGENTS_MD_BYTES) {
    return validationFailure("agents_md_too_large", undefined, 4413, "agents.md too large").error
  }
  return null
}

// Validates and normalizes a tool list. Shared by register, resume and update_tools.
// messages: the relay's own /say and /read are on, so the app can't have them.
function validateTools(input: unknown[], messages: boolean): { ok: true; tools: ToolDef[] } | { ok: false; error: RegistrationError } {
  const tools: ToolDef[] = []
  const seen = new Set<string>()
  for (const raw of input) {
    const t = raw as Partial<ToolDef> | null
    if (!t || typeof t !== "object"
      || (t.method !== undefined && typeof t.method !== "string")
      || (t.description !== undefined && typeof t.description !== "string")) {
      return validationFailure("protocol_error", "each tool needs a path and string method/description", 4400, "invalid tool")
    }
    const path = t.path
    const method = (t.method ?? "POST").toUpperCase()
    if (typeof path !== "string" || !TOOL_PATH_RE.test(path)) {
      return validationFailure("reserved_path", `invalid path: ${path}`, 4400, "invalid tool path")
    }
    // Reserve both the exact meta paths AND any path that shadows them
    // as a prefix (e.g. `/agents.md/x`, `/tools.jsonx`). Belt-and-suspenders
    // against future meta-routing changes (e.g. `/agents.md/<lang>`) that
    // would otherwise let a previously-registered tool become invokable
    // from a Sec-Fetch-Site: none user-paste expecting to read a doc.
    const lowerPath = path.toLowerCase()
    const isReserved = RESERVED_PATHS.has(path)
      || path.startsWith(`/${RESERVED_PREFIX}`)
      || lowerPath === "/agents.md" || lowerPath.startsWith("/agents.md/")
      || lowerPath === "/tools.json" || lowerPath.startsWith("/tools.json/")
      || (messages && (path === SAY_PATH || path === READ_PATH))
    if (isReserved) {
      return validationFailure("reserved_path", `path is reserved: ${path}`, 4400, "reserved path")
    }
    const key = `${method} ${path}`
    if (seen.has(key)) {
      return validationFailure("protocol_error", `duplicate tool: ${key}`, 4400, "duplicate tool")
    }
    seen.add(key)
    tools.push({
      method,
      path,
      description: t.description ?? "",
      ...(t.input_schema !== undefined ? { input_schema: t.input_schema } : {}),
    })
  }
  return { ok: true, tools }
}

// ────────────────────────────────────────────────────────────────────
// Response builders honoring handler-supplied content-type.
//
// v0 contract: handler can declare a content-type via `headers` on its
// tool_reply / task_complete frame. The relay sends the body verbatim
// only when (a) the declared content-type is present AND (b) `body` is
// a string. Anything else (object body, undefined body, missing header)
// falls back to JSON-encoding with `application/json; charset=utf-8`.
//
// Bytes (ArrayBuffer/Uint8Array) are NOT supported in v0 — the wire
// frame is JSON-encoded and binary doesn't round-trip cleanly. Future
// work: add an explicit `bodyEncoding: "base64"` field, or move binary
// onto a separate WS frame type.
// ────────────────────────────────────────────────────────────────────

function extractContentType(headers: Record<string, string> | undefined): string | undefined {
  if (!headers || typeof headers !== "object") return undefined
  // Case-insensitive lookup so handlers can use "Content-Type" or "content-type".
  for (const [k, v] of Object.entries(headers)) {
    if (typeof v === "string" && k.toLowerCase() === "content-type") return v
  }
  return undefined
}

// Content-types a browser will execute script in. An app's tool/task response
// is served from the relay's own origin (agentsocket.dev) and the meta/task
// surfaces are reachable by a plain browser GET, so we must never hand back
// app-controlled markup that runs as HTML/SVG-script on our origin. These get
// downgraded to text/plain (the body is still returned, just inert), as is
// any *+xml type. APP_RESPONSE_CSP is the backstop for anything that slips by.
const APP_RESPONSE_CSP = "sandbox; default-src 'none'"
const SCRIPT_CAPABLE_TYPES = new Set([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
])

// The app's reply as the relay serves it. A string body with a content-type
// is sent as is, but script-capable types are neutralized (XSS on our origin);
// anything else is JSON.
function toolResult(status: number, body: unknown, headers?: Record<string, string>): StoredResult {
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    return errorResult("protocol_error", "app replied with an invalid status (use 200-599)", 502)
  }
  const contentType = extractContentType(headers)
  if (contentType && typeof body === "string") {
    const essence = contentType.split(";")[0]!.trim().toLowerCase()
    const safeType = SCRIPT_CAPABLE_TYPES.has(essence) || essence.endsWith("+xml")
      ? "text/plain; charset=utf-8"
      : contentType
    return { status, contentType: safeType, body: utf8(body) }
  }
  return { status, contentType: "application/json; charset=utf-8", body: utf8(body !== undefined ? JSON.stringify(body) : "") }
}

// A file's content type as its agent gave it, script-capable ones neutralized as above. curl's default for a body (a
// form) says nothing about the file.
function fileType(given: string | null): string {
  const type = given?.trim() ?? ""
  const essence = type.split(";")[0]!.trim().toLowerCase()
  if (type.length > MAX_TASK_CONTENT_TYPE_CHARS || !/^[\w.+-]+\/[\w.+-]+$/.test(essence) || essence === "application/x-www-form-urlencoded") return "application/octet-stream"
  return SCRIPT_CAPABLE_TYPES.has(essence) || essence.endsWith("+xml") ? "text/plain; charset=utf-8" : type
}

// task.completed's payload: the id `call` returned (task_result's task_id) and the call's HTTP status.
const taskEventData = (task: string, status: number): { [k: string]: Json } => ({ task_id: task, status })
const SESSION_ENDED = failure("Forbidden", "this link's session has ended: ask the user for a new link")

function errorResult(code: ErrorCode, message: string, status: number): StoredResult {
  return { status, contentType: "application/json; charset=utf-8", body: utf8(JSON.stringify({ error: { code, message } })) }
}

function utf8(s: string): ArrayBuffer {
  return new TextEncoder().encode(s).buffer as ArrayBuffer
}

// A data URL's base64 (as mapImages matched it) → its bytes; empty if it isn't valid base64.
function base64Bytes(data: string): ArrayBuffer {
  let bin: string
  try { bin = atob(data) } catch { return new ArrayBuffer(0) }
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out.buffer
}

// JSON.parse, keeping the source text of each number and of each string that
// can't be an image (JSON.rawJSON, which workerd has), so a re-serialized
// result differs only where it was changed: no lost digits in a big integer,
// 1e400, -0 and 1.0 stay as they were, and so do a string's escapes.
const rawJSON = (JSON as unknown as { rawJSON?: (text: string) => Json }).rawJSON
function parseExact(text: string): Json {
  if (!rawJSON) return JSON.parse(text) as Json
  const keepSource = (_key: string, value: unknown, context?: { source?: string }) =>
    typeof context?.source === "string" && (typeof value === "number" || (typeof value === "string" && !value.startsWith("data:image/")))
      ? rawJSON(context.source) : value
  return JSON.parse(text, keepSource as (key: string, value: unknown) => unknown) as Json
}

// JSON by its content type (application/json, or a +json type).
function isJsonType(contentType: string): boolean {
  const essence = contentType.split(";")[0]!.trim().toLowerCase()
  return essence === "application/json" || essence.endsWith("+json")
}

// Never throws: an app reply that can't become a Response (a header value
// with a newline) must still resolve the agent's request. Always nosniff, so
// the browser can't sniff a safe type into HTML.
function resultResponse(r: StoredResult, headers?: Record<string, string>): Response {
  try {
    return new Response(r.body, {
      status: r.status,
      headers: {
        "content-type": r.contentType,
        "x-content-type-options": "nosniff",
        "content-security-policy": APP_RESPONSE_CSP,
        ...headers,
      },
    })
  } catch {
    return errorResponse("protocol_error", "app reply is not a valid HTTP response", 502)
  }
}

function buildToolResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return resultResponse(toolResult(status, body, headers))
}

// A stored result, answered as its URL. x-as-result tells it apart from an
// app's reply (/mcp reads it).
function linkResponse(base: string, id: string, status: number, contentType: string, bytes: number, expires: number, headers: Record<string, string>): Response {
  return new Response(JSON.stringify({ result_url: `${base}/_as_results/${id}`, status, content_type: contentType, bytes, expires_at: new Date(expires).toISOString() }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", "x-as-result": "link", ...headers },
  })
}

// A task still running. x-as-task-state tells the relay's own answers apart
// from the app's result (which can be any status, 202 included); /mcp reads it.
// awayMs: the app is away (held for a resume), so the task may never finish:
// the body and x-as-app say so, and the agent can tell the user rather than
// poll for as long as the session is held.
function taskPending(taskId: string, headers?: Record<string, string>, awayMs: number | null = null): Response {
  const away = awayMs === null ? {} : {
    app: "offline",
    offline_for_s: Math.round(awayMs / 1000),
    message: `The app is offline (for ${formatDuration(awayMs)}), so this task can finish only if the app reconnects. Tell the user: ask them to check that the app is open and online.`,
  }
  return new Response(JSON.stringify({ taskId, completed: false, ...away }), {
    status: 202,
    headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", "x-as-task-state": "pending", ...(awayMs === null ? {} : { "x-as-app": "offline" }), ...headers },
  })
}
