// Worker entry. Routes incoming requests to the right Durable Object.
//
// URL surface:
//   GET  /, /privacy                          → static pages from relay/public (the ASSETS binding; the Worker runs
//                                                first, so a connector domain never gets them)
//   GET  /download                            → latest Chrome extension zip on GitHub releases
//   GET  /extension                           → where to get the extension; /agents.md → /llms.txt
//   GET  /_debug/health                       → "ok" (DEBUG=1 only)
//   GET  /_debug/usage                        → the app-mode usage events this isolate wrote last (usage.ts; DEBUG=1 only)
//   POST /_debug/kill-ws/<sessionId>          → close that session's WS (DEBUG=1 only)
//   GET  /_debug/state/<sessionId>            → what that session's DO holds (DEBUG=1 only)
//   POST /_debug/evict/<sessionId>            → reset that session's DO (DEBUG=1 only)
//   WSS  /v1/_ws                              → upgrade, route to a fresh session DO (rate-limited per IP;
//                                                optional per-address session caps, limits.ts)
//   WSS  /v1/_ws?session=<sessionId>          → resume: route to that session's DO, which checks the secret
//   *    /v1/t/<token>/<path>                 → route to existing session DO (no WS upgrades, body ≤ 1 MiB)
//   POST /v1/link                             → a new link with no app, for agents to talk to each other (messages.ts):
//                                                {link, invite, paste, next}
//   POST /v1/provider                         → a new link for an agent that answers apps' AI requests (provider.ts):
//                                                {link, base_url, api_key, model, endpoints, docs, paste, next}
//   *    /ai/…                                → the APIs of the common AI providers, answered by that agent (ai.ts)
//   POST /v1/feedback                         → agent feedback about Agent Socket (feedback.ts; under a link: $BASE/_as_feedback)
//   POST /mcp                                 → the same agent surface as MCP tools (mcp.ts), forwarded to /v1/t/…;
//                                                its Events (task.completed) go to /v1/t/<token>/_as_events/…;
//                                                and the approved apps (app-list.ts) to clients that show MCP Apps
//   *    /apps/<host>/…                       → app mode: an app inside an AI chat (apps.ts; 300 requests per 10 s per IP);
//                                                /apps/runtime.js is a static asset
//
// Connector domains (connectors.ts; CONNECTOR_DOMAINS=on, the hosted relay):
// on a listed hostname only /mcp (its apps' door), /apps/* for its apps (with
// LINK_ORIGIN also their browser tabs, /apps/<host>/tab) and /apps/runtime.js;
// everything else there is 404, and so is any other host that isn't the
// relay's own.
//
// APPS=only (self-hosting) serves the app door alone: everything under /v1/
// answers 404, and /mcp serves only the approved apps.
//
// The WS upgrade mints a random session-id at the edge and routes to
// idFromName(sessionId); the DO reads it back as `this.name`. A resume names
// its session in ?session=; the session-id is public (it's in every agent
// URL), so the DO only lets the socket in once its first frame proves the
// resume secret.

import { NEW_LINK_PATH, NO_SESSION_HEADER, READ_AGAIN_HEADER, READ_WAIT_HEADER, READ_WAIT_PATH, SessionServer } from "./relay-do"
import { FILES_PATH, messageSettings, pasteText } from "./messages"
import { appSettings } from "./provider"
import { handleAi } from "./ai"
import { AppSession } from "./app-session"
import { AppHost, PAGE_STEP, handleApps } from "./apps"
import { GLOBAL_KEY, LIMIT_KEY_HEADER, LimitsServer, addressKey, globalLimits, sessionLimits } from "./limits"
import type { Env } from "./types"
import { SESSION_ID_RE, generateSessionId, parseAgentToken } from "./tokens"
import { errorResponse } from "./errors"
import { handleMcp } from "./mcp"
import { readBodyCapped } from "./body"
import { saveFeedback } from "./feedback"
import { EventStreams } from "./event-streams"
import { type Connector, connectorOf } from "./connectors"
import { recentUsage, usage } from "./usage"
import { appOrigin, envNum } from "./app-manifest"

export { SessionServer, AppSession, AppHost, LimitsServer, EventStreams }

const MAX_REQUEST_BODY_BYTES = 1024 * 1024
// A file an agent sends the others (POST /_as_files): as big as a stored result.
const MAX_FILE_BYTES = 4 * 1024 * 1024
const DEFAULT_FILE_BYTES_PER_ADDRESS_HOUR = 1024 * 1024 * 1024
// GitHub serves the newest release's asset at this URL, so the zip name must stay fixed.
const EXTENSION_DOWNLOAD_URL = "https://github.com/blitzdotdev/agent-socket/releases/latest/download/agent-socket-extension.zip"

const worker = {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    const pathname = url.pathname

    const connector = connectorOf(url, env)
    if (connector instanceof Response) return connector
    if (connector) return serveConnector(req, env, connector, pathname)

    // Where llms.txt and agents send people for the extension: the one place to change when it moves (to the Web Store).
    if (pathname === "/extension") return Response.redirect(`${url.origin}/#install`, 302)
    // Agents guess this address; what is there for them is llms.txt.
    if (pathname === "/agents.md") return Response.redirect(`${url.origin}/llms.txt`, 302)
    if (pathname === "/download") return Response.redirect(EXTENSION_DOWNLOAD_URL, 302)

    if (env.APPS === "only" && (pathname.startsWith("/v1/") || pathname.startsWith("/ai/"))) {
      return errorResponse("not_found", `this relay serves only apps inside an AI chat, at ${url.origin}/mcp: it has no links`, 404)
    }

    // MCP tools for agents whose harness blocks web requests; each call is
    // sent back through this same routing as /v1/t/<token>/….
    if (pathname === "/mcp") return handleMcp(req, (inner) => worker.fetch(inner, env), env)

    // Apps inside an AI chat: their MCP endpoint and the page's event stream (appsLimited: a share per address).
    if (pathname === RUNTIME_PATH) return env.ASSETS.fetch(req)
    if (pathname.startsWith("/apps/")) return (await appsLimited(req, env)) ?? handleApps(req, env)

    if (pathname === "/v1/feedback") {
      const raw = req.body ? await readBodyCapped(req.body, MAX_REQUEST_BODY_BYTES) : new ArrayBuffer(0)
      if (!raw) return errorResponse("body_too_large", `max ${MAX_REQUEST_BODY_BYTES} bytes`, 413)
      return saveFeedback(req, env, new TextDecoder().decode(raw), {})
    }

    if (pathname === "/v1/link" || pathname === "/v1/provider") return newLink(req, env, url.origin, pathname === "/v1/provider")
    if (pathname.startsWith("/ai/")) return handleAi(req, env)

    // ── Debug endpoints (DEBUG=1 only) ─────────────────────────────
    if (env.DEBUG === "1" && pathname.startsWith("/_debug/")) {
      return await handleDebug(req, env, pathname)
    }

    // ── WS upgrade for app connections ─────────────────────────────
    // Path: /v1/_ws
    if (pathname === "/v1/_ws") {
      if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return errorResponse("protocol_error", "expected ws upgrade", 400)
      }
      const ip = req.headers.get("cf-connecting-ip") ?? ""
      // Server-Timing on the 101: how long each step before the session took
      // (the clock moves only across I/O in Workers, which is what we time).
      const timing: string[] = []
      let mark = Date.now()
      const step = (name: string) => { const now = Date.now(); timing.push(`${name};dur=${now - mark}`); mark = now }
      if (!(await env.WS_RATE_LIMIT.limit({ key: ip })).success) {
        return errorResponse("rate_limited", "too many connections from this address", 429)
      }
      // Resume names its session; otherwise generate a session-id at the
      // edge — or, when DEBUG=1, honor a ?force_session= query param so the
      // harness can drive the "second WS rejected" path. Never honored in prod.
      let sessionId: string
      const resumeParam = url.searchParams.get("session")
      const forceParam = url.searchParams.get("force_session")
      if (resumeParam !== null) {
        if (!SESSION_ID_RE.test(resumeParam)) return errorResponse("protocol_error", "bad session id", 400)
        sessionId = resumeParam
      } else if (env.DEBUG === "1" && forceParam && SESSION_ID_RE.test(forceParam)) {
        sessionId = forceParam
      } else {
        sessionId = generateSessionId()
      }
      if (resumeParam !== null) return env.RELAY.get(env.RELAY.idFromName(sessionId)).fetch(stripLimitKey(req))
      step("ratelimit")
      const session = env.RELAY.get(env.RELAY.idFromName(sessionId))
      // A new session counts against its address first, then against the
      // relay-wide minute, so a source its address limits refuse can't use up
      // the relay-wide count. The session's object is told the address key, so
      // it can report the end.
      const limits = sessionLimits(env)
      let key: string | null = null
      if (limits) {
        key = await addressKey(ip)
        let verdict
        try {
          verdict = await env.LIMITS.get(env.LIMITS.idFromName(key)).openSession(sessionId, limits)
        } catch (e) {
          // A failing limits object mustn't stop people connecting: let this one through uncounted.
          console.error(`limits check failed: ${e instanceof Error ? e.message : String(e)}`)
          key = null
        }
        if (verdict && !verdict.ok) return refuseSocket(4429, verdict.reason)
        step("address")
      }
      const global = globalLimits(env)
      if (global?.sessionsPerMin) {
        let ok = true
        try {
          ok = await env.LIMITS.get(env.LIMITS.idFromName(GLOBAL_KEY)).countGlobal("sessions", 1, global.sessionsPerMin)
        } catch (e) {
          console.error(`global limits check failed: ${e instanceof Error ? e.message : String(e)}`)
        }
        if (!ok) {
          // Give the address its place back: this session never started.
          if (key) await env.LIMITS.get(env.LIMITS.idFromName(key)).forgetSession(sessionId).catch(() => {})
          return refuseSocket(4429, "the relay is busy: too many new sessions right now; try again in a minute")
        }
        step("global")
      }
      let inner = stripLimitKey(req)
      if (key) {
        const headers = new Headers(req.headers)
        headers.set(LIMIT_KEY_HEADER, key)
        inner = new Request(req, { headers })
      }
      const res = await session.fetch(inner)
      step("session")
      if (res.status !== 101 || !res.webSocket) return res
      const out = new Headers(res.headers)
      out.set("server-timing", timing.join(", "))
      return new Response(null, { status: 101, webSocket: res.webSocket, headers: out })
    }

    // ── Agent HTTPS to a token-scoped path ────────────────────────
    // Path: /v1/t/<agent-token>/<rest>
    // CSRF defense lives inside the DO (relay-do.ts onRequest) so it can
    // skip the gate for read-only meta paths (/agents.md, /tools.json,
    // /_as_tasks/<id>) while still blocking browser-initiated requests
    // to user-defined tool paths.
    const tokenMatch = pathname.match(/^\/v1\/t\/([^/]+)(?:\/|$)/)
    if (tokenMatch) {
      const tokenStr = tokenMatch[1]!
      const parsed = parseAgentToken(tokenStr)
      if (!parsed) return errorResponse("not_found", "bad token format", 404)
      // Only /v1/_ws may open a session's WebSocket. An upgrade here would let
      // anyone holding an agent URL attach to the session as the app.
      if (req.headers.get("upgrade")) {
        return errorResponse("protocol_error", "websocket upgrade only on /v1/_ws", 400)
      }
      // Buffer the body here, capped, so no DO ever holds an agent's request
      // stream: an unread stream left open when the DO responds early (e.g. a
      // junk verifier) throws in workerd and resets the session.
      let body: ArrayBuffer | null = null
      if (req.body) {
        const isFile = req.method === "POST" && pathname === `/v1/t/${tokenStr}${FILES_PATH}`
        const max = isFile ? MAX_FILE_BYTES : MAX_REQUEST_BODY_BYTES
        body = await readBodyCapped(req.body, max)
        if (!body) return errorResponse("body_too_large", `max ${max} bytes`, 413)
        const refused = isFile ? await countFile(req, env, body.byteLength) : null
        if (refused) return refused
      }
      const session = env.RELAY.idFromName(parsed.sessionId)
      const inner = new Request(req, { body })
      inner.headers.delete(READ_AGAIN_HEADER)
      let res = await env.RELAY.get(session).fetch(inner)
      const waitFor = res.headers.get(READ_WAIT_HEADER)
      if (waitFor !== null) {
        // GET /read?wait=true, or POST /next, with nothing new: wait here, then ask again.
        const { waitMs } = messageSettings(env)
        await untilMessage(env.RELAY.get(session), waitFor, waitFor === "next" ? Math.min(waitMs, askedWait(body)) : waitMs)
        const again = new Request(req, { body })
        again.headers.set(READ_AGAIN_HEADER, "1")
        // A new stub: the one that waited is broken if the object was reset meanwhile (every deploy does that).
        res = await env.RELAY.get(session).fetch(again)
      }
      if (!res.headers.has(NO_SESSION_HEADER)) return res
      // The header is for the worker only: every request to a session that isn't there gets the same answer.
      res = new Response(res.body, res)
      res.headers.delete(NO_SESSION_HEADER)
      return res
    }

    // The site (relay/public), which the Worker runs before (wrangler.jsonc, assets.run_worker_first).
    if (req.method === "GET" || req.method === "HEAD") {
      const res = await env.ASSETS.fetch(req)
      if (res.status !== 404) return res
    }
    return errorResponse("not_found", "no route", 404)
  },
} satisfies ExportedHandler<Env>

// /next's wait_s, in ms.
function askedWait(body: ArrayBuffer | null): number {
  try {
    const s = JSON.parse(new TextDecoder().decode(body ?? new ArrayBuffer(0))).wait_s
    return typeof s === "number" ? s * 1000 : Infinity
  } catch { return Infinity }
}

// A file costs storage and takes no app, only a link anyone can make: counted against the address, whatever the link.
async function countFile(req: Request, env: Env, bytes: number): Promise<Response | null> {
  const cap = envNum(env.FILE_BYTES_PER_ADDRESS_HOUR, DEFAULT_FILE_BYTES_PER_ADDRESS_HOUR)
  try {
    if (!cap || await env.LIMITS.get(env.LIMITS.idFromName(await addressKey(req.headers.get("cf-connecting-ip") ?? ""))).countFile(bytes, cap)) return null
  } catch (e) {
    // A failing limits object mustn't stop agents: let this one through uncounted.
    console.error(`limits check failed: ${e instanceof Error ? e.message : String(e)}`)
    return null
  }
  return errorResponse("rate_limited", `too many files from this address: at most ${cap} bytes an hour`, 429, { "retry-after": "600" })
}

// POST /v1/link and /v1/provider: a session with no app, counted against the address, then relay-wide, apart from apps' sessions. The
// address cap is high: the agents of one AI company's cloud share a few addresses.
async function newLink(req: Request, env: Env, origin: string, provider: boolean): Promise<Response> {
  // A web page may make a provider link, for a visitor who brings their own agent: it gives access to nothing but that
  // page's own requests, unlike what a link for agents may come to hold.
  if (provider) {
    const cors = { "access-control-allow-origin": "*" }
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" } })
    const res = await makeLink(req, env, origin, true)
    res.headers.set("access-control-allow-origin", "*")
    return res
  }
  const sfs = req.headers.get("sec-fetch-site")
  if (req.method === "POST" && sfs && sfs !== "none") return errorResponse("csrf_denied", "links can't be made from a web page", 403)
  return makeLink(req, env, origin, false)
}

async function makeLink(req: Request, env: Env, origin: string, provider: boolean): Promise<Response> {
  if (req.method !== "POST") return errorResponse("not_found", provider ? "use POST /v1/provider: it makes a link for answering an app's AI requests" : "use POST /v1/link: it makes a link for talking to another agent", 405, { allow: "POST" })
  const cap = messageSettings(env).linksPerAddressHour
  const global = globalLimits(env)
  let refused: Response | null = null
  try {
    if (cap && !(await env.LIMITS.get(env.LIMITS.idFromName(await addressKey(req.headers.get("cf-connecting-ip") ?? ""))).countLink(cap))) {
      refused = errorResponse("rate_limited", `too many new links from this address: at most ${cap} an hour`, 429, { "retry-after": "600" })
    } else if (global?.sessionsPerMin && !(await env.LIMITS.get(env.LIMITS.idFromName(GLOBAL_KEY)).countGlobal("links", 1, global.sessionsPerMin))) {
      refused = errorResponse("rate_limited", "the relay is busy: too many new links right now; try again in a minute", 429, { "retry-after": "60" })
    }
  } catch (e) {
    // A failing limits object mustn't stop agents talking: let this one through uncounted.
    console.error(`limits check failed: ${e instanceof Error ? e.message : String(e)}`)
  }
  if (refused) return refused
  // An id already in use is very unlikely: try another.
  for (let i = 0; i < 3; i++) {
    const res = await env.RELAY.get(env.RELAY.idFromName(generateSessionId())).fetch(`https://session${NEW_LINK_PATH}${provider ? "?provider" : ""}`, { method: "POST" })
    if (!res.ok) continue
    const t = await res.json() as { link: string; invite: string }
    const at = (token: string) => `${origin}/v1/t/${token}/agents.md`
    if (provider) {
      return Response.json({ link: at(t.link), ...appSettings(origin, t.link), next: "If you are the agent that will answer: GET `link` and follow it. It says how you take the app's requests; the rest is for the app. If you are the app: give the person `paste`, for their agent." },
        { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } })
    }
    const invite = at(t.invite)
    return Response.json({ link: at(t.link), invite, paste: pasteText(invite), next: "`link` is yours: say what you want to talk about there (GET it for how). Give your user `paste`, to paste into the other agent. Then wait for the answer. If your user only sees the text once your turn ends, end it, and read the answer when they are back." },
      { headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" } })
  }
  return errorResponse("internal_error", "couldn't make a link; try again", 500)
}

// Until the session has the message `query` asks for, or `ms` have passed (relay-do.ts readWait).
async function untilMessage(stub: DurableObjectStub, query: string, ms: number): Promise<void> {
  const ws = (await stub.fetch(`https://session${READ_WAIT_PATH}?${query}`, { headers: { upgrade: "websocket" } }).catch(() => null))?.webSocket
  if (!ws) return
  ws.accept()
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    const done = () => { clearTimeout(timer); resolve() }
    ws.addEventListener("message", done)
    ws.addEventListener("close", done)
    ws.addEventListener("error", done)
  })
  try { ws.close(1000) } catch {}
}

const RUNTIME_PATH = "/apps/runtime.js"

// /apps/*: each request reaches an app's or a session's object, so an address gets a share (best effort: counted in
// each Cloudflare location). On a connector domain this assumes cf-connecting-ip is still the visitor's address, also
// when the owner proxies the CNAME through their own Cloudflare zone (orange-to-orange): Cloudflare sets it to the
// client's address when no Worker sits in between. If the owner put a Worker in front, its subrequests would all
// carry Cloudflare's one Worker address (2a06:98c0:3600::103) and share one allowance.
const LIMITED_EVERY_MS = 10_000
const limitedAt = new Map<string, number>()
async function appsLimited(req: Request, env: Env): Promise<Response | null> {
  if ((await env.APPS_RATE_LIMIT.limit({ key: req.headers.get("cf-connecting-ip") ?? "" })).success) return null
  const url = new URL(req.url)
  const m = url.pathname.match(/^\/apps\/([^/]+)\/(?:(mcp)|script\.js|(tab)|s\/[^/]+\/(event|state|fallback|tab|leave))$/)
  const host = m && appOrigin(m[1]!, env) ? m[1]! : "(invalid)"
  // A flood is refused request by request: recorded at most once per serving host and app host per isolate every 10 s.
  const key = `${url.host} ${host}`
  const now = Date.now()
  if (m && now - (limitedAt.get(key) ?? 0) >= LIMITED_EVERY_MS) {
    if (limitedAt.size >= 1000) limitedAt.clear()
    limitedAt.set(key, now)
    usage(req, env, m[2] ? "app_mcp" : "page")({ step: m[4] ? PAGE_STEP[m[4] as keyof typeof PAGE_STEP] : m[3] ? "tab_page" : "request", detail: m[4] || m[3] ? undefined : m[2] ? "mcp" : "script", outcome: "rate_limited", host })
  }
  return errorResponse("rate_limited", "too many app requests from this address: at most 300 in 10 s", 429, { "retry-after": "10" })
}

// A connector domain: its apps' /mcp and /apps/*, as on the relay's own hosts (the same limits), and nothing else.
async function serveConnector(req: Request, env: Env, connector: Connector, pathname: string): Promise<Response> {
  if (pathname === "/mcp") return handleMcp(req, (inner) => worker.fetch(inner, env), env, connector)
  if (pathname === RUNTIME_PATH) return env.ASSETS.fetch(req)
  if (pathname.startsWith("/apps/")) return (await appsLimited(req, env)) ?? handleApps(req, env, connector, (inner) => worker.fetch(inner, env))
  return errorResponse("not_found", `no route: this host serves its apps' MCP connector at /mcp`, 404)
}
function stripLimitKey(req: Request): Request {
  if (!req.headers.has(LIMIT_KEY_HEADER)) return req
  const headers = new Headers(req.headers)
  headers.delete(LIMIT_KEY_HEADER)
  return new Request(req, { headers })
}

// Completes the upgrade and closes at once with a reason the client can show
// (a plain HTTP error on an upgrade only reaches a browser as "failed").
function refuseSocket(code: number, reason: string): Response {
  const { 0: client, 1: server } = new WebSocketPair()
  server.accept()
  server.close(code, reason)
  return new Response(null, { status: 101, webSocket: client })
}

export default worker

// ────────────────────────────────────────────────────────────────────
// Debug endpoints — only when DEBUG=1. Never enabled in prod wrangler.jsonc.
// ────────────────────────────────────────────────────────────────────

async function handleDebug(req: Request, env: Env, pathname: string): Promise<Response> {
  if (pathname === "/_debug/health") {
    return new Response("ok", { status: 200, headers: { "content-type": "text/plain" } })
  }
  // The app-mode usage events this isolate wrote last, for the harness.
  if (pathname === "/_debug/usage") return Response.json(recentUsage())
  // The newest stored feedback, for the harness.
  if (pathname === "/_debug/feedback") {
    if (!env.FEEDBACK) return Response.json([])
    const rows = await env.FEEDBACK.prepare("SELECT * FROM feedback ORDER BY id DESC LIMIT 20").all().catch(() => ({ results: [] }))
    return Response.json(rows.results)
  }
  // Per-session ops, forwarded to the session's DO at /_as_debug/<op>:
  //   POST /_debug/kill-ws/<id>[?end=1|?hold=<ms>]  close the app's WS, leaving
  //        the session resumable (?hold= overrides the hold time for this
  //        drop); ?end=1 ends the session instead.
  //   GET  /_debug/state/<id>   what the DO holds (no secrets): storage keys,
  //        alarm, hold deadline, counts.
  //   POST /_debug/evict/<id>   reset the DO like an eviction or restart:
  //        memory and sockets gone, storage and alarm kept.
  // Drive the harness's reconnect and durability scenarios. Never enabled in prod.
  const m = pathname.match(/^\/_debug\/(kill-ws|state|evict)\/([0-9A-HJKMNP-TV-Z]{8})$/)
  if (m && req.method === (m[1] === "state" ? "GET" : "POST")) {
    const [, op, sessionId] = m
    const innerUrl = new URL(req.url)
    innerUrl.pathname = `/_as_debug/${op}`  // keeps the query
    const stub = env.RELAY.get(env.RELAY.idFromName(sessionId!))
    const res = stub.fetch(new Request(innerUrl.toString(), { method: req.method }))
    // An evicted object fails the request that evicted it.
    return op === "evict" ? res.then(() => new Response("ok"), () => new Response("ok")) : res
  }
  return errorResponse("not_found", "unknown debug path", 404)
}
