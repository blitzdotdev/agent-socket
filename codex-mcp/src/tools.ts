// MCP tools over the Codex backend: images (the same endpoint and model as
// Codex's built-in image tool), chat with any model your plan has, and the
// sign-in itself.

import type { Status, Turn } from "./account.ts"
import { type Account, codexJson, codexResponse, usageLine } from "./codex.ts"
import { type Env, UserError, b64, loadImage, randomId, saveImage, sniffMime, unb64 } from "./store.ts"

export interface FullAccount extends Account {
  status(): Promise<Status>
  startLogin(): Promise<Status>
  logout(): Promise<Status>
  getConversation(id: string): Promise<Turn[]>
  putConversation(id: string, turns: Turn[]): Promise<void>
}

type Args = Record<string, unknown>
export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
export type ToolResult = { content: Content[]; isError?: boolean }
type Ctx = { env: Env; origin: string; account: FullAccount }

const DEFAULT_IMAGE_MODEL = "gpt-image-2"  // what Codex's image tool sends (codex-rs/ext/image-generation)
const MAX_INLINE_B64 = 4_000_000
const MAX_EDIT_IMAGES = 5

const gifProp = {
  type: "object",
  description: "Make a short looping GIF instead of a still. {} for defaults.",
  properties: { frame_count: { type: "integer", minimum: 2, maximum: 16 }, frame_duration_ms: { type: "integer", minimum: 20, maximum: 2000 } },
  additionalProperties: false,
}
const imageOpts = {
  size: { type: "string", description: "auto (default), 1024x1024, 1536x1024 (landscape), 1024x1536 (portrait)." },
  quality: { type: "string", enum: ["auto", "low", "medium", "high"] },
  background: { type: "string", enum: ["auto", "transparent", "opaque"] },
  n: { type: "integer", minimum: 1, maximum: 4 },
  gif: gifProp,
  model: { type: "string", description: `Image model, default ${DEFAULT_IMAGE_MODEL}.` },
  inline: { type: "boolean", description: "Return the images inline so you can see them. Default true." },
}

export const TOOLS = [
  {
    name: "codex_login",
    title: "Sign in to ChatGPT (Codex)",
    description: "Sign this server in to the user's ChatGPT account the way `codex login --device-auth` does. action start: returns a URL and a one-time code; tell the user to open the URL, sign in and enter the code (it expires in 15 minutes), then call action status until logged_in is true. action status: who is signed in and the plan. action logout: forget the tokens.",
    inputSchema: { type: "object", properties: { action: { type: "string", enum: ["start", "status", "logout"] } }, required: ["action"], additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "generate_image",
    title: "Generate an image on your ChatGPT plan",
    description: "Create images (or a looping GIF) from a prompt with OpenAI's image model, the same one Codex and ChatGPT use, billed to the signed-in ChatGPT plan. Returns the images inline and as links. Be specific: subject, style, composition, lighting, any text to render.",
    inputSchema: { type: "object", properties: { prompt: { type: "string" }, ...imageOpts }, required: ["prompt"], additionalProperties: false },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "edit_image",
    title: "Edit or combine images on your ChatGPT plan",
    description: "Edit up to 5 images with a prompt: change parts, restyle, or combine references into one. Images are URLs (including links this server returned) or data: URLs; upload local files first (see the server instructions).",
    inputSchema: {
      type: "object",
      properties: { prompt: { type: "string" }, images: { type: "array", items: { type: "string" }, minItems: 1, maxItems: MAX_EDIT_IMAGES }, ...imageOpts },
      required: ["prompt", "images"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "ask",
    title: "Ask a ChatGPT model",
    description: "Send a message to an OpenAI model on the signed-in ChatGPT plan (any model list_models shows). Pass the returned conversation_id to continue the same conversation. Optional web search and image inputs.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string" },
        conversation_id: { type: "string", description: "Continue an earlier conversation from this server." },
        instructions: { type: "string", description: "System instructions (kept for the conversation if set on its first message)." },
        model: { type: "string", description: "A model from list_models. Default: the server's CHAT_MODEL, else the plan's first listed model." },
        images: { type: "array", items: { type: "string" }, description: "Image URLs or data: URLs to show the model." },
        reasoning_effort: { type: "string", enum: ["minimal", "low", "medium", "high", "xhigh"] },
        web_search: { type: "boolean", description: "Let the model search the web." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "list_models",
    title: "List models on your ChatGPT plan",
    description: "The models the signed-in plan can use through Codex.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
]

export async function callTool(name: string, args: Args, ctx: Ctx): Promise<ToolResult> {
  try {
    switch (name) {
      case "codex_login": return await login(args, ctx)
      case "generate_image": return await images("generate", args, ctx)
      case "edit_image": return await images("edit", args, ctx)
      case "ask": return await ask(args, ctx)
      case "list_models": return text((await models(ctx)).map((m) => m.label).join("\n") || "no models listed")
    }
  } catch (e) {
    // Backend, sign-in and input errors all go back to the agent as a tool
    // error it can act on. (Errors crossing the Durable Object RPC lose their
    // class, so don't sort by class.)
    throw e instanceof UserError ? e : new UserError(e instanceof Error ? e.message : String(e))
  }
  throw new UserError(`unknown tool: ${name}`)
}

// ---------- login ----------

async function login(args: Args, ctx: Ctx): Promise<ToolResult> {
  const action = args.action
  const s = action === "start" ? await ctx.account.startLogin() : action === "logout" ? await ctx.account.logout() : await ctx.account.status()
  if (s.logged_in && action !== "start") return text(`Signed in${s.email ? ` as ${s.email}` : ""}${s.plan ? ` (${s.plan} plan)` : ""}.`)
  if (s.login && "user_code" in s.login) {
    return text(`Not signed in yet. Ask the user to open ${s.login.verification_url}, sign in to ChatGPT, and enter the code ${s.login.user_code} (expires ${s.login.expires_at}). Then call codex_login with action status.\nOnly continue if the user started this sign-in.`)
  }
  if (s.login && "error" in s.login) return { content: [{ type: "text", text: `Sign-in failed: ${s.login.error}. Call codex_login with action start to try again.` }], isError: true }
  return text(action === "logout" ? "Signed out." : "Not signed in. Call codex_login with action start.")
}

// ---------- images ----------

async function images(kind: "generate" | "edit", args: Args, ctx: Ctx): Promise<ToolResult> {
  const prompt = required(args.prompt, "prompt")
  const model = str(args.model) || ctx.env.IMAGE_MODEL || DEFAULT_IMAGE_MODEL
  const body: Record<string, unknown> = { prompt, model }
  const bg = pick(args.background, ["auto", "transparent", "opaque"])
  if (bg) body.background = bg
  const q = pick(args.quality, ["auto", "low", "medium", "high"])
  body.quality = q ?? "auto"
  body.size = str(args.size) || "auto"
  if (Number.isInteger(args.n) && (args.n as number) > 1) body.n = Math.min(4, args.n as number)
  if (args.gif && typeof args.gif === "object") {
    const g = args.gif as Args
    body.output_format = "gif"
    if (Number.isInteger(g.frame_count)) body.frame_count = g.frame_count
    if (Number.isInteger(g.frame_duration_ms)) body.frame_duration_ms = g.frame_duration_ms
  }
  if (kind === "edit") {
    const refs = Array.isArray(args.images) ? args.images.filter((x): x is string => typeof x === "string") : []
    if (!refs.length) throw new UserError("images: give at least one image URL")
    if (refs.length > MAX_EDIT_IMAGES) throw new UserError(`at most ${MAX_EDIT_IMAGES} images`)
    const loaded = await Promise.all(refs.map((r) => loadImage(ctx.env, ctx.origin, r)))
    body.images = loaded.map((img) => ({ image_url: `data:${img.mime};base64,${b64(img.bytes)}` }))
  }
  const { json, headers } = await codexJson(ctx.account, kind === "edit" ? "/images/edits" : "/images/generations", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  })
  const items: any[] = Array.isArray(json?.data) ? json.data : []
  if (!items.length) throw new UserError(`no image came back: ${JSON.stringify(json).slice(0, 400)}`)
  const inline = args.inline !== false
  const content: Content[] = []
  const lines: string[] = []
  for (const [i, item] of items.entries()) {
    if (typeof item.b64_json !== "string") continue
    const bytes = unb64(item.b64_json)
    const mime = sniffMime(bytes)
    const url = await saveImage(ctx.env, ctx.origin, bytes, mime, { model, prompt: prompt.slice(0, 1000) })
    lines.push(`image ${i + 1}: ${url ?? "(no link: bind an R2 bucket as IMAGES to get links)"}`)
    if (item.revised_prompt) lines.push(`  revised prompt: ${item.revised_prompt}`)
    if (inline) {
      if (item.b64_json.length <= MAX_INLINE_B64) content.push({ type: "image", data: item.b64_json, mimeType: mime })
      else lines.push("  (too large to show inline; open the link)")
    }
  }
  const meta = [`model ${model}`, json.size && `size ${json.size}`, json.quality && `quality ${json.quality}`, usageLine(headers)].filter(Boolean).join(", ")
  content.unshift({ type: "text", text: `${lines.join("\n")}\n(${meta})` })
  return { content }
}

// ---------- chat ----------

let modelCache: { at: number; list: { id: string; label: string }[] } | null = null

async function models(ctx: Ctx): Promise<{ id: string; label: string }[]> {
  if (modelCache && Date.now() - modelCache.at < 10 * 60_000) return modelCache.list
  const { json } = await codexJson(ctx.account, "/models?client_version=1.0.0", { method: "GET" })
  const raw: any[] = Array.isArray(json?.models) ? json.models : Array.isArray(json?.data) ? json.data : []
  const list = raw
    .filter((m) => (m.visibility ?? "list") === "list" && m.supported_in_api !== false)
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0))
    .map((m) => {
      const id = String(m.slug ?? m.id)
      return { id, label: m.display_name && m.display_name !== id ? `${id} (${m.display_name})` : id }
    })
  modelCache = { at: Date.now(), list }
  return list
}

async function ask(args: Args, ctx: Ctx): Promise<ToolResult> {
  const prompt = required(args.prompt, "prompt")
  const convId = str(args.conversation_id) || `c_${randomId()}`
  if (!/^c_[A-Za-z0-9_-]{8,40}$/.test(convId)) throw new UserError("conversation_id must be one this server returned (c_…)")
  const history = str(args.conversation_id) ? await ctx.account.getConversation(convId) : []
  if (str(args.conversation_id) && !history.length) throw new UserError(`no conversation ${convId} here (they keep the last 40 messages)`)

  const model = str(args.model) || ctx.env.CHAT_MODEL || (await models(ctx))[0]?.id
  if (!model) throw new UserError("no model available: call list_models")

  // Stored instructions ride along as the conversation's first, system-like turn.
  let instructions = str(args.instructions)
  const prior = history.filter((t) => !(t.role === "user" && t.content.startsWith("[instructions] ")))
  const savedInstr = history.find((t) => t.role === "user" && t.content.startsWith("[instructions] "))
  if (!instructions && savedInstr) instructions = savedInstr.content.slice(15)

  const parts: object[] = [{ type: "input_text", text: prompt }]
  const refs = Array.isArray(args.images) ? args.images.filter((x): x is string => typeof x === "string") : []
  for (const r of refs) {
    const img = await loadImage(ctx.env, ctx.origin, r)
    parts.push({ type: "input_image", image_url: `data:${img.mime};base64,${b64(img.bytes)}` })
  }
  const body: Record<string, unknown> = {
    model,
    instructions: instructions || "You are a helpful assistant.",
    input: [...prior.map((t) => ({ role: t.role, content: t.content })), { role: "user", content: parts }],
    tool_choice: "auto",
    parallel_tool_calls: false,
    store: false,
    stream: true,
    include: [],
    prompt_cache_key: convId,
  }
  if (args.web_search === true) body.tools = [{ type: "web_search" }]
  const effort = pick(args.reasoning_effort, ["minimal", "low", "medium", "high", "xhigh"])
  if (effort) body.reasoning = { effort }

  const r = await codexResponse(ctx.account, body)
  const out: string[] = []
  const notes: string[] = []
  const sources = new Map<string, string>()
  for (const item of r.output) {
    if (item.type === "message") {
      for (const c of item.content ?? []) {
        if (c.type === "output_text") {
          out.push(c.text)
          for (const a of c.annotations ?? []) if (a.type === "url_citation" && a.url) sources.set(a.url, a.title ?? a.url)
        } else if (c.type === "refusal") out.push(`[refused] ${c.refusal}`)
      }
    } else if (item.type === "web_search_call" && item.action?.query) notes.push(`searched: ${item.action.query}`)
  }
  const answer = out.join("\n\n") || r.text
  const turns: Turn[] = [...history]
  if (!savedInstr && str(args.instructions)) turns.unshift({ role: "user", content: `[instructions] ${str(args.instructions)}` })
  turns.push({ role: "user", content: refs.length ? `${prompt}\n[${refs.length} image(s) attached]` : prompt }, { role: "assistant", content: answer })
  await ctx.account.putConversation(convId, turns)

  const head = [`conversation_id: ${convId}`, `model: ${r.response?.model ?? model}`]
  if (r.response?.status === "incomplete") head.push(`incomplete: ${r.response?.incomplete_details?.reason ?? "unknown"}`)
  const usage = usageLine(r.headers)
  if (usage) head.push(usage)
  let t = head.join("\n")
  if (notes.length) t += `\n\n${notes.join("\n")}`
  t += `\n\n${answer || "(empty reply)"}`
  if (sources.size) t += `\n\nSources:\n${[...sources].map(([u, s]) => `- ${s}: ${u}`).join("\n")}`
  return text(t)
}

// ---------- helpers ----------

const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }] })
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
function required(v: unknown, name: string): string {
  const s = str(v)
  if (!s) throw new UserError(`${name} is required`)
  return s
}
function pick(v: unknown, allowed: string[]): string | undefined {
  if (v === undefined || v === null || v === "") return undefined
  if (typeof v !== "string" || !allowed.includes(v)) throw new UserError(`must be one of ${allowed.join(", ")}: got ${JSON.stringify(v)}`)
  return v
}
