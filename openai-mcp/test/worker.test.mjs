// Runs the Worker in Node (type stripping) with OpenAI and R2 faked.
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import worker from "../src/worker.ts"

const SECRET = "s3cret-s3cret-s3cret"
const ORIGIN = "https://mcp.example.workers.dev"
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")

class FakeR2 {
  map = new Map()
  async put(key, bytes, opts) { this.map.set(key, { bytes: new Uint8Array(bytes), httpMetadata: opts?.httpMetadata, customMetadata: opts?.customMetadata }) }
  async get(key) {
    const o = this.map.get(key)
    if (!o) return null
    return { body: o.bytes, httpMetadata: o.httpMetadata, arrayBuffer: async () => o.bytes.buffer.slice(o.bytes.byteOffset, o.bytes.byteOffset + o.bytes.byteLength) }
  }
}

let env, calls, replies
beforeEach(() => {
  env = { OPENAI_API_KEY: "sk-test", MCP_SECRET: SECRET, IMAGES: new FakeR2() }
  calls = []
  replies = []
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init })
    const next = replies.shift()
    if (!next) throw new Error(`unexpected fetch ${url}`)
    return typeof next === "function" ? next(url, init) : new Response(JSON.stringify(next.body), { status: next.status ?? 200, headers: { "content-type": "application/json" } })
  }
})

const rpc = (body, { path = `/s/${SECRET}/mcp`, headers = {} } = {}) =>
  worker.fetch(new Request(ORIGIN + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), env)
const call = async (name, args) => (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()).result

test("auth: secret path, bearer, wrong secret, unconfigured", async () => {
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 200)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/mcp", headers: { authorization: `Bearer ${SECRET}` } })).status, 200)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/mcp" })).status, 401)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/s/wrong-wrong-wrong-wrong/mcp" })).status, 404)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { "sec-fetch-site": "cross-site" } })).status, 403)
  delete env.MCP_SECRET
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 503)
})

test("initialize, notifications and tools/list", async () => {
  const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })).json()
  assert.equal(init.result.protocolVersion, "2025-06-18")
  assert.match(init.result.instructions, /upload/)
  assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202)
  const list = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()
  assert.deepEqual(list.result.tools.map((t) => t.name), ["generate_image", "edit_image", "ask_chatgpt", "get_response", "list_models"])
})

test("generate_image: calls OpenAI, stores, returns link + inline image", async () => {
  replies.push({ body: { data: [{ b64_json: PNG.toString("base64") }], output_format: "png", size: "1024x1024", usage: { total_tokens: 42 } } })
  const r = await call("generate_image", { prompt: "a red ring", format: "png", quality: "low" })
  assert.equal(r.isError, undefined)
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(calls[0].url, "https://api.openai.com/v1/images/generations")
  assert.equal(new Headers(calls[0].init.headers).get("authorization"), "Bearer sk-test")
  assert.deepEqual(sent, { model: "gpt-image-2", prompt: "a red ring", n: 1, quality: "low", output_format: "png" })
  assert.equal(r.content[1].type, "image")
  assert.equal(r.content[1].mimeType, "image/png")
  const link = /image 1: (\S+)/.exec(r.content[0].text)[1]
  assert.ok(link.startsWith(`${ORIGIN}/i/`))
  const served = await worker.fetch(new Request(link), env)
  assert.equal(served.status, 200)
  assert.equal(served.headers.get("content-type"), "image/png")
  assert.deepEqual(Buffer.from(await served.arrayBuffer()), PNG)
})

test("generate_image: bad params and OpenAI errors come back as tool errors", async () => {
  let r = await call("generate_image", { prompt: "x", background: "transparent", format: "jpeg" })
  assert.equal(r.isError, true)
  replies.push({ status: 400, body: { error: { message: "Your request was rejected by the safety system." } } })
  r = await call("generate_image", { prompt: "x" })
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /HTTP 400: Your request was rejected/)
})

test("upload then edit_image reads our own link from R2 (no self-fetch)", async () => {
  const up = await worker.fetch(new Request(`${ORIGIN}/s/${SECRET}/upload`, { method: "PUT", headers: { "content-type": "image/png" }, body: PNG }), env)
  assert.equal(up.status, 200)
  const { url } = await up.json()
  replies.push({ body: { data: [{ b64_json: PNG.toString("base64") }], output_format: "webp" } })
  const r = await call("edit_image", { prompt: "make it gold", images: [url], input_fidelity: "high" })
  assert.equal(r.isError, undefined, r.content[0].text)
  assert.equal(calls.length, 1)  // only OpenAI: the input came from the bucket
  assert.equal(calls[0].url, "https://api.openai.com/v1/images/edits")
  const form = calls[0].init.body
  assert.equal(form.get("prompt"), "make it gold")
  assert.equal(form.get("input_fidelity"), "high")
  assert.equal(form.getAll("image[]").length, 1)
  assert.equal(r.content[1].mimeType, "image/webp")
})

test("upload rejects non-images and needs auth", async () => {
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/s/${SECRET}/upload`, { method: "PUT", headers: { "content-type": "text/plain" }, body: "hi" }), env)).status, 415)
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/upload`, { method: "PUT", headers: { "content-type": "image/png" }, body: PNG }), env)).status, 401)
})

test("ask_chatgpt: conversation, tools, citations, generated images", async () => {
  replies.push({ body: {
    id: "resp_1", model: "gpt-5", status: "completed", usage: { total_tokens: 10 },
    output: [
      { type: "web_search_call", action: { query: "ring trends" } },
      { type: "image_generation_call", result: PNG.toString("base64"), output_format: "png" },
      { type: "message", content: [{ type: "output_text", text: "Here you go.", annotations: [{ type: "url_citation", url: "https://a.example", title: "A" }] }] },
    ],
  } })
  const r = await call("ask_chatgpt", { prompt: "design a ring", previous_response_id: "resp_0", tools: ["web_search", "image_generation", "code_interpreter"], reasoning_effort: "low" })
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(sent.previous_response_id, "resp_0")
  assert.deepEqual(sent.tools, [{ type: "web_search" }, { type: "image_generation" }, { type: "code_interpreter", container: { type: "auto" } }])
  assert.deepEqual(sent.reasoning, { effort: "low" })
  const t = r.content[0].text
  assert.match(t, /response_id: resp_1/)
  assert.match(t, /searched: ring trends/)
  assert.match(t, /Here you go\./)
  assert.match(t, /- A: https:\/\/a\.example/)
  assert.match(t, /generated image: https:\/\/mcp\.example\.workers\.dev\/i\//)
  assert.equal(r.content[1].type, "image")
})

test("background + get_response + cancel", async () => {
  replies.push({ body: { id: "resp_bg", model: "o3-deep-research", status: "queued", output: [] } })
  let r = await call("ask_chatgpt", { prompt: "research", model: "o3-deep-research", background: true })
  const sent = JSON.parse(calls[0].init.body)
  assert.equal(sent.background, true)
  assert.deepEqual(sent.tools, [{ type: "web_search" }])
  assert.match(r.content[0].text, /still running/)
  replies.push({ body: { id: "resp_bg", model: "o3-deep-research", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "done", annotations: [] }] }] } })
  r = await call("get_response", { response_id: "resp_bg" })
  assert.equal(calls[1].url, "https://api.openai.com/v1/responses/resp_bg")
  assert.match(r.content[0].text, /done/)
  replies.push({ body: { id: "resp_bg", status: "cancelled", output: [] } })
  await call("get_response", { response_id: "resp_bg", cancel: true })
  assert.equal(calls[2].url, "https://api.openai.com/v1/responses/resp_bg/cancel")
  assert.equal((await call("get_response", { response_id: "../x" })).isError, true)
})

test("list_models filters", async () => {
  replies.push({ body: { data: [{ id: "gpt-5" }, { id: "gpt-image-2" }, { id: "o3" }] } })
  const r = await call("list_models", { filter: "image" })
  assert.equal(r.content[0].text, "gpt-image-2")
})

test("no R2 bucket: images inline only, no crash", async () => {
  delete env.IMAGES
  replies.push({ body: { data: [{ b64_json: PNG.toString("base64") }] } })
  const r = await call("generate_image", { prompt: "x" })
  assert.match(r.content[0].text, /no link/)
  assert.equal(r.content[1].type, "image")
})

test("public image route rejects odd keys", async () => {
  assert.notEqual((await worker.fetch(new Request(`${ORIGIN}/i/../secret`), env)).status, 200)
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/i/%2e%2e%2fx.png`), env)).status, 404)
  assert.equal((await worker.fetch(new Request(`${ORIGIN}/i/AAAAAAAAAAAAAAAAAAAAAA.png`), env)).status, 404)
})
