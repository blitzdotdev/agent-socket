// /ai: the APIs of the common AI providers (ai-formats.ts), answered by the user's own agent. An app keeps its code and
// changes its base URL and key: the key is the token of a link made by POST /v1/provider. The request goes to that
// link's session (provider.ts), where the agent takes and answers it, and the answer goes back in the app's format.
//
//   POST /ai/v1/chat/completions, /ai/v1/messages, …     see ai-formats.ts; with or without the version
//   GET  /ai/v1/agent                                     is an agent there? {connected}; DELETE ends the link
//   GET  /ai/v1/models, /ai/v1beta/models, /ai/api/tags   one model, "agent": any other name works too
//
// Web pages may call it, unlike a link's tools: the key travels in a header, so no page can use it without having it.

import { AI_FORMATS, type AiAnswer, type AiError, type AiFormat, type Exchange, GEMINI } from "./ai-formats"
import { readBodyCapped } from "./body"
import { AI_PATH, type AiEvent, type AiOpen, providerSettings } from "./provider"
import { parseAgentToken } from "./tokens"
import type { Env } from "./types"

/** As big as what the agent can get at once. */
const MAX_AI_BODY_BYTES = 4 * 1024 * 1024
const MADE = "2027-01-01T00:00:00Z"
const CORS = { "access-control-allow-origin": "*", "access-control-expose-headers": "*" }

export async function handleAi(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url)
  // Some clients add the version to their base URL and some want it there, so it may be missing, or there twice: one
  // base URL does for all of them.
  const [, version = "", path = ""] = url.pathname.match(/^\/ai((?:\/v1(?:beta|alpha)?(?=\/))*)(\/.*)$/) ?? []
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: { ...CORS, "access-control-allow-methods": "GET, POST, DELETE", "access-control-allow-headers": req.headers.get("access-control-request-headers") ?? "*", "access-control-max-age": "86400" } })
  }
  const models = req.method === "GET" ? modelsAt(path, /beta|alpha/.test(version)) : null
  if (models) return Response.json(models, { headers: CORS })

  const g = path.match(/^\/models\/([^/:]+):(generateContent|streamGenerateContent)$/)
  const agent = path === "/agent" && (req.method === "GET" || req.method === "DELETE")
  const format = g ? GEMINI : agent ? AI_FORMATS["/chat/completions"]! : Object.hasOwn(AI_FORMATS, path) ? AI_FORMATS[path]! : null
  if (!format) return failed(AI_FORMATS["/chat/completions"]!, { status: 404, code: "not_found", message: `Nothing at ${req.method} ${url.pathname}. Under ${url.origin}/ai/v1 there are ${Object.keys(AI_FORMATS).join(", ")} and /models/<model>:generateContent.` })
  if (!agent && req.method !== "POST") return failed(format, { status: 405, code: "not_found", message: "Use POST." })

  const key = (req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || req.headers.get("x-api-key") || req.headers.get("x-goog-api-key") || url.searchParams.get("key") || "").trim()
  const parsed = parseAgentToken(key)
  if (!parsed) return failed(format, { status: 401, code: "token_invalid", message: `The API key must be the as_… key of a provider link. Your agent makes one: ask it to be your AI provider with Agent Socket (${url.origin}).` })

  const session = env.RELAY.get(env.RELAY.idFromName(parsed.sessionId))
  const inner = `${url.origin}/v1/t/${key}${AI_PATH}`
  if (agent) {
    const res = await session.fetch(new Request(inner, { method: req.method }))
    return res.ok ? new Response(res.body, { headers: headers("application/json; charset=utf-8") }) : refused(format, res)
  }

  const raw = req.body ? await readBodyCapped(req.body, MAX_AI_BODY_BYTES) : new ArrayBuffer(0)
  if (!raw) return failed(format, { status: 413, code: "body_too_large", message: `The request is over ${MAX_AI_BODY_BYTES / 1024 / 1024} MiB. Send less, or smaller images.` })
  let body: Record<string, any>
  try {
    body = JSON.parse(new TextDecoder().decode(raw))
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error()
  } catch {
    return failed(format, { status: 400, code: "bad_input", message: "The body must be a JSON object." })
  }
  const { refuse, ...read } = format.read(body)
  if (refuse) return failed(format, { status: 400, code: "bad_input", message: refuse })

  const model = g ? decodeURIComponent(g[1]!) : typeof body.model === "string" ? body.model : "agent"
  const stream = g ? g[2] === "streamGenerateContent" : body.stream === undefined ? !!format.streamsByDefault : !!body.stream
  const x: Exchange = { id: crypto.randomUUID().replaceAll("-", "").slice(0, 24), model, at: Date.now(), body, sse: !g || url.searchParams.get("alt") === "sse" }
  // How the app wants its reply is the relay's business; passed on to another API it would change that one's reply.
  const { stream: _s, stream_options: _o, ...request } = body
  const open: AiOpen = { format: format.name, model, stream, ...read, request }
  const res = await session.fetch(new Request(inner, { method: "POST", body: JSON.stringify(open) }))
  if (!res.ok || !res.body) return refused(format, res)
  const events = new Events(res.body)
  return stream ? streamed(format, x, events, env) : whole(format, x, events, env)
}

const headers = (type: string) => ({ ...CORS, "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" })

// x-should-retry: OpenAI's and Anthropic's clients send a failed request again by themselves, which an agent would only
// get twice. Not for "too many requests", where waiting helps.
function failed(format: AiFormat, e: AiError, retryAfter?: string | null): Response {
  return new Response(JSON.stringify(format.error(e)), { status: e.status, headers: { ...headers("application/json; charset=utf-8"), ...(e.status === 429 ? {} : { "x-should-retry": "false" }), ...(retryAfter ? { "retry-after": retryAfter } : {}) } })
}

// What the session refused, in the app's format.
async function refused(format: AiFormat, res: Response): Promise<Response> {
  const e = (await res.json().catch(() => null) as { error?: { code: string; message: string } } | null)?.error
  // A link that is gone is a wrong key, for an app.
  const gone = e?.code === "app_offline"
  return failed(format, { status: gone ? 401 : res.status, code: e?.code ?? "internal_error", message: gone ? "This key's link has ended. Make a new one, or ask your agent for it." : e?.message ?? "The relay failed." }, res.headers.get("retry-after"))
}

const LOST: AiEvent = { error: { status: 502, code: "internal_error", message: "The relay lost this request. Send it again." } }

/** The session's AiEvent lines, one at a time. */
class Events {
  private reader: ReadableStreamDefaultReader<Uint8Array>
  private decoder = new TextDecoder()
  private rest = ""
  private coming: Promise<AiEvent> | null = null
  constructor(body: ReadableStream<Uint8Array>) { this.reader = body.getReader() }

  private async read(): Promise<AiEvent> {
    for (;;) {
      const end = this.rest.indexOf("\n")
      if (end >= 0) {
        const line = this.rest.slice(0, end)
        this.rest = this.rest.slice(end + 1)
        return JSON.parse(line) as AiEvent
      }
      const { done, value } = await this.reader.read().catch(() => ({ done: true as const, value: undefined }))
      if (done) return LOST
      this.rest += this.decoder.decode(value, { stream: true })
    }
  }

  /** The next one, or null if it takes longer than `ms`: then ask again. */
  async next(ms?: number): Promise<AiEvent | null> {
    const coming = this.coming ??= this.read()
    let timer: ReturnType<typeof setTimeout> | null = null
    const e = await (ms === undefined ? coming : Promise.race([coming, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms) })]))
    clearTimeout(timer)
    if (e) this.coming = null
    return e
  }

  cancel(): void { this.reader.cancel().catch(() => {}) }
}

async function streamed(format: AiFormat, x: Exchange, events: Events, env: Env): Promise<Response> {
  // Until an agent has it, a failure can still be a plain error.
  const first = await events.next()
  if (first && "error" in first) return failed(format, first.error)
  const { pingMs } = providerSettings(env)
  const out = format.stream(x)
  const encoder = new TextEncoder()
  let text = ""
  return new Response(new ReadableStream<Uint8Array>({
    start(c) {
      const s = out.start()
      if (s) c.enqueue(encoder.encode(s))
    },
    async pull(c) {
      const e = await events.next(pingMs)
      if (e && "text" in e) text += e.text
      c.enqueue(encoder.encode(!e ? out.ping() : "text" in e ? out.text(e.text) : "error" in e ? out.error(e.error) : "done" in e ? out.end({ text, calls: e.calls }) : out.ping()))
      if (e && ("done" in e || "error" in e)) c.close()
    },
    cancel: () => events.cancel(),
  }), { headers: headers(format.streamType(x)) })
}

async function whole(format: AiFormat, x: Exchange, events: Events, env: Env): Promise<Response> {
  const { pingMs, holdMs } = providerSettings(env)
  let text = ""
  const until = Date.now() + holdMs
  /** The reply, or null if it takes longer than `ms`. */
  const answer = async (ms: () => number): Promise<AiAnswer | AiError | null> => {
    for (;;) {
      const e = await events.next(ms())
      if (!e) return null
      if ("text" in e) text += e.text
      else if ("error" in e) return e.error
      else if ("done" in e) return { text, calls: e.calls }
    }
  }
  const a = await answer(() => Math.max(0, until - Date.now()))
  if (a) return "status" in a ? failed(format, a) : new Response(JSON.stringify(format.whole(x, a)), { headers: headers("application/json; charset=utf-8") })
  // Clients give up on a reply that doesn't start. Blanks before JSON mean nothing; an error is a 200 from here on.
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(c) { c.enqueue(encoder.encode(" ")) },
    async pull(c) {
      const a = await answer(() => pingMs)
      c.enqueue(encoder.encode(a ? JSON.stringify("status" in a ? format.error(a) : format.whole(x, a)) : " "))
      if (a) c.close()
    },
    cancel: () => events.cancel(),
  }), { headers: headers("application/json; charset=utf-8") })
}

function modelsAt(path: string, google: boolean): unknown {
  // OpenAI's and Anthropic's lists in one: same path, different fields.
  const model = google ? { name: "models/agent", displayName: "Your agent", supportedGenerationMethods: ["generateContent", "streamGenerateContent"] }
    : { id: "agent", object: "model", type: "model", display_name: "Your agent", owned_by: "agent-socket", created: Date.parse(MADE) / 1000, created_at: MADE }
  switch (path) {
    case "/models": return google ? { models: [model] } : { object: "list", data: [model], has_more: false, first_id: "agent", last_id: "agent" }
    case "/models/agent": return model
    case "/api/tags": return { models: [{ name: "agent", model: "agent", modified_at: MADE, size: 0, digest: "", details: { format: "", family: "", families: [], parameter_size: "", quantization_level: "" } }] }
    case "/api/version": return { version: "0.0.0" }
    default: return null
  }
}
