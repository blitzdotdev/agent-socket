// Public SDK types.

export interface Tool {
  /** HTTP method. Defaults to "POST" if omitted. */
  method?: string
  /**
   * URL path including the leading slash. Identifier and routing target.
   * In v0 must be static (no `:id` params).
   */
  path: string
  description: string
  /** Optional JSON Schema describing the request body. */
  input_schema?: unknown
  /**
   * Handler invoked when an agent calls this tool. Body is the agent's
   * raw HTTP body as a string — typically JSON; the handler should parse.
   */
  handler: ToolHandler
}

export interface ToolCallContext {
  method: string
  path: string
  body: string
  headers: Record<string, string>
  /**
   * The link the agent called through: the label it was minted with and when
   * (as listAgentTokens() reports them), so an app can tell its links apart.
   * Absent with relays older than this field, and for calls not made through a link.
   */
  link?: { label: string; mintedAt: number }
  /**
   * Say something to the other agents on the session, as the agent that made this call, for a tool that shows its words
   * to the person in its own way. Before the handler returns. Like `session.say()` otherwise.
   */
  say(text: string, opts?: { by?: string }): Promise<{ n: number }>
  /**
   * Seal a secret to the agent: encrypt it (RSA-OAEP, SHA-1) to the public
   * key the agent sent in the `x-as-seal-to` header, so it reaches the agent's
   * machine without entering its model's context or the relay in plaintext.
   * Answer with `{ sealed: await ctx.seal(secret) }`. At most 342 bytes of
   * UTF-8 (with the 3072-bit key the agent recipe makes). Rejects with a
   * SealError (`seal_required`, `seal_key_invalid`, `seal_too_large`), which
   * becomes a 400 with that code if the handler lets it through.
   */
  seal(secret: string): Promise<string>
  /**
   * Open a secret the agent sealed to this app's key (served to it at
   * `GET $BASE/_as_seal_key`, made on first use). Rejects with a SealError
   * (`unseal_failed`) when it doesn't decrypt: a 400 if let through.
   */
  unseal(sealed: string): Promise<string>
}

export type ToolResult =
  | {
      status?: number
      body?: unknown
      taskId?: string
      /**
       * Optional response headers. The relay only honors `content-type`
       * in v0 (and only when `body` is a string — the relay sends the
       * string verbatim with the declared content-type). Other headers
       * are accepted-but-ignored; non-string bodies fall back to JSON.
       *
       * Use for tools that serve HTML, plain text, CSV, shell scripts,
       * etc. — anything where the AI's HTTP client needs a specific
       * content-type to render or parse correctly.
       */
      headers?: Record<string, string>
    }
  | unknown  // shorthand: returned value becomes the body with status 200

export type ToolHandler = (ctx: ToolCallContext) => Promise<ToolResult> | ToolResult

export interface ConnectOptions {
  /** Free-form app label, [A-Za-z0-9_.-]{1,64} (e.g. "as_app_anon"); shown in tools.json. */
  appId: string
  /** Markdown briefing served at GET /v1/t/<token>/agents.md. */
  agentsMd: string
  /** Optional 1–3 sentence app description, surfaced in tools.json. */
  appDescription?: string
  tools: Tool[]
  /**
   * Base URL of the relay. Default: "https://agentsocket.dev".
   * Override for self-hosted or local dev.
   * Note: "https://aisocket.dev" is also served by the same Worker.
   */
  baseUrl?: string
  /**
   * When true (default), the SDK auto-reconnects after WS drops. It first
   * resumes the same session, so every agent URL keeps working; only if the
   * relay refuses (the session ended, e.g. the app was away longer than the
   * relay's grace window) does it open a fresh session and re-mint the
   * previously-minted agent-tokens under it, reporting {oldUrl → newUrl} via
   * onSessionChanged.
   * When false, the SDK neither reconnects nor re-mints; onDisconnect
   * (if given) still fires and may call reconnect() itself, which resumes
   * the same way but doesn't re-mint if it lands in a fresh session.
   */
  autoReconnect?: boolean
  /**
   * Resume a session this app opened earlier (e.g. before a page or
   * service-worker restart): pass the `sessionId` and `resumeSecret` it had.
   * If the relay refuses (the session ended), connect() opens a fresh
   * session instead — compare `session.sessionId` to tell. Store the secret
   * only where the session's own agent URLs could be stored.
   *
   * `tasks`: the ids of async tasks (a handler's `{ status: 202, taskId }`)
   * the app still has and will complete. With it, the resume names them and
   * the relay ends the session's other app-made tasks (`410 task_lost`): a
   * restarted app no longer runs them, and their agent would otherwise poll
   * "still running" for as long as the session lives. Without it, this first
   * resume leaves the earlier instance's tasks alone.
   */
  resume?: { sessionId: string; secret: string; tasks?: string[] }
  /**
   * Keep this session, and so its agent URLs, for as long as the app is away, until close() or endSession(). Without it
   * the relay ends the session when the app has been away for 24 h (agentsocket.dev). For an app that is installed on a
   * machine and saves its `resumeSecret`; without the secret nobody can end the session any more.
   */
  keep?: boolean
  /**
   * The app shows the session's messages to the person using it. Called with each thing an agent says (`POST /say` on its
   * link, answered by the relay itself), in order, also with what came while the app was away; possibly twice after a
   * reconnect (`n` tells). Not before `connect()` has returned. When it is done (also when it fails, which is only logged) the relay counts the message as read. One with
   * `ask` is a question only the person can answer: `session.completeTask(m.ask.id, { body: { answer: "…" } })`, or
   * `{ answer: null, skipped: true }`. Write back with `session.say()`. The app can't have tools of its own at /say and /read.
   */
  onMessage?: (message: AgentMessage) => void | Promise<void>
  /**
   * An agent has read message `n`, one `session.say()` sent; so it has those before it. Called for each agent that
   * reads it, perhaps more than once; for what was read while the app was away, once it is back.
   */
  onHeard?: (n: number) => void
  /**
   * Called when the WS drops, and again after each failed reconnect.
   * App decides when (or whether) to reconnect. Not called when the
   * initial connect() fails — that promise rejects instead.
   * Default: exponentialBackoff() (or giveUp with autoReconnect:false).
   */
  onDisconnect?: DisconnectHandler
  /**
   * Called after a reconnect when agent URLs changed: the resume failed and
   * the SDK opened a fresh session (sessionId changed), or it re-minted
   * tokens an earlier interrupted re-mint missed. Not called after a
   * successful resume. tokensRemapped is non-empty only when autoReconnect:true.
   */
  onSessionChanged?: SessionChangedHandler
  /**
   * Called after every successful reconnect, once any re-minting is done.
   * `resumed` is true when the same session (and every agent URL) survived.
   */
  onReconnect?: ReconnectHandler
  /**
   * Optional: heartbeat send interval (ms). Default 25000.
   */
  heartbeatIntervalMs?: number
  /**
   * Optional: max time to wait for a pong before closing as dead (ms).
   * Default 50000.
   */
  heartbeatTimeoutMs?: number
}

/** Something an agent said, for the person using the app. */
export interface AgentMessage {
  /** Its number in the session. */
  n: number
  /** The name the agent gave. */
  by: string | null
  text: string
  /** ISO time. */
  at: string
  /** A question: the answers to choose from, or none for a typed one. */
  ask?: { id: string; options: string[] }
  /** The number of the message this one answers. */
  reply_to?: number
}

export interface DisconnectInfo {
  reason: string
  /**
   * WebSocket close code, when a socket closed: the dropped connection's on
   * the first call, a failed attempt's when its socket closed during the
   * handshake. Absent when an attempt failed otherwise (timeout, network
   * error, register refused).
   */
  code?: number
  /** Attempt number (1 for first reconnect attempt after a drop). */
  attempt: number
  /** Call this to attempt the next reconnect. */
  reconnect: () => void
  /** Call this to give up; SDK won't try to reconnect. */
  giveUp: () => void
}
export type DisconnectHandler = (info: DisconnectInfo) => void | Promise<void>

export interface SessionChangedInfo {
  priorSessionId: string
  sessionId: string
  /**
   * Map of old paste-link URL → new paste-link URL. With autoReconnect:true,
   * the SDK has already re-minted; the app should update any UI showing old URLs.
   * With autoReconnect:false this is empty (SDK didn't re-mint).
   */
  tokensRemapped: Map<string, string>
  /**
   * Why the links changed:
   * - "resume_refused": the relay refused the resume (close 4401). The
   *   session had ended: the app was away longer than the relay's hold
   *   (24 h on agentsocket.dev), or it was ended or lost on the relay. The
   *   relay gives the same answer for a wrong secret.
   * - "replaced": another connection resumed this session with its secret
   *   (close 4410), so the SDK started a fresh one instead of taking it back.
   * - "no_resume_secret": the relay never issued a resume secret, so there
   *   was nothing to resume.
   * - "remint": same session (a resume worked), but links an earlier,
   *   interrupted re-mint missed were minted now.
   */
  reason: SessionChangeReason
  /** The close code behind `reason`: 4401 for "resume_refused", 4410 for "replaced". */
  closeCode?: number
  /**
   * Milliseconds from the last frame the relay sent on the old connection to
   * the moment the new session was registered: roughly how long the app was
   * unreachable (it can overstate a quiet connection by up to one heartbeat
   * interval). Compare with the relay's grace window to tell an outage that
   * outlasted it from a relay restart.
   */
  offlineMs: number
}
export type SessionChangeReason = "resume_refused" | "replaced" | "no_resume_secret" | "remint"
export type SessionChangedHandler = (info: SessionChangedInfo) => void | Promise<void>

export interface ReconnectInfo {
  sessionId: string
  /** True when the reconnect resumed the same session. */
  resumed: boolean
}
export type ReconnectHandler = (info: ReconnectInfo) => void | Promise<void>

export interface AgentToken {
  /** Full agent-token string. Used as the URL secret AND the revoke handle. */
  token: string
  /** Pre-formatted paste URL (host-rewritten). */
  url: string
  label: string
  expiresAt: number | null
}

export interface ListedToken extends AgentToken {
  mintedAt: number
}

/**
 * Public Session interface returned from connect(). Methods are async.
 */
export interface Session {
  /** Current session-id (changes only when a reconnect can't resume). */
  readonly sessionId: string
  /**
   * Secret that lets this app resume the session after a drop (see
   * ConnectOptions.resume). The SDK uses it itself on auto-reconnect; read
   * it only to persist the session across a restart. Anyone holding it and
   * the session-id can take the session over, so treat it like the
   * session's agent URLs. null when there is no session to resume.
   */
  readonly resumeSecret: string | null
  /** Whether the WebSocket is open and the session registered (or resumed). */
  readonly connected: boolean
  /** Mint a new agent-token. */
  mintAgentToken(opts: { label: string }): Promise<AgentToken>
  /** Revoke an agent-token by its full token string. */
  revokeAgentToken(token: string): Promise<{ ok: boolean }>
  /** List currently-active agent-tokens. */
  listAgentTokens(): Promise<ListedToken[]>
  /**
   * Replace the session's tools (and agents.md, if given) without changing
   * any agent URL: the relay serves the new list in tools.json and routes
   * calls to the new handlers. The relay validates the list exactly like
   * connect()'s; if it refuses (e.g. a duplicate or reserved path) this
   * rejects with an Error whose `code` is the relay's error code, and the
   * old tools stay live. Once it resolves, later resumes and fresh sessions
   * register the new set.
   *
   * Calls run one at a time in call order. While disconnected it waits for
   * the reconnect and then applies; it rejects if the session is closed (or
   * onDisconnect gives up) first.
   */
  updateTools(tools: Tool[], agentsMd?: string): Promise<void>
  /**
   * Say something to every agent on the session: as the person using the app (the default), or as the app itself. They
   * read it with `GET /read`, and it comes along with the replies to their calls (`person_says`, `agents_say`). Needs
   * `onMessage`; waits for the connection; rejects with a `code` if the relay refuses (`too_many_messages`, …). Resolves
   * with the message's number, for `onHeard`. `once`: your own id for the message (at most 64 characters). When this
   * rejects without a `code`, the connection dropped and the relay may have it: say it again with the same id, and it
   * is said once.
   */
  say(text: string, opts?: { from?: "person" | "app"; by?: string; once?: string }): Promise<{ n: number }>
  /** Whether the relay carries messages: true after connecting with `onMessage` to a relay that has them. */
  readonly messages: boolean
  /**
   * Complete an async task. The handler must have previously returned
   * `{ status: 202, taskId }`. The agent's poll on `<URL>/_as_tasks/<taskId>`
   * will then return the supplied status + body.
   *
   * Fire-and-forget — no reply frame. While disconnected the result is
   * kept and sent after the resume. Throws after close() or once onDisconnect
   * has called giveUp(), or if taskId is missing. Async tasks survive a resumed reconnect but not a fresh
   * session; completing a task from a prior session is a no-op on the
   * relay. A resume names the tasks this session has started and not
   * completed (and results whose delivery isn't yet confirmed, which it
   * sends again); the relay ends the app's other tasks with
   * `410 task_lost`.
   */
  completeTask(taskId: string, result?: { status?: number; body?: unknown; headers?: Record<string, string> }): void
  /**
   * Send a heartbeat ping immediately. No-op if the WS isn't open or
   * there's already a ping in flight. Intended for environments where
   * the runtime can suspend setTimeout-based heartbeats (e.g. Chrome MV3
   * service workers, which use chrome.alarms to wake periodically and
   * call ping() to exercise the WS path).
   */
  ping(): void
  /** Close the WS and give up. */
  close(): void
}
