// The AI APIs that /ai speaks (ai.ts), each in its own format: what a request says that the relay has to know, and how
// an answer, a piece of one and an error look. The agent gets the request's body as the app sent it, and answers the same
// way for all of them (provider.ts), so a format here is mostly about the way back.
//
//   openai-chat          POST /ai/v1/chat/completions   OpenAI, OpenRouter, and most other providers and tools
//   anthropic-messages   POST /ai/v1/messages           Anthropic
//   openai-responses     POST /ai/v1/responses          OpenAI's newer API
//   gemini               POST /ai/v1beta/models/<model>:generateContent and :streamGenerateContent
//   ollama-chat          POST /ai/api/chat
//   ollama-generate      POST /ai/api/generate
//   openai-completions   POST /ai/v1/completions        OpenAI's first one: a prompt and its continuation
//
// Token counts are 0: the agent doesn't report them, and the relay doesn't make them up.

type Json = Record<string, any>

/** A tool the app runs itself. custom: it takes text, not JSON (OpenAI's custom tools). */
export interface AiTool { name: string; custom?: true }
export interface AiCall { id?: string; name: string; /** An object, or a custom tool's text. */ arguments: unknown }
export interface AiAnswer { text: string; calls: AiCall[] }
export interface AiError { status: number; code: string; message: string }

/** What the relay reads from a request. */
export interface AiRequest {
  model: string
  stream: boolean
  /** The app's tools: what the agent may call. */
  tools: AiTool[]
  /** The answer must be JSON. */
  json: boolean
  /** A reason the relay can't serve it. */
  refuse?: string
}

/** What one exchange's replies share. */
export interface Exchange { id: string; model: string; at: number; body: Json; /** Gemini's streams come as SSE or as a JSON array. */ sse: boolean }

/** The pieces of a stream, as text to send. Each is called in order: start, then text and ping, then end or error. */
export interface AiStream {
  start(): string
  /** Something harmless, so that no one takes a thinking agent for a dead connection. */
  ping(): string
  text(piece: string): string
  end(answer: AiAnswer): string
  error(e: AiError): string
}

export interface AiFormat {
  name: string
  read(body: Json): Omit<AiRequest, "model" | "stream">
  /** Without `stream` in the request: whether the app gets a stream. */
  streamsByDefault?: true
  streamType: (x: Exchange) => string
  whole(x: Exchange, a: AiAnswer): Json
  stream(x: Exchange): AiStream
  error(e: AiError): Json
}

const SSE = "text/event-stream; charset=utf-8"
const list = (v: unknown): any[] => Array.isArray(v) ? v : []
const sse = (data: unknown, event?: string) => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`
const seconds = (x: Exchange) => Math.floor(x.at / 1000)
const callId = (x: Exchange, prefix: string, c: AiCall, i: number) => c.id || `${prefix}_${x.id}${i}`
const isJsonType = (v: unknown) => typeof v === "string" && v.startsWith("json")

/** {type: "function", function: {name}}, as chat completions and Ollama have them. */
const functionTools = (tools: unknown): AiTool[] => list(tools).flatMap((t) =>
  typeof t?.function?.name === "string" ? [{ name: t.function.name }] : typeof t?.custom?.name === "string" ? [{ name: t.custom.name, custom: true as const }] : [])

// ── OpenAI: errors, chat completions, completions ───────────────────────

const OPENAI_ERRORS: Record<number, string> = { 400: "invalid_request_error", 401: "authentication_error", 404: "invalid_request_error", 413: "invalid_request_error", 429: "rate_limit_error" }
const openaiError = (e: AiError): Json => ({ error: { message: e.message, type: OPENAI_ERRORS[e.status] ?? "server_error", param: null, code: e.code } })
const NO_TOKENS = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }

const chatCall = (x: Exchange, c: AiCall, i: number): Json => typeof c.arguments === "string"
  ? { id: callId(x, "call", c, i), type: "custom", custom: { name: c.name, input: c.arguments } }
  : { id: callId(x, "call", c, i), type: "function", function: { name: c.name, arguments: JSON.stringify(c.arguments) } }

const openaiChat: AiFormat = {
  name: "openai-chat",
  read: (b) => ({
    tools: functionTools(b.tools),
    json: isJsonType(b.response_format?.type),
    ...(!Array.isArray(b.messages) ? { refuse: "`messages` must be an array." } : {}),
  }),
  streamType: () => SSE,
  whole: (x, a) => ({
    id: `chatcmpl-${x.id}`, object: "chat.completion", created: seconds(x), model: x.model,
    choices: [{
      index: 0, logprobs: null, finish_reason: a.calls.length ? "tool_calls" : "stop",
      message: { role: "assistant", content: a.text || (a.calls.length ? null : ""), refusal: null, ...(a.calls.length ? { tool_calls: a.calls.map((c, i) => chatCall(x, c, i)) } : {}) },
    }],
    usage: NO_TOKENS,
  }),
  stream(x) {
    const usage = !!x.body.stream_options?.include_usage
    const chunk = (delta: Json, finish: string | null = null) => sse({
      id: `chatcmpl-${x.id}`, object: "chat.completion.chunk", created: seconds(x), model: x.model,
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finish }], ...(usage ? { usage: null } : {}),
    })
    return {
      start: () => chunk({ role: "assistant", content: "" }),
      ping: () => ": waiting for the agent\n\n",
      text: (content) => chunk({ content }),
      end: (a) => a.calls.map((c, index) => chunk({ tool_calls: [{ index, ...chatCall(x, c, index) }] })).join("")
        + chunk({}, a.calls.length ? "tool_calls" : "stop")
        + (usage ? sse({ id: `chatcmpl-${x.id}`, object: "chat.completion.chunk", created: seconds(x), model: x.model, choices: [], usage: NO_TOKENS }) : "")
        + "data: [DONE]\n\n",
      error: (e) => sse(openaiError(e)),
    }
  },
  error: openaiError,
}

const openaiCompletions: AiFormat = {
  name: "openai-completions",
  read: (b) => ({ tools: [], json: false, ...(b.prompt === undefined ? { refuse: "`prompt` is required." } : {}) }),
  streamType: () => SSE,
  whole: (x, a) => ({ id: `cmpl-${x.id}`, object: "text_completion", created: seconds(x), model: x.model, choices: [{ index: 0, text: a.text, logprobs: null, finish_reason: "stop" }], usage: NO_TOKENS }),
  stream(x) {
    const chunk = (text: string, finish_reason: string | null) => sse({ id: `cmpl-${x.id}`, object: "text_completion", created: seconds(x), model: x.model, choices: [{ index: 0, text, logprobs: null, finish_reason }] })
    return { start: () => "", ping: () => ": waiting for the agent\n\n", text: (t) => chunk(t, null), end: () => `${chunk("", "stop")}data: [DONE]\n\n`, error: (e) => sse(openaiError(e)) }
  },
  error: openaiError,
}

// ── OpenAI: responses ───────────────────────────────────────────────────

const openaiResponses: AiFormat = {
  name: "openai-responses",
  read: (b) => ({
    tools: list(b.tools).flatMap((t) => typeof t?.name !== "string" ? [] : t.type === "function" ? [{ name: t.name }] : t.type === "custom" ? [{ name: t.name, custom: true as const }] : []),
    json: isJsonType(b.text?.format?.type),
    // Nothing is stored here, so there is nothing to go on from.
    ...(b.previous_response_id || b.conversation ? { refuse: "`previous_response_id` and `conversation` don't work here: nothing is stored. Send the whole conversation in `input`." }
      : b.background ? { refuse: "`background` doesn't work here: nothing is stored. Use `stream`." }
      : b.input === undefined ? { refuse: "`input` is required." } : {}),
  }),
  streamType: () => SSE,
  whole: (x, a) => response(x, "completed", outputs(x, a)),
  stream(x) {
    let n = 0
    const event = (type: string, data: Json) => sse({ type, sequence_number: n++, ...data }, type)
    const item_id = `msg_${x.id}`
    const at = { item_id, output_index: 0, content_index: 0 }
    let text = ""
    return {
      start: () => event("response.created", { response: response(x, "in_progress", []) }) + event("response.in_progress", { response: response(x, "in_progress", []) }),
      ping: () => ": waiting for the agent\n\n",
      text(delta) {
        const first = !text
        text += delta
        return (first ? event("response.output_item.added", { output_index: 0, item: { ...message(x, ""), status: "in_progress", content: [] } }) + event("response.content_part.added", { ...at, part: part("") }) : "")
          + event("response.output_text.delta", { ...at, delta, logprobs: [] })
      },
      end(a) {
        const items = outputs(x, a)
        return items.map((item, output_index) => {
          const done = event("response.output_item.done", { output_index, item })
          if (item.type === "message") {
            // An empty answer has had no text() yet.
            const before = text ? "" : event("response.output_item.added", { output_index, item: { ...item, status: "in_progress", content: [] } }) + event("response.content_part.added", { ...at, part: part("") })
            return before + event("response.output_text.done", { ...at, text: a.text, logprobs: [] }) + event("response.content_part.done", { ...at, part: part(a.text) }) + done
          }
          const [field, name] = item.type === "custom_tool_call" ? ["input", "custom_tool_call_input"] : ["arguments", "function_call_arguments"]
          return event("response.output_item.added", { output_index, item: { ...item, status: "in_progress", [field!]: "" } })
            + event(`response.${name}.delta`, { item_id: item.id, output_index, delta: item[field!] })
            + event(`response.${name}.done`, { item_id: item.id, output_index, [field!]: item[field!], ...(item.type === "function_call" ? { name: item.name } : {}) })
            + done
        }).join("") + event("response.completed", { response: response(x, "completed", items) })
      },
      error: (e) => event("response.failed", { response: { ...response(x, "failed", []), error: { code: "server_error", message: e.message } } }),
    }
  },
  error: openaiError,
}

const part = (text: string): Json => ({ type: "output_text", text, annotations: [], logprobs: [] })
const message = (x: Exchange, text: string): Json => ({ id: `msg_${x.id}`, type: "message", status: "completed", role: "assistant", content: [part(text)] })
const outputs = (x: Exchange, a: AiAnswer): Json[] => [
  ...(a.text || !a.calls.length ? [message(x, a.text)] : []),
  ...a.calls.map((c, i) => typeof c.arguments === "string"
    ? { id: `ctc_${x.id}${i}`, type: "custom_tool_call", status: "completed", call_id: callId(x, "call", c, i), name: c.name, input: c.arguments }
    : { id: `fc_${x.id}${i}`, type: "function_call", status: "completed", call_id: callId(x, "call", c, i), name: c.name, arguments: JSON.stringify(c.arguments) }),
]
const response = (x: Exchange, status: string, output: Json[]): Json => ({
  id: `resp_${x.id}`, object: "response", created_at: seconds(x), status, background: false, error: null, incomplete_details: null,
  instructions: x.body.instructions ?? null, max_output_tokens: x.body.max_output_tokens ?? null, model: x.model, output,
  parallel_tool_calls: x.body.parallel_tool_calls ?? true, previous_response_id: null, reasoning: x.body.reasoning ?? { effort: null, summary: null }, store: false,
  temperature: x.body.temperature ?? 1, text: x.body.text ?? { format: { type: "text" } }, tool_choice: x.body.tool_choice ?? "auto", tools: x.body.tools ?? [], top_p: x.body.top_p ?? 1,
  truncation: "disabled", metadata: x.body.metadata ?? {},
  usage: status === "completed" ? { input_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 0 } : null,
})

// ── Anthropic: messages ─────────────────────────────────────────────────

const ANTHROPIC_ERRORS: Record<number, string> = { 400: "invalid_request_error", 401: "authentication_error", 404: "not_found_error", 413: "request_too_large", 429: "rate_limit_error" }
const anthropicError = (e: AiError): Json => ({ type: "error", error: { type: ANTHROPIC_ERRORS[e.status] ?? "api_error", message: e.message } })
// Anthropic runs these itself, so the app can't.
const ANTHROPIC_RUNS = /^(web_search|web_fetch|code_execution|tool_search)_/

const anthropicMessages: AiFormat = {
  name: "anthropic-messages",
  read: (b) => ({
    tools: list(b.tools).flatMap((t) => typeof t?.name === "string" && !ANTHROPIC_RUNS.test(t.type ?? "") ? [{ name: t.name }] : []),
    json: isJsonType(b.output_config?.format?.type ?? b.output_format?.type),
    ...(!Array.isArray(b.messages) ? { refuse: "`messages` must be an array." } : {}),
  }),
  streamType: () => SSE,
  whole: (x, a) => ({
    id: `msg_${x.id}`, type: "message", role: "assistant", model: x.model,
    content: [...(a.text ? [{ type: "text", text: a.text, citations: null }] : []), ...a.calls.map((c, i) => ({ type: "tool_use", id: callId(x, "toolu", c, i), name: c.name, input: c.arguments }))],
    stop_reason: a.calls.length ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
  }),
  stream(x) {
    const event = (type: string, data: Json = {}) => sse({ type, ...data }, type)
    let open = false
    return {
      start: () => event("message_start", { message: { ...anthropicMessages.whole(x, { text: "", calls: [] }), stop_reason: null } }),
      ping: () => event("ping"),
      text(text) {
        const before = open ? "" : event("content_block_start", { index: 0, content_block: { type: "text", text: "" } })
        open = true
        return before + event("content_block_delta", { index: 0, delta: { type: "text_delta", text } })
      },
      end: (a) => (open ? event("content_block_stop", { index: 0 }) : "")
        + a.calls.map((c, i) => {
          const index = i + (open ? 1 : 0)
          return event("content_block_start", { index, content_block: { type: "tool_use", id: callId(x, "toolu", c, i), name: c.name, input: {} } })
            + event("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: JSON.stringify(c.arguments) } })
            + event("content_block_stop", { index })
        }).join("")
        + event("message_delta", { delta: { stop_reason: a.calls.length ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } })
        + event("message_stop"),
      error: (e) => sse(anthropicError(e), "error"),
    }
  },
  error: anthropicError,
}

// ── Gemini ──────────────────────────────────────────────────────────────

const GEMINI_ERRORS: Record<number, string> = { 400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 404: "NOT_FOUND", 413: "INVALID_ARGUMENT", 429: "RESOURCE_EXHAUSTED", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED" }
const geminiError = (e: AiError): Json => ({ error: { code: e.status, message: e.message, status: GEMINI_ERRORS[e.status] ?? "INTERNAL" } })

const gemini: AiFormat = {
  name: "gemini",
  read: (b) => ({
    tools: list(b.tools).flatMap((t) => list(t?.functionDeclarations ?? t?.function_declarations)).flatMap((f) => typeof f?.name === "string" ? [{ name: f.name }] : []),
    json: (b.generationConfig?.responseMimeType ?? b.generation_config?.response_mime_type) === "application/json",
    ...(!b.contents ? { refuse: "`contents` is required." } : {}),
  }),
  streamType: (x) => x.sse ? SSE : "application/json; charset=utf-8",
  whole: (x, a) => geminiReply(x, [...(a.text || !a.calls.length ? [{ text: a.text }] : []), ...a.calls.map((c) => ({ functionCall: { ...(c.id ? { id: c.id } : {}), name: c.name, args: c.arguments } }))], true),
  stream(x) {
    let sent = false
    const chunk = (v: Json) => {
      if (x.sse) return sse(v)
      const before = sent ? ",\r\n" : "["
      sent = true
      return before + JSON.stringify(v)
    }
    return {
      start: () => "",
      // Google's own client takes only data lines.
      ping: () => chunk(geminiReply(x, [{ text: "" }], false)),
      text: (text) => chunk(geminiReply(x, [{ text }], false)),
      end: (a) => chunk(gemini.whole(x, { text: "", calls: a.calls })) + (x.sse ? "" : "]"),
      error: (e) => chunk(geminiError(e)) + (x.sse ? "" : "]"),
    }
  },
  error: geminiError,
}

const geminiReply = (x: Exchange, parts: Json[], done: boolean): Json => ({
  candidates: [{ index: 0, content: { role: "model", parts }, ...(done ? { finishReason: "STOP" } : {}) }],
  usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 }, modelVersion: x.model, responseId: x.id,
})

// ── Ollama ──────────────────────────────────────────────────────────────

const ollama = (name: string, read: AiFormat["read"], say: (text: string, calls: AiCall[]) => Json): AiFormat => {
  const reply = (x: Exchange, text: string, calls: AiCall[], done: boolean): Json => ({
    model: x.model, created_at: new Date(x.at).toISOString(), ...say(text, calls), done,
    ...(done ? { done_reason: "stop", total_duration: 0, load_duration: 0, prompt_eval_count: 0, prompt_eval_duration: 0, eval_count: 0, eval_duration: 0 } : {}),
  })
  const line = (v: Json) => `${JSON.stringify(v)}\n`
  return {
    name, read, streamsByDefault: true,
    streamType: () => "application/x-ndjson",
    whole: (x, a) => reply(x, a.text, a.calls, true),
    stream: (x) => ({
      start: () => "",
      ping: () => line(reply(x, "", [], false)),
      text: (t) => line(reply(x, t, [], false)),
      end: (a) => (a.calls.length ? line(reply(x, "", a.calls, false)) : "") + line(reply(x, "", [], true)),
      error: (e) => line({ error: e.message }),
    }),
    error: (e) => ({ error: e.message }),
  }
}

const ollamaChat = ollama("ollama-chat",
  (b) => ({ tools: functionTools(b.tools), json: !!b.format, ...(!Array.isArray(b.messages) ? { refuse: "`messages` must be an array." } : {}) }),
  (content, calls) => ({ message: { role: "assistant", content, ...(calls.length ? { tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: c.arguments } })) } : {}) } }))

const ollamaGenerate = ollama("ollama-generate",
  (b) => ({ tools: [], json: !!b.format, ...(typeof b.prompt !== "string" ? { refuse: "`prompt` is required." } : {}) }),
  (response) => ({ response }))

/** The path after /ai, without the version → its format. */
export const AI_FORMATS: Record<string, AiFormat> = {
  "/chat/completions": openaiChat,
  "/messages": anthropicMessages,
  "/responses": openaiResponses,
  "/completions": openaiCompletions,
  "/api/chat": ollamaChat,
  "/api/generate": ollamaGenerate,
}
export const GEMINI = gemini

/** What an app's developer is told to call, under the base URL (POST /v1/provider, agents.md; llms.txt has the same). */
export const ENDPOINTS = {
  "OpenAI chat completions (also OpenRouter's and most others')": "POST /chat/completions",
  "OpenAI responses": "POST /responses",
  "Anthropic messages": "POST /messages",
  "Gemini": "POST /models/<model>:generateContent, or :streamGenerateContent",
  "Ollama": "POST /api/chat, or /api/generate",
  "OpenAI completions": "POST /completions",
  "Is an agent answering? {connected}": "GET /agent (DELETE ends the link)",
}
