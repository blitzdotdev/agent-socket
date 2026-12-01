// The tools: thin wrappers over OpenAI's Images and Responses APIs. Each
// returns MCP content (text plus images); generated images are also saved to
// R2 and linked, so they survive past the chat and can be fed back in.

import { type Env, MIME, UserError, b64, loadImage, saveImage, unb64 } from "./store.ts"

type Args = Record<string, unknown>
export type Content = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
export type ToolResult = { content: Content[]; isError?: boolean }
type Ctx = { env: Env; origin: string }

const DEFAULT_IMAGE_MODEL = "gpt-image-2"
const DEFAULT_CHAT_MODEL = "gpt-5"
const SIZES = ["auto", "1024x1024", "1536x1024", "1024x1536"]
const QUALITIES = ["auto", "low", "medium", "high"]
const FORMATS = ["webp", "png", "jpeg"]
const CHAT_TOOLS = ["web_search", "image_generation", "code_interpreter"]
// Inline copies bigger than this are left out of the result (the link still
// works): some clients reject huge tool results.
const MAX_INLINE_B64 = 4_000_000

const imageRefs = { type: "array", items: { type: "string" }, description: "Image URLs (http/https, including links this server returned, or data: URLs). For a local file, upload it first: see the server instructions." }

export const TOOLS = [
  {
    name: "generate_image",
    title: "Generate an image with OpenAI",
    description: "Create images from a text prompt with OpenAI's image model (the one behind ChatGPT's image generation). Returns the images inline and as links. Be specific: subject, style, composition, lighting, text to render.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to draw." },
        size: { type: "string", enum: SIZES, description: "Default auto." },
        quality: { type: "string", enum: QUALITIES, description: "Default auto. low is fast and cheap for drafts." },
        background: { type: "string", enum: ["auto", "transparent", "opaque"], description: "transparent needs png or webp." },
        n: { type: "integer", minimum: 1, maximum: 4, description: "Number of images, default 1." },
        format: { type: "string", enum: FORMATS, description: "Default webp (small, keeps transparency)." },
        model: { type: "string", description: "Override the image model, e.g. gpt-image-2, gpt-image-1.5." },
        inline: { type: "boolean", description: "Return the images inline so you can see them. Default true." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "edit_image",
    title: "Edit or combine images with OpenAI",
    description: "Edit images with a prompt: change parts of a picture, restyle it, or combine several reference images into one. Optionally a mask (PNG, transparent where to edit).",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "What to change or make." },
        images: { ...imageRefs, minItems: 1, maxItems: 16 },
        mask: { type: "string", description: "Optional mask image URL: a PNG the size of the first image, transparent where it may change." },
        size: { type: "string", enum: SIZES },
        quality: { type: "string", enum: QUALITIES },
        background: { type: "string", enum: ["auto", "transparent", "opaque"] },
        input_fidelity: { type: "string", enum: ["low", "high"], description: "high keeps faces, logos and details of the inputs closer." },
        n: { type: "integer", minimum: 1, maximum: 4 },
        format: { type: "string", enum: FORMATS },
        model: { type: "string" },
        inline: { type: "boolean" },
      },
      required: ["prompt", "images"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "ask_chatgpt",
    title: "Ask an OpenAI model (ChatGPT)",
    description: "Send a message to an OpenAI model through the Responses API, optionally with web search, image generation or code interpreter, and images as input. Returns the reply and a response_id: pass it as previous_response_id to continue the same conversation. For long jobs (deep research, big reasoning) set background: true and poll get_response.",
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "The message." },
        previous_response_id: { type: "string", description: "Continue a conversation: the response_id of an earlier reply." },
        instructions: { type: "string", description: "System/developer instructions for this turn." },
        model: { type: "string", description: "e.g. gpt-5, o3, o3-deep-research. Default from the server's CHAT_MODEL." },
        tools: { type: "array", items: { type: "string", enum: CHAT_TOOLS }, description: "Built-in tools the model may use." },
        images: imageRefs,
        reasoning_effort: { type: "string", enum: ["minimal", "low", "medium", "high"] },
        background: { type: "boolean", description: "Start it and return at once; poll get_response with the id." },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "get_response",
    title: "Get an OpenAI response",
    description: "Fetch a response by id: the result of a background ask_chatgpt, or an earlier reply. Says when it is still running.",
    inputSchema: {
      type: "object",
      properties: { response_id: { type: "string" }, cancel: { type: "boolean", description: "Cancel it instead, if it is still running." } },
      required: ["response_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, openWorldHint: true },
  },
  {
    name: "list_models",
    title: "List OpenAI models",
    description: "List the model ids this API key can use, optionally filtered by a substring (e.g. image, gpt-5, o3).",
    inputSchema: { type: "object", properties: { filter: { type: "string" } }, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
]

export async function callTool(name: string, args: Args, ctx: Ctx): Promise<ToolResult> {
  if (!ctx.env.OPENAI_API_KEY) throw new UserError("the server has no OPENAI_API_KEY: run `wrangler secret put OPENAI_API_KEY`")
  switch (name) {
    case "generate_image": return generateImage(args, ctx)
    case "edit_image": return editImage(args, ctx)
    case "ask_chatgpt": return askChatgpt(args, ctx)
    case "get_response": return getResponse(args, ctx)
    case "list_models": return listModels(args, ctx)
  }
  throw new UserError(`unknown tool: ${name}`)
}

// ---------- images ----------

function imageParams(args: Args, env: Env) {
  const format = pick(args.format, FORMATS, "webp")
  const background = pick(args.background, ["auto", "transparent", "opaque"], undefined)
  if (background === "transparent" && format === "jpeg") throw new UserError("a transparent background needs format png or webp")
  return {
    model: str(args.model) || env.IMAGE_MODEL || DEFAULT_IMAGE_MODEL,
    prompt: required(args.prompt, "prompt"),
    n: Math.min(4, Math.max(1, Number.isInteger(args.n) ? (args.n as number) : 1)),
    size: pick(args.size, SIZES, undefined),
    quality: pick(args.quality, QUALITIES, undefined),
    background,
    output_format: format,
  }
}

async function generateImage(args: Args, ctx: Ctx): Promise<ToolResult> {
  const p = imageParams(args, ctx.env)
  const body = Object.fromEntries(Object.entries(p).filter(([, v]) => v !== undefined))
  const json = await openai(ctx.env, "/images/generations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  return imagesResult(json, p, args.inline !== false, ctx)
}

async function editImage(args: Args, ctx: Ctx): Promise<ToolResult> {
  const p = imageParams(args, ctx.env)
  const refs = Array.isArray(args.images) ? args.images.filter((x): x is string => typeof x === "string") : []
  if (!refs.length) throw new UserError("images: give at least one image URL")
  const form = new FormData()
  for (const [k, v] of Object.entries(p)) if (v !== undefined) form.append(k, String(v))
  const fidelity = pick(args.input_fidelity, ["low", "high"], undefined)
  if (fidelity) form.append("input_fidelity", fidelity)
  const loaded = await Promise.all(refs.map((r) => loadImage(ctx.env, ctx.origin, r)))
  loaded.forEach((img, i) => form.append("image[]", new Blob([img.bytes], { type: img.mime }), `image${i}.${img.mime.split("/")[1]}`))
  if (typeof args.mask === "string" && args.mask) {
    const m = await loadImage(ctx.env, ctx.origin, args.mask)
    form.append("mask", new Blob([m.bytes], { type: m.mime }), `mask.${m.mime.split("/")[1]}`)
  }
  const json = await openai(ctx.env, "/images/edits", { method: "POST", body: form })
  return imagesResult(json, p, args.inline !== false, ctx)
}

async function imagesResult(json: any, p: { model: string; prompt: string; output_format: string }, inline: boolean, ctx: Ctx): Promise<ToolResult> {
  const mime = MIME[json.output_format ?? p.output_format] ?? "image/png"
  const items: any[] = Array.isArray(json.data) ? json.data : []
  if (!items.length) throw new UserError(`OpenAI returned no images: ${JSON.stringify(json).slice(0, 500)}`)
  const content: Content[] = []
  const lines: string[] = []
  for (const [i, item] of items.entries()) {
    let data: string | undefined = item.b64_json
    if (!data && item.url) data = b64((await loadImage(ctx.env, ctx.origin, item.url)).bytes)
    if (!data) continue
    const url = await saveImage(ctx.env, ctx.origin, unb64(data), mime, { model: p.model, prompt: p.prompt.slice(0, 1000) })
    lines.push(`image ${i + 1}: ${url ?? "(no link: bind an R2 bucket as IMAGES to get links)"}`)
    if (item.revised_prompt) lines.push(`  revised prompt: ${item.revised_prompt}`)
    if (inline) {
      if (data.length <= MAX_INLINE_B64) content.push({ type: "image", data, mimeType: mime })
      else lines.push(`  (too large to show inline; open the link)`)
    }
  }
  const meta = [`model ${p.model}`, json.size && `size ${json.size}`, json.quality && `quality ${json.quality}`, json.usage?.total_tokens && `${json.usage.total_tokens} tokens`].filter(Boolean).join(", ")
  content.unshift({ type: "text", text: `${lines.join("\n")}\n(${meta})` })
  return { content }
}

// ---------- responses (chat) ----------

async function askChatgpt(args: Args, ctx: Ctx): Promise<ToolResult> {
  const prompt = required(args.prompt, "prompt")
  const parts: object[] = [{ type: "input_text", text: prompt }]
  const refs = Array.isArray(args.images) ? args.images.filter((x): x is string => typeof x === "string") : []
  for (const r of refs) {
    // Public URLs go as-is (OpenAI fetches them); our own links and data:
    // URLs are sent inline, since our bucket links may not be public to it.
    if (/^https?:/.test(r) && !r.startsWith(`${ctx.origin}/i/`)) parts.push({ type: "input_image", image_url: r })
    else {
      const img = await loadImage(ctx.env, ctx.origin, r)
      parts.push({ type: "input_image", image_url: `data:${img.mime};base64,${b64(img.bytes)}` })
    }
  }
  const tools = (Array.isArray(args.tools) ? args.tools : []).filter((t): t is string => typeof t === "string" && CHAT_TOOLS.includes(t)).map((t) =>
    t === "code_interpreter" ? { type: t, container: { type: "auto" } } : { type: t },
  )
  const model = str(args.model) || ctx.env.CHAT_MODEL || DEFAULT_CHAT_MODEL
  const body: Record<string, unknown> = { model, input: [{ role: "user", content: parts }], store: true }
  if (str(args.instructions)) body.instructions = args.instructions
  if (str(args.previous_response_id)) body.previous_response_id = args.previous_response_id
  if (tools.length) body.tools = tools
  const effort = pick(args.reasoning_effort, ["minimal", "low", "medium", "high"], undefined)
  if (effort) body.reasoning = { effort }
  if (args.background === true) body.background = true
  // Deep research models need a data source; web search is the natural one.
  if (/deep-research/.test(model) && !tools.length) body.tools = [{ type: "web_search" }]
  const json = await openai(ctx.env, "/responses", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
  return responseResult(json, ctx)
}

async function getResponse(args: Args, ctx: Ctx): Promise<ToolResult> {
  const id = required(args.response_id, "response_id")
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new UserError("response_id looks wrong: use the id ask_chatgpt returned (resp_…)")
  const json = args.cancel === true
    ? await openai(ctx.env, `/responses/${id}/cancel`, { method: "POST" })
    : await openai(ctx.env, `/responses/${id}`, { method: "GET" })
  return responseResult(json, ctx)
}

async function responseResult(r: any, ctx: Ctx): Promise<ToolResult> {
  const content: Content[] = []
  const text: string[] = []
  const notes: string[] = []
  const sources = new Map<string, string>()
  for (const item of Array.isArray(r.output) ? r.output : []) {
    if (item.type === "message") {
      for (const c of item.content ?? []) {
        if (c.type === "output_text") {
          text.push(c.text)
          for (const a of c.annotations ?? []) if (a.type === "url_citation" && a.url) sources.set(a.url, a.title ?? a.url)
        } else if (c.type === "refusal") text.push(`[refused] ${c.refusal}`)
      }
    } else if (item.type === "image_generation_call" && item.result) {
      const fmt = item.output_format ?? "png"
      const mime = MIME[fmt] ?? "image/png"
      const url = await saveImage(ctx.env, ctx.origin, unb64(item.result), mime, { response: r.id ?? "" })
      notes.push(`generated image: ${url ?? "(no link: bind an R2 bucket as IMAGES)"}${item.revised_prompt ? ` — ${item.revised_prompt}` : ""}`)
      if (item.result.length <= MAX_INLINE_B64) content.push({ type: "image", data: item.result, mimeType: mime })
    } else if (item.type === "web_search_call") {
      const q = item.action?.query
      if (q) notes.push(`searched: ${q}`)
    } else if (item.type === "code_interpreter_call") {
      notes.push(`ran code:\n${String(item.code ?? "").slice(0, 2000)}`)
    }
  }
  const status = r.status ?? "unknown"
  const head = [`response_id: ${r.id}`, `model: ${r.model}`, `status: ${status}`]
  if (status === "queued" || status === "in_progress") head.push(`still running: call get_response with response_id "${r.id}" in a little while`)
  if (r.incomplete_details?.reason) head.push(`incomplete: ${r.incomplete_details.reason}`)
  if (r.error?.message) head.push(`error: ${r.error.message}`)
  if (r.usage?.total_tokens) head.push(`tokens: ${r.usage.total_tokens}`)
  let out = head.join("\n")
  if (notes.length) out += `\n\n${notes.join("\n")}`
  if (text.length) out += `\n\n${text.join("\n\n")}`
  if (sources.size) out += `\n\nSources:\n${[...sources].map(([u, t]) => `- ${t}: ${u}`).join("\n")}`
  content.unshift({ type: "text", text: out })
  return { content, isError: status === "failed" }
}

async function listModels(args: Args, ctx: Ctx): Promise<ToolResult> {
  const json = await openai(ctx.env, "/models", { method: "GET" })
  const f = str(args.filter).toLowerCase()
  const ids = (json.data ?? []).map((m: any) => String(m.id)).filter((id: string) => !f || id.toLowerCase().includes(f)).sort()
  return { content: [{ type: "text", text: ids.length ? ids.join("\n") : "no models match" }] }
}

// ---------- helpers ----------

async function openai(env: Env, path: string, init: RequestInit): Promise<any> {
  const base = (env.OPENAI_BASE_URL || "https://api.openai.com/v1").replace(/\/+$/, "")
  const headers = new Headers(init.headers)
  headers.set("authorization", `Bearer ${env.OPENAI_API_KEY}`)
  const res = await fetch(base + path, { ...init, headers })
  const text = await res.text()
  let json: any
  try { json = JSON.parse(text) } catch { json = null }
  if (!res.ok) throw new UserError(`OpenAI ${path} answered HTTP ${res.status}: ${json?.error?.message ?? text.slice(0, 500)}`)
  if (json === null) throw new UserError(`OpenAI ${path} returned non-JSON: ${text.slice(0, 200)}`)
  return json
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
function required(v: unknown, name: string): string {
  const s = str(v)
  if (!s) throw new UserError(`${name} is required`)
  return s
}
function pick<T extends string | undefined>(v: unknown, allowed: string[], dflt: T): string | T {
  if (v === undefined || v === null || v === "") return dflt
  if (typeof v !== "string" || !allowed.includes(v)) throw new UserError(`must be one of ${allowed.join(", ")}: got ${JSON.stringify(v)}`)
  return v
}
