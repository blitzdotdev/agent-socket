// 98-provider — the person's agent as an app's AI provider (sdk/src/provider.ts), with the real `ai` package and relay:
//   - the pasted text and the link's agents.md; the shell commands there work as written;
//   - streamText: the answer reaches the app while the agent still writes; a request the agent waited long for (a task);
//   - the app's tools: a call, its result in a new request, the last answer; an unknown tool → 400;
//   - structured output: text that isn't JSON → 400, and the agent can still correct it;
//   - the request passed on as it is to an OpenAI-compatible API, and its message sent back as it is;
//   - chat(), without the AI SDK: a tool loop in plain JavaScript, its text as it comes, its errors;
//   - the agent can't answer → the app's call fails with its words; the app stops → 409 request_closed;
//   - over /mcp alone; two requests at once; a drop with a request open; a restarted app keeps the pasted link;
//   - close() → the link stops and waiting calls fail.

import { execFile } from "node:child_process"
import { createServer } from "node:http"
import { promisify } from "node:util"
import { generateText, jsonSchema, Output, stepCountIs, streamText, tool } from "ai"
import { connectProvider } from "@agent-socket/sdk/provider"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, httpGet, killWs, needsDebug, sdkHeartbeat, until } from "../lib/relay.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = async (script) => (await promisify(execFile)("bash", ["-c", script], { timeout: 30_000 })).stdout
const failure = (p) => Promise.resolve(p).then(() => null, (e) => e)

async function open(name, opts = {}) {
  const ai = await connectProvider({ appId: name, baseUrl: RELAY_HTTP, ...sdkHeartbeat(), ...opts })
  const base = ai.link.replace(/\/agents\.md$/, "")
  const post = async (path, body = {}) => {
    const r = await fetch(base + path, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) })
    return { status: r.status, body: await r.json() }
  }
  /** The next request, as an agent gets it: a 202 is polled. */
  const next = async (body) => {
    let r = await post("/next", body)
    while (r.status === 202) {
      await sleep(200)
      const p = await fetch(`${base}/_as_tasks/${r.body.taskId}`)
      r = { status: p.status, body: await p.json(), polled: true }
    }
    return r
  }
  return { ai, base, post, next, answer: (id, rest) => post("/answer", { id, ...rest }) }
}

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("98-provider")
  await Promise.all([asWritten(a), streaming(a), tools(a), structured(a), forwarded(a), plain(a), failures(a), mcp(a), drop(a), restart(a)])
}

async function asWritten(a) {
  const { ai, base } = await open("trip-planner", { appName: "Trip planner" })
  try {
    a.equal(ai.paste, `Answer Trip planner's AI requests through this link (curl or agentsocket.dev MCP) ${ai.link}`, "the pasted text: the usual copy line and the link")
    const md = (await httpGet(new URL(ai.link).pathname)).body
    a.ok(md.includes("# You are the AI behind Trip planner") && md.includes("_as_tasks/<taskId>"), "agents.md: what to do, after the relay's notes on calling tools")
    const [loop, reply] = [...md.slice(md.indexOf("# You are")).matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1])
    // Longer than one of the loop's waits, so it asks again.
    const got = sh(loop.replace(/^BASE=.*$/m, `BASE=${base}`))
    await sleep(5000)
    const asked = generateText({ model: ai.model, system: "Be short.", prompt: "Where to in May?", temperature: 0.2, maxOutputTokens: 50 })
    const r = JSON.parse(await got)
    a.equal(r.request, { messages: [{ role: "system", content: "Be short." }, { role: "user", content: "Where to in May?" }], max_tokens: 50, temperature: 0.2 }, "the waiting loop prints the request, an OpenAI chat-completions body")
    a.equal(r.stream, false, "generateText: not shown while it comes")
    a.equal(JSON.parse(await sh(`BASE=${base}\n${reply.replace("…", r.id).replace("The answer, as a JSON string.", `It's \\"Porto\\" for $5.\\nGo!`)}`)), { received: `It's "Porto" for $5.\nGo!`.length, done: true }, "the answering command")
    a.equal((await asked).text, `It's "Porto" for $5.\nGo!`, "generateText has the text exactly")
  } finally { ai.close() }
}

async function streaming(a) {
  const { ai, next, answer } = await open("stream")
  try {
    // Waiting over 5 s: the relay makes the call a task, and the request is its result.
    const waiting = next()
    await ai.ready
    await sleep(6000)
    const pieces = []
    const res = streamText({ model: ai.model, prompt: "Count" })
    const reading = (async () => { for await (const t of res.textStream) pieces.push(t) })()
    const r = await waiting
    a.ok(r.status === 200 && r.polled && r.body.stream === true, "a long wait is a task whose result is the request", { r })
    for (const [i, text] of ["one ", "two "].entries()) {
      a.equal((await answer(r.body.id, { text, done: false })).body, { received: 4 * (i + 1), done: false }, `piece ${i + 1} taken`)
      await until(() => pieces.length === i + 1, "the piece in the app before the next one is sent")
    }
    await answer(r.body.id, { text: "three" })
    await reading
    a.equal([pieces, await res.text, await res.finishReason], [["one ", "two ", "three"], "one two three", "stop"], "streamText: each piece as it came")
    a.equal((await next({ wait_s: 0 })).body, { id: null, unanswered: [] }, "nothing left: {id: null} after wait_s")

    const both = ["A", "B"].map((prompt) => generateText({ model: ai.model, prompt }))
    const taken = await Promise.all([next(), next()])
    for (const t of taken.reverse()) await answer(t.body.id, { text: `re: ${t.body.request.messages[0].content}` })
    a.equal((await Promise.all(both)).map((g) => g.text), ["re: A", "re: B"], "two requests at once: each gets its own answer")
  } finally { ai.close() }
}

async function tools(a) {
  const { ai, next, answer } = await open("tools")
  try {
    const weather = tool({
      description: "The weather in a city.",
      inputSchema: jsonSchema({ type: "object", properties: { city: { type: "string" } }, required: ["city"] }),
      execute: async ({ city }) => ({ city, c: 21 }),
    })
    const asked = generateText({ model: ai.model, tools: { weather }, stopWhen: stepCountIs(3), prompt: "Porto now?" })
    const one = (await next()).body
    a.ok(one.request.tools[0].function.name === "weather" && one.request.tools[0].function.parameters.properties.city && one.request.tool_choice === "auto", "the request has the app's tools", one)
    const wrong = await answer(one.id, { tool_calls: [{ name: "wether", arguments: {} }] })
    a.ok(wrong.status === 400 && wrong.body.error.code === "bad_input" && wrong.body.error.message.includes("weather"), "an unknown tool → 400 naming the real ones", wrong)
    a.equal((await answer(one.id, { tool_calls: [{ name: "weather", arguments: { city: "Porto" } }] })).body.done, true, "a tool call ends the answer")
    const two = (await next()).body
    const [call, result] = two.request.messages.slice(-2)
    a.ok(call.tool_calls[0].function.arguments === '{"city":"Porto"}' && result.role === "tool" && result.tool_call_id === call.tool_calls[0].id && result.content === '{"city":"Porto","c":21}', "the app ran it: the result is in a new request", two.request)
    // As an OpenAI-compatible API would give the next one.
    await answer(two.id, { text: "Checking Lisbon.", tool_calls: [{ id: "call_9", type: "function", function: { name: "weather", arguments: '{"city":"Lisbon"}' } }] })
    const three = (await next()).body
    a.equal(three.request.messages.at(-1).tool_call_id, "call_9", "a call in OpenAI's own form, with text before it")
    await answer(three.id, { text: "21 degrees in both." })
    const done = await asked
    a.equal([done.text, done.steps.length], ["21 degrees in both.", 3], "generateText: three steps")
  } finally { ai.close() }
}

async function structured(a) {
  const { ai, next, answer } = await open("structured")
  try {
    const schema = jsonSchema({ type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false })
    const asked = generateText({ model: ai.model, output: Output.object({ schema }), prompt: "A city" })
    const r = (await next()).body
    a.equal(r.request.response_format?.json_schema?.schema?.required, ["city"], "the request has the schema")
    const fenced = await answer(r.id, { text: '```json\n{"city":"Porto"}\n```' })
    a.ok(fenced.status === 400 && fenced.body.error.code === "bad_input", "text around the JSON → 400", fenced)
    await answer(r.id, { text: '{"city":"Porto"}' })
    a.equal((await asked).output, { city: "Porto" }, "corrected, the app gets its object")
  } finally { ai.close() }
}

async function forwarded(a) {
  // What an OpenAI-compatible API (Ollama, OpenRouter) answers: a tool call with content: null, then text without tool_calls.
  const api = createServer(async (req, res) => {
    let body = ""
    for await (const c of req) body += c
    const { model, messages } = JSON.parse(body)
    const message = messages.at(-1).role === "tool" ? { role: "assistant", content: `${model}: ${messages.at(-1).content}` }
      : { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "add", arguments: '{"a":2,"b":3}' } }] }
    res.end(JSON.stringify({ choices: [{ message }] }))
  }).listen(0, "127.0.0.1")
  const { ai, next, answer } = await open("forwarded")
  try {
    const add = tool({ inputSchema: jsonSchema({ type: "object" }), execute: async ({ a, b }) => a + b })
    const asked = generateText({ model: ai.model, tools: { add }, stopWhen: stepCountIs(3), prompt: "2+3" })
    for (let i = 0; i < 2; i++) {
      const { id, request } = (await next()).body
      const r = await fetch(`http://127.0.0.1:${api.address().port}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ ...request, model: "local" }) })
      const { content, tool_calls = null } = (await r.json()).choices[0].message
      a.equal((await answer(id, { text: content, tool_calls })).status, 200, `another model's message ${i + 1}, sent back as it is`)
    }
    a.equal((await asked).text, "local: 5", "the app has the other model's answer")
  } finally { ai.close(); api.close() }
}

async function plain(a) {
  const { ai, next, answer } = await open("plain")
  try {
    const tools = { add: ({ a, b }) => a + b }
    const messages = [{ role: "user", content: "2+3" }]
    const pieces = []
    // The loop from sdk/README.md.
    const loop = (async () => {
      for (;;) {
        const message = await ai.chat({
          model: "any", stream: true, messages,
          tools: [{ type: "function", function: { name: "add", parameters: { type: "object" } } }],
          response_format: { type: "text" },
        }, { onText: (t) => pieces.push(t) })
        messages.push(message)
        if (!message.tool_calls) return message.content
        for (const call of message.tool_calls) {
          const result = await tools[call.function.name](JSON.parse(call.function.arguments))
          messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) })
        }
      }
    })()
    const one = (await next()).body
    a.ok(one.stream === true && one.request.model === "any" && !("stream" in one.request) && one.request.messages.length === 1, "chat(): the request as it was given, without `stream`", one)
    await answer(one.id, { tool_calls: [{ name: "add", arguments: { a: 2, b: 3 } }] })
    const two = (await next()).body
    a.equal(two.request.messages.slice(1).map((m) => [m.role, m.content]), [["assistant", null], ["tool", "5"]], "the returned message and the tool's result go back in")
    await answer(two.id, { text: "It is ", done: false })
    await until(() => pieces.length === 1, "onText has the first piece before the last is sent")
    await answer(two.id, { text: "5." })
    a.equal([await loop, pieces, messages.length], ["It is 5.", ["It is ", "5."], 4], "the loop ends with the text")

    const failing = failure(ai.chat({ messages }))
    await answer((await next()).body.id, { error: "no model" })
    a.ok((await failing)?.message.includes("no model"), "chat() rejects with the agent's words")
    const wrong = await Promise.all([failure(ai.chat({})), failure(ai.chat({ messages, tools: [{ name: "add", input_schema: {} }] }))])
    a.ok(wrong.every((e) => e instanceof TypeError), "no messages, or tools in another API's form → TypeError, not a request the agent can't use", { wrong: wrong.map(String) })

    const thrown = failure(ai.chat({ messages }, { onText: () => { throw new Error("mine") } }))
    const r = (await next()).body
    await answer(r.id, { text: "x", done: false })
    a.equal((await thrown)?.message, "mine", "an error in onText rejects chat()")
    a.equal((await answer(r.id, { text: "y" })).body.error?.code, "request_closed", "and closes the request")
  } finally { ai.close() }
}

async function failures(a) {
  const { ai, next, post, answer } = await open("failures")
  const asked = failure(generateText({ model: ai.model, prompt: "x" }))
  const r = (await next()).body
  const bad = await Promise.all([post("/answer", "not json"), answer(undefined, { text: "x" }), answer(r.id, {}), answer(r.id, { text: 5 }), answer(r.id, { text: "x", done: "no" }), post("/next", { wait_s: -1 })])
  a.ok(bad.every((b) => b.status === 400 && b.body.error.code === "bad_input"), "bad input → 400 bad_input", { bad })
  a.equal((await answer(r.id, { error: "Ollama is not running" })).status, 200, "the agent says it can't")
  a.ok((await asked)?.message.includes("Ollama is not running"), "the app's call fails with the agent's words")
  a.equal((await answer(r.id, { text: "late" })).body.error?.code, "request_closed", "a finished request → 409 request_closed")

  const stop = new AbortController()
  const stopped = failure(generateText({ model: ai.model, prompt: "y", abortSignal: stop.signal }))
  const y = (await next()).body
  stop.abort()
  a.equal((await stopped)?.name, "AbortError", "the app stops a call")
  const late = await answer(y.id, { text: "late" })
  a.ok(late.status === 409 && late.body.error.code === "request_closed", "its answer → 409 request_closed", late)
  const unseen = new AbortController()
  const queued = failure(generateText({ model: ai.model, prompt: "z", abortSignal: unseen.signal }))
  await sleep(50)
  unseen.abort()
  await queued
  a.equal((await next({ wait_s: 0 })).body.id, null, "one stopped before the agent saw it is never handed out")

  const waiting = failure(generateText({ model: ai.model, prompt: "last" }))
  await sleep(50)
  ai.close()
  a.ok((await waiting)?.message.includes("closed"), "close(): a waiting call fails")
  a.ok(/closed/.test((await failure(generateText({ model: ai.model, prompt: "after" })))?.message), "and so does a later one")
  await until(async () => (await post("/next", { wait_s: 0 })).status === 503, "the link stops working")
}

async function mcp(a) {
  const { ai } = await open("mcp")
  const call = async (name, args) => {
    const r = await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { link: ai.link, ...args } } }) })
    return (await r.json()).result.content[0].text
  }
  try {
    const asked = generateText({ model: ai.model, prompt: "Over MCP?" })
    const got = await call("call", { path: "/next", body: {} })
    const id = got.match(/"id": ?"([^"]+)"/)?.[1]
    a.ok(got.startsWith("HTTP 200") && got.includes("Over MCP?") && id, "/mcp: call /next gives the request", { got })
    await call("call", { path: "/answer", body: { id, text: "Yes." } })
    a.equal((await asked).text, "Yes.", "/mcp: call /answer answers it")
  } finally { ai.close() }
}

async function drop(a) {
  const back = []
  const { ai, next, answer } = await open("drop", { onDisconnect: ({ reconnect }) => setTimeout(reconnect, 200), onReconnect: (i) => back.push(i.resumed) })
  try {
    const asked = generateText({ model: ai.model, prompt: "x" })
    const r = (await next()).body
    await killWs(ai.session.sessionId)
    await until(() => back.length === 1, "the app reconnected")
    a.equal([back[0], (await answer(r.id, { text: "still here" })).status, (await asked).text], [true, 200, "still here"], "the connection drops with a request open: the same link, and the answer arrives")
  } finally { ai.close() }
}

async function restart(a) {
  const before = await open("restart")
  const resume = { sessionId: before.ai.session.sessionId, secret: before.ai.session.resumeSecret }
  // The page goes away without ending the session.
  await killWs(resume.sessionId)
  const after = await open("restart", { resume, onDisconnect: ({ giveUp }) => giveUp() })
  try {
    a.equal(after.ai.link, before.ai.link, "a restarted app with `resume` keeps the link the person pasted")
  } finally { after.ai.close(); before.ai.close() }
}
