// App mode: an app opens inside an AI chat that supports MCP Apps (claude.ai, for one) as an MCP App, with no server of
// its own. Its connector address is https://<relay>/apps/<host>/mcp, where
// <host> serves the app's manifest (app-manifest.ts). The agent calls the open
// tool, the chat shows the app's card, the person clicks Open, and the agent
// drives the app through the page's own tools (claude.ai sends those to the
// page, not here). The relay serves the MCP side, a loader page and the
// session's event stream (app-session.ts); never the app's code.
//
//   POST /apps/<host>/mcp                    MCP, both eras (mcp-core.ts):
//        open_<name> (or the manifest's open.name)   makes a session; _meta.ui names the loader
//        <name>_listen {session}              what came since the last listen at once, else an MCP task that
//                                             completes on a wake event, else a wait
//        resources/list, resources/read       ui://<name>/app: the loader, with _meta.ui.csp and .domain
//        tasks/get, tasks/update, tasks/cancel
//        events/* (2026-07-28)                app.event {session}: the listen tool's wake events by the
//                                             Events extension (poll, webhook, stream; events.ts)
//   POST /apps/<host>/s/<session>/event      the page posts {kind, text?, data?} (text/plain JSON); ?hold=<ms>
//   GET  /apps/<host>/s/<session>/state      the page asks {listening}
//   POST /apps/<host>/s/<session>/fallback   the page sends {seqs} as a chat message: which no listen took yet
//   GET  /apps/<host>/script.js              an approved app's script, pinned (below)
//   GET  /apps/runtime.js                     the SDK's MCP App transport, a static asset (relay/public)
//
// Only the page may use the page endpoints, from the origin its host serves it
// from (KNOWN_HOSTS below, plus APP_PAGE_ORIGINS); the session id (16 random
// bytes) is their key. claude.ai serves it from <first 32 hex of SHA-256
// (connector URL)>.claudemcpcontent.com, so each app gets its own origin there.
//
// The approved apps (app-list.ts) are also served by the generic /mcp, next to
// the link tools (appDoor, below; mcp.ts): the same tools, card and Events,
// listed to clients that show MCP Apps. Their page loads the app's script
// pinned to the approved hash. Every app-mode request counts toward the
// relay-wide request count, and every new session toward the relay-wide new
// sessions (limits.ts). Settings: DIRECT_APPS=off answers 404 on every
// /apps/<host>/mcp (the approved apps are reached through /mcp only).
//
// A connector domain (connectors.ts) is the same door on an owner's hostname:
// its /mcp serves only its apps (appDoor with its list), its /apps/* only their
// page endpoints and pinned scripts. Its session ids carry the hostname, so a
// session (and its listen tasks) works only on the host that opened it.
//
// With LINK_ORIGIN (the relay's own origin) a connector hostname also opens its
// apps in a browser tab, for chats that can't show the card (Claude Code in a
// terminal) and from the card's Open in new tab:
//
//   GET  /apps/<host>/tab#k=<tab key>&o=<options>   the tab: the loader as a page of its own (tabHtml), with real CSP
//                                            and framing headers; the tab key and the open's options in the fragment
//   POST /apps/<host>/tab/link               the tab hands in its agent-socket link ({token, was?}, text/plain JSON):
//                                            the tab's tools are reached through it; the latest tab replaces any other
//   POST /apps/<host>/tab/event              the tab's events, as a card's /s/<session>/event
//   GET  /apps/<host>/tab/state?tab=<id>     {listening, tab}, as a card's; it also says the tab <id> is alive
//   POST /apps/<host>/tab/leave              {id}: the tab closed
//   <name>_call {session, path, …}           the agent's calls into the tab, forwarded through that link (mcp.ts
//                                            `call`), on LINK_ORIGIN; listed to every client of the hostname
//
// The tab key (header x-as-tab-key on the tab's endpoints, never in a URL the
// relay sees) is the session id sealed for the tab: it opens the session's tab
// endpoints and nothing else. The session id itself stays with the agent, who
// alone can listen, call the tab and read its link; a tab link handed around
// can take the tab over (the agent hears it) and post page events, no more.
// Only a hostname that lists one app serves tabs: its origin is that app's.
//
// The tab's page runs the SDK's tab door (sdk/src/mcp-app.ts): it opens a link
// session on LINK_ORIGIN, hands its link in, posts "opened" and the person's
// events like the card. A listen that returns "opened" also gives the agent
// the tab's link, for curl or client.sh.

import type { Env } from "./types"
import type { Connector } from "./connectors"
import { errorResponse } from "./errors"
import { readBodyCapped } from "./body"
import { type Manifest, AppHost, appOrigin, envNum } from "./app-manifest"
import { type AppEvent, type AppSession, MAX_WAKE_EVENTS, PAGE_KINDS } from "./app-session"
import { linkOrigin } from "./connectors"
import { parseAgentToken } from "./tokens"
import { type ApprovedApp, approvedApps } from "./app-list"
import { busySeconds } from "./limits"
import { APP_EVENT, type EventTarget, type EventType, type EventsFailure, answerEvents, errorName, failure } from "./events"
import { type Step, type Usage, type UsageEvent, usage } from "./usage"
import {
  type Content, type Json, type McpServer, type Rpc, TASKS_EXT, UI_EXT, UI_MIME,
  offersTasks, mcpContent, openTaskId, pullImages, rpcError, rpcResult, sealTaskId, serveMcp, taskKey, taskShape, toB64url,
} from "./mcp-core"

export { AppHost }
// A session id is sealed like a task id ([host, created]), so the open tool
// stores nothing and a made-up id never reaches a session object.
const SESSION_PREFIX = "ass"
const SESSION_RE = /^ass\.[A-Za-z0-9_-]{40,800}$/
const MAX_OPTIONS_BYTES = 8 * 1024
const AGENTS_MD_IN_RESULT = 4096
const MAX_EVENT_TEXT = 4000
// The page's fallback: the seqs of the events it sends as a chat message (more than a minute's events: APP_EVENTS_PER_MIN).
const MAX_FALLBACK_SEQS = 100
const MAX_FALLBACK_BYTES = 4096
// A listen task: completes on a wake event, or after LISTEN_MAX_MS with "nothing yet"; then kept an hour.
const LISTEN_PREFIX = "asl"
const LISTEN_MAX_MS = 2 * 3_600_000
const LISTEN_TTL_MS = LISTEN_MAX_MS + 3_600_000
// A tab's agent-socket link, sealed for the session's storage (the relay alone can open it), bound to the session and host.
const TAB_LINK_PREFIX = "ast"
// A tab key: the session id sealed for its tab, bound to the app's host (tabKeyOf).
const TAB_KEY_PREFIX = "atk"
const TAB_KEY_RE = /^atk\.[A-Za-z0-9_-]{40,1500}$/
const LINK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{8}$/
const MAX_TAB_BYTES = 1024

/** Sends a request through the Worker's normal routing (worker.ts): a tab's link is on LINK_ORIGIN. */
export type Forward = (req: Request) => Promise<Response>
/** mcp.ts's link tools for <name>_call: `call` and `task_result` with the tab's token as the link. */
export type LinkCall = (tool: "call" | "task_result", args: { [k: string]: Json }, m: Rpc) => Promise<object>

/**
 * connector: the request came to a connector domain (connectors.ts), which serves only its own apps' pages (and, with
 * LINK_ORIGIN, their tabs). forward: the Worker's routing, for a tab's link.
 */
export async function handleApps(req: Request, env: Env, connector?: Connector, forward?: Forward): Promise<Response> {
  const url = new URL(req.url)
  const m = url.pathname.match(/^\/apps\/([^/]+)\/(?:(mcp)|(script\.js)|(tab)(?:\/(link|event|state|leave))?|s\/([^/]+)\/(event|state|fallback))$/)
  if (!m) return errorResponse("not_found", "no route: app mode is /apps/<host>/mcp", 404)
  const host = m[1]!
  const tabOp = m[5] as TabOp | undefined
  const page = m[7] as "event" | "state" | "fallback" | undefined
  const use = usage(req, env, m[2] ? "app_mcp" : "page")
  let approved: ApprovedApp | undefined
  const step = (): Step => tabOp ? TAB_STEP[tabOp] : page ? PAGE_STEP[page] : m[4] ? "tab_page" : "request"
  // A refusal before the request reaches its endpoint, recorded with its outcome.
  const refuse = (outcome: string, res: Response, at = host) => {
    use({ step: step(), detail: page || m[4] ? undefined : m[2] ? "mcp" : "script", outcome, host: at, name: approved?.name })
    return res
  }
  if (!appOrigin(host, env)) return refuse("not_an_app_host", errorResponse("not_found", `not an app host: ${host.slice(0, 80)} (a lowercase domain name, like example.com)`, 404), "(invalid)")
  if (connector) {
    approved = connector.apps.find((a) => a.host === host)
    if (!approved || m[2]) return refuse(approved ? "not_found" : "unlisted_app", errorResponse("not_found", `this host serves its apps at ${url.origin}/mcp only`, 404))
  } else try { approved = approvedApps(env).find((a) => a.host === host) } catch (e) {
    // Which hosts are approved is unknown, so the app door is off; /mcp's link tools keep working.
    const why = `This relay's app list is invalid, so it serves no apps: ${e instanceof Error ? e.message : String(e)}`
    console.error(why)
    return refuse("app_list_invalid", errorResponse("internal_error", why, 500))
  }
  // DIRECT_APPS=off: no per-app connector, approved or not; an approved app's page still needs its script and endpoints.
  if (!connector && env.DIRECT_APPS === "off" && (m[2] || !approved)) {
    return refuse(approved ? "not_found" : "unlisted_app", errorResponse("not_found", `this relay serves apps only through ${url.origin}/mcp${approved ? ` (${approved.name} is there)` : ", and only the ones it approved"}`, 404))
  }
  const serverUrl = `${url.origin}/apps/${host}/mcp`
  if (m[2]) return appMcp(req, env, host, serverUrl, use)
  if (m[3]) {
    const res = approved?.integrity ? await pinnedScript(env, approved, approved.integrity) : errorResponse("not_found", `${host} isn't an app this relay pins`, 404)
    return res.ok ? res : refuse(res.status === 429 ? "rate_limited" : res.status === 502 ? "manifest_failed" : "not_found", res)
  }
  const rec = (e: Omit<UsageEvent, "host" | "name">) => use({ host, name: approved?.name, ...e })
  const key = await taskKey(env.MCP_TASK_SECRET)
  if (m[4]) {
    // Tabs: only a connector hostname's that lists one app (its own origin, the owner's, that app's alone), and only
    // with LINK_ORIGIN, where their links are.
    const link = tabsOn(env, connector, forward)
    if (!link) return refuse("not_found", errorResponse("not_found", "this host opens no apps in a browser tab (only a connector hostname of one app, on a relay with LINK_ORIGIN, does)", 404))
    if (!tabOp) return tabPage(req, env, approved!, link, rec)
    // The tab's own endpoints: its origin (a same-origin GET carries none: Sec-Fetch-Site says it), and its key.
    const origin = req.headers.get("origin") ?? (req.method === "GET" && req.headers.get("sec-fetch-site") === "same-origin" ? url.origin : null)
    if (origin !== url.origin) return refuse("csrf_denied", errorResponse("csrf_denied", `only the app's own tab may call this (from ${url.origin})`, 403, { vary: "origin" }))
    const tabKey = req.headers.get("x-as-tab-key") ?? ""
    const opened = key && TAB_KEY_RE.test(tabKey) ? await openTaskId(TAB_KEY_PREFIX, tabKey, key, host) : null
    const session = typeof opened?.[0] === "string" ? opened[0] : null
    const made = session ? await sessionOk(session, host, key, connector!.hostname) : null
    if (!session || made === null) return refuse("bad_session", errorResponse("not_found", "no such session (the tab key is wrong)", 404))
    if (tabOp === "link") return tabLinkEndpoint(req, env, host, session, made, url.origin, key!, link, forward!, rec)
    if (tabOp === "leave") return tabLeave(req, env, host, session, url.origin, rec)
    const from = url.searchParams.get("tab")
    return pageEndpoint(req, env, host, session, tabOp, [url.origin], rec, { origin: url.origin, from: from !== null && LINK_ID_RE.test(from) ? from : undefined })
  }
  const session = m[6]!
  const made = await sessionOk(session, host, key, connector?.hostname)
  if (made === null) return refuse("bad_session", errorResponse("not_found", "no such session (the id is wrong)", 404))
  // An approved app's page may also run under /mcp's connector URL (its own origin there); on a connector domain, only there.
  const origins = connector ? [] : await pageOrigins(serverUrl, env)
  if (approved) origins.push(...await pageOrigins(`${url.origin}/mcp`, env))
  return pageEndpoint(req, env, host, session, page!, [...new Set(origins)], rec)
}

export const PAGE_STEP = { event: "page_event", state: "state", fallback: "fallback" } as const
type TabOp = "link" | "event" | "state" | "leave"
export const TAB_STEP = { link: "tab", event: "page_event", state: "state", leave: "tab" } as const

// The MCP Apps hosts whose page origin we know, as a function of the connector
// URL. Add a host here once its origin rule is known; until then a relay can
// list exact origins in APP_PAGE_ORIGINS (comma-separated).
const KNOWN_HOSTS: { name: string; origin: (serverUrl: string) => Promise<string> }[] = [
  { name: "claude.ai", origin: async (url) => `https://${await sandboxHost(url)}` },
]

/** The origins an app's page may call the page endpoints from, for this connector URL. */
export async function pageOrigins(serverUrl: string, env: Env): Promise<string[]> {
  const extra = (env.APP_PAGE_ORIGINS ?? "").split(",").map((o) => o.trim()).filter((o) => /^https:\/\/[a-z0-9.-]+(?::\d{1,5})?$/.test(o))
  return [...await Promise.all(KNOWN_HOSTS.map((h) => h.origin(serverUrl))), ...extra]
}

/** The origin claude.ai serves an MCP App's page from: the first 32 hex of SHA-256(the connector URL), under claudemcpcontent.com. */
export async function sandboxHost(serverUrl: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serverUrl)))
  return [...digest].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32) + ".claudemcpcontent.com"
}

const appHost = (env: Env, host: string) => env.APP_HOST.get(env.APP_HOST.idFromName(host))
const appSession = (env: Env, session: string) => env.APP_SESSION.get(env.APP_SESSION.idFromName(session))

// The wake events the session's object sends on a "wait" WebSocket within `ms`: [] when none came, null when the
// session ended.
async function waitForWake(stub: ReturnType<typeof appSession>, host: string, after: number, made: number, ms: number, id: number): Promise<AppEvent[] | null> {
  // until: the listen's deadline, so the session knows it listens after a hibernation (app-session.ts earlyListen); id names it.
  const q = new URLSearchParams({ host, after: String(after), made: String(made), until: String(Date.now() + ms), id: String(id) })
  const res = await stub.fetch(`https://app-session/wait?${q}`, { headers: { upgrade: "websocket" } })
  const ws = res.webSocket
  if (!ws) return []
  ws.accept()
  return new Promise((resolve) => {
    let done = false
    const finish = (v: AppEvent[] | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      try { ws.close(1000) } catch {}
      resolve(v)
    }
    const timer = setTimeout(() => finish([]), ms)
    ws.addEventListener("message", (e) => {
      try { finish((JSON.parse(String(e.data)) as { events: AppEvent[] | null }).events) } catch { finish([]) }
    })
    ws.addEventListener("close", () => finish([]))
  })
}
const text = (t: string): Content => ({ type: "text", text: t })
const toolError = (t: string) => ({ content: [text(t)], isError: true })
const hms = (at: number) => new Date(at).toISOString().slice(11, 19)

// ── MCP ──────────────────────────────────────────────────────────────────

async function appMcp(req: Request, env: Env, host: string, serverUrl: string, use: Usage): Promise<Response> {
  // The client's address: an Events subscription or stream that starts a session's storage counts against it.
  const ip = req.headers.get("cf-connecting-ip") ?? ""
  return serveMcp(req, async (messages) => {
    // Each message of a batch counts; Events requests are counted by the session's object, which each of them reaches.
    const counted = messages.filter((m) => !(typeof m?.method === "string" && m.method.startsWith("events/"))).length
    const app = await loadApp(env, host, serverUrl, counted, use)
    if ("unavailable" in app) {
      use({ ...stepOf(messages[0]), outcome: app.code, host }, messages[0])
      return app
    }
    const { man } = app
    const server: McpServer = {
      serverInfo: { name: `agent-socket-app-${man.name}`, title: man.title, version: "v1" },
      instructions: `${man.title} is an app that opens inside this chat. When the person asks for it, call ${man.open.name}, ask them to click Open on its card, call ${app.listen} with the session, and end your turn: the listen call wakes you when the app is open. Then use the app through the page's own tools (list_widget_tools, call_widget_tool). The card stays where it was opened in the chat; if the person can't find it, calling ${man.open.name} again shows a fresh card at the end.`,
      capabilities: { tools: {}, resources: {}, extensions: { [UI_EXT]: { mimeTypes: [UI_MIME] }, [TASKS_EXT]: {} } },
      answer: (msg) => answer(msg, app, true),
      events: (msg) => eventsUsage(use, msg, { host, name: man.name }, answerEvents(msg, env, [appEventType(man.title, man.open.name, app.listen)], (_name, args) => appEventTarget(app, args, ip), { host: new URL(req.url).host, ip })),
    }
    return server
  })
}

/**
 * One app as an MCP server at serverUrl (its page's origin comes from it). count: how many requests this is toward
 * the relay-wide request count. approved: served under /mcp: it must be the app the list names, and its script is
 * pinned when the list gives its integrity. via: the connector domain serving it (its sessions are bound to it). use:
 * the request's usage events. An app that is unavailable says why, and code names it for the usage events.
 */
async function loadApp(env: Env, host: string, serverUrl: string, count: number, use: Usage, approved?: ApprovedApp, via?: string, tab?: TabDoor): Promise<App | Unavailable> {
  const stub = appHost(env, host)
  const got = count ? await stub.serve(host, count) : await stub.manifest(host)
  if ("busy" in got) return { unavailable: `The relay is busy: retry in ${got.busy} s.`, code: "rate_limited", busy: true }
  if ("error" in got) return { unavailable: `This app's manifest didn't load: ${got.error}`, code: "manifest_failed" }
  const man = got.manifest
  if (approved && (man.name !== approved.name || man.open.name !== `open_${approved.name}`)) {
    return { unavailable: `${host}'s manifest no longer matches its approval: its name must be ${approved.name} and its open tool open_${approved.name}.`, code: "approval_mismatch" }
  }
  const key = await taskKey(env.MCP_TASK_SECRET)
  if (!key) return { unavailable: "App mode needs the relay's MCP_TASK_SECRET (it seals session and task ids); this relay has none.", code: "no_task_secret" }
  const relay = new URL(serverUrl).origin
  return {
    env, host, man, key, relay, serverUrl, uri: `ui://${man.name}/app`, listen: `${man.name}_listen`, waitMs: envNum(env.APP_LISTEN_WAIT_MS, 25_000),
    shared: !!approved, integrity: approved?.integrity, via, use, tab, call: `${man.name}_call`,
  }
}

type Unavailable = { unavailable: string; code: string; busy?: true }

// shared: served on a /mcp with other apps. integrity: its script is pinned to it. via: the connector domain serving it.
// tab: it opens in a browser tab too (a connector hostname with LINK_ORIGIN), with call as the agent's tool there.
interface App {
  env: Env; host: string; man: Manifest; key: CryptoKey; relay: string; serverUrl: string; uri: string; listen: string; waitMs: number
  shared: boolean; integrity?: string; via?: string; use: Usage; tab?: TabDoor; call: string
}
// link: LINK_ORIGIN, where a tab's link is; call: mcp.ts's link tools, on it.
interface TabDoor { link: string; call: LinkCall }

// One usage event of this app, for the MCP request m.
const note = (app: App, m: Rpc, e: Omit<UsageEvent, "host" | "name">) => app.use({ ...e, host: app.host, name: app.man.name }, m)

// The MCP methods a usage event names; any other is "other" (a client's method name is never recorded as sent).
const MCP_METHODS = new Set(["initialize", "ping", "server/discover", "tools/list", "tools/call", "resources/list", "resources/templates/list", "resources/read",
  "prompts/list", "prompts/get", "tasks/get", "tasks/update", "tasks/cancel", "notifications/initialized"])
const EVENTS_METHODS = new Set(["list", "poll", "subscribe", "unsubscribe", "stream"])
const eventsMethod = (method: string) => EVENTS_METHODS.has(method.slice("events/".length)) ? method.slice("events/".length) : "other"

// The step an MCP request is part of, before its app is known (open_<name> or <name>_listen by the usual names).
function stepOf(m: Rpc | undefined): { step: Step; detail?: string } {
  const method = typeof m?.method === "string" ? m.method : ""
  const tool = String(m?.params?.name ?? "")
  if (method === "tools/call" && tool.startsWith("open_")) return { step: "open" }
  if (method === "tools/call" && tool.endsWith("_listen")) return { step: "listen" }
  if (method === "tools/call" && tool.endsWith("_call")) return { step: "call" }
  if (method === "resources/read") return { step: "card" }
  if (method.startsWith("tasks/")) return { step: "listen", detail: MCP_METHODS.has(method) ? method : "other" }
  if (method.startsWith("events/")) return { step: "events", detail: eventsMethod(method) }
  return { step: "request", detail: MCP_METHODS.has(method) ? method : "other" }
}

/**
 * Records an Events request's outcome (each events/stream and events/subscribe, and every error; not events/list nor
 * a poll that worked, which a client sends every few seconds) and returns its answer.
 */
async function eventsUsage(use: Usage, m: Rpc, at: { host: string; name?: string }, answered: Promise<object | Response>): Promise<object | Response> {
  const out = await answered
  const body = out instanceof Response
    ? (out.headers.get("content-type") ?? "").startsWith("text/event-stream") ? {} : await out.clone().json().catch(() => ({ error: {} }))
    : out
  const code = (body as { error?: { code?: unknown } }).error?.code
  const outcome = !(body as { error?: unknown }).error ? "ok" : errorName(code) ?? `rpc_${String(code)}`
  const method = eventsMethod(String(m.method))
  if (method !== "list" && !(method === "poll" && outcome === "ok")) use({ step: "events", detail: method, outcome, ...at }, m)
  return out
}

/**
 * The app host a session id was sealed for, when it was opened, and the connector domain that opened it (undefined:
 * the relay's own hosts), or null when it isn't one this relay made.
 */
async function sessionOf(session: unknown, key: CryptoKey | null): Promise<{ host: string; made: number; via?: string } | null> {
  if (typeof session !== "string" || !SESSION_RE.test(session) || !key) return null
  const parts = await openTaskId(SESSION_PREFIX, session, key)
  if (!parts || typeof parts[0] !== "string" || typeof parts[1] !== "number" || (parts.length > 2 && typeof parts[2] !== "string")) return null
  return { host: parts[0], made: parts[1], ...(typeof parts[2] === "string" ? { via: parts[2] } : {}) }
}

// The time the session was opened (from its sealed id) if it's this app's and was opened on this host, else null.
async function sessionOk(session: unknown, host: string, key: CryptoKey | null, via: string | undefined): Promise<number | null> {
  const s = await sessionOf(session, key)
  return s && s.host === host && s.via === via ? s.made : null
}

function tools(app: App): object[] {
  const { man, uri } = app
  const call = app.tab ? [callToolDef(app)] : []
  return [
    {
      name: man.open.name,
      title: `Open ${man.title}`,
      description: man.open.description,
      inputSchema: man.open.inputSchema,
      // The legacy flat key too, for hosts that still read it. On /mcp, where several apps' pages share one server,
      // no page may call it (SEP-1865: a host refuses a view's call to a tool not visible to "app").
      _meta: { ui: { resourceUri: uri, ...(app.shared ? { visibility: ["model"] } : {}) }, "ui/resourceUri": uri },
    },
    {
      // No _meta.ui on purpose: Claude offers no MCP tasks on a call to a tool that names a view. So on /mcp another
      // app's page could call it; it does nothing without that session's id, which is its key.
      name: app.listen,
      title: `Listen to ${man.title}`,
      description: `Hear what happens in ${man.title} without holding your turn: the person opening it, their actions and messages, and the results of long tool calls. ` +
        `Where the chat supports MCP tasks it returns at once as a background task: end your turn, and it wakes you when something happens. Call it again after each answer to keep listening; what happened since your last listen comes back at once. ` +
        `Without MCP tasks it waits up to ${Math.round(app.waitMs / 1000)} s and says so.`,
      inputSchema: { type: "object", properties: { session: { type: "string", description: `The session id ${man.open.name} returned.` } }, required: ["session"], additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
    ...call,
  ]
}

const CALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]
const CALL_ARGS = new Set(["session", "path", "method", "body", "headers", "async", "task_id"])

// <name>_call: no _meta.ui (as the listen tool), so a chat offers MCP tasks on it. A page that calls it gets nothing
// without the session id.
function callToolDef(app: App): object {
  const { man } = app
  return {
    name: app.call,
    title: `Use ${man.title} in a browser tab`,
    description: `Use ${man.title} while it is open in a browser tab (the link ${man.open.name} returned, or Open in new tab on its card): one call to one of its tools. ` +
      `GET /tools.json lists the tools (method, path, input schema) and GET /agents.md explains them; then call a tool by its path, with its input as body. ` +
      `A 202 means the call is still running: call this again with task_id to get its result (in a chat with MCP tasks it runs as a task instead). Screenshots come back as images.`,
    inputSchema: {
      type: "object",
      properties: {
        session: { type: "string", description: `The session id ${man.open.name} returned.` },
        path: { type: "string", description: "The tool's path from /tools.json (e.g. /page_info), or /tools.json, /agents.md, or /_as_seal_key (the app's key for sealed secrets)." },
        method: { type: "string", enum: CALL_METHODS, description: "Defaults to the method /tools.json lists for this path (GET for /tools.json and /agents.md), else POST." },
        body: { description: "The tool's input: an object or array is sent as JSON; a string as text." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra request headers some tools read, such as x-as-seal-to (your public key) to get a secret sealed. Only content-type and x-… headers are sent." },
        async: { type: "boolean", description: "true: don't wait for the tool; get a task id (a 202) at once. For calls you know are slow." },
        task_id: { type: "string", description: "The task id of an earlier call that answered 202: gets its result (send it without path)." },
      },
      required: ["session"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  }
}

/** ui: the client said it shows MCP Apps (a hint only: claude.ai lists tools with one client and calls them with another). */
async function answer(m: Rpc, app: App, ui: boolean): Promise<object> {
  try {
    return await answerApp(m, app, ui)
  } catch (e) {
    // mcp-core answers it as an internal error.
    note(app, m, { ...stepOf(m), outcome: "internal_error" })
    throw e
  }
}

async function answerApp(m: Rpc, app: App, ui: boolean): Promise<object> {
  const id = m.id ?? null
  switch (m.method) {
    case "tools/list":
      return rpcResult(id, { tools: tools(app) })
    case "resources/list":
      return rpcResult(id, { resources: [resourceOf(app)] })
    case "resources/templates/list":
      return rpcResult(id, { resourceTemplates: [] })
    case "resources/read": {
      if (m.params?.uri !== app.uri) {
        note(app, m, { step: "card", outcome: "not_found" })
        return rpcError(id, -32002, `resource not found: ${String(m.params?.uri).slice(0, 120)}`)
      }
      note(app, m, { step: "card", outcome: "ok" })
      const { man, relay } = app
      const scriptOrigin = new URL(man.script).origin
      const csp = {
        connectDomains: [...new Set([...man.csp.connectDomains, relay])],
        resourceDomains: [...new Set([...man.csp.resourceDomains, scriptOrigin, relay])],
      }
      const src = app.integrity ? `${relay}/apps/${app.host}/script.js` : man.script
      return rpcResult(id, { contents: [{ uri: app.uri, mimeType: UI_MIME, text: loaderHtml(man, relay, src), _meta: { ui: { csp, domain: await sandboxHost(app.serverUrl), prefersBorder: true, ...(man.display === "fullscreen" ? { preferredDisplayMode: "fullscreen" } : {}) } } }] })
    }
    case "tools/call": {
      const name = m.params?.name
      const args = m.params?.arguments ?? {}
      const step: Step = name === app.man.open.name ? "open" : name === app.listen ? "listen" : app.tab && name === app.call ? "call" : "request"
      if (!args || typeof args !== "object" || Array.isArray(args)) {
        note(app, m, { step, detail: step === "request" ? "tools/call" : undefined, outcome: "invalid_params" })
        return rpcError(id, -32602, "arguments must be an object")
      }
      if (step === "open") return rpcResult(id, await openTool(app, args, m, ui))
      if (step === "listen") return rpcResult(id, await listenTool(app, args as { [k: string]: Json }, offersTasks(m), m))
      if (step === "call") return rpcResult(id, await tabCall(app, args as { [k: string]: Json }, m))
      note(app, m, { step, detail: "tools/call", outcome: "unknown_tool" })
      return rpcError(id, -32602, `unknown tool: ${String(name).slice(0, 80)}`)
    }
    case "tasks/get":
    case "tasks/update":
    case "tasks/cancel": {
      const parts = await openTaskId(LISTEN_PREFIX, m.params?.taskId, app.key)
      const [session, after, created] = parts ?? []
      const made = await sessionOk(session, app.host, app.key, app.via)
      if (made === null || typeof session !== "string" || typeof after !== "number" || typeof created !== "number") {
        note(app, m, { step: "listen", detail: m.method, outcome: "unknown_task" })
        return rpcError(id, -32602, `unknown task: ${String(m.params?.taskId).slice(0, 80)}`)
      }
      if (m.method === "tasks/update") return rpcResult(id, { resultType: "complete" })
      if (m.method === "tasks/cancel") {
        note(app, m, { step: "listen", detail: m.method, outcome: "cancel_refused" })
        return rpcError(id, -32601, `A listen task can't be cancelled: it ends when something happens in ${app.man.title}, or after ${LISTEN_MAX_MS / 3_600_000} hours, and costs nothing meanwhile. The task keeps its status.`)
      }
      const taskId = String(m.params!.taskId)
      const stub = appSession(app.env, session)
      // created: also the id of a listen made before the page's first event (after 0).
      const { events, took } = await stub.wake(app.host, after, made, created)
      const waited = Date.now() - created
      const shape = (status: "working" | "completed", extra: object) => rpcResult(id, { resultType: "complete", ...taskShape(taskId, created, status, LISTEN_TTL_MS, extra) })
      if (!events) {
        note(app, m, { step: "listen_end", detail: "task", outcome: "session_ended", ms: waited })
        // Completed, not an error: a client's background poller (claude.ai's) treats an error as retryable and
        // kept polling an ended session's task every 30 s; a completed task with an error result ends its polling.
        const ended = `${app.man.title}'s session ended (its card was closed long ago, or never opened). Call ${app.man.open.name} again to show a fresh card.`
        return shape("completed", { statusMessage: "The app's session ended", result: { content: [text(ended)], isError: true, structuredContent: { events: [], ended: true } } })
      }
      if (events.length) {
        // Recorded at the poll that took them; later polls return the same events. A replacement is recorded by the newer listen.
        if (took) note(app, m, woken("task", events, waited))
        return shape("completed", { statusMessage: events[0]!.kind === "replaced" ? "Replaced by a newer listen" : `Something happened in ${app.man.title}`, result: eventsResult(app, session, events, await tabLine(app, session, events)) })
      }
      if (waited >= LISTEN_MAX_MS) {
        const replaced = await stub.replaced(app.host, after, created)
        if (!replaced) note(app, m, { step: "listen_end", detail: "task", outcome: "timeout", ms: waited })
        if (replaced) return shape("completed", { statusMessage: "Replaced by a newer listen", result: replacedResult(app, session) })
        return shape("completed", { statusMessage: "Nothing for a while", result: { content: [text(`Nothing happened in ${app.man.title} for ${LISTEN_MAX_MS / 3_600_000} hours. Call ${app.listen} again to keep listening.`)], structuredContent: { events: [] } } })
      }
      return shape("working", { statusMessage: `Listening to ${app.man.title}` })
    }
    default:
      return rpcError(id, -32601, `method not found: ${m.method}`)
  }
}

async function openTool(app: App, options: object, m: Rpc, ui: boolean): Promise<object> {
  const { man, host } = app
  const json = JSON.stringify(options)
  if (json.length > MAX_OPTIONS_BYTES) {
    note(app, m, { step: "open", outcome: "options_too_large" })
    return toolError(`The options are too large (${json.length} characters; at most ${MAX_OPTIONS_BYTES}).`)
  }
  // Nothing is stored: the id is sealed, and the options go to the page in this result.
  const session = await sealTaskId(SESSION_PREFIX, [host, Date.now(), ...(app.via ? [app.via] : [])], app.key)
  note(app, m, { step: "open", outcome: "ok" })
  const md = man.agentsMd.length > AGENTS_MD_IN_RESULT ? man.agentsMd.slice(0, AGENTS_MD_IN_RESULT) + "\n…(cut)" : man.agentsMd
  const structured = { session, options, app: { name: man.name, title: man.title }, card: man.card, events: `${app.relay}/apps/${host}/s/${session}` }
  if (app.tab) {
    const tab = await tabUrl(app, session, json)
    const listen = `call ${app.listen} {"session": "${session}"} and end your turn: it wakes you when the app is open`
    const lead = ui
      ? `${man.title} is open as a card in the chat (session ${session}); it starts when the person clicks Open on the card. ` +
        `Ask the person to click Open, then ${listen}, with no second message from the person. ` +
        `Then use the app through the page's own tools: list_widget_tools, then call_widget_tool. After each answer, call ${app.listen} again to hear what the person does in the app (what happened since your last listen comes back at once). ` +
        `The card stays where it was opened in the chat; if the person can't find it later, calling ${man.open.name} again shows a fresh card at the end. ` +
        `The person can also open it in a browser tab, with Open in new tab on the card or this link: ${tab}\nIn a tab, use it with ${app.call} instead of the page's tools. If this chat shows no card (a terminal, say), give the person that link.`
      : `This chat can't show ${man.title}'s card, so it opens in a browser tab (session ${session}). Give the person this link to click: ${tab}\n` +
        `Then ${listen} in the tab, with its own agent-socket link for curl or client.sh. Use the app with ${app.call} {"session": "${session}", "path": …}: GET /tools.json lists its tools. ` +
        `After each answer, call ${app.listen} again to hear what the person does there (what happened since your last listen comes back at once). ` +
        `If nobody opens the link within an hour it stops working; calling ${man.open.name} again gives a new one.`
    return {
      content: [text(`${lead}\nThe link is a secret: don't put it in files, settings or commits.\n\nAbout ${man.title} (from the app):\n${md}`)],
      structuredContent: { ...structured, tab },
    }
  }
  return {
    content: [text(
      `${man.title} is open as a card in the chat (session ${session}); it starts when the person clicks Open on the card. ` +
      `Ask the person to click Open, then call ${app.listen} {"session": "${session}"} and end your turn: it wakes you when the app is open, with no second message from the person. ` +
      `Then use the app through the page's own tools: list_widget_tools, then call_widget_tool. After each answer, call ${app.listen} again to hear what the person does in the app (what happened since your last listen comes back at once). ` +
      `The card stays where it was opened in the chat; if the person can't find it later, calling ${man.open.name} again shows a fresh card at the end. ` +
      `If this chat shows no card, the app can't run here.\n\nAbout ${man.title} (from the app):\n${md}`)],
    structuredContent: structured,
  }
}

/**
 * The browser tab's address for a session: its tab key (not the session id, which stays with the agent) and the open's
 * options in the fragment, which a browser never sends (not to the relay, nor in a Referer). json: the options as JSON;
 * left out when empty.
 */
async function tabUrl(app: App, session: string, json: string): Promise<string> {
  const o = json === "{}" ? "" : `&o=${toB64url(new TextEncoder().encode(json))}`
  return `${app.relay}/apps/${app.host}/tab#k=${await tabKeyOf(session, app.host, app.key)}${o}`
}

async function listenTool(app: App, args: { [k: string]: Json }, task: boolean, m: Rpc): Promise<object> {
  const { man, env, host, key } = app
  const session = args.session
  const made = typeof session === "string" ? await sessionOk(session, host, key, app.via) : null
  if (typeof session !== "string" || made === null) {
    note(app, m, { step: "listen", outcome: "bad_session" })
    return toolError(`session must be the session id ${man.open.name} returned.`)
  }
  const stub = appSession(env, session)
  const now = Date.now()
  // What came while nobody listened comes back at once, with or without tasks.
  const r = await stub.listen(host, now + (task ? LISTEN_MAX_MS : app.waitMs), task, now)
  const mode = r.ok && r.events ? "at_once" : task ? "task" : "wait"
  note(app, m, { step: "listen", detail: mode, outcome: r.ok ? "started" : "session_ended" })
  if (!r.ok) return toolError(r.message)
  // The live listen this one replaced ends here (its own polls or wait then return a "replaced" note, not recorded).
  if (r.replaced) note(app, m, { step: "listen_end", detail: r.replaced, outcome: "replaced" })
  if (r.events) {
    note(app, m, woken("at_once", r.events, 0))
    return eventsResult(app, session, r.events, await tabLine(app, session, r.events))
  }
  if (task) {
    // No host: the sealed session id carries it, and tasks/get checks it (a shorter id for long hosts).
    const taskId = await sealTaskId(LISTEN_PREFIX, [session, r.seq, now], key)
    return { resultType: "task", ...taskShape(taskId, now, "working", LISTEN_TTL_MS, { statusMessage: `Listening to ${man.title}` }) }
  }
  // No tasks: hold the call and wait on a WebSocket to the session's object,
  // which answers the moment a wake event is written (and sleeps meanwhile).
  const events = await waitForWake(stub, host, r.seq, made, app.waitMs, now)
  const waited = Date.now() - now
  if (!events) {
    note(app, m, { step: "listen_end", detail: "wait", outcome: "session_ended", ms: waited })
    return toolError("This session ended. Open the app again.")
  }
  if (!events.length) note(app, m, { step: "listen_end", detail: "wait", outcome: "timeout", ms: waited })
  else if (events[0]!.kind !== "replaced") note(app, m, woken("wait", events, waited))
  if (events.length) return eventsResult(app, session, events, await tabLine(app, session, events))
  return {
    content: [text(`Nothing happened in ${man.title} in ${Math.round(app.waitMs / 1000)} s. This chat didn't offer MCP tasks on the call, so ${app.listen} waited instead of running in the background: call it again to keep listening.`)],
    structuredContent: { events: [], task: false },
  }
}

// A listen that returned events (mode: how it waited).
const woken = (mode: string, events: AppEvent[], ms: number): Omit<UsageEvent, "host" | "name"> => ({ step: "woken", detail: mode, outcome: "ok", ms, count: events.length })

const resourceOf = (app: App) => ({ uri: app.uri, name: app.man.title, title: app.man.title, description: `${app.man.title}, inside the chat`, mimeType: UI_MIME })

// A listen a newer one replaced. The agent must not answer it with another listen: two running listens double every wake.
const replacedResult = (app: App, session: string) => ({
  content: [text(`This ${app.listen} call (session ${session}) was replaced by a newer ${app.listen} call, which is the live one: it returns what happens in ${app.man.title}. Nothing to do for this result, and don't call ${app.listen} because of it.`)],
  structuredContent: { events: [], replaced: true },
})

// The tab's own agent-socket link, for an agent with a shell (curl, client.sh), when the events say the app opened and
// it is open in a tab: a line for the listen's result, else "".
async function tabLine(app: App, session: string, events: AppEvent[]): Promise<string> {
  if (!app.tab || !events.some((e) => e.kind === "opened")) return ""
  const { token } = await tabOf(app, session)
  return token ? `\n\nThe tab's own agent-socket link, for curl or client.sh (a secret: don't put it in files, settings or commits; it ends when the tab closes): ${app.tab.link}/v1/t/${token}/agents.md` : ""
}

// The token of the tab the app is open in (null: none), and how many tabs a newer one replaced in this session.
async function tabOf(app: App, session: string): Promise<{ token: string | null; replaced: number }> {
  const t = await appSession(app.env, session).tabLink(app.host)
  const parts = t?.link ? await openTaskId(TAB_LINK_PREFIX, t.link, app.key, tabBind(session, app.host)) : null
  return { token: typeof parts?.[0] === "string" && parseAgentToken(parts[0]) ? parts[0] : null, replaced: t?.replaced ?? 0 }
}

// A tab's link that no longer reaches it: the relay's answer for a revoked or unknown token, or a session whose app (the
// tab) is gone. Only these codes: an app's own 401 or 503 is its tool's answer.
const TAB_GONE = /^HTTP (?:401|503)\n\{"error":\{"code":"(?:token_invalid|app_offline)"/
// The relay's answer for a task id its link's session doesn't have.
const TASK_UNKNOWN = /^HTTP 404\n\{"error":\{"code":"not_found","message":"task unknown"/

/** <name>_call: one call into the tab, through its link (mcp.ts's call and task_result). */
async function tabCall(app: App, args: { [k: string]: Json }, m: Rpc): Promise<object> {
  const { man, host, key } = app
  const bad = (t: string) => { note(app, m, { step: "call", outcome: "invalid_params" }); return toolError(t) }
  const extra = Object.keys(args).find((k) => !CALL_ARGS.has(k))
  if (extra !== undefined) return bad(`unknown argument ${JSON.stringify(extra.slice(0, 40))}: ${app.call} takes ${[...CALL_ARGS].join(", ")}`)
  const session = args.session
  if (typeof session !== "string" || (await sessionOk(session, host, key, app.via)) === null) {
    note(app, m, { step: "call", outcome: "bad_session" })
    return toolError(`session must be the session id ${man.open.name} returned.`)
  }
  const { session: _s, task_id, ...rest } = args
  if (task_id !== undefined && rest.path !== undefined) return bad("send task_id without path: it gets the result of the call that answered 202")
  if (task_id === undefined && typeof rest.path !== "string") return bad("path is required: GET /tools.json lists the tools")
  const { token, replaced } = await tabOf(app, session)
  if (!token) {
    note(app, m, { step: "call", outcome: "no_tab" })
    return toolError(`${man.title} isn't open in a browser tab: give the person the link ${man.open.name} returned (or ask them to click Open in new tab on its card), call ${app.listen} with the session, and use this once it says the app opened.`)
  }
  // The relay's own pages under a link answer GET.
  const call: { [k: string]: Json } = { ...rest, link: token }
  if ((rest.path === "/tools.json" || rest.path === "/agents.md") && rest.method === undefined) call.method = "GET"
  const out = task_id !== undefined
    ? await app.tab!.call("task_result", { link: token, task_id }, m)
    : await app.tab!.call("call", call, m)
  const first = (out as { content?: { type: string; text?: string }[] }).content?.[0]
  if ((out as { isError?: boolean }).isError && first?.type === "text" && TAB_GONE.test(first.text ?? "")) {
    note(app, m, { step: "call", outcome: "tab_gone" })
    return toolError(`${man.title}'s browser tab isn't connected: it was closed, or it is reconnecting. If the person closed it, give them the link ${man.open.name} returned again (or a new one from ${man.open.name}); calls work again once ${app.listen} says it opened.`)
  }
  // A task the current tab doesn't know, in a session whose tab was replaced: it was the tab before's, and went with it.
  if (task_id !== undefined && replaced > 0 && (out as { isError?: boolean }).isError && first?.type === "text" && TASK_UNKNOWN.test(first.text ?? "")) {
    note(app, m, { step: "call", detail: "task", outcome: "task_of_replaced_tab" })
    return toolError(`The current tab of ${man.title} has no task ${String(task_id).slice(0, 64)}. The app moved to a newer tab since (${app.listen} said so), and a task started in the tab before went with it: call the tool again.`)
  }
  note(app, m, { step: "call", detail: task_id !== undefined ? "task" : undefined, outcome: (out as { resultType?: string }).resultType === "task" ? "task" : "ok" })
  return out
}

// The wake events as a tool result: one line each, images in results as image content. tab: the tab's link line (tabLine).
function eventsResult(app: App, session: string, events: AppEvent[], tab = ""): object {
  if (events[0]?.kind === "replaced") return replacedResult(app, session)
  const images: Content[] = []
  const lines = events.map((e) => {
    const d = JSON.parse(e.data) as { text?: Json; data?: Json }
    let extra = d.data === undefined ? "" : " " + JSON.stringify(pullImages(d.data, images)).slice(0, 4000)
    // A result whose body is in MCP's tool-result shape (a page tool that went long): its text as text, its images as images.
    const body = d.data && typeof d.data === "object" && !Array.isArray(d.data) ? (d.data as { [k: string]: Json }).body : undefined
    const native = body === undefined ? null : mcpContent(body)
    if (native) {
      const status = (d.data as { [k: string]: Json }).status
      const texts = native.flatMap((c) => c.type === "text" ? [c.text] : [])
      images.push(...native.filter((c) => c.type === "image"))
      extra = `${typeof status === "number" ? ` (status ${status})` : ""}\n${texts.join("\n").slice(0, 4000)}`
    }
    return `- ${hms(e.at)} ${e.kind}: ${typeof d.text === "string" ? d.text : ""}${extra}`
  })
  return {
    content: [text(`From ${app.man.title} (session ${session}):\n${lines.join("\n")}${events.length >= MAX_WAKE_EVENTS ? `\n(at most ${MAX_WAKE_EVENTS} at a time: the next ${app.listen} returns any more at once)` : ""}\n\nCall ${app.listen} again to keep listening.${tab}`), ...images.slice(0, 4)],
    structuredContent: { events: events.map((e) => ({ seq: e.seq, kind: e.kind, at: new Date(e.at).toISOString(), ...(JSON.parse(e.data) as object) })) },
  }
}

// ── Events: app.event ────────────────────────────────────────────────────
// The same wake events the listen tool hears, for clients with the Events
// extension; the listen tool stays for the others. The session id is the
// argument and the credential (it's sealed, so a made-up one never reaches a
// session's object).

// title, open, listen: the app's (on /mcp, which serves several: words that name any of them).
function appEventType(title: string, open: string, listen: string): EventType {
  return {
    name: APP_EVENT,
    title: `${title} events`,
    description: `What happens in ${title} while it is open in the chat: the person opening it (opened), their actions and messages (action, message), the results of long tool calls (result), and a newer browser tab taking the app over (tab_replaced). ` +
      `The Events way to hear what ${listen} hears; subscribe with the session id ${open} returned.`,
    inputSchema: { type: "object", properties: { session: { type: "string", description: `The session id ${open} returned.` } }, required: ["session"], additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["opened", "action", "message", "result", "tab_replaced"] },
        text: { type: "string", description: "What the page said about it, for the agent." },
        data: { description: "The page's data for it, any JSON." },
      },
      required: ["kind"],
    },
  }
}

async function appEventTarget(app: App, args: { [k: string]: Json }, ip: string): Promise<EventTarget | EventsFailure> {
  const extra = Object.keys(args).find((k) => k !== "session")
  if (extra !== undefined) return failure("InvalidParams", `unknown argument ${JSON.stringify(extra.slice(0, 40))}: app.event takes {session}`)
  const session = args.session
  if (typeof session !== "string") return failure("InvalidParams", `session must be the session id ${app.man.open.name} returned`)
  const made = await sessionOk(session, app.host, app.key, app.via)
  if (made === null) return failure("Forbidden", `not a session of ${app.man.title}: use the id ${app.man.open.name} returned`)
  // Typed by hand: the RPC stub's type of a Json-carrying result is too deep for tsc.
  const stub = appSession(app.env, session) as unknown as Pick<AppSession, "pollEvents" | "subscribeEvents" | "unsubscribeEvents">
  return {
    poll: (p) => stub.pollEvents(app.host, made, p),
    subscribe: (p, hook) => stub.subscribeEvents(app.host, made, session, p, hook, ip),
    unsubscribe: (url) => stub.unsubscribeEvents(app.host, made, session, url),
    stream: { kind: "app", session, host: app.host, made },
  }
}

// ── The approved apps on the generic /mcp ─────────────────────────────────
// mcp.ts serves these next to the link tools. Each app is the same server as
// at /apps/<host>/mcp (answer, above), picked by the request: the tool's name,
// the resource's URI, or the host sealed in the session id. Only what a request
// needs is loaded: a link tool's call never reads a manifest.

export interface AppDoor {
  /** Whether the door answers the request: tools/list, resources/*, an app tool's call, a listen task's tasks/*. */
  owns(m: Rpc): boolean
  /** Whether its apps also open in a browser tab (a connector hostname with LINK_ORIGIN): listed to every client then. */
  tabs: boolean
  /** ui: the client shows MCP Apps (else nothing is listed). links: the link tools, listed first. */
  answer(m: Rpc, ui: boolean, links: object[]): Promise<object>
  eventType: EventType
  eventTarget(args: { [k: string]: Json }): Promise<EventTarget | EventsFailure>
  /** Records an app.event request's outcome (its app from the session id) and returns its answer. */
  eventsUsage(m: Rpc, answered: Promise<object | Response>): Promise<object | Response>
}

/** Whether an MCP request is for an app (a tool open_<name>, <name>_listen or <name>_call, a card, a listen task), whatever the list. */
export function isAppRequest(m: Rpc): boolean {
  if (typeof m.method !== "string") return false
  if (m.method.startsWith("resources/")) return true
  if (m.method === "tools/call") return /^open_|_listen$|_call$/.test(String(m.params?.name))
  return m.method.startsWith("tasks/") && typeof m.params?.taskId === "string" && m.params.taskId.startsWith(LISTEN_PREFIX + ".")
}

/**
 * The relay's approved apps on /mcp (req is /mcp's request), or a connector domain's, or null when it has none. Throws
 * when APPS_JSON is invalid. linkCall: mcp.ts's link tools on LINK_ORIGIN, with which a connector domain's apps also
 * open in a browser tab (tabsOn).
 */
export function appDoor(req: Request, env: Env, connector?: Connector, linkCall?: LinkCall): AppDoor | null {
  const list = connector ? connector.apps : approvedApps(env)
  if (!list.length) return null
  const via = connector?.hostname
  const relay = new URL(req.url).origin
  const serverUrl = `${relay}/mcp`
  const ip = req.headers.get("cf-connecting-ip") ?? ""
  const use = usage(req, env, "mcp")
  const link = tabsOn(env, connector, linkCall)
  const tab: TabDoor | undefined = link ? { link, call: linkCall! } : undefined
  const byTool = new Map<string, ApprovedApp>(list.flatMap((a) => [[`open_${a.name}`, a], [`${a.name}_listen`, a], ...(tab ? [[`${a.name}_call`, a] as const] : [])]))
  const load = (a: ApprovedApp, count: number) => loadApp(env, a.host, serverUrl, count, use, a, via, tab)
  // An app that couldn't answer m, by why.
  const unavailable = (m: Rpc, a: ApprovedApp, u: Unavailable) => use({ ...stepOf(m), outcome: u.code, host: a.host, name: a.name }, m)
  // A list request is one request: counted on the first app's object only. null while the count refuses it.
  const all = async (m: Rpc): Promise<App[] | null> => {
    const apps = await Promise.all(list.map((a, i) => load(a, i === 0 ? 1 : 0)))
    if ("busy" in apps[0]!) {
      unavailable(m, list[0]!, apps[0])
      return null
    }
    return apps.filter((app, i): app is App => {
      if ("unavailable" in app) {
        console.error(`approved app left out of /mcp: ${app.unavailable}`)
        unavailable(m, list[i]!, app)
      }
      return !("unavailable" in app)
    })
  }
  const byHost = async (session: Json | undefined) => {
    const s = await sessionOf(session, await taskKey(env.MCP_TASK_SECRET))
    return s && s.via === via ? list.find((a) => a.host === s.host) : undefined
  }
  const listenSession = async (taskId: Json | undefined) => {
    const key = await taskKey(env.MCP_TASK_SECRET)
    return key ? (await openTaskId(LISTEN_PREFIX, taskId, key))?.[0] : undefined
  }
  const openName = "the app's open tool (open_<name>)"
  return {
    owns(m) {
      if (m.method === "tools/list") return true
      return isAppRequest(m) && (m.method !== "tools/call" || byTool.has(String(m.params?.name)))
    },
    tabs: !!tab,
    async answer(m, ui, links) {
      const id = m.id ?? null
      const busy = () => rpcError(id, -32603, `The relay is busy: retry in ${busySeconds()} s.`)
      let a: ApprovedApp | undefined
      switch (m.method) {
        case "tools/list": {
          // With tabs, a client that shows no MCP Apps gets the apps too: they open in a browser tab for it.
          const apps = ui || tab ? await all(m) : []
          return apps ? rpcResult(id, { tools: [...links, ...apps.flatMap(tools)] }) : busy()
        }
        case "resources/list": {
          const apps = ui ? await all(m) : []
          return apps ? rpcResult(id, { resources: apps.map(resourceOf) }) : busy()
        }
        case "resources/templates/list":
          return rpcResult(id, { resourceTemplates: [] })
        case "resources/read":
          a = list.find((x) => m.params?.uri === `ui://${x.name}/app`)
          if (!a) {
            use({ step: "card", outcome: "not_found", host: UNKNOWN }, m)
            return rpcError(id, -32002, `resource not found: ${String(m.params?.uri).slice(0, 120)}`)
          }
          break
        case "tools/call":
          a = byTool.get(String(m.params?.name))
          break
        case "tasks/get": case "tasks/update": case "tasks/cancel":
          a = await byHost(await listenSession(m.params?.taskId))
          if (!a) {
            use({ step: "listen", detail: m.method, outcome: "unknown_task", host: UNKNOWN }, m)
            return rpcError(id, -32602, `unknown task: ${String(m.params?.taskId).slice(0, 80)}`)
          }
          break
        default:
          return rpcError(id, -32601, `method not found: ${m.method}`)
      }
      const app = await load(a!, 1)
      if (!("unavailable" in app)) return answer(m, app, ui)
      unavailable(m, a!, app)
      return rpcError(id, -32603, app.unavailable)
    },
    eventType: appEventType("an app", openName, "its listen tool (<name>_listen)"),
    async eventTarget(args) {
      const a = await byHost(args.session)
      if (!a) return failure("Forbidden", `not a session of an app this server serves: use the id ${openName} returned`)
      // Counted by the session's object, as at /apps/<host>/mcp.
      const app = await load(a, 0)
      return "unavailable" in app ? failure("Forbidden", app.unavailable) : appEventTarget(app, args, ip)
    },
    async eventsUsage(m, answered) {
      const args = m.params?.arguments
      const a = await byHost(args && typeof args === "object" && !Array.isArray(args) ? args.session : undefined)
      return eventsUsage(use, m, a ? { host: a.host, name: a.name } : { host: UNKNOWN }, answered)
    },
  }
}

// The app host of a usage event about no app this server knows (an unknown card or task).
const UNKNOWN = "(unknown)"

/**
 * LINK_ORIGIN when a connector domain's apps open in a browser tab, else null: a connector hostname that lists one app
 * (with several, their tabs would share its origin: storage, and each other's tab endpoints), LINK_ORIGIN set, and the
 * Worker's routing to reach it (wired: mcp.ts's link tools, or worker.ts's forward).
 */
function tabsOn(env: Env, connector: Connector | undefined, wired: unknown): string | null {
  return connector && connector.apps.length === 1 && wired ? linkOrigin(env) : null
}

// An approved app's script, pinned: the loader on /mcp loads this from the
// relay instead of the app's script, and it adds the app's script with the
// approved hash as its integrity, so the browser runs only that code. Served
// with no-cache, so a new approval reaches pages at once although claude.ai
// keeps the loader itself. The app's host must allow CORS (an integrity check
// on another origin's script needs it).
async function pinnedScript(env: Env, a: ApprovedApp, integrity: string): Promise<Response> {
  const got = await appHost(env, a.host).serve(a.host)
  if ("busy" in got) return errorResponse("rate_limited", `the relay is busy: retry in ${got.busy} s`, 429, { "retry-after": String(got.busy) })
  if ("error" in got) return errorResponse("not_found", `${a.host}'s manifest didn't load: ${got.error}`, 502)
  const man = got.manifest
  const failed = `${man.title} could not run its script from ${new URL(man.script).host}: it didn't load, or it isn't the version this relay approved.`
  const body = `// ${man.title}'s script, pinned to the version this relay approved (Subresource Integrity).
;(() => {
  const s = document.createElement("script")
  s.src = ${js(man.script)}
  s.integrity = ${js(integrity)}
  s.crossOrigin = "anonymous"
  s.onerror = () => { const b = document.getElementById("as-boot"); if (b) b.textContent = ${js(failed)} }
  document.head.appendChild(s)
})()
`
  return new Response(body, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache", "x-content-type-options": "nosniff" } })
}

// ── The loader ───────────────────────────────────────────────────────────
// claude.ai keeps a ui:// resource it has read and doesn't read it again
// after a deploy, so this page must never change: it loads the relay's
// runtime (/apps/runtime.js, revalidated on each open) and then the app's own
// script (on /mcp, the relay's pinned loader of it: pinnedScript), and says
// why when one of them didn't load. Don't edit it; change the runtime instead.

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const js = (s: string) => JSON.stringify(s).replace(/</g, "\\u003c")

// src: the app's script, or on /mcp the relay's pinned loader of it (pinnedScript).
export function loaderHtml(man: Manifest, relay: string, src: string): string {
  const relayHost = new URL(relay).host, scriptHost = new URL(man.script).host
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(man.title)}</title>
<style>html, body { margin: 0; background: transparent; } .as-boot { padding: 16px; color: #8c8f96; font: 13px/1.4 system-ui, -apple-system, sans-serif; }</style>
<script>window.AgentSocketLoader = { relay: ${js(relay)} }</script>
<script src="${esc(relay)}/apps/runtime.js" onerror="window.__asFail = 1"></script>
<script src="${esc(src)}" onerror="window.__asFail = window.__asFail || 2"></script>
</head>
<body>
<div class="as-boot" id="as-boot" role="status">Opening ${esc(man.title)}…</div>
<script>
  if (window.__asFail || !window.AgentSocket) document.getElementById('as-boot').textContent = window.__asFail === 2
    ? ${js(`${man.title} could not load its script from ${scriptHost}.`)}
    : ${js(`${man.title} could not load here: the chat may block what this view loads from ${relayHost}.`)}
</script>
</body>
</html>
`
}

// ── The browser tab ──────────────────────────────────────────────────────
// A connector hostname's app as a page of its own: the loader's runtime and the
// app's script (pinned when the entry has integrity), with the SDK's tab door
// (AgentSocketLoader.tab). The tab key and the open's options come in the
// fragment; the page keeps them in sessionStorage (a reload works) and takes
// them out of the address bar. Unlike the loader, this page may change.

async function tabPage(req: Request, env: Env, a: ApprovedApp, link: string, rec: (e: Omit<UsageEvent, "host" | "name">) => void): Promise<Response> {
  if (req.method !== "GET" && req.method !== "HEAD") {
    rec({ step: "tab_page", outcome: "not_found" })
    return errorResponse("not_found", "GET only", 405, { allow: "GET, HEAD" })
  }
  const got = await appHost(env, a.host).serve(a.host, 1)
  if ("busy" in got) {
    rec({ step: "tab_page", outcome: "rate_limited" })
    return errorResponse("rate_limited", `the relay is busy: retry in ${got.busy} s`, 429, { "retry-after": String(got.busy) })
  }
  if ("error" in got || got.manifest.name !== a.name || got.manifest.open.name !== `open_${a.name}`) {
    rec({ step: "tab_page", outcome: "error" in got ? "manifest_failed" : "approval_mismatch" })
    return errorResponse("not_found", "error" in got ? `${a.host}'s manifest didn't load: ${got.error}` : `${a.host}'s manifest no longer matches its listing`, 502)
  }
  const man = got.manifest
  const origin = new URL(req.url).origin
  const src = a.integrity ? `${origin}/apps/${a.host}/script.js` : man.script
  rec({ step: "tab_page", outcome: "ok" })
  return new Response(req.method === "HEAD" ? null : tabHtml(man, origin, link, src, a.host), { headers: tabHeaders(man, link) })
}

/**
 * The tab's headers: a CSP from the manifest, as the card's _meta.ui.csp is built, shaped like what claude.ai's frame
 * allows (inline scripts and eval, blob: and data:), and no framing, no referrer, no caching.
 */
export function tabHeaders(man: Manifest, link: string): Record<string, string> {
  const res = [...new Set([new URL(man.script).origin, ...man.csp.resourceDomains])].join(" ")
  const connect = [...new Set([link, link.replace(/^http/, "ws"), ...man.csp.connectDomains])].join(" ")
  const csp = [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: ${res}`,
    `style-src 'self' 'unsafe-inline' ${res}`,
    `img-src 'self' data: blob: ${res}`,
    `font-src 'self' data: ${res}`,
    `media-src 'self' data: blob: ${res}`,
    `connect-src 'self' ${connect} blob: data:`,
    `worker-src 'self' blob: ${res}`,
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ")
  return {
    "content-type": "text/html; charset=utf-8", "content-security-policy": csp, "x-frame-options": "DENY", "referrer-policy": "no-referrer",
    "cache-control": "no-store", "x-content-type-options": "nosniff",
    // No opener for a page the app opens to reach back, except its own popups; and no device or payment features.
    "cross-origin-opener-policy": "same-origin-allow-popups", "permissions-policy": PERMISSIONS,
  }
}

// The features a tab may not use, as in a claude.ai frame (none of them is allowed there).
const PERMISSIONS = ["accelerometer", "ambient-light-sensor", "bluetooth", "camera", "display-capture", "geolocation", "gyroscope", "hid",
  "idle-detection", "magnetometer", "microphone", "midi", "payment", "publickey-credentials-create", "publickey-credentials-get", "serial", "usb",
  "xr-spatial-tracking"].map((f) => `${f}=()`).join(", ")

// relay: the hostname (runtime, events); link: LINK_ORIGIN (the tab's link session); src: the app's script (or its pin).
export function tabHtml(man: Manifest, relay: string, link: string, src: string, host: string): string {
  const scriptHost = new URL(man.script).host
  const loader = { relay, link, tab: { host, name: man.name, title: man.title, icon: man.card.icon ?? "" } }
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(man.title)}</title>
<style>html, body { margin: 0; } .as-boot { padding: 16px; color: #8c8f96; font: 13px/1.4 system-ui, -apple-system, sans-serif; }</style>
<script>
;(() => {
  // The tab key and the options travel in the fragment: kept for a reload, then out of the address bar.
  const key = "agent-socket-tab:" + location.pathname
  let h = location.hash.slice(1)
  if (h) {
    try { sessionStorage.setItem(key, h) } catch {}
    history.replaceState(null, "", location.pathname + location.search)
  } else try { h = sessionStorage.getItem(key) || "" } catch {}
  const p = new URLSearchParams(h)
  window.AgentSocketLoader = ${JSON.stringify(loader).replace(/</g, "\\u003c")}
  window.AgentSocketLoader.tab.key = p.get("k") || ""
  window.AgentSocketLoader.tab.options = p.get("o") || ""
})()
</script>
<script src="${esc(relay)}/apps/runtime.js" onerror="window.__asFail = 1"></script>
<script src="${esc(src)}" onerror="window.__asFail = window.__asFail || 2"></script>
</head>
<body>
<div class="as-boot" id="as-boot" role="status">Opening ${esc(man.title)}…</div>
<script>
  if (window.__asFail || !window.AgentSocket) document.getElementById('as-boot').textContent = window.__asFail === 2
    ? ${js(`${man.title} could not load its script from ${scriptHost}.`)}
    : ${js(`${man.title} could not load: the browser blocked what this page loads from ${new URL(relay).host}.`)}
</script>
</body>
</html>
`
}

/**
 * POST /apps/<host>/tab/link: the tab hands in its agent-socket link, {token, was?} as text/plain JSON (was: the id of
 * its link before, when its link session was renewed). The token must be a live link on LINK_ORIGIN (its tools.json
 * answers). Kept sealed in the session, bound to it and the app's host.
 */
async function tabLinkEndpoint(req: Request, env: Env, host: string, session: string, made: number, origin: string, key: CryptoKey, link: string, forward: Forward,
  rec: (e: Omit<UsageEvent, "host" | "name">) => void): Promise<Response> {
  const done = async (res: Response, e: Partial<UsageEvent> = {}): Promise<Response> => {
    const code = res.ok ? null : ((await res.clone().json().catch(() => null)) as { error?: { code?: string } } | null)?.error?.code ?? `http_${res.status}`
    rec({ step: "tab", outcome: code ?? "registered", ...e })
    return res
  }
  const cors = { "access-control-allow-origin": origin, vary: "origin" }
  if (req.method !== "POST") return done(errorResponse("not_found", "POST only", 405, { ...cors, allow: "POST" }))
  const o = await tabBody(req)
  if (o === "too_large") return done(errorResponse("body_too_large", `at most ${MAX_TAB_BYTES} bytes`, 413, cors))
  const keys = o ? Object.keys(o) : []
  const token = o && typeof o.token === "string" && keys.every((k) => k === "token" || k === "was") ? o.token : null
  const was = o?.was === undefined ? null : typeof o.was === "string" && LINK_ID_RE.test(o.was) ? o.was : undefined
  const parsed = token ? parseAgentToken(token) : null
  if (!token || !parsed || was === undefined) return done(errorResponse("protocol_error", "the body must be JSON {\"token\": \"as_…\", \"was\"?: \"<the id of the tab's link before>\"}", 400, cors))
  // A live link of this relay: its session answers tools.json.
  const live = await forward(new Request(`${link}/v1/t/${token}/tools.json`))
  await live.body?.cancel()
  if (live.status !== 200) return done(errorResponse("protocol_error", `that token isn't a live link on ${link}`, 400, cors))
  const sealed = await sealTaskId(TAB_LINK_PREFIX, [token], key, tabBind(session, host))
  const r = await appSession(env, session).registerTab(host, made, sealed, parsed.sessionId, was, session, req.headers.get("cf-connecting-ip") ?? "")
  if (!r.ok) return done(errorResponse(r.code, r.message, r.status, { ...cors, ...(r.retryAfter ? { "retry-after": String(r.retryAfter) } : {}) }))
  return done(Response.json({ replaced: r.replaced }, { headers: { ...cors, "cache-control": "no-store" } }), r.replaced ? { detail: "replaced" } : {})
}

/** POST /apps/<host>/tab/leave: {id}, the tab's link's session id: the tab closed. */
async function tabLeave(req: Request, env: Env, host: string, session: string, origin: string, rec: (e: Omit<UsageEvent, "host" | "name">) => void): Promise<Response> {
  const cors = { "access-control-allow-origin": origin, vary: "origin" }
  const o = req.method === "POST" ? await tabBody(req) : null
  const id = o && o !== "too_large" && Object.keys(o).length === 1 && typeof o.id === "string" && LINK_ID_RE.test(o.id) ? o.id : null
  if (!id) {
    rec({ step: "tab", detail: "leave", outcome: "protocol_error" })
    return errorResponse("protocol_error", "POST a JSON body {\"id\": \"<the tab's link's session id>\"}", 400, cors)
  }
  await appSession(env, session).leaveTab(host, id)
  rec({ step: "tab", detail: "leave", outcome: "left" })
  return new Response(null, { status: 204, headers: cors })
}

// A tab endpoint's body: a JSON object, null when it isn't one, "too_large" past MAX_TAB_BYTES.
async function tabBody(req: Request): Promise<{ [k: string]: unknown } | null | "too_large"> {
  const raw = req.body ? await readBodyCapped(req.body, MAX_TAB_BYTES) : new ArrayBuffer(0)
  if (!raw) return "too_large"
  try {
    const v = JSON.parse(new TextDecoder().decode(raw)) as unknown
    return v && typeof v === "object" && !Array.isArray(v) ? v as { [k: string]: unknown } : null
  } catch { return null }
}

// What a tab's sealed link is bound to: its session and the app's host.
const tabBind = (session: string, host: string) => JSON.stringify([session, host])

/** The tab key for a session: the session id sealed for its tab, bound to the app's host. */
const tabKeyOf = (session: string, host: string, key: CryptoKey) => sealTaskId(TAB_KEY_PREFIX, [session], key, host)

// ── The page's endpoints ─────────────────────────────────────────────────

// rec: records this request's usage event (its step and outcome; the app is known). tab: a tab's endpoint (handleApps
// checked its origin, which a same-origin GET doesn't send): its origin, and the tab asking for the state (its link's
// session id), which is alive then.
async function pageEndpoint(req: Request, env: Env, host: string, session: string, what: "event" | "state" | "fallback", allowed: string[], rec: (e: Omit<UsageEvent, "host" | "name">) => void,
  tab?: { origin: string; from?: string }): Promise<Response> {
  const step = PAGE_STEP[what]
  // The answer, recorded: stored (an event), sent (a fallback, with how many), else the error's code. A state that
  // worked isn't recorded (the page asks it often).
  const done = async (res: Response, e: Partial<UsageEvent> = {}): Promise<Response> => {
    const code = res.ok ? null : ((await res.clone().json().catch(() => null)) as { error?: { code?: string } } | null)?.error?.code ?? `http_${res.status}`
    if (code || what !== "state") rec({ step, outcome: code ?? (what === "event" ? "stored" : "sent"), ...e })
    return res
  }
  // A form or a script on any other site could post here (text/plain needs no
  // preflight), so the origin is checked, not only left to the browser.
  const origin = tab ? tab.origin : req.headers.get("origin")
  if (!origin || !allowed.includes(origin)) return done(errorResponse("csrf_denied", `only the app's own page may call this (from ${allowed.join(", ")})`, 403, { vary: "origin" }))
  const cors = { "access-control-allow-origin": origin, vary: "origin" }
  const stub = appSession(env, session)
  if (what === "state") {
    if (req.method !== "GET") return done(errorResponse("not_found", "GET only", 405, { ...cors, allow: "GET" }))
    const state = await stub.listening(host, tab?.from)
    if (state === null) return done(errorResponse("not_found", "no such session (it ended, or the id is wrong)", 404, cors))
    if (state === "busy") return done(errorResponse("rate_limited", `the relay is busy: retry in ${busySeconds()} s`, 429, { ...cors, "retry-after": String(busySeconds()) }))
    return Response.json(state, { headers: { ...cors, "cache-control": "no-store" } })
  }
  if (what === "fallback") {
    if (req.method !== "POST") return done(errorResponse("not_found", "POST only", 405, { ...cors, allow: "POST" }))
    const raw = req.body ? await readBodyCapped(req.body, MAX_FALLBACK_BYTES) : new ArrayBuffer(0)
    if (!raw) return done(errorResponse("body_too_large", `at most ${MAX_FALLBACK_BYTES} bytes`, 413, cors))
    let seqs: unknown
    try { seqs = (JSON.parse(new TextDecoder().decode(raw)) as { seqs?: unknown })?.seqs } catch { /* answered below */ }
    if (!Array.isArray(seqs) || !seqs.length || seqs.length > MAX_FALLBACK_SEQS || !seqs.every((s) => Number.isSafeInteger(s) && s > 0)) {
      return done(errorResponse("protocol_error", `the body must be JSON {"seqs": [the events' seqs]}, 1-${MAX_FALLBACK_SEQS} of them`, 400, cors))
    }
    const sent = await stub.fallback(host, seqs as number[])
    if (sent === null) return done(errorResponse("not_found", "no such session (it ended, or the id is wrong)", 404, cors))
    // The page waits for Retry-After before it tries again: exposed to it.
    if (sent === "busy") return done(errorResponse("rate_limited", `the relay is busy: retry in ${busySeconds()} s`, 429, { ...cors, "retry-after": String(busySeconds()), "access-control-expose-headers": "retry-after" }))
    return done(Response.json({ seqs: sent }, { headers: cors }), { count: sent.length })
  }
  if (req.method !== "POST") return done(errorResponse("not_found", "POST only", 405, { ...cors, allow: "POST" }))
  const max = envNum(env.APP_EVENT_MAX_BYTES, 65536) || 1024 * 1024
  if (Number(req.headers.get("content-length") ?? 0) > max) return done(errorResponse("body_too_large", `an event is at most ${max} bytes`, 413, cors))
  const raw = req.body ? await readBodyCapped(req.body, max) : new ArrayBuffer(0)
  if (!raw) return done(errorResponse("body_too_large", `an event is at most ${max} bytes`, 413, cors))
  let ev: unknown
  try { ev = JSON.parse(new TextDecoder().decode(raw)) } catch { return done(errorResponse("protocol_error", "the body must be JSON: {kind, text?, data?}", 400, cors)) }
  const bad = eventProblem(ev)
  if (bad) return done(errorResponse("protocol_error", bad, 400, cors))
  const { kind, text: t, data } = ev as { kind: (typeof PAGE_KINDS)[number]; text?: string; data?: Json }
  const body = JSON.stringify({ ...(t !== undefined ? { text: t } : {}), ...(data !== undefined ? { data } : {}) })
  // The page's first event starts the session's storage: the session's object counts it as a new session.
  // ?hold=<ms>: the page may hold an event nobody listens for that long, for the agent's next listen (the SDK's
  // waitForListenMs), and says which it sends to the chat (fallback). Without it (SDK 0.2.4 and earlier), it sends them at once.
  const holdParam = new URL(req.url).searchParams.get("hold")
  const hold = holdParam === null ? null : Math.max(0, Number(holdParam) || 0)
  const r = await stub.post(host, kind, body, session, req.headers.get("cf-connecting-ip") ?? "", hold)
  if (!r.ok) return done(errorResponse(r.code, r.message, r.status, { ...cors, ...(r.retryAfter ? { "retry-after": String(r.retryAfter) } : {}) }), { detail: kind })
  return done(Response.json({ seq: r.seq, listening: r.listening, hold: r.hold }, { headers: cors }), { detail: kind, listening: r.listening })
}

function eventProblem(ev: unknown): string | null {
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return "the body must be a JSON object: {kind, text?, data?}"
  const o = ev as { [k: string]: unknown }
  const extra = Object.keys(o).find((k) => !["kind", "text", "data"].includes(k))
  if (extra) return `unknown key ${JSON.stringify(extra).slice(0, 40)}: an event is {kind, text?, data?}`
  if (!PAGE_KINDS.includes(o.kind as never)) return `kind must be one of ${PAGE_KINDS.join(", ")}`
  if (o.text !== undefined && (typeof o.text !== "string" || o.text.length > MAX_EVENT_TEXT)) return `text must be a string of at most ${MAX_EVENT_TEXT} characters`
  return null
}
