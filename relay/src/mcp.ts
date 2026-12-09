// MCP endpoint: the same agent surface as /v1/t/<token>/…, for harnesses that
// block web requests but let an agent use MCP tools (e.g. a claude.ai custom
// connector in a cloud session). It is not an MCP server per app: four
// generic tools take the link the user gave the agent, and each call is
// forwarded to that link's session exactly as the HTTP request would be.
//
//   POST /mcp   JSON-RPC 2.0 (MCP Streamable HTTP, stateless, JSON replies)
//
// Both protocol eras: 2026-07-28 (no initialize; each request names its
// version and the client's capabilities in params._meta, the MCP-Protocol-
// Version / Mcp-Method / Mcp-Name headers must match the body, results carry
// resultType, server/discover describes the server) and the initialize-based
// revisions up to 2025-11-25. The era is the request's: a body whose _meta
// names a version (and isn't initialize) is 2026-07-28. Clients offer the MCP
// tasks capability per request on 2026-07-28 (claude.ai and Claude Code did;
// on the older era they offered none), so tasks need this era.
//
// Tools: agents_md {link}, tools_json {link}, call {link, path, …},
// task_result {link, task_id}. The link is the key, as over HTTP; there is
// no other auth.

import { errorResponse } from "./errors"

/** Sends a request through the Worker's normal routing (worker.ts). */
export type Forward = (req: Request) => Promise<Response>

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]  // the initialize-based ones
const MODERN_VERSION = "2026-07-28"
const SUPPORTED_VERSIONS = [MODERN_VERSION, ...PROTOCOL_VERSIONS]
// The _meta keys of a 2026-07-28 request and result.
const META_VERSION = "io.modelcontextprotocol/protocolVersion"
const META_CLIENT_CAPS = "io.modelcontextprotocol/clientCapabilities"
const META_SERVER = "io.modelcontextprotocol/serverInfo"
const SERVER_INFO = { name: "agent-socket", title: "Agent Socket", version: "v1" }
// How long a 2026-07-28 client may keep discover's and tools/list's answers: the four tools change only with a deploy.
const LIST_TTL_MS = 3_600_000
const metaOf = (m: Rpc | undefined) => (m?.params?._meta && typeof m.params._meta === "object" && !Array.isArray(m.params._meta) ? m.params._meta : {}) as { [k: string]: Json }
// Hosts whose links this relay serves, besides the one the request came to.
const RELAY_HOSTS = new Set(["agentsocket.dev", "www.agentsocket.dev", "aisocket.dev", "www.aisocket.dev"])
const TOKEN_RE = /^as_[0-9A-HJKMNP-TV-Z]{8}_[A-Za-z0-9_-]{22}$/
const MAX_MESSAGES = 20

const INSTRUCTIONS = `Agent Socket: the user gives you a link like https://agentsocket.dev/v1/t/as_…/agents.md to a browser tab, an app or a terminal. Call agents_md with the link first and follow it, then tools_json to see the tools, then call for each action. Where agents.md says "<method> $BASE<path>", use call with that path. A 202 reply means the call is still running: poll task_result with its task id. The link is a secret: don't put it in files, settings or commits.`

const linkProp = { type: "string", description: "The Agent Socket link the user gave you (https://…/v1/t/as_…/agents.md), or just its as_… token." }
const CALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"]

const TOOLS = [
  {
    name: "agents_md",
    title: "Read an Agent Socket link's instructions",
    description: "Read agents.md for an Agent Socket link: what the app behind it is, how to use its tools, and its notes. Call this first.",
    inputSchema: { type: "object", properties: { link: linkProp }, required: ["link"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "tools_json",
    title: "List an Agent Socket link's tools",
    description: "List the tools behind an Agent Socket link: each tool's method, path, description and input schema.",
    inputSchema: { type: "object", properties: { link: linkProp }, required: ["link"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "call",
    title: "Call a tool behind an Agent Socket link",
    description: "Call one tool behind an Agent Socket link, the same as `<method> $BASE<path>` over HTTP. The reply is the tool's HTTP status and body; a 202 means it is still running (poll task_result). Screenshots in a reply come back as images.",
    inputSchema: {
      type: "object",
      properties: {
        link: linkProp,
        path: { type: "string", description: "The tool's path from tools_json, e.g. /page_info." },
        method: { type: "string", enum: CALL_METHODS, description: "Defaults to the method tools_json lists for this path, else POST." },
        body: { description: "The request body: an object or array is sent as JSON; a string is sent as text." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Extra request headers some tools read, such as x-why. Only content-type and x-… headers are sent." },
      },
      required: ["link", "path"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: "task_result",
    title: "Get the result of a running Agent Socket call",
    description: "Poll a call that answered 202 with a task id. Answers 202 again while it is still running; the finished result stays readable for an hour after the first read.",
    inputSchema: { type: "object", properties: { link: linkProp, task_id: { type: "string" } }, required: ["link", "task_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
]

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }
type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: { [k: string]: Json } }
type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
class ToolError extends Error {}

export async function handleMcp(req: Request, forward: Forward, opts: { taskSecret?: string } = {}): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("This MCP endpoint takes JSON-RPC over POST.", { status: 405, headers: { allow: "POST", "content-type": "text/plain; charset=utf-8" } })
  }
  // Browser pages can't use it: the same rule as tool calls (a browser always
  // sends Sec-Fetch-Site; MCP clients run outside one). This also covers the
  // DNS-rebinding concern the MCP spec raises about Origin.
  const sfs = req.headers.get("sec-fetch-site")
  if (sfs && sfs !== "none") return errorResponse("csrf_denied", "MCP calls are not allowed from browser pages", 403)

  let parsed: unknown
  try { parsed = await req.json() } catch { return rpcReply(rpcError(null, -32700, "parse error: the body is not JSON")) }
  const batch = Array.isArray(parsed)
  const key = opts.taskSecret ? await taskKey(opts.taskSecret) : null
  const origin = new URL(req.url)
  const one = parsed as Rpc
  if (!batch && typeof metaOf(one)[META_VERSION] === "string" && one.method !== "initialize") {
    return handleModern(req, one, origin, forward, key)
  }
  const messages = (batch ? parsed : [parsed]) as Rpc[]
  if (batch && messages.some((m) => typeof metaOf(m)[META_VERSION] === "string" && m.method !== "initialize")) {
    return rpcReply(rpcError(null, -32600, `a batch is not allowed on ${MODERN_VERSION}`), 400)
  }
  if (!messages.length || messages.length > MAX_MESSAGES) return rpcReply(rpcError(null, -32600, `send 1 to ${MAX_MESSAGES} messages`))

  const replies: object[] = []
  for (const m of messages) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      replies.push(rpcError(m?.id ?? null, -32600, "not a JSON-RPC 2.0 request"))
      continue
    }
    if (m.id === undefined) continue  // a notification (e.g. notifications/initialized): no reply
    replies.push(await answer(m, origin, forward, key))
  }
  if (!replies.length) return new Response(null, { status: 202 })
  return rpcReply(batch ? replies : replies[0]!)
}

// One request of protocol 2026-07-28 (batches aren't allowed there). Errors in
// the version or the headers are HTTP 400 with a JSON-RPC error; an unknown
// method is 404.
async function handleModern(req: Request, m: Rpc, origin: URL, forward: Forward, key: CryptoKey | null): Promise<Response> {
  const id = m.id ?? null
  const version = metaOf(m)[META_VERSION]
  if (version !== MODERN_VERSION) {
    return rpcReply(rpcError(id, -32022, "Unsupported protocol version", { supported: SUPPORTED_VERSIONS, requested: version ?? null }), 400)
  }
  const mismatch = headerMismatch(req.headers, m)
  if (mismatch) return rpcReply(rpcError(id, -32020, `Header mismatch: ${mismatch}`), 400)
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcReply(rpcError(id, -32600, "not a JSON-RPC 2.0 request"), 400)
  if (m.id === undefined || m.id === null) return new Response(null, { status: 202 })
  const listed = { ttlMs: LIST_TTL_MS, cacheScope: "public" }
  switch (m.method) {
    case "server/discover":
      return rpcReply(rpcResult(id, {
        resultType: "complete", supportedVersions: SUPPORTED_VERSIONS,
        capabilities: { tools: {}, ...(key ? { extensions: { [TASKS_EXT]: {} } } : {}) },
        _meta: { [META_SERVER]: SERVER_INFO }, instructions: INSTRUCTIONS, ...listed,
      }))
    case "tools/list":
      return rpcReply(rpcResult(id, { resultType: "complete", tools: TOOLS, ...listed }))
    case "ping":
    case "tools/call":
    case "tasks/get":
    case "tasks/update":
    case "tasks/cancel": {
      // The same answers as the older era; results say what they are.
      const out = await answer(m, origin, forward, key) as { result?: { resultType?: string } }
      if (out.result && !out.result.resultType) out.result = { resultType: "complete", ...out.result }
      return rpcReply(out)
    }
    default:
      return rpcReply(rpcError(id, -32601, `method not found: ${m.method}`), 404)
  }
}

// Why a 2026-07-28 request's headers don't match its body, or null.
function headerMismatch(headers: Headers, m: Rpc): string | null {
  const version = metaOf(m)[META_VERSION]
  const got = headers.get("mcp-protocol-version")
  if (got !== version) return `MCP-Protocol-Version header ${got ?? "(missing)"} does not match the body's ${String(version)}`
  if (m.id === undefined || m.id === null) return null  // no headers are defined for a notification
  if (headers.get("mcp-method") !== m.method) return `Mcp-Method header ${headers.get("mcp-method") ?? "(missing)"} does not match the body's ${String(m.method)}`
  if (m.method === "tools/call" || m.method === "resources/read" || m.method === "prompts/get") {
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

async function answer(m: Rpc, origin: URL, forward: Forward, key: CryptoKey | null): Promise<object> {
  const id = m.id ?? null
  switch (m.method) {
    case "initialize": {
      const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : ""
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {}, ...(key ? { extensions: { [TASKS_EXT]: {} } } : {}) },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      })
    }
    case "ping":
      return rpcResult(id, {})
    case "tools/list":
      return rpcResult(id, { tools: TOOLS })
    case "tools/call": {
      const name = m.params?.name
      const args = (m.params?.arguments ?? {}) as { [k: string]: Json }
      if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `unknown tool: ${String(name)}`)
      if (!args || typeof args !== "object" || Array.isArray(args)) return rpcError(id, -32602, "arguments must be an object")
      try {
        return rpcResult(id, await callTool(String(name), args, origin, forward, { taskKey: key && offersTasks(m) ? key : null }))
      } catch (e) {
        if (e instanceof ToolError) return rpcResult(id, { content: [{ type: "text", text: e.message }], isError: true })
        // Anything unexpected fails this message only, not the whole batch.
        return rpcError(id, -32603, `internal error: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    case "tasks/get":
    case "tasks/update":
    case "tasks/cancel": {
      const task = key ? await openTaskId(m.params?.taskId, key) : null
      if (!task) return rpcError(id, -32602, `unknown task: ${String(m.params?.taskId).slice(0, 80)}`)
      // Nothing here ever waits for input, so an update has nothing to do.
      if (m.method === "tasks/update") return rpcResult(id, { resultType: "complete" })
      // The relay can't stop an app's call; say so rather than let the client
      // think it's cancelled while the app may still run it.
      if (m.method === "tasks/cancel") return rpcError(id, -32601, "Agent Socket can't cancel a call in progress: the app decides (the user can refuse or stop it there). The task keeps its status.")
      try {
        return rpcResult(id, { resultType: "complete", ...await getTask(String(m.params!.taskId), task, origin, forward) })
      } catch (e) {
        if (e instanceof TaskGone) return rpcError(id, -32602, e.message)
        return rpcError(id, -32603, `internal error: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    default:
      return rpcError(id, -32601, `method not found: ${m.method}`)
  }
}

// ── MCP tasks (the io.modelcontextprotocol/tasks extension) ─────────────
// A client that offers the extension on a tools/call can get a task instead
// of a result; it then polls tasks/get by itself and hands the result to the
// model when it's done (claude.ai, Claude Code). A `call` that the relay
// started as async (the app answered 202 with a taskId: a shell command
// waiting for approval, a long render) becomes a task. The relay keeps no
// state for it: the task id is sealed (AES-GCM, key from MCP_TASK_SECRET) and
// carries the link's token, the app's task id and when it started, so it
// never shows the token. tasks/get asks /_as_tasks/<id> under the link each
// time, so a stopped session or a revoked link stops it; a finished result
// stays readable there for an hour after its first read.
const TASKS_EXT = "io.modelcontextprotocol/tasks"
const TASK_POLL_MS = 2000
const TASK_READ_KEEP_MS = 3_600_000   // the relay keeps a read result this long
type TaskRef = { token: string; task: string; created: number }
class TaskGone extends Error {}

function offersTasks(m: Rpc): boolean {
  const meta = m.params?._meta as { [k: string]: Json } | undefined
  const caps = meta?.[META_CLIENT_CAPS] as { extensions?: { [k: string]: Json } } | undefined
  return !!caps && typeof caps === "object" && !!caps.extensions && typeof caps.extensions === "object" && TASKS_EXT in caps.extensions
}

const keys = new Map<string, Promise<CryptoKey>>()
function taskKey(secret: string): Promise<CryptoKey> {
  let k = keys.get(secret)
  if (!k) {
    k = crypto.subtle.digest("SHA-256", new TextEncoder().encode("agent-socket mcp task id\n" + secret))
      .then((raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]))
    keys.set(secret, k)
  }
  return k
}
const toB64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
const fromB64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0))

async function sealTaskId(ref: TaskRef, key: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify([ref.token, ref.task, ref.created]))))
  const out = new Uint8Array(iv.length + sealed.length)
  out.set(iv); out.set(sealed, iv.length)
  return "as2." + toB64url(out)
}
async function openTaskId(id: Json | undefined, key: CryptoKey): Promise<TaskRef | null> {
  if (typeof id !== "string" || !/^as2\.[A-Za-z0-9_-]{40,600}$/.test(id)) return null
  try {
    const bytes = fromB64url(id.slice(4))
    const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, key, bytes.slice(12))
    const [token, task, created] = JSON.parse(new TextDecoder().decode(plain)) as [unknown, unknown, unknown]
    if (typeof token !== "string" || !TOKEN_RE.test(token) || typeof task !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(task) || typeof created !== "number") return null
    return { token, task, created }
  } catch { return null }
}

function taskShape(taskId: string, ref: TaskRef, status: "working" | "completed", extra: object = {}): object {
  // A working task lives as long as the session; a finished one about an hour more.
  const ttlMs = status === "working" ? null : Math.max(0, Date.now() - ref.created) + TASK_READ_KEEP_MS
  return {
    taskId, status, createdAt: new Date(ref.created).toISOString(), lastUpdatedAt: new Date().toISOString(), ttlMs,
    ...(status === "working" ? { pollIntervalMs: TASK_POLL_MS } : {}), ...extra,
  }
}

async function getTask(taskId: string, ref: TaskRef, origin: URL, forward: Forward): Promise<object> {
  const res = await forward(new Request(`${origin.origin}/v1/t/${ref.token}/_as_tasks/${ref.task}`))
  // The relay tags its own task answers (x-as-task-state); an app's result can
  // be any status, 202 and 404 included.
  const state = res.headers.get("x-as-task-state")
  if (state === "unknown") throw new TaskGone(`this task is gone: its result was read over an hour ago, or the session ended and was cleared`)
  if (state === "pending") return taskShape(taskId, ref, "working", { statusMessage: "The app is still working on this call (for example, waiting for the user to approve it)." })
  // Refused before the task was looked up (the link's call rate): poll again later.
  if (state === null && res.status === 429) return taskShape(taskId, ref, "working", { statusMessage: "Polling too fast for this link; the call may still be running." })
  // Anything else is the outcome: the app's result, or why there is none (a
  // revoked link, an ended session) as an error result.
  return taskShape(taskId, ref, "completed", { result: await toResult(res), statusMessage: "The app finished this call." })
}

async function callTool(name: string, args: { [k: string]: Json }, origin: URL, forward: Forward, ctx: { taskKey?: CryptoKey | null } = {}): Promise<object> {
  const base = linkBase(args.link, origin)
  const send = (path: string, init: RequestInit = {}) => {
    // The URL parser resolves "..", "." (also as %2e) and turns "\" into "/".
    // Any such path would leave the link's /v1/t/<token> scope and reach other
    // routes of this worker (/mcp itself, recursively), so the path must come
    // out of parsing exactly as it went in.
    const url = new URL(base + path)
    if (url.pathname !== new URL(base).pathname + path) {
      throw new ToolError("path must be a tool path from tools_json, without . or .. segments (e.g. /page_info)")
    }
    return forward(new Request(url, init))
  }

  if (name === "agents_md") return toResult(await send("/agents.md"))
  if (name === "tools_json") return toResult(await send("/tools.json"))
  if (name === "task_result") {
    const taskId = args.task_id
    if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new ToolError("task_id must be the id from the 202 reply")
    return toResult(await send(`/_as_tasks/${taskId}`), taskId)
  }

  // call
  const path = args.path
  if (typeof path !== "string" || !/^\/[a-zA-Z0-9_\-/.]*$/.test(path) || path.startsWith("/_as_")) {
    throw new ToolError("path must be a tool path from tools_json, starting with / (e.g. /page_info)")
  }
  let method = typeof args.method === "string" ? args.method.toUpperCase() : null
  if (!method) {
    // The method tools.json lists for this path, so a GET tool works without saying so.
    const list = await send("/tools.json")
    const tools = list.ok ? ((await list.json().catch(() => null)) as { tools?: { path: string; method?: string }[] } | null)?.tools : null
    method = tools?.find((t) => t.path === path)?.method?.toUpperCase() ?? "POST"
  }
  // Anything else (TRACE, HEAD, a typo) would make the Request below throw.
  if (!CALL_METHODS.includes(method)) throw new ToolError(`method must be one of ${CALL_METHODS.join(", ")}, not ${JSON.stringify(method)}`)
  const headers = new Headers()
  if (args.headers && typeof args.headers === "object" && !Array.isArray(args.headers)) {
    for (const [k, v] of Object.entries(args.headers)) {
      if (typeof v === "string" && (/^x-[a-z0-9-]+$/i.test(k) || k.toLowerCase() === "content-type")) headers.set(k, v)
    }
  }
  let body: string | undefined
  if (args.body !== undefined && args.body !== null && method !== "GET") {
    if (typeof args.body === "string") {
      body = args.body
      if (!headers.has("content-type")) headers.set("content-type", "text/plain; charset=utf-8")
    } else {
      body = JSON.stringify(args.body)
      if (!headers.has("content-type")) headers.set("content-type", "application/json")
    }
  }
  const res = await send(path, { method, headers, body })
  const started = res.status === 202 ? res.headers.get("x-as-task") : null
  if (ctx.taskKey && started && /^[A-Za-z0-9_-]{1,64}$/.test(started)) {
    // Started as async, and the client takes MCP tasks: hand it one to poll.
    const ref = { token: base.slice(base.lastIndexOf("/") + 1), task: started, created: Date.now() }
    const taskId = await sealTaskId(ref, ctx.taskKey)
    return { resultType: "task", ...taskShape(taskId, ref, "working", { statusMessage: "The app is still working on this call (for example, waiting for the user to approve it)." }) }
  }
  return toResult(res)
}

// "https://agentsocket.dev/v1/t/<token>[/…]" or a bare token → the link's
// base URL on this relay.
function linkBase(link: Json | undefined, origin: URL): string {
  if (typeof link !== "string" || !link.trim()) throw new ToolError("link is required: the Agent Socket link the user gave you")
  const s = link.trim()
  let token = s
  if (!TOKEN_RE.test(s)) {
    let u: URL
    try { u = new URL(s) } catch { throw new ToolError("link must be an Agent Socket link (https://…/v1/t/as_…/agents.md) or its as_… token") }
    const m = u.pathname.match(/^\/v1\/t\/([^/]+)/)
    if (!m || !TOKEN_RE.test(m[1]!)) throw new ToolError("that URL isn't an Agent Socket link: it should contain /v1/t/as_…")
    // The hosted relay answers on several names; a self-hosted relay only on its own.
    if (u.host !== origin.host && !(RELAY_HOSTS.has(u.host) && RELAY_HOSTS.has(origin.host))) {
      throw new ToolError(`this link is on another relay (${u.host}); this MCP endpoint serves links on ${origin.host}. Use ${u.origin}/mcp if that relay offers one.`)
    }
    token = m[1]!
  }
  return `${origin.origin}/v1/t/${token}`
}

// The relay's HTTP reply → MCP tool result. Data-URL images anywhere in a
// JSON reply (the extension's /screenshot) come back as image content, with a
// placeholder in the text so the base64 isn't repeated.
async function toResult(res: Response, taskId?: string): Promise<object> {
  const type = res.headers.get("content-type") ?? ""
  let text = await res.text()
  const content: Content[] = []
  if (/json/i.test(type)) {
    try {
      const images: Content[] = []
      const json = pullImages(JSON.parse(text) as Json, images)
      if (images.length) { text = JSON.stringify(json); content.push(...images) }
    } catch { /* not JSON after all: keep the text */ }
  }
  let lead = `HTTP ${res.status}`
  if (res.status === 202) {
    // "Still running" only for the relay's pending answer: {completed: false}
    // when polling a task, {taskId} when a call went async. An app's own
    // final 202 is a result like any other.
    const body = (() => { try { return JSON.parse(text) as { taskId?: unknown; completed?: unknown } } catch { return null } })()
    const pending = taskId ? body?.completed === false : !!res.headers.get("x-as-task")
    if (pending) lead += ` — still running. Call task_result with task_id "${taskId ?? body?.taskId}" in a few seconds.`
  }
  content.unshift({ type: "text", text: `${lead}\n${text}` })
  return { content, isError: res.status >= 400 }
}

function pullImages(v: Json, out: Content[]): Json {
  if (typeof v === "string") {
    const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(v)
    if (!m) return v
    out.push({ type: "image", mimeType: m[1]!, data: m[2]! })
    return `[image ${out.length}, attached]`
  }
  if (Array.isArray(v)) return v.map((x) => pullImages(x, out))
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, pullImages(x, out)]))
  return v
}

const rpcResult = (id: Rpc["id"], result: object) => ({ jsonrpc: "2.0", id, result })
const rpcError = (id: Rpc["id"], code: number, message: string, data?: Json) => ({ jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) } })
const rpcReply = (body: object, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" } })
