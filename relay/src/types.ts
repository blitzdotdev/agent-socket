// Shared types for the relay. Wire frames + tool definitions + env shape.

export interface Env {
  RELAY: DurableObjectNamespace<import("./relay-do").SessionServer>
  LIMITS: DurableObjectNamespace<import("./limits").LimitsServer>
  WS_RATE_LIMIT: RateLimit
  // Per-IP cap on /apps/* requests (300 per 10 s, per Cloudflare location).
  APPS_RATE_LIMIT: RateLimit
  // Key-value-backed objects only (a relay self-hosted before 2026-10-05): the wait before 504 tool_timeout (30000).
  MAX_SYNC_TOOL_MS?: string
  HEARTBEAT_TIMEOUT_MS: string
  // Stored results per session in the last hour: count (1000) and bytes (1 GiB).
  RESULTS_PER_HOUR?: string
  RESULT_BYTES_PER_HOUR?: string
  // How long a stored result is kept at most, in ms (24 h).
  RESULT_KEEP_MS?: string
  RESULT_READ_KEEP_MS?: string
  RESULT_BYTES_HELD?: string
  // Files agents send each other (POST /_as_files): bytes a session holds at once (100 MiB).
  FILE_BYTES_HELD?: string
  // … and sent in a rolling hour per client address (1 GiB); 0 = no limit.
  FILE_BYTES_PER_ADDRESS_HOUR?: string
  // Messages on a session (messages.ts); unset = the default, and for the last three 0 = no limit.
  MESSAGE_READ_KEEP_MS?: string    // how long a message is kept once everyone has read it (1 h)
  MESSAGE_KEEP_MS?: string         // … and at most, read or not (24 h)
  MESSAGE_WAIT_MS?: string         // how long GET /read?wait=true waits for a message (25000)
  MESSAGE_MAX_BYTES?: string       // one message's text (65536)
  MESSAGES_HELD?: string           // messages a session holds at once (500)
  MESSAGE_BYTES_HELD?: string      // … and their text in all (4 MiB)
  MESSAGES_PER_MIN?: string        // messages a minute on one link (60)
  // Links with no app (POST /v1/link).
  LINK_IDLE_MS?: string            // one ends this long after its last message or read (7 days)
  LINK_UNUSED_MS?: string          // … or this long after it was made, if nobody said anything (1 h)
  LINKS_PER_ADDRESS_HOUR?: string  // new ones a rolling hour per client address (1000); 0 = no limit
  // An agent as an AI provider (provider.ts, ai.ts); unset = the default.
  AI_NO_AGENT_MS?: string          // an app's request fails when no agent listened for this long (60000)
  AI_AGENT_GONE_MS?: string        // … or when the one that took it hasn't called for this long (600000)
  AI_PING_MS?: string              // a quiet stream gets a ping this often (15000)
  AI_HOLD_MS?: string              // an answer in one piece starts with blanks after this long (90000)
  // How long a dropped app's session is held for resume. 0 disables resume.
  RESUME_GRACE_MS?: string
  // Optional limits for a hosted relay; unset or 0 = off (limits.ts, relay-do.ts).
  SESSIONS_PER_IP_DAY?: string
  LIVE_SESSIONS_PER_IP?: string
  LINK_CALLS_PER_SEC?: string
  LINK_CALL_BURST?: string
  GLOBAL_SESSIONS_PER_MIN?: string
  GLOBAL_CALLS_PER_MIN?: string
  // A Discord webhook for the global caps' alerts (a secret; unset = log only).
  ALERT_WEBHOOK_URL?: string
  DEBUG?: string
  // Seals MCP task ids (they would otherwise carry the link token). Unset:
  // /mcp answers slow calls with the 202 text instead of MCP tasks.
  MCP_TASK_SECRET?: string
  // App mode (apps.ts): apps inside an AI chat.
  APP_SESSION: DurableObjectNamespace<import("./app-session").AppSession>
  APP_HOST: DurableObjectNamespace<import("./app-manifest").AppHost>
  // Limits and times, in ms where named so; unset = the default, 0 turns a limit off.
  APP_MANIFEST_TTL_MS?: string     // how long a manifest is cached (1 h)
  APP_SESSIONS_PER_ADDRESS_HOUR?: string // new sessions a rolling hour per client address, counted at the page's first event (60)
  APP_EVENTS_PER_MIN?: string      // page events per session per minute (60)
  APP_EVENTS_MAX?: string          // the rolling window of page events per session (200)
  APP_SESSION_MAX_BYTES?: string   // … and of a session's bytes (1 MiB)
  APP_EVENT_MAX_BYTES?: string     // one page event's body (65536)
  APP_LISTEN_WAIT_MS?: string      // how long a listen without MCP tasks waits (25000)
  APP_SESSION_TTL_MS?: string      // a session is deleted this long after its last event (7 days)
  APP_UNOPENED_TTL_MS?: string     // … or this long after it was made, if the page never opened (1 hour)
  // Agent feedback (feedback.ts): a D1 database; unset = this relay keeps no feedback.
  FEEDBACK?: D1Database
  FEEDBACK_PER_ADDRESS_HOUR?: string // feedback per client address in a rolling hour (100); 0 = no limit
  FEEDBACK_KEEP_DAYS?: string        // how long feedback is kept (90)
  FEEDBACK_PER_HOUR?: string         // feedback relay-wide in a rolling hour (1000); 0 = no limit
  FEEDBACK_MAX_DB_BYTES?: string     // past this database size new feedback is refused (2000000000); 0 = no limit
  // Anonymous app-mode usage events (usage.ts), a Workers Analytics Engine dataset; unset = none are written.
  USAGE?: AnalyticsEngineDataset
  // The approved apps the generic /mcp serves (app-list.ts): a JSON array that replaces relay/apps.json.
  APPS_JSON?: string
  // The site (relay/public); the Worker runs before it (worker.ts).
  ASSETS: Fetcher
  // Connector domains (connectors.ts): "on" (the hosted relay) serves listed hostnames and refuses other foreign hosts.
  CONNECTOR_DOMAINS?: string
  // … and a JSON array that replaces relay/connectors.json.
  CONNECTORS_JSON?: string
  // The relay's own origin (https://agentsocket.dev): a connector hostname's app opened in a browser tab (apps.ts) opens its
  // link session there, and its agent calls go there. Unset: connector hostnames serve no tabs.
  LINK_ORIGIN?: string
  // A line added at the end of every agents.md (the hosted relay: free public service, don't abuse it).
  AGENTS_MD_NOTE?: string
  // Self-hosting: "only" serves the app door alone (/v1/* answers 404; /mcp has no link tools).
  APPS?: string
  // "off": no per-app connector (/apps/<host>/mcp answers 404); the approved apps are reached through /mcp.
  DIRECT_APPS?: string
  // Harness only, and only with DEBUG=1: app hosts may be 127.0.0.1:<port> over http.
  APP_PAGE_ORIGINS?: string        // exact page origins of MCP Apps hosts beyond the known ones, comma-separated
  APP_DEV_LOCALHOST?: string
  // The MCP Events extension (events.ts): one object holds every open stream (event-streams.ts).
  EVENT_STREAMS: DurableObjectNamespace<import("./event-streams").EventStreams>
  EVENTS_STREAM?: string              // "1": offer push delivery (events/stream); off otherwise
  EVENTS_MAX_STREAMS?: string         // open streams on the relay at once (10000)
  EVENTS_SUBS_PER_SESSION?: string    // webhook subscriptions per session object, all principals together (200)
  EVENTS_DELIVERIES_PER_MIN?: string  // webhook delivery attempts per subscription per minute (600)
  EVENTS_SESSION_DELIVERIES_PER_MIN?: string // … and per session object, all its subscriptions together (600)
  EVENTS_SUBS_PER_PRINCIPAL?: string  // webhook subscriptions per link (app mode: per session) (50)
  EVENTS_STREAM_MAX_BYTES?: string    // bytes written to one stream and not yet read (1 MiB)
  EVENTS_STREAMS_MAX_BYTES?: string   // … and to all streams together (64 MiB)
  EVENTS_STREAMS_PER_PRINCIPAL?: string // open streams per link or app session (10)
  EVENTS_STREAMS_PER_ADDRESS?: string // open streams per client address (100)
  GLOBAL_DELIVERIES_PER_MIN?: string  // Events webhook POSTs on the whole relay a minute (off unless set)
}

// Tool definition (as sent in the register frame).
// Note: `handler` lives only on the SDK side — the relay never sees it.
export interface ToolDef {
  method?: string  // defaults to "POST" if omitted
  path: string     // must start with "/", static (no path params in v0)
  description: string
  input_schema?: unknown  // JSON Schema, optional
}

// Wire frames — app ↔ relay (both directions)

export type Frame =
  | RegisterFrame
  | ResumeFrame
  | RegisterReplyFrame
  | MintAgentTokenFrame
  | MintAgentTokenReplyFrame
  | RevokeAgentTokenFrame
  | RevokeAgentTokenReplyFrame
  | ListAgentTokensFrame
  | ListAgentTokensReplyFrame
  | UpdateToolsFrame
  | UpdateToolsReplyFrame
  | ToolCallFrame
  | ToolReplyFrame
  | TaskCompleteFrame
  | PingFrame
  | PongFrame
  | EndFrame
  | EndReplyFrame
  | MessageFrame
  | HeardFrame
  | MessagesReadFrame
  | SayFrame
  | SayReplyFrame

export interface RegisterFrame {
  type: "register"
  appId: string
  agentsMd: string
  appDescription?: string  // surfaced in tools.json's app.description
  tools: ToolDef[]
  /** Hold the session while the app is away until the app ends it, instead of for RESUME_GRACE_MS. */
  keep?: boolean
  /** The app shows the session's messages to a person (messages.ts): it gets `message` frames and may `say`. */
  messages?: boolean
}

// Sent as the first frame on /v1/_ws?session=<sessionId> to reattach to a
// session whose socket dropped. Carries a full registration, which replaces
// the old one; tokens and async tasks carry over.
export interface ResumeFrame {
  type: "resume"
  sessionId: string
  secret: string  // register_reply.resumeSecret
  appId: string
  agentsMd: string
  appDescription?: string
  tools: ToolDef[]
  /** As in `register`. */
  keep?: boolean
  messages?: boolean
  /** Tokens the app revoked while it was offline. */
  revokeTokens?: string[]
  /**
   * The ids of the app's tasks (202 with a taskId) it still has: running, or
   * finished with a task_complete it hasn't seen reach the relay. With this
   * field the relay ends the session's other app-made tasks (410 task_lost);
   * without it, it ends none.
   */
  tasks?: string[]
  /**
   * The ids of tool calls (tool_call.id) the app is still running, or has a
   * reply for that it sends after the resume. Relay-made tasks waiting on
   * any other call end (410 task_lost); without this field, all of them do.
   */
  calls?: string[]
}

// Sent as the first frame on /v1/_ws?session=<sessionId> to end a session the
// app can't reach any more (e.g. the user pressed Stop while offline): proves
// the secret like `resume`, then the relay wipes the session at once.
export interface EndFrame {
  type: "end"
  sessionId: string
  secret: string
}

// Relay → app: an agent said something; also what came while the app was away, once the app asks for it (messages_read).
export interface MessageFrame {
  type: "message"
  n: number
  /** The name the agent gave. */
  by: string | null
  text: string
  /** ISO time. */
  at: string
  /** A question for the person: answer it with task_complete {taskId: ask.id, body: {answer}}. options: [] = a typed answer. */
  ask?: { id: string; options: string[] }
}

// App → relay: the app has every message up to `n` (it won't be sent them again). send: and send me the rest; an app
// says so once after each register or resume, when it is ready for them.
export interface MessagesReadFrame { type: "messages_read"; n: number; send?: boolean }

// App → relay: a message to every agent on the session, from the person using the app, or from the app itself. call: from
// the agent whose tool call (its id) the app is handling, to the others. once: the app's own id for the message; one sent
// again with the same id is taken once.
export interface SayFrame { type: "say"; id: string; text: string; from?: "person" | "app"; by?: string; call?: string; once?: string; /** The number of the message this one answers. */ reply_to?: number }
export interface SayReplyFrame { type: "say_reply"; id: string; ok: boolean; /** The message's number. */ n?: number; error?: { code: string; message?: string } }

// Relay → app: an agent has read message `n`, one the app sent with `say`, and so those before it. It may come again;
// what was read while the app was away comes when it is back.
export interface HeardFrame { type: "heard"; n: number }

export interface EndReplyFrame {
  type: "end_reply"
  ok: boolean
  /** "resume_failed" (followed by close 4401) for a wrong secret or no session. */
  error?: { code: string; message?: string }
}

export interface RegisterReplyFrame {
  type: "register_reply"
  ok: boolean
  sessionId?: string
  /** On success: present with `resume` to reattach after a drop. */
  resumeSecret?: string
  /** True when this reply answers a `resume`. */
  resumed?: boolean
  /** The app registered with `messages: true`, and this relay has them. */
  messages?: boolean
  /** "resume_failed" (followed by close 4401) when a resume is refused. */
  error?: { code: string; message?: string }
}

export interface MintAgentTokenFrame {
  type: "mint_agent_token"
  id: string
  label: string
}

export interface MintAgentTokenReplyFrame {
  type: "mint_agent_token_reply"
  id: string
  ok?: boolean
  token?: string
  url?: string
  label?: string
  expiresAt?: number | null
  error?: { code: string; message?: string }
}

export interface RevokeAgentTokenFrame {
  type: "revoke_agent_token"
  id: string
  token: string
}

export interface RevokeAgentTokenReplyFrame {
  type: "revoke_agent_token_reply"
  id: string
  ok: boolean
  error?: { code: string; message?: string }
}

export interface ListAgentTokensFrame {
  type: "list_agent_tokens"
  id: string
}

export interface ListAgentTokensReplyFrame {
  type: "list_agent_tokens_reply"
  id: string
  tokens: { token: string; url: string; label: string; mintedAt: number }[]
}

// Replaces the registered tool list (and agents.md, when given) mid-session.
// Validated exactly like register's tools/agentsMd; on any error nothing
// changes. Agent URLs stay the same.
export interface UpdateToolsFrame {
  type: "update_tools"
  id: string
  tools: ToolDef[]
  /** Omit to keep the current agents.md. */
  agentsMd?: string
}

export interface UpdateToolsReplyFrame {
  type: "update_tools_reply"
  id: string
  ok: boolean
  error?: { code: string; message?: string }
}

export interface ToolCallFrame {
  type: "tool_call"
  id: string
  method: string
  path: string
  // body is the agent's raw HTTP body forwarded verbatim as a string.
  // Apps typically `JSON.parse(body)` if their tool expects JSON.
  body: string
  headers: Record<string, string>
  // The link the agent called through: its label and mint time, as list_agent_tokens reports them.
  link: { label: string; mintedAt: number }
}

export interface ToolReplyFrame {
  type: "tool_reply"
  id: string
  status: number
  body?: unknown
  taskId?: string  // present when status === 202 (async)
  /**
   * Optional response headers. v0 only honors `content-type` and only when
   * `body` is a string — the relay sends the string verbatim with that
   * content-type. Any other headers are accepted-but-ignored by v0; bytes
   * (ArrayBuffer/Uint8Array) bodies are NOT yet supported and fall back
   * to JSON encoding.
   */
  headers?: Record<string, string>
}

export interface TaskCompleteFrame {
  type: "task_complete"
  taskId: string
  status: number
  body?: unknown
  /** Same shape as ToolReplyFrame.headers; honored on /_as_tasks/<id> poll. */
  headers?: Record<string, string>
}

export interface PingFrame {
  type: "ping"
  id: string
}

export interface PongFrame {
  type: "pong"
  id: string
}
