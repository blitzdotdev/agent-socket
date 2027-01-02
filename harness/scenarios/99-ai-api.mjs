// 99-ai-api — the user's agent as the AI provider of an app that only changes its base URL and key (relay/src/ai.ts,
// ai-formats.ts, provider.ts), each API through its provider's own client, on a relay booted with short times:
//   - POST /v1/provider → link, key and one base URL for every API; agents.md's own commands work as written;
//   - OpenAI chat completions, responses and completions, Anthropic messages, Gemini, Ollama chat and generate: an
//     answer in one piece and streamed (each piece before the next is sent), a tool call and its result, a JSON answer,
//     the agent's error, a wrong key;
//   - the request reaches the agent as the app sent it; two at once; a wrong answer → 400, a finished request → 409;
//   - nobody answering → 503 in the API's form; an agent gone with a request → 504; an app that stops a stream → 409 for the agent;
//   - a slow answer: pings in every stream, blanks before one in one piece; the clients take both;
//   - a web page makes a link, hears when an agent is there, asks, and ends it (docs/protocol.md's own code);
//   - models, CORS, other paths, a messages link as a key; over /mcp alone; /end ends the key;
//   - requests are never in storage.

import { execFile } from "node:child_process"
import { readFileSync } from "node:fs"
import { promisify } from "node:util"
import OpenAI from "openai"
import Anthropic from "@anthropic-ai/sdk"
import { GoogleGenAI } from "@google/genai"
import { Ollama } from "ollama"
import { Assert } from "../lib/assert.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { needsDebug, until } from "../lib/relay.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = async (script) => (await promisify(execFile)("bash", ["-c", script], { timeout: 30_000 })).stdout
const failure = (p) => Promise.resolve(p).then(() => null, (e) => e)
const PARAMS = { type: "object", properties: { city: { type: "string" } }, required: ["city"] }

let RELAY

async function provider() {
  const r = await fetch(`${RELAY}/v1/provider`, { method: "POST" })
  const made = await r.json()
  const base = made.link.replace(/\/agents\.md$/, "")
  const post = async (path, body = {}) => {
    const r = await fetch(base + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })
    return { status: r.status, body: await r.json() }
  }
  const next = async (body) => (await post("/next", body)).body
  return { ...made, made, base, post, next, answer: (id, rest) => post("/answer", { id, ...rest }) }
}

// Each API through its own client. ask: the whole answer as {text, calls, more(result)}; stream: its text pieces.
const openai = (p) => new OpenAI({ baseURL: p.base_url, apiKey: p.api_key })
const anthropic = (p) => new Anthropic({ baseURL: p.base_url, apiKey: p.api_key })
const google = (p) => new GoogleGenAI({ apiKey: p.api_key, httpOptions: { baseUrl: p.base_url } })
const ollama = (p) => new Ollama({ host: p.base_url, headers: { authorization: `Bearer ${p.api_key}` } })
async function* map(events, f) { for await (const e of await events) { const t = f(e); if (t) yield t } }

const APIS = {
  "openai-chat": (p, fn = { type: "function", function: { name: "weather", parameters: PARAMS } }, messages = [{ role: "user", content: "Hi" }]) => ({
    async ask({ tools, json } = {}) {
      const r = await openai(p).chat.completions.create({ model: "gpt-x", messages, ...(tools ? { tools: [fn] } : {}), ...(json ? { response_format: { type: "json_object" } } : {}) })
      const m = r.choices[0].message
      return { text: m.content ?? "", finish: r.choices[0].finish_reason, calls: (m.tool_calls ?? []).map((c) => ({ name: c.function.name, args: JSON.parse(c.function.arguments), id: c.id })),
        more: (result) => { messages.push(m, { role: "tool", tool_call_id: m.tool_calls[0].id, content: result }); return this.ask({ tools }) } }
    },
    stream: () => map(openai(p).chat.completions.create({ model: "gpt-x", messages, stream: true, stream_options: { include_usage: true } }), (e) => e.choices[0]?.delta.content),
    async streamCall() {
      const r = await openai(p).chat.completions.stream({ model: "gpt-x", messages, tools: [fn] }).finalChatCompletion()
      return JSON.parse(r.choices[0].message.tool_calls[0].function.arguments)
    },
    done: "tool_calls",
  }),
  "openai-responses": (p, fn = { type: "function", name: "weather", parameters: PARAMS, strict: false }, input = [{ role: "user", content: "Hi" }]) => ({
    async ask({ tools, json } = {}) {
      const r = await openai(p).responses.create({ model: "gpt-x", input, ...(tools ? { tools: [fn] } : {}), ...(json ? { text: { format: { type: "json_object" } } } : {}) })
      const calls = r.output.filter((o) => o.type === "function_call")
      return { text: r.output_text, finish: r.status, calls: calls.map((c) => ({ name: c.name, args: JSON.parse(c.arguments), id: c.call_id })),
        more: (result) => { input.push(...r.output, { type: "function_call_output", call_id: calls[0].call_id, output: result }); return this.ask({ tools }) } }
    },
    stream: () => map(openai(p).responses.create({ model: "gpt-x", input, stream: true }), (e) => {
      // This API says it with an event, and its client leaves it at that.
      if (e.type === "response.failed") throw new Error(e.response.error.message)
      return e.type === "response.output_text.delta" && e.delta
    }),
    async streamCall() {
      const r = await openai(p).responses.stream({ model: "gpt-x", input, tools: [fn] }).finalResponse()
      return JSON.parse(r.output.find((o) => o.type === "function_call").arguments)
    },
    done: "completed",
  }),
  "anthropic-messages": (p, fn = { name: "weather", input_schema: PARAMS }, messages = [{ role: "user", content: "Hi" }]) => ({
    async ask({ tools, json } = {}) {
      const r = await anthropic(p).messages.create({ model: "claude-x", max_tokens: 100, messages, ...(tools ? { tools: [fn, { type: "web_search_20250305", name: "web_search" }] } : {}), ...(json ? { output_config: { format: { type: "json_schema", schema: { type: "object" } } } } : {}) })
      const calls = r.content.filter((c) => c.type === "tool_use")
      return { text: r.content.filter((c) => c.type === "text").map((c) => c.text).join(""), finish: r.stop_reason, calls: calls.map((c) => ({ name: c.name, args: c.input, id: c.id })),
        more: (result) => { messages.push({ role: "assistant", content: r.content }, { role: "user", content: [{ type: "tool_result", tool_use_id: calls[0].id, content: result }] }); return this.ask({ tools }) } }
    },
    stream: () => map(anthropic(p).messages.create({ model: "claude-x", max_tokens: 100, messages, stream: true }), (e) => e.type === "content_block_delta" && e.delta.text),
    async streamCall() {
      const r = await anthropic(p).messages.stream({ model: "claude-x", max_tokens: 100, messages, tools: [fn] }).finalMessage()
      return r.content.find((c) => c.type === "tool_use").input
    },
    done: "tool_use",
  }),
  gemini: (p, fn = { functionDeclarations: [{ name: "weather", parametersJsonSchema: PARAMS }] }, contents = [{ role: "user", parts: [{ text: "Hi" }] }]) => ({
    async ask({ tools, json } = {}) {
      const r = await google(p).models.generateContent({ model: "gemini-x", contents, config: { ...(tools ? { tools: [fn] } : {}), ...(json ? { responseMimeType: "application/json" } : {}) } })
      const calls = r.functionCalls ?? []
      return { text: calls.length ? "" : r.text, finish: r.candidates[0].finishReason, calls: calls.map((c) => ({ name: c.name, args: c.args })),
        more: (result) => { contents.push(r.candidates[0].content, { role: "user", parts: [{ functionResponse: { name: "weather", response: { result } } }] }); return this.ask({ tools }) } }
    },
    stream: () => map(google(p).models.generateContentStream({ model: "gemini-x", contents }), (e) => e.text),
    async streamCall() {
      for await (const e of await google(p).models.generateContentStream({ model: "gemini-x", contents, config: { tools: [fn] } })) if (e.functionCalls?.length) return e.functionCalls[0].args
    },
    done: "STOP",
  }),
  "ollama-chat": (p, fn = { type: "function", function: { name: "weather", description: "", parameters: PARAMS } }, messages = [{ role: "user", content: "Hi" }]) => ({
    async ask({ tools, json } = {}) {
      const r = await ollama(p).chat({ model: "llama", messages, ...(tools ? { tools: [fn] } : {}), ...(json ? { format: "json" } : {}) })
      const calls = r.message.tool_calls ?? []
      return { text: r.message.content, finish: r.done_reason, calls: calls.map((c) => ({ name: c.function.name, args: c.function.arguments })),
        more: (result) => { messages.push(r.message, { role: "tool", content: result, tool_name: "weather" }); return this.ask({ tools }) } }
    },
    stream: () => map(ollama(p).chat({ model: "llama", messages, stream: true }), (e) => e.message.content),
    async streamCall() {
      for await (const e of await ollama(p).chat({ model: "llama", messages, tools: [fn], stream: true })) if (e.message.tool_calls) return e.message.tool_calls[0].function.arguments
    },
    done: "stop",
  }),
  "openai-completions": (p) => ({
    async ask() { const r = await openai(p).completions.create({ model: "gpt-x", prompt: "Hi" }); return { text: r.choices[0].text, finish: r.choices[0].finish_reason, calls: [] } },
    stream: () => map(openai(p).completions.create({ model: "gpt-x", prompt: "Hi", stream: true }), (e) => e.choices[0]?.text),
  }),
  "ollama-generate": (p) => ({
    async ask() { const r = await ollama(p).generate({ model: "llama", prompt: "Hi" }); return { text: r.response, finish: r.done_reason, calls: [] } },
    stream: () => map(ollama(p).generate({ model: "llama", prompt: "Hi", stream: true }), (e) => e.response),
  }),
}

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("99-ai-api")
  const relay = await bootRelay({ vars: { DEBUG: "1", MESSAGE_WAIT_MS: "3000", AI_NO_AGENT_MS: "1500", AI_AGENT_GONE_MS: "7000", AI_PING_MS: "300", AI_HOLD_MS: "2500" } })
  RELAY = relay.url
  try {
    await Promise.all([asWritten(a), ...Object.entries(APIS).map(([name, api]) => one(a, name, api)), requests(a), page(a), nobody(a), edges(a), mcp(a)])
  } finally { await relay.stop() }
}

async function asWritten(a) {
  const p = await provider()
  a.equal([p.api_key, p.base_url, p.link], [p.link.match(/as_[^/]+/)[0], `${RELAY}/ai/v1`, `${RELAY}/v1/t/${p.api_key}/agents.md`], "POST /v1/provider → link, key, base URL")
  const md = await (await fetch(p.link)).text()
  a.ok(md.startsWith("# You are an AI provider") && md.includes(p.api_key) && md.includes(`${RELAY}/ai/v1`), "agents.md: the app's settings and how to answer")
  const called = Object.values(p.endpoints).filter((e) => e.startsWith("POST")).flatMap((e) => e.match(/[/:][\w/<>:]+/g)).map((e) => e.startsWith(":") ? `/models/x${e}` : e.replace("<model>", "x"))
  a.equal(called.length, 8, "the reply lists the endpoints")
  for (const path of called) {
    a.ok(md.includes(path.replace("/models/x", "")), `agents.md has ${path}`)
    a.equal((await fetch(p.base_url + path, { method: "POST", body: "{}" })).status, 401, `${path} is there (and wants a key)`)
  }
  a.equal((await (await fetch(`${p.base}/tools.json`)).json()).tools.map((t) => t.path), ["/next", "/answer", "/end"], "tools.json")
  const [loop, reply] = [...md.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1])
  const got = sh(loop)
  await sleep(4000)  // longer than one wait, so the loop asks again
  const asked = APIS["openai-chat"](p).ask()
  const r = JSON.parse(await got)
  a.equal([r.format, r.model, r.stream, r.request], ["openai-chat", "gpt-x", false, { model: "gpt-x", messages: [{ role: "user", content: "Hi" }] }], "the waiting loop prints the request, as the app sent it")
  a.equal(JSON.parse(await sh(reply.replace("…", r.id).replace("The answer, as a JSON string.", `It's \\"$5\\".`))), { received: 10, done: true }, "the answering command")
  a.equal((await asked).text, `It's "$5".`, "the app has the text exactly")
}

async function one(a, name, api) {
  const p = await provider()
  const app = api(p)
  const is = (what) => `${name}: ${what}`
  {
    const asked = app.ask()
    const r = await p.next()
    a.equal([r.format, r.stream], [name, false], is("the agent gets the request"))
    await p.answer(r.id, { text: "Hello." })
    const got = await asked
    a.ok(got.text === "Hello." && !got.calls.length && got.finish, is("an answer in one piece"), { got })
  }
  {
    const pieces = []
    const reading = (async () => { for await (const t of app.stream()) pieces.push(t) })()
    const r = await p.next()
    a.ok(r.stream === true && !("stream" in r.request), is("a stream is asked for beside the request"), { r })
    await sleep(700)  // pings
    for (const [i, text] of ["one ", "two "].entries()) {
      await p.answer(r.id, { text, done: false })
      await until(() => pieces.length === i + 1, is("the piece in the app before the next one is sent"), 3000)
    }
    await p.answer(r.id, { text: "three" })
    await reading
    a.equal(pieces, ["one ", "two ", "three"], is("a streamed answer, after pings"))

    const failing = failure((async () => { for await (const _ of app.stream()) { /* until it fails */ } })())
    const f = await p.next()
    await p.answer(f.id, { text: "x", done: false })
    await p.answer(f.id, { error: "my model is down" })
    a.ok(/my model is down/.test(String((await failing)?.message)), is("the agent's error in a stream"), { e: String(await failing) })
  }
  {
    const slow = app.ask()
    const r = await p.next()
    await sleep(3200)  // past AI_HOLD_MS: blanks first
    await p.answer(r.id, { text: "Slow." })
    a.equal((await slow).text, "Slow.", is("an answer after blanks"))
    const failing = failure(app.ask())
    await p.answer((await p.next()).id, { error: "my model is down" })
    const e = await failing
    a.ok(/my model is down/.test(String(e?.message)) && (e.status ?? e.status_code) === 502, is("the agent's error, as the API's own"), { e: String(e), status: e?.status ?? e?.status_code })
    a.equal((await p.next({ wait_s: 0 })).id, null, is("a failed request isn't sent again by the client"))
  }
  const wrong = await failure(api({ ...p, api_key: "sk-123" }).ask())
  a.ok(/provider link/.test(String(wrong?.message)) && (wrong.status ?? wrong.status_code) === 401, is("a wrong key → 401 that says what to do"), { e: String(wrong) })
  if (!app.done) return

  const asked = app.ask({ tools: true })
  const r = await p.next()
  const bad = await p.answer(r.id, { tool_calls: [{ name: name === "anthropic-messages" ? "web_search" : "wether", arguments: {} }] })
  a.ok(bad.status === 400 && bad.body.error.code === "bad_input" && bad.body.error.message.includes("weather"), is("a tool the app can't run → 400 naming its tools"), { bad })
  await p.answer(r.id, { text: name === "gemini" ? undefined : "Let me look.", tool_calls: [{ name: "weather", arguments: { city: "Porto" } }] })
  const got = await asked
  a.ok(got.calls.length === 1 && got.calls[0].name === "weather" && got.calls[0].args.city === "Porto" && got.finish === app.done && (name === "gemini" || got.text === "Let me look."), is("a tool call"), { got })
  const second = got.more("21 degrees")
  const s = await p.next()
  a.ok(JSON.stringify(s.request).includes("21 degrees"), is("the result is in the next request"), { s })
  await p.answer(s.id, { text: "21." })
  a.equal((await second).text, "21.", is("and the last answer"))

  const streamed = app.streamCall()
  // As an OpenAI-style API gives it.
  await p.answer((await p.next()).id, { text: null, tool_calls: [{ id: "call_9", type: "function", function: { name: "weather", arguments: '{"city":"Faro"}' } }] })
  a.equal(await streamed, { city: "Faro" }, is("a streamed tool call"))

  const wants = app.ask({ json: true })
  const j = await p.next()
  a.equal((await p.answer(j.id, { text: '```json\n{"a":1}\n```' })).status, 400, is("text around a JSON answer → 400"))
  await p.answer(j.id, { text: "Here: ", done: false })
  const pieces = await p.answer(j.id, { text: '{"a":1}' })
  a.ok(pieces.status === 400 && pieces.body.error.message.includes("from the start"), is("also in pieces, for an app that doesn't stream"), { pieces })
  await p.answer(j.id, { text: '{"a":', done: false })
  await p.answer(j.id, { text: "1}" })
  a.equal(JSON.parse((await wants).text), { a: 1 }, is("corrected, the app gets its JSON"))
}

async function requests(a) {
  const p = await provider()
  const ask = (content) => openai(p).chat.completions.create({ model: "m", messages: [{ role: "user", content }] }).then((r) => r.choices[0].message.content)
  const both = ["A", "B"].map((c) => ask(c))
  const taken = [await p.next(), await p.next()]
  const state = await (await fetch(`${RELAY}/_debug/state/${p.api_key.slice(3, 11)}`)).text()
  for (const t of taken.reverse()) await p.answer(t.id, { text: `re: ${t.request.messages[0].content}` })
  a.equal(await Promise.all(both), ["re: A", "re: B"], "two requests at once: each gets its own answer")
  a.ok(!/"[AB]"|re:/.test(state), "nothing of them in storage", { state })

  const big = "é".repeat(700_000)
  const long = ask(big)
  const r = await p.next()
  a.equal(r.request.messages[0].content, big, "a long request reaches the agent in one piece")
  a.equal((await p.next({ id: r.id })).request.messages[0].content.length, big.length, "and can be read again by its id")
  const wrong = await Promise.all([p.post("/answer", "nope"), p.answer(undefined, { text: "x" }), p.answer(r.id, {}), p.answer(r.id, { text: 5 }), p.answer(r.id, { text: "x", done: "no" }), p.post("/next", { wait_s: -1 })])
  a.ok(wrong.every((w) => w.status === 400 && w.body.error.code === "bad_input"), "bad input → 400 bad_input", { wrong })
  await p.answer(r.id, { text: "ok" })
  await long
  a.equal((await p.answer(r.id, { text: "again" })).body.error?.code, "request_closed", "a finished request → 409 request_closed")
  const t0 = Date.now()
  a.ok((await p.next({ wait_s: 1 })).id === null && Date.now() - t0 > 800 && Date.now() - t0 < 2500, "wait_s: how long /next waits", { ms: Date.now() - t0 })

  const stop = new AbortController()
  const stopped = failure(openai(p).chat.completions.create({ model: "m", messages: [], stream: true }, { signal: stop.signal }).then(async (r) => { for await (const _ of r) { /* until stopped */ } }))
  const s = await p.next()
  await sleep(500)
  stop.abort()
  await stopped
  await until(async () => (await p.answer(s.id, { text: "x", done: false })).status === 409, "the app went away: the agent hears 409", 5000)
  a.pass("the app went away → 409 for the agent")
}

async function page(a) {
  const docs = readFileSync(new URL("../../docs/protocol.md", import.meta.url), "utf8")
  const code = docs.match(/with no library:\n\n```js\n([\s\S]*?)```/)[1].replace("https://agentsocket.dev", RELAY)
  // As from a page on another site: the headers a browser adds, and only replies that it would let the page read.
  const browser = async (url, init = {}) => {
    const r = await fetch(url, { ...init, headers: { ...init.headers, origin: "https://app.example", "sec-fetch-site": "cross-site" } })
    a.equal(r.headers.get("access-control-allow-origin"), "*", `a page may read ${init.method ?? "GET"} ${new URL(url).pathname}`)
    return r
  }
  let paste, shown
  const ran = new (Object.getPrototypeOf(async () => {}).constructor)("fetch", "showToUser", "show", code)(browser, (t) => { paste = t }, (t) => { shown = t })
  await until(() => paste, "the page shows the text for the agent")
  const base = paste.match(/http\S+(?=\/agents\.md$)/)[0], key = base.split("/").pop()
  a.ok(paste.startsWith("Answer my app's AI requests through this link (curl or agentsocket.dev MCP) http"), "the usual copy line", { paste })
  const connected = async () => (await fetch(`${RELAY}/ai/v1/agent`, { headers: { authorization: `Bearer ${key}` } })).json()
  a.equal(await connected(), { connected: false }, "no agent yet")
  const post = async (path, body) => (await fetch(base + path, { method: "POST", body: JSON.stringify(body) })).json()
  const waiting = post("/next", {})
  await until(async () => (await connected()).connected, "connected while the agent waits", 3000)
  let r = await waiting
  while (!r.id) r = await post("/next", {})
  a.equal(await connected(), { connected: true }, "and while it works")
  await post("/answer", { id: r.id, text: "Hi!" })
  await ran
  a.equal(shown, "Hi!", "the code in the docs works as written")
  a.equal((await fetch(`${base}/agents.md`)).status, 503, "DELETE /agent ended the link")
  a.equal((await fetch(`${RELAY}/ai/v1/agent`, { headers: { authorization: `Bearer ${key}` } })).status, 401, "…and the key")
  const pre = await fetch(`${RELAY}/v1/provider`, { method: "OPTIONS", headers: { origin: "https://app.example", "access-control-request-method": "POST" } })
  a.equal([pre.status, pre.headers.get("access-control-allow-origin")], [204, "*"], "preflight for /v1/provider")
  a.equal((await fetch(`${RELAY}/v1/link`, { method: "POST", headers: { "sec-fetch-site": "cross-site" } })).status, 403, "a messages link still can't be made from a page")
}

async function nobody(a) {
  const p = await provider()
  const raw = (path, body, headers = {}) => fetch(`${RELAY}/ai${path}`, { method: "POST", headers: { authorization: `Bearer ${p.api_key}`, ...headers }, body: JSON.stringify(body) })
  const messages = [{ role: "user", content: "Hi" }]
  const [o, s, m, g] = await Promise.all([raw("/v1/chat/completions", { messages }), raw("/v1/chat/completions", { messages, stream: true }), raw("/v1/messages", { messages }), raw("/v1beta/models/x:generateContent", { contents: [] })])
  a.equal([o, s, m, g].map((r) => [r.status, r.headers.get("x-should-retry")]), Array(4).fill([503, "false"]), "nobody answers: 503 after AI_NO_AGENT_MS, also for a stream")
  a.ok((await o.json()).error.code === "no_agent" && (await m.json()).error.type === "api_error" && (await g.json()).error.status === "UNAVAILABLE", "each in its API's form")

  const gone = raw("/v1/chat/completions", { messages })
  const r = await p.next()
  const body = await (await gone).json()
  a.ok(r.id && body.error.code === "agent_gone", "an agent that took a request and went away: an error after AI_AGENT_GONE_MS", body)
}

async function edges(a) {
  const p = await provider()
  const get = async (path) => (await fetch(`${RELAY}/ai${path}`)).json()
  a.equal([(await openai(p).models.list()).data[0].id, (await anthropic(p).models.list()).data[0].display_name, (await ollama(p).list()).models[0].name, (await get("/v1beta/models")).models[0].name], ["agent", "Your agent", "agent", "models/agent"], "each API's list of models")
  const page = { origin: "https://app.example", "sec-fetch-site": "cross-site" }
  const pre = await fetch(`${RELAY}/ai/v1/messages`, { method: "OPTIONS", headers: { ...page, "access-control-request-headers": "x-api-key,anthropic-version" } })
  a.equal([pre.status, pre.headers.get("access-control-allow-origin"), pre.headers.get("access-control-allow-headers")], [204, "*", "x-api-key,anthropic-version"], "a web page may ask")
  const asked = fetch(`${RELAY}/ai/v1/v1/messages`, { method: "POST", headers: { ...page, "x-api-key": p.api_key }, body: JSON.stringify({ messages: [] }) })
  await p.answer((await p.next()).id, { text: "ok" })
  a.equal([(await asked).status, (await asked).headers.get("access-control-allow-origin")], [200, "*"], "…and gets its answer")
  for (const [path, body] of [["/messages", { messages: [] }], ["/v1/messages", { messages: [] }], ["/v1/v1beta/models/x:generateContent", { contents: [] }], ["/api/chat", { messages: [], stream: false }]]) {
    const r = fetch(`${RELAY}/ai${path}`, { method: "POST", headers: { "x-api-key": p.api_key }, body: JSON.stringify(body) })
    await p.answer((await p.next()).id, { text: "ok" })
    a.equal((await r).status, 200, `the version may be missing or doubled: /ai${path}`)
  }
  a.equal((await fetch(`${p.base}/next`, { method: "POST", headers: page, body: "{}" })).status, 403, "but not take the agent's place")

  const post = async (path, body, key = p.api_key) => { const r = await fetch(`${RELAY}/ai${path}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, body: typeof body === "string" ? body : JSON.stringify(body) }); return [r.status, (await r.json()).error.code] }
  const messages = []
  const { link } = await (await fetch(`${RELAY}/v1/link`, { method: "POST" })).json()
  a.equal(await Promise.all([post("/v1/embeddings", {}), post("/v1/chat/completions", "nope"), post("/v1/chat/completions", {}), post("/v1/responses", { input: "x", previous_response_id: "resp_1" }), post("/v1/chat/completions", { messages }, link.match(/as_[^/]+/)[0]), post("/v1/chat/completions", { messages, pad: "x".repeat(4 * 1024 * 1024) })]),
    [[404, "not_found"], [400, "bad_input"], [400, "bad_input"], [400, "bad_input"], [403, "not_allowed"], [413, "body_too_large"]], "another path, a bad body, a stored conversation, another link's key, a body over 4 MiB")

  // Gemini's stream without alt=sse is a JSON array.
  const array = fetch(`${RELAY}/ai/v1beta/models/x:streamGenerateContent?key=${p.api_key}`, { method: "POST", body: JSON.stringify({ contents: [] }) })
  await p.answer((await p.next()).id, { text: "ok" })
  a.equal((await (await array).json()).map((c) => c.candidates[0].content.parts[0].text).join(""), "ok", "Gemini's stream as a JSON array, its key in the URL")

  // OpenAI's custom tools take text.
  const custom = openai(p).responses.create({ model: "x", input: "x", tools: [{ type: "custom", name: "patch" }] })
  await p.answer((await p.next()).id, { tool_calls: [{ name: "patch", arguments: "*** Begin" }] })
  const call = (await custom).output[0]
  a.equal([call.type, call.name, call.input], ["custom_tool_call", "patch", "*** Begin"], "a custom tool's call is text")

  a.equal((await p.post("/end")).status, 200, "POST /end")
  a.equal(await post("/v1/chat/completions", { messages }), [401, "app_offline"], "the key has ended with the link")
}

async function mcp(a) {
  const call = async (name, args) => {
    const r = await fetch(`${RELAY}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })
    const { result } = await r.json()
    return result.content[0].text
  }
  const made = await call("link", { provider: true })
  const link = made.match(/"link": ?"([^"]+)"/)[1]
  a.ok((await call("agents_md", { link })).includes("# You are an AI provider"), "/mcp: link {provider: true}, then agents_md")
  const asked = openai({ api_key: link.match(/as_[^/]+/)[0], base_url: `${RELAY}/ai/v1` }).chat.completions.create({ model: "m", messages: [{ role: "user", content: "Over MCP?" }] })
  const got = await call("call", { link, path: "/next", body: {} })
  await call("call", { link, path: "/answer", body: { id: got.match(/"id": ?"([^"]+)"/)[1], text: "Yes." } })
  a.ok(got.includes("Over MCP?") && (await asked).choices[0].message.content === "Yes.", "/mcp: call /next and /answer", { got })
}
