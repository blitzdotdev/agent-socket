// HTTP routing. Kept free of `cloudflare:workers` imports so tests can run it
// in Node with a fake account; index.ts wires in the Durable Object.
//
//   POST /s/<secret>/mcp           MCP (Streamable HTTP, stateless, JSON replies)
//   POST /mcp                      same, with `Authorization: Bearer <secret>`
//   GET  /s/<secret>/login         sign-in page (device code), for a phone or browser
//   PUT  /s/<secret>/auth          import a Codex auth.json instead of signing in here
//   PUT  /s/<secret>/upload        raw image body → {url}: hand local files to edit_image
//   GET  /i/<id>.<ext>             a stored image (public, unguessable id)

import type { Status } from "./account.ts"
import { type Env, EXT, MAX_IMAGE_BYTES, UserError, saveImage, serveImage } from "./store.ts"
import { type FullAccount, TOOLS, callTool } from "./tools.ts"

export interface AppAccount extends FullAccount {
  importAuth(auth: unknown): Promise<Status>
}

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"]
const MAX_MESSAGES = 20

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> }

export function makeApp(getAccount: (env: Env) => AppAccount) {
  return {
    async fetch(req: Request, env: Env): Promise<Response> {
      const url = new URL(req.url)
      let path = url.pathname

      if (path.startsWith("/i/") && (req.method === "GET" || req.method === "HEAD")) return serveImage(env, path.slice(3))
      if (path === "/" || path === "/health") return text("codex-mcp: ok. MCP lives at /s/<secret>/mcp.")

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

      // No other site's pages may call in. The sign-in page calls its own
      // routes (same-origin); MCP clients and curl send no Sec-Fetch-Site.
      const sfs = req.headers.get("sec-fetch-site")
      const pageOk = path === "/login" || path.startsWith("/login/")
      if (sfs && sfs !== "none" && !(pageOk && sfs === "same-origin")) return text("not allowed from other sites' pages", 403)

      const account = getAccount(env)
      if (path === "/mcp") return handleMcp(req, env, url.origin, account)
      if (path === "/upload") return handleUpload(req, env, url.origin)
      if (path === "/login" && req.method === "GET") return html(LOGIN_PAGE)
      if (path === "/login/status" && req.method === "GET") return json(await account.status())
      if (path === "/login/start" && req.method === "POST") return json(await account.startLogin().catch((e) => ({ logged_in: false, login: { error: String(e?.message ?? e) } })))
      if (path === "/auth" && (req.method === "PUT" || req.method === "POST")) {
        try { return json(await account.importAuth(await req.json())) } catch (e) { return json({ error: e instanceof Error ? e.message : String(e) }, 400) }
      }
      return text("not found", 404)
    },
  }
}

// ---------- MCP ----------

function instructions(origin: string, env: Env): string {
  return [
    "Codex/ChatGPT tools on the user's own ChatGPT plan (signed in like the Codex CLI): generate_image and edit_image use OpenAI's image model (gpt-image-2, as in Codex and ChatGPT), ask talks to any model the plan has (continue with conversation_id), list_models shows them.",
    "If a tool says the server is not signed in, call codex_login with action start and give the user the URL and code to approve, then poll codex_login status.",
    env.IMAGES
      ? `Images are saved and linked (${origin}/i/…). To use a local file, upload it first: curl -sS -X PUT --data-binary @file.png -H 'content-type: image/png' '<this MCP URL with /mcp replaced by /upload>' → {"url": …}, then pass that url in images. Links are unguessable but public.`
      : "No image bucket is configured: images come back inline only; image inputs must be http(s) or data: URLs.",
    "Image turns use the plan's Codex allowance several times faster than chat turns: use quality low for drafts.",
  ].join("\n")
}

async function handleMcp(req: Request, env: Env, origin: string, account: AppAccount): Promise<Response> {
  if (req.method === "GET") return text("this MCP server has no event stream; POST JSON-RPC", 405, { allow: "POST" })
  if (req.method === "DELETE") return new Response(null, { status: 204 })
  if (req.method !== "POST") return text("POST JSON-RPC here", 405, { allow: "POST" })
  let parsed: unknown
  try { parsed = await req.json() } catch { return rpcReply(rpcError(null, -32700, "parse error: the body is not JSON")) }
  const batch = Array.isArray(parsed)
  const messages = (batch ? parsed : [parsed]) as Rpc[]
  if (!messages.length || messages.length > MAX_MESSAGES) return rpcReply(rpcError(null, -32600, `send 1 to ${MAX_MESSAGES} messages`))
  const replies = (await Promise.all(messages.map(async (m) => {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") return rpcError(m?.id ?? null, -32600, "not a JSON-RPC 2.0 request")
    if (m.id === undefined) return null
    return answer(m, env, origin, account)
  }))).filter((r): r is object => r !== null)
  if (!replies.length) return new Response(null, { status: 202 })
  return rpcReply(batch ? replies : replies[0]!)
}

async function answer(m: Rpc, env: Env, origin: string, account: AppAccount): Promise<object> {
  const id = m.id ?? null
  switch (m.method) {
    case "initialize": {
      const asked = typeof m.params?.protocolVersion === "string" ? m.params.protocolVersion : ""
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "codex-mcp", title: "ChatGPT via Codex", version: "0.1.0" },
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
        return rpcResult(id, await callTool(name, args as Record<string, unknown>, { env, origin, account }))
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return rpcResult(id, { content: [{ type: "text", text: msg }], isError: true })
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
  if (Number(req.headers.get("content-length") ?? 0) > MAX_IMAGE_BYTES) return json({ error: `over ${MAX_IMAGE_BYTES >> 20} MB` }, 413)
  const bytes = new Uint8Array(await req.arrayBuffer())
  if (!bytes.byteLength) return json({ error: "empty body" }, 400)
  if (bytes.byteLength > MAX_IMAGE_BYTES) return json({ error: `over ${MAX_IMAGE_BYTES >> 20} MB` }, 413)
  return json({ url: await saveImage(env, origin, bytes, mime, { source: "upload" }), bytes: bytes.byteLength, type: mime })
}

// ---------- sign-in page ----------

const LOGIN_PAGE = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Codex sign-in</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#111;--mut:#666;--box:#f3f3f3}
@media (prefers-color-scheme:dark){:root{--bg:#111;--fg:#eee;--mut:#999;--box:#222}}
body{background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 16px}
code{font-size:2rem;letter-spacing:.15em;background:var(--box);padding:.3rem .6rem;border-radius:6px}
button{font:inherit;padding:.5rem 1rem;border-radius:6px;border:1px solid var(--mut);background:var(--box);color:var(--fg)}
.mut{color:var(--mut)}a{color:inherit}</style></head><body>
<h1>Sign in to ChatGPT</h1><div id="s" class="mut">Checking…</div>
<script>
const s=document.getElementById('s');let timer;
const base=location.pathname.replace(/\\/login$/,'');
function esc(t){return String(t).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
function show(st){
  if(st.logged_in&&!st.login){s.innerHTML='<p>Signed in'+(st.email?' as <b>'+esc(st.email)+'</b>':'')+(st.plan?' ('+esc(st.plan)+')':'')+'.</p><p class="mut">You can close this page.</p><button onclick="start()">Sign in again</button>';clearInterval(timer);return}
  if(st.login&&st.login.user_code){s.innerHTML='<p>1. Open <a href="'+esc(st.login.verification_url)+'" target="_blank" rel="noopener">'+esc(st.login.verification_url)+'</a> and sign in.</p><p>2. Enter this code:</p><p><code>'+esc(st.login.user_code)+'</code></p><p class="mut">Waiting for approval… (expires in 15 minutes)</p>';return}
  if(st.login&&st.login.error){s.innerHTML='<p>'+esc(st.login.error)+'</p><button onclick="start()">Try again</button>';clearInterval(timer);return}
  s.innerHTML='<p>This server is not signed in.</p><button onclick="start()">Get a sign-in code</button>';clearInterval(timer)
}
async function poll(){show(await (await fetch(base+'/login/status')).json())}
async function start(){s.textContent='Requesting a code…';show(await (await fetch(base+'/login/start',{method:'POST'})).json());clearInterval(timer);timer=setInterval(poll,3000)}
poll();
</script></body></html>`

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
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } })
const html = (body: string) =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-frame-options": "DENY" } })
const rpcResult = (id: Rpc["id"], result: object) => ({ jsonrpc: "2.0", id, result })
const rpcError = (id: Rpc["id"], code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } })
const rpcReply = (body: object) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8", "x-content-type-options": "nosniff" } })

export { UserError }
