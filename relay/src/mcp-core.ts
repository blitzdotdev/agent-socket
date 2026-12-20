// What every MCP endpoint of the relay shares: the two protocol eras, the
// JSON-RPC plumbing, and MCP tasks with sealed ids. Two servers use it: /mcp
// (mcp.ts, the link door and the approved apps) and, with app mode,
// /apps/<host>/mcp (apps.ts).
//
// Both protocol eras: 2026-07-28 (no initialize; each request names its
// version and the client's capabilities in params._meta, the MCP-Protocol-
// Version / Mcp-Method / Mcp-Name headers must match the body, results carry
// resultType, server/discover describes the server) and the initialize-based
// revisions up to 2025-11-25. The era is the request's: a body whose _meta
// names a version (and isn't initialize) is 2026-07-28. Clients offer the MCP
// tasks capability per request on 2026-07-28 (claude.ai and Claude Code did;
// on the older era they offered none), so tasks need this era. The Events
// extension (events.ts) is defined for 2026-07-28 only: a server that has it
// declares it in server/discover, and events/* is answered on that era alone.

import { errorResponse } from "./errors"
import { readBodyCapped } from "./body"

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
export type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource_link"; uri: string; name: string; mimeType: string; size: number }
export type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: { [k: string]: Json } }

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]  // the initialize-based ones
export const MODERN_VERSION = "2026-07-28"
export const SUPPORTED_VERSIONS = [MODERN_VERSION, ...PROTOCOL_VERSIONS]
// The _meta keys of a 2026-07-28 request and result.
const META_VERSION = "io.modelcontextprotocol/protocolVersion"
const META_CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities"
const META_SERVER = "io.modelcontextprotocol/serverInfo"
// How long a 2026-07-28 client may keep a listing: what these servers list changes only with a deploy (or an app's manifest, cached as long).
const LIST_TTL_MS = 3_600_000
const LISTED = new Set(["server/discover", "tools/list", "resources/list", "resources/templates/list", "resources/read"])
const MAX_MESSAGES = 20

export const TASKS_EXT = "io.modelcontextprotocol/tasks"
// The hosted relay's names: its links are served on any of them, and an Events webhook may not point at them.
export const RELAY_HOSTS = new Set(["agentsocket.dev", "www.agentsocket.dev", "aisocket.dev", "www.aisocket.dev"])
export const EVENTS_EXT = "io.modelcontextprotocol/events"
// MCP Apps (SEP-1865): a client that shows an app's page declares this extension, with the page's MIME type.
export const UI_EXT = "io.modelcontextprotocol/ui"
export const UI_MIME = "text/html;profile=mcp-app"

/** One MCP server: what it says about itself, and its answer to each request the core doesn't answer itself. */
export interface McpServer {
  serverInfo: { name: string; title: string; version: string }
  instructions: string
  /** The capabilities, extensions included (the core adds nothing). */
  capabilities: { [k: string]: Json }
  /**
   * Any request but initialize, server/discover and ping: a JSON-RPC result or
   * error (rpcResult / rpcError). An unknown method is -32601.
   */
  answer(m: Rpc): Promise<object>
  /**
   * The Events extension, if the server has it: any events/* request of protocol 2026-07-28, answered with a
   * JSON-RPC result or error, or (events/stream) a Response of its own.
   */
  events?: (m: Rpc) => Promise<object | Response>
  /**
   * What a client that shows MCP Apps (declaresUi) is told instead, when the server also lists things only to those.
   * On 2026-07-28 each request says whether it is one; before it only initialize does, so its reply hands such a
   * client a session id that says it (below).
   */
  ui?: { instructions: string; capabilities: { [k: string]: Json } }
  /** The 2026-07-28 cache hint on listings (LISTED), when it isn't an hour for anyone. */
  listCache?: { ttlMs: number; cacheScope: "public" | "private" }
}

// The server as this client sees it: its UI variant for a client that shows MCP Apps (caps: the client's capabilities).
const asSeenBy = (server: McpServer, caps: Json | undefined): McpServer => server.ui && hasUi(caps) ? { ...server, ...server.ui } : server

const metaOf = (m: Rpc | undefined) => (m?.params?._meta && typeof m.params._meta === "object" && !Array.isArray(m.params._meta) ? m.params._meta : {}) as { [k: string]: Json }

/**
 * A server, or why there is none right now (e.g. an app's manifest that doesn't load): every request gets that as an
 * error. It gets the request's messages (a 2026-07-28 request is one).
 */
export type ServerLoader = (messages: Rpc[]) => Promise<McpServer | { unavailable: string }>

/** POST <endpoint>: JSON-RPC 2.0 over Streamable HTTP, stateless, JSON replies. The server is loaded once the body has parsed. */
const MAX_MCP_BODY = 1024 * 1024

export async function serveMcp(req: Request, load: ServerLoader): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("This MCP endpoint takes JSON-RPC over POST.", { status: 405, headers: { allow: "POST", "content-type": "text/plain; charset=utf-8" } })
  }
  // Browser pages can't use it: the same rule as tool calls (a browser always
  // sends Sec-Fetch-Site; MCP clients run outside one). This also covers the
  // DNS-rebinding concern the MCP spec raises about Origin.
  const sfs = req.headers.get("sec-fetch-site")
  if (sfs && sfs !== "none") return errorResponse("csrf_denied", "MCP calls are not allowed from browser pages", 403)

  // A size cap before parsing (the link door's tool calls have theirs in the worker).
  if (Number(req.headers.get("content-length") ?? 0) > MAX_MCP_BODY) return rpcReply(rpcError(null, -32600, `the body is over ${MAX_MCP_BODY} bytes`), 413)
  const raw = req.body ? await readBodyCapped(req.body, MAX_MCP_BODY) : new ArrayBuffer(0)
  if (!raw) return rpcReply(rpcError(null, -32600, `the body is over ${MAX_MCP_BODY} bytes`), 413)
  let parsed: unknown
  try { parsed = JSON.parse(new TextDecoder().decode(raw)) } catch { return rpcReply(rpcError(null, -32700, "parse error: the body is not JSON")) }
  const batch = Array.isArray(parsed)
  const one = parsed as Rpc
  const server = await load((batch ? parsed : [parsed]) as Rpc[])
  if ("unavailable" in server) return rpcReply(rpcError(batch ? null : one?.id ?? null, -32603, server.unavailable))
  if (!batch && typeof metaOf(one)[META_VERSION] === "string" && one.method !== "initialize") {
    return handleModern(req, one, server)
  }
  const messages = (batch ? parsed : [parsed]) as Rpc[]
  if (batch && messages.some((m) => typeof metaOf(m)[META_VERSION] === "string" && m.method !== "initialize")) {
    return rpcReply(rpcError(null, -32600, `a batch is not allowed on ${MODERN_VERSION}`), 400)
  }
  if (!messages.length || messages.length > MAX_MESSAGES) return rpcReply(rpcError(null, -32600, `send 1 to ${MAX_MESSAGES} messages`))

  const replies: object[] = []
  let ui = false
  for (const m of messages) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      replies.push(rpcError(m?.id ?? null, -32600, "not a JSON-RPC 2.0 request"))
      continue
    }
    if (m.id === undefined) continue  // a notification (e.g. notifications/initialized): no reply
    if (m.method === "initialize" && server.ui && hasUi(m.params?.capabilities)) ui = true
    replies.push(await answerOne(m, server))
  }
  if (!replies.length) return new Response(null, { status: 202 })
  // The client sends the session id back on every request (Streamable HTTP), so later requests can tell it shows apps.
  return rpcReply(batch ? replies : replies[0]!, 200, ui ? { "mcp-session-id": UI_SESSION + toB64url(crypto.getRandomValues(new Uint8Array(16))) } : {})
}

// ── Which clients show MCP Apps ──────────────────────────────────────────
// The relay keeps no sessions: on the initialize era the session id it gives a
// client that declared the extension carries that fact, and nothing else. It
// isn't a credential: a client that fakes it only gets the app tools listed.
const UI_SESSION = "ui."

// Declared with the page's MIME type in mimeTypes (required by the spec; a declaration without the list is taken too).
function hasUi(caps: Json | undefined): boolean {
  const ext = caps && typeof caps === "object" && !Array.isArray(caps) ? (caps.extensions as { [k: string]: Json } | undefined)?.[UI_EXT] : undefined
  if (!ext || typeof ext !== "object" || Array.isArray(ext)) return false
  return !Array.isArray(ext.mimeTypes) || ext.mimeTypes.includes(UI_MIME)
}

/** Whether the client shows MCP Apps: on 2026-07-28 from this request's _meta, before it from the session id initialize gave it. */
export function declaresUi(req: Request, m: Rpc): boolean {
  const meta = metaOf(m)
  if (typeof meta[META_VERSION] === "string") return hasUi(meta[META_CLIENT_CAPS])
  return (req.headers.get("mcp-session-id") ?? "").startsWith(UI_SESSION)
}

// One request of the initialize-based era (or, from handleModern, of either).
async function answerOne(m: Rpc, server: McpServer): Promise<object> {
  const id = m.id ?? null
  switch (m.method) {
    case "initialize": {
      const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : ""
      server = asSeenBy(server, m.params?.capabilities)
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: server.capabilities, serverInfo: server.serverInfo, instructions: server.instructions,
      })
    }
    case "ping":
      return rpcResult(id, {})
    default:
      try {
        return await server.answer(m)
      } catch (e) {
        // Anything unexpected fails this message only, not the whole batch.
        return rpcError(id, -32603, `internal error: ${e instanceof Error ? e.message : String(e)}`)
      }
  }
}

// One request of protocol 2026-07-28 (batches aren't allowed there). Errors in
// the version or the headers are HTTP 400 with a JSON-RPC error; an unknown
// method is 404.
const TASK_METHODS = new Set(["tasks/get", "tasks/update", "tasks/cancel"])

async function handleModern(req: Request, m: Rpc, server: McpServer): Promise<Response> {
  const id = m.id ?? null
  const version = metaOf(m)[META_VERSION]
  if (version !== MODERN_VERSION) {
    return rpcReply(rpcError(id, -32022, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: version ?? null }), 400)
  }
  const mismatch = headerMismatch(req.headers, m)
  if (mismatch) return rpcReply(rpcError(id, -32020, `Header mismatch: ${mismatch}`), 400)
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcReply(rpcError(id, -32600, "not a JSON-RPC 2.0 request"), 400)
  if (m.id === undefined || m.id === null) return new Response(null, { status: 202 })
  const cache = LISTED.has(m.method) ? server.listCache ?? { ttlMs: LIST_TTL_MS, cacheScope: "public" } : {}
  if (m.method === "server/discover") {
    server = asSeenBy(server, metaOf(m)[META_CLIENT_CAPS])
    const caps = server.events
      ? { ...server.capabilities, extensions: { ...(server.capabilities.extensions as { [k: string]: Json } | undefined), [EVENTS_EXT]: {} } }
      : server.capabilities
    return rpcReply(rpcResult(id, {
      resultType: "complete", supportedVersions: SUPPORTED_VERSIONS, capabilities: caps,
      _meta: { [META_SERVER]: server.serverInfo }, instructions: server.instructions, ...cache,
    }))
  }
  let answered: object | Response
  if (m.method.startsWith("events/") && server.events) {
    try {
      answered = await server.events(m)
    } catch (e) {
      answered = rpcError(id, -32603, `internal error: ${e instanceof Error ? e.message : String(e)}`)
    }
    if (answered instanceof Response) return answered
  } else {
    // The same answers as the older era; results say what they are.
    answered = await answerOne(m, server)
  }
  const out = answered as { result?: { resultType?: string }; error?: { code?: number } }
  // 404 only for a method the server doesn't have: tasks/cancel answers -32601 ("can't cancel") in a 200, as PR #5 did.
  if (out.error?.code === -32601 && !TASK_METHODS.has(m.method)) return rpcReply(out, 404)
  if (out.result && !out.result.resultType) out.result = { resultType: "complete", ...out.result, ...cache }
  return rpcReply(out)
}

// Methods whose Mcp-Name header must match the body: params.uri for resources/read, else params.name.
const NAMED_METHODS = new Set(["tools/call", "resources/read", "prompts/get", "events/poll", "events/stream", "events/subscribe", "events/unsubscribe"])

// Why a 2026-07-28 request's headers don't match its body, or null.
function headerMismatch(headers: Headers, m: Rpc): string | null {
  const version = metaOf(m)[META_VERSION]
  const got = headers.get("mcp-protocol-version")
  if (got !== version) return `MCP-Protocol-Version header ${got ?? "(missing)"} does not match the body's ${String(version)}`
  if (m.id === undefined || m.id === null) return null  // no headers are defined for a notification
  if (headers.get("mcp-method") !== m.method) return `Mcp-Method header ${headers.get("mcp-method") ?? "(missing)"} does not match the body's ${String(m.method)}`
  if (NAMED_METHODS.has(m.method!)) {
    const want = m.method === "resources/read" ? m.params?.uri : m.params?.name
    const name = headerValue(headers.get("mcp-name"))
    if (name !== want) return `Mcp-Name header ${name ?? "(missing)"} does not match the body's ${String(want)}`
  }
  return null
}

// A header value, decoded from the "=?base64?…?=" form Streamable HTTP uses for non-ASCII values.
function headerValue(v: string | null): string | null {
  const m = v?.match(/^=\?base64\?([A-Za-z0-9+/=]*)\?=$/)
  if (!m) return v
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(atob(m[1]!), (c) => c.charCodeAt(0))) } catch { return null }
}

export const rpcResult = (id: Rpc["id"], result: object) => ({ jsonrpc: "2.0", id, result })
export const rpcError = (id: Rpc["id"], code: number, message: string, data?: Json) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
export const rpcReply = (body: object, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff", ...headers } })

// ── MCP tasks (the io.modelcontextprotocol/tasks extension) ─────────────
// A client that offers the extension on a tools/call can get a task instead
// of a result; it then polls tasks/get by itself and hands the result to the
// model when it's done (claude.ai, Claude Code). The relay keeps no task
// table: a task id is sealed (AES-GCM, key from MCP_TASK_SECRET) and carries
// what tasks/get needs to find the outcome. Each kind of task has its own
// prefix, which is also the cipher's associated data, so an id of one kind
// never opens as another.

/** Whether this tools/call offers the tasks extension (2026-07-28: in _meta's client capabilities). */
export function offersTasks(m: Rpc): boolean {
  const caps = metaOf(m)[META_CLIENT_CAPS] as { extensions?: { [k: string]: Json } } | undefined
  return !!caps && typeof caps === "object" && !!caps.extensions && typeof caps.extensions === "object" && TASKS_EXT in caps.extensions
}

const keys = new Map<string, Promise<CryptoKey>>()
/** The AES-GCM key for task ids, from MCP_TASK_SECRET; null without one (then no server offers tasks). */
export function taskKey(secret: string | undefined): Promise<CryptoKey> | null {
  if (!secret) return null
  let k = keys.get(secret)
  if (!k) {
    k = crypto.subtle.digest("SHA-256", new TextEncoder().encode("agent-socket mcp task id\n" + secret))
      .then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]))
    keys.set(secret, k)
  }
  return k
}
export const toB64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))

// The associated data a sealed id is bound to: its kind, and what it may be opened for (bind), if anything.
const aadOf = (prefix: string, bind?: string) => new TextEncoder().encode(bind === undefined ? prefix : `${prefix}\n${bind}`)

/**
 * A task id: prefix + "." + base64url(iv ‖ AES-GCM(JSON parts)). bind: what else it is bound to (in the associated
 * data, not in the id): it opens only with the same bind.
 */
export async function sealTaskId(prefix: string, parts: Json[], key: CryptoKey, bind?: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aadOf(prefix, bind) }, key, new TextEncoder().encode(JSON.stringify(parts))))
  const out = new Uint8Array(iv.length + sealed.length)
  out.set(iv); out.set(sealed, iv.length)
  return `${prefix}.${toB64url(out)}`
}

/** The parts sealed in a task id of this prefix, or null (not one, forged, or another kind). */
export async function openTaskId(prefix: string, id: Json | undefined, key: CryptoKey, bind?: string): Promise<Json[] | null> {
  if (typeof id !== "string" || !id.startsWith(prefix + ".") || !/^[A-Za-z0-9_-]{40,1500}$/.test(id.slice(prefix.length + 1))) return null
  const bytes = (() => { try { return fromB64url(id.slice(prefix.length + 1)) } catch { return null } })()
  if (!bytes) return null
  const open = async (aad: Uint8Array | null): Promise<Json[] | null> => {
    try {
      const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), ...(aad ? { additionalData: aad } : {}) }, key, bytes.slice(12))
      const parts = JSON.parse(new TextDecoder().decode(plain)) as unknown
      return Array.isArray(parts) ? parts as Json[] : null
    } catch { return null }
  }
  // Link-task ids from before the kind was sealed in (PR #5's build) have no associated data:
  // still read for that one prefix, so tasks in flight across the deploy keep working. Other kinds never
  // open that way, and an id of another kind can't pass for one (its associated data doesn't match).
  return (await open(aadOf(prefix, bind))) ?? (prefix === LEGACY_UNBOUND_PREFIX && bind === undefined ? await open(null) : null)
}
const LEGACY_UNBOUND_PREFIX = "as2"

export type TaskStatus = "working" | "completed"
export const TASK_POLL_MS = 2000

/** A task as tools/call (with resultType "task") and tasks/get answer it. */
export function taskShape(taskId: string, created: number, status: TaskStatus, ttlMs: number | null, extra: object = {}): object {
  return {
    taskId, status, createdAt: new Date(created).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs,
    ...(status === "working" ? { pollIntervalMs: TASK_POLL_MS } : {}), ...extra,
  }
}

// A reply in MCP's tool-result shape, {content: [{type: "text", text}, {type: "image", data, mimeType}, …]}:
// its content, given to the agent as it is (text as text, not inside JSON). Null for any other value. The SDK
// has the same check (sdk/src/mcp-app-tools.ts mcpContent).
export function mcpContent(v: Json): Content[] | null {
  const c = v && typeof v === "object" && !Array.isArray(v) ? (v as { content?: Json }).content : undefined
  if (!Array.isArray(c) || !c.length) return null
  const out: Content[] = []
  for (const x of c) {
    const o = x && typeof x === "object" && !Array.isArray(x) ? x as { [k: string]: Json } : null
    if (o?.type === "text" && typeof o.text === "string") out.push({ type: "text", text: o.text })
    else if (o?.type === "image" && typeof o.data === "string" && typeof o.mimeType === "string" &&
      /^image\/(?:png|jpeg|webp|gif)$/.test(o.mimeType) && /^[A-Za-z0-9+/=]*$/.test(o.data)) out.push({ type: "image", data: o.data, mimeType: o.mimeType })
    else return null
  }
  return out
}

// Data-URL images anywhere in a JSON value (a screenshot) → image content,
// with a placeholder in their place so the base64 isn't repeated as text.
export function pullImages(v: Json, out: Content[]): Json {
  return mapImages(v, (mimeType, data) => {
    out.push({ type: "image", mimeType, data })
    return `[image ${out.length}, attached]`
  })
}

// Each data-URL image anywhere in a JSON value, replaced by what `to` returns
// for its type and base64 data, in document order. Also the relay's
// Prefer: images=link (relay-do.ts), so both find the same images. A value
// nested deeper than MAX_IMAGE_DEPTH is returned as it is, before `to` sees
// anything: walking it would overflow the stack (a RangeError), and no
// screenshot sits that deep.
const MAX_IMAGE_DEPTH = 100
export function mapImages(v: Json, to: (mimeType: string, data: string) => Json): Json {
  return nestedDeeper(v, MAX_IMAGE_DEPTH) ? v : mapNested(v, to)
}

function mapNested(v: Json, to: (mimeType: string, data: string) => Json): Json {
  if (typeof v === "string") {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(v)
    return m ? to(m[1]!, m[2]!) : v
  }
  if (isRawJson(v)) return v
  if (Array.isArray(v)) return v.map((x) => mapNested(x, to))
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, mapNested(x, to)]))
  return v
}

// Whether `v` has arrays or objects nested more than `max` deep. Without
// recursion, so it's safe on any depth JSON.parse accepts.
function nestedDeeper(v: Json, max: number): boolean {
  const todo: [Json, number][] = [[v, 0]]
  while (todo.length) {
    const [x, depth] = todo.pop()!
    if (!x || typeof x !== "object" || isRawJson(x)) continue
    if (depth >= max) return true
    for (const y of Array.isArray(x) ? x : Object.values(x)) todo.push([y, depth + 1])
  }
  return false
}

// A number kept as its source text (JSON.rawJSON; relay-do.ts parseExact): a value, not an object to walk.
const isRawJson = (v: unknown): boolean => (JSON as unknown as { isRawJSON?: (v: unknown) => boolean }).isRawJSON?.(v) ?? false
