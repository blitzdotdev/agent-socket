// The AI SDK model (src/provider.ts) against an in-memory mock relay: what harness 98, on the real one, doesn't reach.
// Run: npm test -w sdk   (builds first; imports ../dist)

import { test } from "node:test"
import assert from "node:assert/strict"
import { connectProvider } from "../dist/provider.js"

let socket

// Registers, mints one link, and passes tool calls to the app.
class MockWebSocket {
  constructor() {
    socket = this
    this.readyState = 0
    this.listeners = { open: [], close: [], message: [], error: [] }
    this.calls = new Map()
    queueMicrotask(() => { this.readyState = 1; this.fire("open", {}) })
  }
  addEventListener(ev, fn) { this.listeners[ev].push(fn) }
  removeEventListener(ev, fn) { this.listeners[ev] = this.listeners[ev].filter((f) => f !== fn) }
  fire(ev, e) { for (const fn of [...this.listeners[ev]]) fn(e) }
  receive(frame) { queueMicrotask(() => this.fire("message", { data: JSON.stringify(frame) })) }
  send(raw) {
    const m = JSON.parse(raw)
    if (m.type === "register") this.receive({ type: "register_reply", ok: true, sessionId: "S1", resumeSecret: "s" })
    else if (m.type === "mint_agent_token") this.receive({ type: "mint_agent_token_reply", id: m.id, ok: true, token: "as_S1_x", url: "__BASE__/v1/t/as_S1_x/agents.md", label: m.label })
    else if (m.type === "tool_reply") { this.calls.get(m.id)({ status: m.status, body: m.body }); this.calls.delete(m.id) }
  }
  close() { this.readyState = 3; queueMicrotask(() => this.fire("close", { code: 1000, reason: "" })) }
  call(path, body = {}) {
    const id = Math.random().toString(36).slice(2)
    const reply = new Promise((resolve) => this.calls.set(id, resolve))
    this.receive({ type: "tool_call", id, method: "POST", path, body: JSON.stringify(body), headers: {} })
    return reply
  }
}
globalThis.WebSocket = MockWebSocket

const user = (...content) => ({ role: "user", content })
const hello = { prompt: [user({ type: "text", text: "Hello" })] }
const settle = () => new Promise((r) => setImmediate(r))

/** The chat-completions body, and the warnings, of one model call. */
async function request(options) {
  const ai = await connectProvider({ appId: "app" })
  const answered = ai.model.doGenerate(options)
  const { body } = await socket.call("/next")
  await socket.call("/answer", { id: body.id, text: "{}" })
  const { warnings } = await answered
  ai.close()
  return { ...body.request, warnings }
}

test("files: images and others as OpenAI content parts, text alone as a string", async () => {
  const { messages, warnings } = await request({
    prompt: [
      user({ type: "text", text: "a" }, { type: "text", text: "b" }),
      user(
        { type: "text", text: "see" },
        { type: "file", mediaType: "image/png", data: { type: "data", data: new Uint8Array([1, 2, 255]) } },
        { type: "file", mediaType: "image/*", data: { type: "data", data: "AQL/" } },
        { type: "file", mediaType: "image/png", data: { type: "url", url: new URL("https://x.test/a.png") } },
        { type: "file", mediaType: "application/pdf", filename: "a.pdf", data: { type: "data", data: "AQL/" } },
        { type: "file", mediaType: "text/plain", data: { type: "text", text: "notes" } },
        { type: "file", mediaType: "image/png", data: { type: "reference", reference: { openai: "file-1" } } },
      ),
    ],
  })
  assert.equal(messages[0].content, "a\n\nb")
  assert.deepEqual(messages[1].content, [
    { type: "text", text: "see" },
    { type: "image_url", image_url: { url: "data:image/png;base64,AQL/" } },
    { type: "image_url", image_url: { url: "data:image/jpeg;base64,AQL/" } },
    { type: "image_url", image_url: { url: "https://x.test/a.png" } },
    { type: "file", file: { filename: "a.pdf", file_data: "data:application/pdf;base64,AQL/" } },
    { type: "text", text: "notes" },
  ])
  assert.deepEqual(warnings, [{ type: "unsupported", feature: "file references" }])
})

test("a conversation with tool calls: reasoning left out, every kind of result as text", async () => {
  const outputs = [
    [{ type: "json", value: { c: 21 } }, '{"c":21}'],
    [{ type: "error-text", value: "no such city" }, "no such city"],
    [{ type: "execution-denied", reason: "Not now." }, "The user refused this call. Not now."],
    [{ type: "content", value: [{ type: "text", text: "x" }] }, "x"],
  ]
  const { messages } = await request({
    prompt: [
      { role: "assistant", content: [{ type: "reasoning", text: "hm" }, { type: "tool-call", toolCallId: "c1", toolName: "weather", input: { city: "Porto" } }] },
      { role: "tool", content: outputs.map(([output], i) => ({ type: "tool-result", toolCallId: `c${i}`, toolName: "weather", output })) },
    ],
  })
  assert.deepEqual(messages[0], { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "weather", arguments: '{"city":"Porto"}' } }] })
  assert.deepEqual(messages.slice(1).map((m) => [m.role, m.tool_call_id, m.content]), outputs.map(([, text], i) => ["tool", `c${i}`, text]))
})

test("settings, a chosen tool and a provider's own tool", async () => {
  const r = await request({
    ...hello, topP: 0.5, topK: 3, stopSequences: ["END"], seed: 7, reasoning: "low", responseFormat: { type: "json" },
    tools: [{ type: "function", name: "weather", inputSchema: { type: "object" } }, { type: "provider", id: "x.search", name: "search", args: {} }],
    toolChoice: { type: "tool", toolName: "weather" },
  })
  assert.deepEqual([r.top_p, r.top_k, r.stop, r.seed, r.reasoning_effort, r.response_format], [0.5, 3, ["END"], 7, "low", { type: "json_object" }])
  assert.deepEqual([r.tools, r.tool_choice], [[{ type: "function", function: { name: "weather", parameters: { type: "object" } } }], { type: "function", function: { name: "weather" } }])
  assert.deepEqual(r.warnings, [{ type: "unsupported", feature: "provider tool search" }])
})

test("a request goes to the newest waiting call; one nobody answers is listed and can be read again", async (t) => {
  const ai = await connectProvider({ appId: "app" })
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() })
  const lost = socket.call("/next", { wait_s: 600 })
  await settle()
  const live = socket.call("/next")
  await settle()
  const first = ai.model.doGenerate(hello), second = ai.model.doGenerate(hello)
  const one = (await live).body
  const two = (await lost).body  // nobody reads this one
  assert.notEqual(one.id, two.id)
  assert.deepEqual(one.unanswered, [])

  t.mock.timers.tick(40_000)
  await socket.call("/answer", { id: one.id, text: "so far", done: false })
  t.mock.timers.tick(30_000)
  const empty = socket.call("/next", { wait_s: 1 })
  await settle()
  t.mock.timers.tick(1000)
  assert.deepEqual((await empty).body, { id: null, unanswered: [two.id] }, "only the one with nothing for a minute")
  const again = socket.call("/next", { wait_s: 0 })
  await settle()
  t.mock.timers.tick(1)
  assert.deepEqual((await again).body.unanswered, [], "listed at most once a minute")

  assert.deepEqual((await socket.call("/next", { id: two.id })).body.request, two.request)
  assert.equal((await socket.call("/next", { id: one.id })).body.text, "so far")
  await socket.call("/answer", { id: two.id, text: "2" })
  await socket.call("/answer", { id: one.id, text: "!" })
  assert.deepEqual([(await first).content, (await second).content].map(([c]) => c.text).sort(), ["2", "so far!"])
  ai.close()
})

test("a request too big for the relay fails at once, in UTF-8 bytes", async () => {
  const ai = await connectProvider({ appId: "app" })
  const text = "é".repeat(2.2 * 1024 * 1024)
  await assert.rejects(ai.model.doGenerate({ prompt: [user({ type: "text", text })] }), /at most 4 MiB/)
  ai.close()
})

test("an app that stops reading the stream closes the request", async () => {
  const ai = await connectProvider({ appId: "app" })
  const { stream } = await ai.model.doStream(hello)
  const { body } = await socket.call("/next")
  await stream.cancel()
  const late = await socket.call("/answer", { id: body.id, text: "x" })
  assert.deepEqual([late.status, late.body.error.code], [409, "request_closed"])
  ai.close()
})
