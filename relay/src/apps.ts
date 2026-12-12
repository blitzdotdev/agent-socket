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
//        <name>_listen {session}              an MCP task that completes on a wake event, else a wait
//        resources/list, resources/read       ui://<name>/app: the loader, with _meta.ui.csp and .domain
//        tasks/get, tasks/update, tasks/cancel
//        events/* (2026-07-28)                app.event {session}: the listen tool's wake events by the
//                                             Events extension (poll, webhook, stream; events.ts)
//   POST /apps/<host>/s/<session>/event      the page posts {kind, text?, data?} (text/plain JSON)
//   GET  /apps/<host>/s/<session>/state      the page asks {listening}
//   GET  /apps/runtime.js                     the SDK's MCP App transport, a static asset (relay/public)
//
// Only the page may use the page endpoints, from the origin its host serves it
// from (KNOWN_HOSTS below, plus APP_PAGE_ORIGINS); the session id (16 random
// bytes) is their key. claude.ai serves it from <first 32 hex of SHA-256
// (connector URL)>.claudemcpcontent.com, so each app gets its own origin there.

import type { Env } from "./types"
import { errorResponse } from "./errors"
import { readBodyCapped } from "./body"
import { type Manifest, AppHost, appOrigin, envNum } from "./app-manifest"
import { type AppEvent, type AppSession, MAX_WAKE_EVENTS, PAGE_KINDS } from "./app-session"
import { addressKey } from "./limits"
import { APP_EVENT, type EventTarget, type EventType, type EventsFailure, answerEvents, failure } from "./events"
import {
  type Content, type Json, type McpServer, type Rpc, TASKS_EXT,
  offersTasks, openTaskId, pullImages, rpcError, rpcResult, sealTaskId, serveMcp, taskKey, taskShape,
} from "./mcp-core"

export { AppHost }

const UI_EXT = "io.modelcontextprotocol/ui"
const UI_MIME = "text/html;profile=mcp-app"
// A session id is sealed like a task id ([host, created]), so the open tool
// stores nothing and a made-up id never reaches a session object.
const SESSION_PREFIX = "ass"
const SESSION_RE = /^ass\.[A-Za-z0-9_-]{40,600}$/
const MAX_OPTIONS_BYTES = 8 * 1024
const AGENTS_MD_IN_RESULT = 4096
const MAX_EVENT_TEXT = 4000
// A listen task: completes on a wake event, or after LISTEN_MAX_MS with "nothing yet"; then kept an hour.
const LISTEN_PREFIX = "asl"
const LISTEN_MAX_MS = 2 * 3_600_000
const LISTEN_TTL_MS = LISTEN_MAX_MS + 3_600_000

export async function handleApps(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  const m = url.pathname.match(/^\/apps\/([^/]+)\/(?:(mcp)|s\/([^/]+)\/(event|state))$/)
  if (!m) return errorResponse("not_found", "no route: app mode is /apps/<host>/mcp", 404)
  const host = m[1]!
  if (!appOrigin(host, env)) return errorResponse("not_found", `not an app host: ${host.slice(0, 80)} (a lowercase domain name, like example.com)`, 404)
  const serverUrl = `${url.origin}/apps/${host}/mcp`
  if (m[2]) return appMcp(req, env, host, serverUrl)
  const session = m[3]!
  if ((await sessionOk(session, host, await taskKey(env.MCP_TASK_SECRET))) === null) return errorResponse("not_found", "no such session (the id is wrong)", 404)
  return pageEndpoint(req, env, host, session, m[4] as "event" | "state", await pageOrigins(serverUrl, env))
}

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
async function waitForWake(stub: ReturnType<typeof appSession>, host: string, after: number, made: number, ms: number): Promise<AppEvent[] | null> {
  // until: the listen's deadline, so the session knows it listens after a hibernation (app-session.ts earlyListen).
  const q = new URLSearchParams({ host, after: String(after), made: String(made), until: String(Date.now() + ms) })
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

async function appMcp(req: Request, env: Env, host: string, serverUrl: string): Promise<Response> {
  // The client's address: an Events subscription or stream that starts a session's storage counts against it.
  const ip = req.headers.get("cf-connecting-ip") ?? ""
  return serveMcp(req, async () => {
    const got = await appHost(env, host).manifest(host)
    if ("error" in got) return { unavailable: `This app's manifest didn't load: ${got.error}` }
    const man = got.manifest
    const key = await taskKey(env.MCP_TASK_SECRET)
    if (!key) return { unavailable: "App mode needs the relay's MCP_TASK_SECRET (it seals session and task ids); this relay has none." }
    const relay = new URL(serverUrl).origin
    const app: App = { env, host, man, key, relay, uri: `ui://${man.name}/app`, listen: `${man.name}_listen`, waitMs: envNum(env.APP_LISTEN_WAIT_MS, 25_000) }
    const server: McpServer = {
      serverInfo: { name: `agent-socket-app-${man.name}`, title: man.title, version: "v1" },
      instructions: `${man.title} is an app that opens inside this chat. When the person asks for it, call ${man.open.name}, ask them to click Open on its card, call ${app.listen} with the session, and end your turn: the listen call wakes you when the app is open. Then use the app through the page's own tools (list_widget_tools, call_widget_tool).`,
      capabilities: { tools: {}, resources: {}, extensions: { [UI_EXT]: { mimeTypes: [UI_MIME] }, [TASKS_EXT]: {} } },
      answer: (msg) => answer(msg, app, serverUrl),
      events: (msg) => answerEvents(msg, env, [appEventType(app)], (_name, args) => appEventTarget(app, args, ip), { host: new URL(req.url).host, ip }),
    }
    return server
  })
}

interface App { env: Env; host: string; man: Manifest; key: CryptoKey; relay: string; uri: string; listen: string; waitMs: number }

/** The session id is one this relay sealed for this app. */
// The time the session was opened (from its sealed id) if it's this app's, else null.
async function sessionOk(session: unknown, host: string, key: CryptoKey | null): Promise<number | null> {
  if (typeof session !== "string" || !SESSION_RE.test(session) || !key) return null
  const parts = await openTaskId(SESSION_PREFIX, session, key)
  return parts && parts[0] === host && typeof parts[1] === "number" ? parts[1] : null
}

function tools(app: App): object[] {
  const { man, uri } = app
  return [
    {
      name: man.open.name,
      title: `Open ${man.title}`,
      description: man.open.description,
      inputSchema: man.open.inputSchema,
      // The legacy flat key too, for hosts that still read it.
      _meta: { ui: { resourceUri: uri }, "ui/resourceUri": uri },
    },
    {
      // No _meta.ui on purpose: Claude offers no MCP tasks on a call to a tool that names a view.
      name: app.listen,
      title: `Listen to ${man.title}`,
      description: `Hear what happens in ${man.title} without holding your turn: the person opening it, their actions and messages, and the results of long tool calls. ` +
        `Where the chat supports MCP tasks it returns at once as a background task: end your turn, and it wakes you when something happens. Call it again after each answer to keep listening. ` +
        `Without MCP tasks it waits up to ${Math.round(app.waitMs / 1000)} s and says so.`,
      inputSchema: { type: "object", properties: { session: { type: "string", description: `The session id ${man.open.name} returned.` } }, required: ["session"], additionalProperties: false },
      annotations: { readOnlyHint: true },
    },
  ]
}

async function answer(m: Rpc, app: App, serverUrl: string): Promise<object> {
  const id = m.id ?? null
  switch (m.method) {
    case "tools/list":
      return rpcResult(id, { tools: tools(app) })
    case "resources/list":
      return rpcResult(id, { resources: [{ uri: app.uri, name: app.man.title, title: app.man.title, description: `${app.man.title}, inside the chat`, mimeType: UI_MIME }] })
    case "resources/templates/list":
      return rpcResult(id, { resourceTemplates: [] })
    case "resources/read": {
      if (m.params?.uri !== app.uri) return rpcError(id, -32002, `resource not found: ${String(m.params?.uri).slice(0, 120)}`)
      const { man, relay } = app
      const scriptOrigin = new URL(man.script).origin
      const csp = {
        connectDomains: [...new Set([...man.csp.connectDomains, relay])],
        resourceDomains: [...new Set([...man.csp.resourceDomains, scriptOrigin, relay])],
      }
      return rpcResult(id, { contents: [{ uri: app.uri, mimeType: UI_MIME, text: loaderHtml(man, relay), _meta: { ui: { csp, domain: await sandboxHost(serverUrl), prefersBorder: true } } }] })
    }
    case "tools/call": {
      const name = m.params?.name
      const args = m.params?.arguments ?? {}
      if (!args || typeof args !== "object" || Array.isArray(args)) return rpcError(id, -32602, "arguments must be an object")
      if (name === app.man.open.name) return rpcResult(id, await openTool(app, args))
      if (name === app.listen) return rpcResult(id, await listenTool(app, args as { [k: string]: Json }, offersTasks(m)))
      return rpcError(id, -32602, `unknown tool: ${String(name).slice(0, 80)}`)
    }
    case "tasks/get":
    case "tasks/update":
    case "tasks/cancel": {
      const parts = await openTaskId(LISTEN_PREFIX, m.params?.taskId, app.key)
      const [session, after, created] = parts ?? []
      const made = await sessionOk(session, app.host, app.key)
      if (made === null || typeof session !== "string" || typeof after !== "number" || typeof created !== "number") {
        return rpcError(id, -32602, `unknown task: ${String(m.params?.taskId).slice(0, 80)}`)
      }
      if (m.method === "tasks/update") return rpcResult(id, { resultType: "complete" })
      if (m.method === "tasks/cancel") return rpcError(id, -32601, `A listen task can't be cancelled: it ends when something happens in ${app.man.title}, or after ${LISTEN_MAX_MS / 3_600_000} hours, and costs nothing meanwhile. The task keeps its status.`)
      const taskId = String(m.params!.taskId)
      const events = await appSession(app.env, session).wake(app.host, after, made)
      if (!events) return rpcError(id, -32602, `this listen task's session ended: open ${app.man.title} again`)
      const shape = (status: "working" | "completed", extra: object) => rpcResult(id, { resultType: "complete", ...taskShape(taskId, created, status, LISTEN_TTL_MS, extra) })
      if (events.length) return shape("completed", { statusMessage: `Something happened in ${app.man.title}`, result: eventsResult(app, session, events) })
      if (Date.now() - created >= LISTEN_MAX_MS) {
        return shape("completed", { statusMessage: "Nothing for a while", result: { content: [text(`Nothing happened in ${app.man.title} for ${LISTEN_MAX_MS / 3_600_000} hours. Call ${app.listen} again to keep listening.`)], structuredContent: { events: [] } } })
      }
      return shape("working", { statusMessage: `Listening to ${app.man.title}` })
    }
    default:
      return rpcError(id, -32601, `method not found: ${m.method}`)
  }
}

async function openTool(app: App, options: object): Promise<object> {
  const { man, host } = app
  const json = JSON.stringify(options)
  if (json.length > MAX_OPTIONS_BYTES) return toolError(`The options are too large (${json.length} characters; at most ${MAX_OPTIONS_BYTES}).`)
  // Nothing is stored: the id is sealed, and the options go to the page in this result.
  const session = await sealTaskId(SESSION_PREFIX, [host, Date.now()], app.key)
  const md = man.agentsMd.length > AGENTS_MD_IN_RESULT ? man.agentsMd.slice(0, AGENTS_MD_IN_RESULT) + "\n…(cut)" : man.agentsMd
  return {
    content: [text(
      `${man.title} is open as a card in the chat (session ${session}); it starts when the person clicks Open on the card. ` +
      `Ask the person to click Open, then call ${app.listen} {"session": "${session}"} and end your turn: it wakes you when the app is open, with no second message from the person. ` +
      `Then use the app through the page's own tools: list_widget_tools, then call_widget_tool. After each answer, call ${app.listen} again to hear what the person does in the app. ` +
      `If this chat shows no card, the app can't run here.\n\nAbout ${man.title} (from the app):\n${md}`)],
    structuredContent: { session, options, app: { name: man.name, title: man.title }, card: man.card, events: `${app.relay}/apps/${host}/s/${session}` },
  }
}

async function listenTool(app: App, args: { [k: string]: Json }, task: boolean): Promise<object> {
  const { man, env, host, key } = app
  const session = args.session
  const made = typeof session === "string" ? await sessionOk(session, host, key) : null
  if (typeof session !== "string" || made === null) return toolError(`session must be the session id ${man.open.name} returned.`)
  const stub = appSession(env, session)
  const now = Date.now()
  if (task) {
    const r = await stub.listen(host, now + LISTEN_MAX_MS, true)
    if (!r.ok) return toolError(r.message)
    // No host: the sealed session id carries it, and tasks/get checks it (a shorter id for long hosts).
    const taskId = await sealTaskId(LISTEN_PREFIX, [session, r.seq, now], key)
    return { resultType: "task", ...taskShape(taskId, now, "working", LISTEN_TTL_MS, { statusMessage: `Listening to ${man.title}` }) }
  }
  // No tasks: hold the call and wait on a WebSocket to the session's object,
  // which answers the moment a wake event is written (and sleeps meanwhile).
  const r = await stub.listen(host, now + app.waitMs, false)
  if (!r.ok) return toolError(r.message)
  const events = await waitForWake(stub, host, r.seq, made, app.waitMs)
  if (!events) return toolError("This session ended. Open the app again.")
  if (events.length) return eventsResult(app, session, events)
  return {
    content: [text(`Nothing happened in ${man.title} in ${Math.round(app.waitMs / 1000)} s. This chat didn't offer MCP tasks on the call, so ${app.listen} waited instead of running in the background: call it again to keep listening.`)],
    structuredContent: { events: [], task: false },
  }
}

// The wake events as a tool result: one line each, images in results as image content.
function eventsResult(app: App, session: string, events: AppEvent[]): object {
  const images: Content[] = []
  const lines = events.map((e) => {
    const d = JSON.parse(e.data) as { text?: Json; data?: Json }
    const extra = d.data === undefined ? "" : " " + JSON.stringify(pullImages(d.data, images)).slice(0, 4000)
    return `- ${hms(e.at)} ${e.kind}: ${typeof d.text === "string" ? d.text : ""}${extra}`
  })
  return {
    content: [text(`From ${app.man.title} (session ${session}):\n${lines.join("\n")}${events.length >= MAX_WAKE_EVENTS ? `\n(only the first ${MAX_WAKE_EVENTS} events are shown)` : ""}\n\nCall ${app.listen} again to keep listening.`), ...images.slice(0, 4)],
    structuredContent: { events: events.map((e) => ({ seq: e.seq, kind: e.kind, at: new Date(e.at).toISOString(), ...(JSON.parse(e.data) as object) })) },
  }
}

// ── Events: app.event ────────────────────────────────────────────────────
// The same wake events the listen tool hears, for clients with the Events
// extension; the listen tool stays for the others. The session id is the
// argument and the credential (it's sealed, so a made-up one never reaches a
// session's object).

function appEventType(app: App): EventType {
  const { man } = app
  return {
    name: APP_EVENT,
    title: `${man.title} events`,
    description: `What happens in ${man.title} while it is open in the chat: the person opening it (opened), their actions and messages (action, message), and the results of long tool calls (result). ` +
      `The Events way to hear what ${app.listen} hears; subscribe with the session id ${man.open.name} returned.`,
    inputSchema: { type: "object", properties: { session: { type: "string", description: `The session id ${man.open.name} returned.` } }, required: ["session"], additionalProperties: false },
    payloadSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["opened", "action", "message", "result"] },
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
  const made = await sessionOk(session, app.host, app.key)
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

// ── The loader ───────────────────────────────────────────────────────────
// claude.ai keeps a ui:// resource it has read and doesn't read it again
// after a deploy, so this page must never change: it loads the relay's
// runtime (/apps/runtime.js, revalidated on each open) and then the app's own
// script, and says why when one of them didn't load. Don't edit it; change
// the runtime instead.

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const js = (s: string) => JSON.stringify(s).replace(/</g, "\\u003c")

export function loaderHtml(man: Manifest, relay: string): string {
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
<script src="${esc(man.script)}" onerror="window.__asFail = window.__asFail || 2"></script>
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

// ── The page's endpoints ─────────────────────────────────────────────────

async function pageEndpoint(req: Request, env: Env, host: string, session: string, what: "event" | "state", allowed: string[]): Promise<Response> {
  // A form or a script on any other site could post here (text/plain needs no
  // preflight), so the origin is checked, not only left to the browser.
  const origin = req.headers.get("origin")
  if (!origin || !allowed.includes(origin)) return errorResponse("csrf_denied", `only the app's own page may call this (from ${allowed.join(", ")})`, 403, { vary: "origin" })
  const cors = { "access-control-allow-origin": origin, vary: "origin" }
  const stub = appSession(env, session)
  if (what === "state") {
    if (req.method !== "GET") return errorResponse("not_found", "GET only", 405, { ...cors, allow: "GET" })
    const listening = await stub.listening(host)
    if (listening === null) return errorResponse("not_found", "no such session (it ended, or the id is wrong)", 404, cors)
    return Response.json({ listening }, { headers: { ...cors, "cache-control": "no-store" } })
  }
  if (req.method !== "POST") return errorResponse("not_found", "POST only", 405, { ...cors, allow: "POST" })
  const max = envNum(env.APP_EVENT_MAX_BYTES, 65536) || 1024 * 1024
  if (Number(req.headers.get("content-length") ?? 0) > max) return errorResponse("body_too_large", `an event is at most ${max} bytes`, 413, cors)
  const raw = req.body ? await readBodyCapped(req.body, max) : new ArrayBuffer(0)
  if (!raw) return errorResponse("body_too_large", `an event is at most ${max} bytes`, 413, cors)
  let ev: unknown
  try { ev = JSON.parse(new TextDecoder().decode(raw)) } catch { return errorResponse("protocol_error", "the body must be JSON: {kind, text?, data?}", 400, cors) }
  const bad = eventProblem(ev)
  if (bad) return errorResponse("protocol_error", bad, 400, cors)
  const { kind, text: t, data } = ev as { kind: (typeof PAGE_KINDS)[number]; text?: string; data?: Json }
  const body = JSON.stringify({ ...(t !== undefined ? { text: t } : {}), ...(data !== undefined ? { data } : {}) })
  let r = await stub.post(host, kind, body, false)
  if (!r.ok && "new" in r) {
    // The page's first event starts the session's storage: counted against the caller's address.
    const cap = envNum(env.APP_SESSIONS_PER_ADDRESS_HOUR, 60)
    if (cap > 0) {
      const key = await addressKey(req.headers.get("cf-connecting-ip") ?? "")
      if (!(await env.LIMITS.get(env.LIMITS.idFromName(key)).startAppSession(cap, session))) {
        return errorResponse("rate_limited", `too many new app sessions from this address: at most ${cap} an hour`, 429, cors)
      }
    }
    r = await stub.post(host, kind, body, true)
  }
  if (!r.ok) return "new" in r ? errorResponse("not_found", "no such session", 404, cors) : errorResponse(r.code, r.message, r.status, cors)
  return Response.json({ seq: r.seq, listening: r.listening }, { headers: cors })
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
