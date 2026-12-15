// The MCP App transport (@agent-socket/sdk/mcp-app) without a browser: page tool
// names and results (mcp-app-tools), the door choice (no frame, or a frame
// whose parent never answers ui/initialize, means the link door), and the
// runtime bundle. The page inside an MCP Apps host is driven in a real browser
// by harness scenario 71.
// Run: npm test -w sdk   (builds first; imports ../dist)

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import vm from "node:vm"
import { pageToolName, pageTools, listedTool, normalizeResult, callResult, mcpContent, toldRelay } from "../dist/mcp-app-tools.js"

const tool = (path, method) => ({ path, method, description: `${method ?? "POST"} ${path}`, handler: () => ({}) })

test("page tool names come from paths", () => {
  assert.equal(pageToolName("/page_info"), "page_info")
  assert.equal(pageToolName("/a/b.c"), "a_b_c")
  assert.equal(pageToolName("/set-color"), "set_color")
  assert.deepEqual(pageTools([tool("/page_info"), tool("/a/b.c")]).map((p) => p.name), ["page_info", "a_b_c"])
})

test("two tools on one name get the method in front", () => {
  assert.deepEqual(pageTools([tool("/info", "GET"), tool("/info", "POST"), tool("/other")]).map((p) => p.name), ["get_info", "post_info", "other"])
  assert.deepEqual(pageTools([tool("/a.b"), tool("/a_b", "GET")]).map((p) => p.name), ["post_a_b", "get_a_b"])
  assert.throws(() => pageTools([tool("/a.b"), tool("/a_b")]), /both be called post_a_b/)
})

test("listed tools carry the description and schema (an object schema by default)", () => {
  const [p] = pageTools([{ ...tool("/inc"), input_schema: { type: "object", properties: { by: { type: "integer" } } } }])
  assert.deepEqual(listedTool(p), { name: "inc", description: "POST /inc", inputSchema: { type: "object", properties: { by: { type: "integer" } } } })
  assert.deepEqual(listedTool(pageTools([tool("/x")])[0]).inputSchema, { type: "object" })
})

test("handler results: a bare value is a 200 body; {status, body, taskId} is read as such", () => {
  assert.deepEqual(normalizeResult({ count: 2 }), { status: 200, body: { count: 2 } })
  assert.deepEqual(normalizeResult({ status: 202, taskId: "t1" }), { status: 202, body: undefined, taskId: "t1" })
  assert.deepEqual(normalizeResult({ status: 404, body: "no" }), { status: 404, body: "no" })
  assert.deepEqual(normalizeResult(null), { status: 200, body: null })
})

test("results become MCP content: text, images out of data URLs, errors from 400", () => {
  assert.deepEqual(callResult(200, { count: 2 }), { content: [{ type: "text", text: '{"count":2}' }], isError: false })
  assert.deepEqual(callResult(200, "plain"), { content: [{ type: "text", text: "plain" }], isError: false })
  assert.deepEqual(callResult(204, undefined), { content: [{ type: "text", text: "Done (204)." }], isError: false })
  assert.deepEqual(callResult(400, { error: "bad" }), { content: [{ type: "text", text: 'Error 400: {"error":"bad"}' }], isError: true })
  // As the link door sends it: through JSON, so a Date is its ISO string.
  assert.deepEqual(callResult(200, { at: new Date("2026-12-09T12:00:00Z") }).content[0], { type: "text", text: '{"at":"2026-12-09T12:00:00.000Z"}' })
  // A data-URL image returned on its own is an image too.
  const shot = callResult(200, "data:image/png;base64,iVBORw0KGgo=")
  assert.deepEqual(shot.content, [{ type: "text", text: "[image 1, attached]" }, { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }])
  const png = "iVBORw0KGgo="
  const r = callResult(200, { shot: `data:image/png;base64,${png}`, w: 1 })
  assert.deepEqual(r.content, [{ type: "text", text: '{"shot":"[image 1, attached]","w":1}' }, { type: "image", mimeType: "image/png", data: png }])
})

// A relay for the link door: answers register and runs one tool call.
class MockWebSocket {
  static last = null
  constructor(url) {
    this.url = url; this.readyState = 0; this.listeners = { open: [], close: [], message: [], error: [] }; this.sent = []
    MockWebSocket.last = this
    setTimeout(() => { this.readyState = 1; this.fire("open", {}) }, 1)
  }
  addEventListener(ev, fn) { this.listeners[ev].push(fn) }
  removeEventListener(ev, fn) { this.listeners[ev] = this.listeners[ev].filter((f) => f !== fn) }
  send(raw) {
    const m = JSON.parse(raw)
    this.sent.push(m)
    if (m.type === "register") setTimeout(() => this.fire("message", { data: JSON.stringify({ type: "register_reply", ok: true, sessionId: "S1", resumeSecret: "x" }) }), 1)
  }
  close() { this.readyState = 3; setTimeout(() => this.fire("close", { code: 1000, reason: "" }), 1) }
  fire(ev, p) { for (const fn of this.listeners[ev].slice()) fn(p) }
}

const appOptions = (booted) => ({
  baseUrl: "http://mock", appId: "claude-test", agentsMd: "# t", autoReconnect: false,
  tools: [tool("/inc")],
  boot: (el, opts) => { booted.push({ el, opts }) },
})

test("outside a frame (Node): boot at once, then the link door", async () => {
  globalThis.WebSocket = MockWebSocket
  const { connect } = await import("../dist/mcp-app.js")
  const booted = []
  const app = await connect(appOptions(booted))
  assert.equal(app.door, "link")
  assert.equal(app.session.sessionId, "S1")
  assert.deepEqual(booted, [{ el: undefined, opts: {} }])
  assert.equal(MockWebSocket.last.sent[0].type, "register")
  assert.deepEqual(MockWebSocket.last.sent[0].tools.map((t) => t.path), ["/inc"])
  await app.tell("action", "ignored in the link door")
  app.session.close()
})

test("in a frame but not under the relay's loader: the link door at once, no handshake (a framing site can't take the MCP App door)", async () => {
  globalThis.WebSocket = MockWebSocket
  const posted = []
  globalThis.window = { parent: { postMessage: (m) => posted.push(m) }, addEventListener: () => {} }
  try {
    const { connect } = await import("../dist/mcp-app.js")
    const t0 = Date.now()
    const app = await connect(appOptions([]))
    assert.equal(app.door, "link")
    assert.ok(Date.now() - t0 < 1500, "no handshake wait")
    assert.equal(posted.length, 0, "nothing posted to the parent")
    app.session.close()
  } finally {
    delete globalThis.window
  }
})

test("in a frame whose parent never answers ui/initialize: the link door after the handshake times out", async () => {
  globalThis.WebSocket = MockWebSocket
  const posted = []
  const listeners = []
  globalThis.window = { parent: { postMessage: (m) => posted.push(m) }, addEventListener: (t, fn) => listeners.push(fn) }
  globalThis.AgentSocketLoader = { relay: "https://relay.example" }
  try {
    const { connect } = await import("../dist/mcp-app.js")
    const booted = []
    const t0 = Date.now()
    const app = await connect(appOptions(booted))
    assert.equal(app.door, "link")
    assert.ok(Date.now() - t0 >= 1900, "waited for the handshake")
    assert.equal(posted[0].method, "ui/initialize")
    assert.deepEqual(posted[0].params.appCapabilities, { availableDisplayModes: ["inline", "fullscreen"], tools: { listChanged: true } })
    app.session.close()
  } finally {
    delete globalThis.window
    delete globalThis.AgentSocketLoader
  }
})

test("a tool name collision fails connect() before anything starts", async () => {
  const { connect } = await import("../dist/mcp-app.js")
  const booted = []
  await assert.rejects(connect({ ...appOptions(booted), tools: [tool("/a.b"), tool("/a_b")] }), /both be called/)
  assert.equal(booted.length, 0)
})

test("the runtime bundle sets window.AgentSocket.connect in a classic script", () => {
  const code = readFileSync(new URL("../dist/runtime.js", import.meta.url), "utf8")
  const sandbox = { window: {} }
  sandbox.globalThis = sandbox
  vm.runInNewContext(code, sandbox)
  assert.equal(typeof sandbox.AgentSocket?.connect, "function")
  assert.equal(sandbox.AgentSocket.pageToolName("/a/b.c"), "a_b_c")
})

test("a body in MCP's tool-result shape goes to the agent as it is", () => {
  const png = "iVBORw0KGgo="
  const body = { content: [{ type: "text", text: "a\n\"b\"" }, { type: "image", data: png, mimeType: "image/png" }] }
  assert.deepEqual(callResult(200, body), { content: body.content, isError: false })
  assert.deepEqual(callResult(422, body).content[0], { type: "text", text: "Error 422" })
  assert.equal(callResult(422, body).isError, true)
  assert.equal(callResult(200, { ...body, isError: true }).isError, true)
  // Not that shape: JSON as before.
  assert.equal(mcpContent({ content: [] }), null)
  assert.equal(mcpContent({ content: [{ type: "audio", data: "x", mimeType: "audio/wav" }] }), null)
  assert.equal(mcpContent({ content: [{ type: "image", data: "not base64!", mimeType: "image/png" }] }), null)
  assert.equal(mcpContent({ content: "text" }), null)
  assert.equal(mcpContent([{ type: "text", text: "x" }]), null)
  assert.equal(callResult(200, { content: "text" }).content[0].text, '{"content":"text"}')
})

test("toldRelay: retries a refused or failed told, honours Retry-After, and says whether it was confirmed", async () => {
  const res = (status, body, headers = {}) => ({ ok: status < 300, status, headers: new Headers(headers), json: async () => body })
  const waits = []
  const sleep = async (ms) => { waits.push(ms) }
  let calls = []
  const seq = (...answers) => async (url, init) => { calls.push([url, init.body]); const a = answers.shift(); if (a instanceof Error) throw a; return a }
  // 429 then 200: confirmed, heard as the relay says
  let r = await toldRelay("https://r/s", 7, { fetch: seq(res(429, {}, { "retry-after": "2" }), res(200, { heard: false })), sleep })
  assert.deepEqual(r, { confirmed: true, heard: false })
  assert.deepEqual(calls[0], ["https://r/s/told", '{"seq":7}'])
  assert.ok(waits.includes(2000), "Retry-After honoured")
  // a network error, then heard: true
  calls = []
  r = await toldRelay("https://r/s", 7, { fetch: seq(new Error("offline"), res(200, { heard: true })), sleep })
  assert.deepEqual(r, { confirmed: true, heard: true })
  // never answered: not confirmed after the tries
  calls = []
  r = await toldRelay("https://r/s", 7, { fetch: seq(res(429, {}), res(429, {}), res(503, {}), new Error("x")), sleep, tries: 4 })
  assert.deepEqual(r, { confirmed: false, heard: false })
  assert.equal(calls.length, 4)
  // a 404 (the session ended) isn't retried
  calls = []
  r = await toldRelay("https://r/s", 7, { fetch: seq(res(404, {})), sleep })
  assert.deepEqual(r, { confirmed: false, heard: false })
  assert.equal(calls.length, 1)
})
