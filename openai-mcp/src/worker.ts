// OpenAI MCP: a remote MCP server on one Cloudflare Worker that gives Claude
// (or any MCP client) OpenAI's image generation and models over the API: no
// browser tab, nothing to keep connected.
//
//   POST /s/<secret>/mcp      MCP (Streamable HTTP, stateless, JSON replies)
//   POST /mcp                 same, with `Authorization: Bearer <secret>`
//   PUT  /s/<secret>/upload   raw image body → {url}: hand local files to edit_image
//   GET  /i/<id>.<ext>        a stored image (public, unguessable id)
//   GET  /                    health

import { type Env, EXT, MAX_IMAGE_BYTES, UserError, saveImage, serveImage } from "./store.ts"
import { TOOLS, callTool } from "./tools.ts"

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]
const MAX_MESSAGES = 20

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    let path = url.pathname

    if (path.startsWith("/i/") && (req.method === "GET" || req.method === "HEAD")) return serveImage(env, path.slice(3))
    if (path === "/" || path === "/health") return text("openai-mcp: ok. MCP lives at /s/<secret>/mcp.")

    // Everything else needs the secret, in the path or as a bearer token.
    if (!env.MCP_SECRET || env.MCP_SECRET.length < 16) return text("server not configured: set MCP_SECRET (16+ chars) with `wrangler secret put MCP_SECRET`", 503)
    let authed = false
    const m = /^\/s\/([^/]+)(\/.*)$/.exec(path)
    if (m) {
      if (!safeEqual(decodeURIComponent(m[1]!), env.MCP_SECRET)) return text("not found", 404)
      authed = true
      path = m[2]!
    } else {
      const auth = req.headers.get("authorization") ?? ""
      authed = auth.startsWith("Bearer ") && safeEqual(auth.slice(7), env.MCP_SECRET)
    }
    if (!authed) return text("unauthorized", 401, { "www-authenticate": "Bearer" })

    // Browser pages can't call it (a browser always sends Sec-Fetch-Site).
    const sfs = req.headers.get("sec-fetch-site")
    if (sfs && sfs !== "none") return text("not allowed from browser pages", 403)

    if (path === "/mcp") return handleMcp(req, env, url.origin)
    if (path === "/upload") return handleUpload(req, env, url.origin)
    return text("not found", 404)
  },
} satisfies ExportedHandler<Env>

// ---------- MCP ----------

function instructions(origin: string, env: Env): string {
  return [
    "OpenAI tools over the API: generate_image and edit_image use OpenAI's image model (the one behind ChatGPT images); ask_chatgpt talks to any OpenAI model, with optional web search, image generation and code interpreter, and continues a conversation via previous_response_id.",
    env.IMAGES
      ? `Images are saved and linked (${origin}/i/…). To edit a local file, upload it first: curl -sS -X PUT --data-binary @file.png -H 'content-type: image/png' '<this MCP URL with /mcp replaced by /upload>' → {"url": …}, then pass that url in images. Links are unguessable but public: don't post them where they shouldn't be seen.`
      : "No image bucket is configured, so images come back inline only; image inputs must be public http(s) URLs or data: URLs.",
    "Long jobs (deep research, heavy reasoning): ask_chatgpt with background: true, then poll get_response.",
  ].join("\n")
}

async function handleMcp(req: Request, env: Env, origin: string): Promise<Response> {
  if (req.method === "GET") return text("this MCP server has no event stream; POST JSON-RPC", 405, { allow: "POST" })
  if (req.method === "DELETE") return new Response(null, { status: 204 })  // stateless: nothing to end
  if (req.method !== "POST") return text("POST JSON-RPC here", 405, { allow: "POST" })
  let parsed: unknown
  try { parsed = await req.json() } catch { return rpcReply(rpcError(null, -32700, "parse error: the body is not JSON")) }
  const batch = Array.isArray(parsed)
  const messages = (batch ? parsed : [parsed]) as Rpc[]
  if (!messages.length || messages.length > MAX_MESSAGES) return rpcReply(rpcError(null, -32600, `send 1 to ${MAX_MESSAGES} messages`))
  const replies = (await Promise.all(messages.map(async (m) => {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcError(m?.id ?? null, -32600, "not a JSON-RPC 2.0 request")
    if (m.id === undefined) return null  // notification
    return answer(m, env, origin)
  }))).filter((r): r is object => r !== null)
  if (!replies.length) return new Response(null, { status: 202 })
  return rpcReply(batch ? replies : replies[0]!)
}

async function answer(m: Rpc, env: Env, origin: string): Promise<object> {
  const id = m.id ?? null
  switch (m.method) {
    case "initialize": {
      const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : ""
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "openai-mcp", title: "OpenAI (images + models)", version: "0.1.0" },
        instructions: instructions(origin, env),
      })
    }
    case "ping": return rpcResult(id, {})
    case "tools/list": return rpcResult(id, { tools: TOOLS })
    case "tools/call": {
      const name = String(m.params?.name ?? "")
      const args = m.params?.arguments ?? {}
      if (!TOOLS.some((t) => t.name === name)) return rpcError(id, -32602, `unknown tool: ${name}`)
      if (typeof args !== "object" || args === null || Array.isArray(args)) return rpcError(id, -32602, "arguments must be an object")
      try {
        return rpcResult(id, await callTool(name, args as Record<string, unknown>, { env, origin }))
      } catch (e) {
        if (e instanceof UserError) return rpcResult(id, { content: [{ type: "text", text: e.message }], isError: true })
        return rpcError(id, -32603, `internal error: ${e instanceof Error ? e.message : String(e)}`)
      }
    }
    default: return rpcError(id, -32601, `method not found: ${m.method}`)
  }
}

// ---------- upload ----------

async function handleUpload(req: Request, env: Env, origin: string): Promise<Response> {
  if (req.method !== "PUT" && req.method !== "POST") return text("PUT the raw image bytes here", 405, { allow: "PUT, POST" })
  if (!env.IMAGES) return json({ error: "no R2 bucket bound as IMAGES; pass images as data: URLs instead" }, 501)
  const mime = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase()
  if (!EXT[mime]) return json({ error: `content-type must be one of ${Object.keys(EXT).join(", ")}` }, 415)
  const len = Number(req.headers.get("content-length") ?? 0)
  if (len > MAX_IMAGE_BYTES) return json({ error: `over ${MAX_IMAGE_BYTES >> 20} MB` }, 413)
  const bytes = new Uint8Array(await req.arrayBuffer())
  if (!bytes.byteLength) return json({ error: "empty body" }, 400)
  if (bytes.byteLength > MAX_IMAGE_BYTES) return json({ error: `over ${MAX_IMAGE_BYTES >> 20} MB` }, 413)
  const url = await saveImage(env, origin, bytes, mime, { source: "upload" })
  return json({ url, bytes: bytes.byteLength, type: mime })
}

// ---------- helpers ----------

function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a)
  const y = new TextEncoder().encode(b)
  let diff = x.length ^ y.length
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0)
  return diff === 0
}

const text = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { "content-type": "text/plain; charset=utf-8", ...headers } })
const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } })
const rpcResult = (id: Rpc["id"], result: object) => ({ jsonrpc: "2.0", id, result })
const rpcError = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } })
const rpcReply = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" } })
