// Runs the app in Node (type stripping) with auth.openai.com, the Codex
// backend and R2 faked. The account is the real AccountCore over memory.
import { test, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { makeApp } from "../src/app.ts"
import { AccountCore, CLIENT_ID } from "../src/account.ts"

const SECRET = "s3cret-s3cret-s3cret"
const ORIGIN = "https://codex.example.workers.dev"
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")
const GIF = Buffer.from("474946383961010001000000", "hex")

const b64url = (o) => Buffer.from(JSON.stringify(o)).toString("base64url")
const jwt = (claims) => `${b64url({ alg: "none" })}.${b64url(claims)}.sig`
const idToken = jwt({ email: "me@example.com", "https://api.openai.com/auth": { chatgpt_account_id: "acct_1", chatgpt_plan_type: "pro" } })
const access = (n, expSec = Math.floor(Date.now() / 1000) + 3600) => jwt({ exp: expSec, n })

class MemKV {
  map = new Map(); alarm = null
  async get(k) { return structuredClone(this.map.get(k)) }
  async put(k, v) { this.map.set(k, structuredClone(v)) }
  async delete(k) { return this.map.delete(k) }
  async setAlarm(t) { this.alarm = t }
}
class FakeR2 {
  map = new Map()
  async put(key, bytes, opts) { this.map.set(key, { bytes: new Uint8Array(bytes), httpMetadata: opts?.httpMetadata }) }
  async get(key) {
    const o = this.map.get(key)
    return o ? { body: o.bytes, httpMetadata: o.httpMetadata, arrayBuffer: async () => o.bytes.slice().buffer } : null
  }
}

let env, kv, account, app, calls, routes
const jsonRes = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } })
const sseRes = (events, headers = {}) => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream", ...headers } })

beforeEach(() => {
  kv = new MemKV()
  account = new AccountCore(kv)
  Object.assign(account, { importAuth: account.importAuth.bind(account) })
  env = { MCP_SECRET: SECRET, IMAGES: new FakeR2() }
  app = makeApp(() => account)
  calls = []
  routes = {}
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    const key = `${init.method ?? "GET"} ${u.split("?")[0]}`
    calls.push({ key, url: u, init, headers: new Headers(init.headers) })
    const h = routes[key]
    if (!h) throw new Error(`unexpected fetch ${key}`)
    return typeof h === "function" ? h(u, init) : h
  }
})

const signIn = () => kv.put("tokens", { access_token: access(1), refresh_token: "rt1", id_token: idToken, account_id: "acct_1", expires_at: Date.now() + 3600_000, last_refresh: "x" })
const rpc = (body, { path = `/s/${SECRET}/mcp`, headers = {} } = {}) =>
  app.fetch(new Request(ORIGIN + path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }), env)
const call = async (name, args) => (await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()).result

test("auth on every route but /i/ and /", async () => {
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" })).status, 200)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/mcp", headers: { authorization: `Bearer ${SECRET}` } })).status, 200)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/mcp" })).status, 401)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { path: "/s/nope-nope-nope-nope/mcp" })).status, 404)
  assert.equal((await rpc({ jsonrpc: "2.0", id: 1, method: "ping" }, { headers: { "sec-fetch-site": "same-origin" } })).status, 403)
  const page = await app.fetch(new Request(`${ORIGIN}/s/${SECRET}/login`), env)
  assert.equal(page.status, 200)
  assert.match(await page.text(), /Sign in to ChatGPT/)
  assert.equal((await app.fetch(new Request(`${ORIGIN}/s/${SECRET}/login/status`, { headers: { "sec-fetch-site": "same-origin" } }), env)).status, 200)
  assert.equal((await app.fetch(new Request(`${ORIGIN}/s/${SECRET}/login/start`, { method: "POST", headers: { "sec-fetch-site": "cross-site" } }), env)).status, 403)
})

test("device login: code, pending polls, exchange, tokens saved", async () => {
  routes["POST https://auth.openai.com/api/accounts/deviceauth/usercode"] = jsonRes({ device_auth_id: "dev_1", user_code: "ABCD-1234", interval: "5" })
  let r = await call("codex_login", { action: "start" })
  assert.match(r.content[0].text, /https:\/\/auth\.openai\.com\/codex\/device/)
  assert.match(r.content[0].text, /ABCD-1234/)
  assert.deepEqual(JSON.parse(calls[0].init.body), { client_id: CLIENT_ID })
  assert.ok(kv.alarm > Date.now())

  routes["POST https://auth.openai.com/api/accounts/deviceauth/token"] = new Response("", { status: 403 })
  assert.equal(await account.pollLogin(), false)

  routes["POST https://auth.openai.com/api/accounts/deviceauth/token"] = jsonRes({ authorization_code: "code_1", code_challenge: "ch", code_verifier: "ver_1" })
  routes["POST https://auth.openai.com/oauth/token"] = jsonRes({ access_token: access(1), refresh_token: "rt1", id_token: idToken })
  assert.equal(await account.pollLogin(), true)
  const ex = calls.at(-1)
  const form = new URLSearchParams(ex.init.body.toString())
  assert.equal(form.get("grant_type"), "authorization_code")
  assert.equal(form.get("code"), "code_1")
  assert.equal(form.get("code_verifier"), "ver_1")
  assert.equal(form.get("redirect_uri"), "https://auth.openai.com/deviceauth/callback")
  assert.equal(form.get("client_id"), CLIENT_ID)

  r = await call("codex_login", { action: "status" })
  assert.equal(r.content[0].text, "Signed in as me@example.com (pro plan).")
  assert.equal((await kv.get("tokens")).account_id, "acct_1")
})

test("tools say how to sign in when not signed in", async () => {
  const r = await call("generate_image", { prompt: "x" })
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /codex_login/)
})

test("refresh: early, shared by concurrent calls, rotated token saved", async () => {
  await kv.put("tokens", { access_token: access(1), refresh_token: "rt1", id_token: idToken, account_id: "acct_1", expires_at: Date.now() + 10_000, last_refresh: "x" })
  let refreshes = 0
  routes["POST https://auth.openai.com/oauth/token"] = async () => { refreshes++; await new Promise((r) => setTimeout(r, 20)); return jsonRes({ access_token: access(2), refresh_token: "rt2", id_token: idToken }) }
  const [a, b] = await Promise.all([account.token(), account.token()])
  assert.equal(refreshes, 1)
  assert.equal(a.access_token, b.access_token)
  const t = await kv.get("tokens")
  assert.equal(t.refresh_token, "rt2")
  assert.deepEqual(JSON.parse(calls[0].init.body), { client_id: CLIENT_ID, grant_type: "refresh_token", refresh_token: "rt1" })
})

test("refresh_token_reused: tokens dropped, clear message", async () => {
  await kv.put("tokens", { access_token: access(1), refresh_token: "rt1", id_token: idToken, expires_at: 0, last_refresh: "x" })
  routes["POST https://auth.openai.com/oauth/token"] = jsonRes({ error: { code: "refresh_token_reused" } }, 401)
  await assert.rejects(account.token(), /sign-in expired or was used elsewhere/)
  assert.equal(await kv.get("tokens"), undefined)
})

test("generate_image: Codex images endpoint, headers, gif options, stored + inline", async () => {
  await signIn()
  routes["POST https://chatgpt.com/backend-api/codex/images/generations"] = jsonRes({ created: 1, data: [{ b64_json: GIF.toString("base64") }], size: "1024x1024" }, 200, { "x-codex-primary-used-percent": "12.4", "x-codex-primary-window-minutes": "300" })
  const r = await call("generate_image", { prompt: "spinning ring", quality: "low", gif: { frame_count: 8 } })
  assert.equal(r.isError, undefined, r.content[0].text)
  const c = calls[0]
  assert.equal(c.headers.get("authorization"), `Bearer ${(await kv.get("tokens")).access_token}`)
  assert.equal(c.headers.get("chatgpt-account-id"), "acct_1")
  assert.deepEqual(JSON.parse(c.init.body), { prompt: "spinning ring", model: "gpt-image-2", quality: "low", size: "auto", output_format: "gif", frame_count: 8 })
  assert.equal(r.content[1].mimeType, "image/gif")
  assert.match(r.content[0].text, /5h window 12% used/)
  const link = /image 1: (\S+)/.exec(r.content[0].text)[1]
  const served = await app.fetch(new Request(link), env)
  assert.equal(served.headers.get("content-type"), "image/gif")
})

test("401 from backend: refresh once and retry", async () => {
  await signIn()
  let n = 0
  routes["POST https://chatgpt.com/backend-api/codex/images/generations"] = () => (++n === 1 ? new Response("expired", { status: 401 }) : jsonRes({ data: [{ b64_json: PNG.toString("base64") }] }))
  routes["POST https://auth.openai.com/oauth/token"] = jsonRes({ access_token: access(9), refresh_token: "rt9", id_token: idToken })
  const r = await call("generate_image", { prompt: "x" })
  assert.equal(r.isError, undefined, r.content[0].text)
  assert.equal(n, 2)
  assert.equal((await kv.get("tokens")).refresh_token, "rt9")
})

test("429 explains the plan limit", async () => {
  await signIn()
  routes["POST https://chatgpt.com/backend-api/codex/images/generations"] = jsonRes({ error: { message: "usage limit reached" } }, 429)
  const r = await call("generate_image", { prompt: "x" })
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /plan's Codex limit.*usage limit reached/)
})

test("upload then edit_image sends data URLs to /images/edits", async () => {
  await signIn()
  const up = await app.fetch(new Request(`${ORIGIN}/s/${SECRET}/upload`, { method: "PUT", headers: { "content-type": "image/png" }, body: PNG }), env)
  const { url } = await up.json()
  routes["POST https://chatgpt.com/backend-api/codex/images/edits"] = jsonRes({ data: [{ b64_json: PNG.toString("base64") }] })
  const r = await call("edit_image", { prompt: "make it gold", images: [url], background: "transparent" })
  assert.equal(r.isError, undefined, r.content[0].text)
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.images.length, 1)
  assert.equal(body.images[0].image_url, `data:image/png;base64,${PNG.toString("base64")}`)
  assert.equal(body.background, "transparent")
  assert.equal((await call("edit_image", { prompt: "x", images: [url, url, url, url, url, url] })).isError, true)
})

test("ask: streams, default model from /models, conversation continues", async () => {
  await signIn()
  routes["GET https://chatgpt.com/backend-api/codex/models"] = jsonRes({ models: [
    { slug: "hidden", visibility: "hide", priority: 0 },
    { slug: "gpt-6.2-sol", display_name: "GPT-6.2", visibility: "list", supported_in_api: true, priority: 1 },
    { slug: "gpt-6.1-sol", visibility: "list", supported_in_api: true, priority: 2 },
  ] })
  routes["POST https://chatgpt.com/backend-api/codex/responses"] = () => sseRes([
    { type: "response.created", response: { id: "r1" } },
    { type: "response.output_text.delta", delta: "Hel" },
    { type: "response.output_text.delta", delta: "lo" },
    { type: "response.output_item.done", item: { type: "web_search_call", action: { query: "rings" } } },
    { type: "response.output_item.done", item: { type: "message", content: [{ type: "output_text", text: "Hello", annotations: [{ type: "url_citation", url: "https://a.example", title: "A" }] }] } },
    { type: "response.completed", response: { id: "r1", model: "gpt-6.2-sol", status: "completed" } },
  ])
  let r = await call("ask", { prompt: "hi", instructions: "Be brief.", web_search: true, reasoning_effort: "low" })
  assert.equal(r.isError, undefined, r.content[0].text)
  let t = r.content[0].text
  const conv = /conversation_id: (c_\S+)/.exec(t)[1]
  assert.match(t, /model: gpt-6\.2-sol/)
  assert.match(t, /searched: rings/)
  assert.match(t, /\n\nHello\n/)
  assert.match(t, /- A: https:\/\/a\.example/)
  let body = JSON.parse(calls.at(-1).init.body)
  assert.equal(body.model, "gpt-6.2-sol")
  assert.equal(body.stream, true)
  assert.equal(body.store, false)
  assert.equal(body.instructions, "Be brief.")
  assert.deepEqual(body.tools, [{ type: "web_search" }])
  assert.deepEqual(body.reasoning, { effort: "low" })

  r = await call("ask", { prompt: "again", conversation_id: conv, model: "gpt-6.1-sol" })
  body = JSON.parse(calls.at(-1).init.body)
  assert.equal(body.instructions, "Be brief.")  // kept from the first message
  assert.deepEqual(body.input.slice(0, 2), [{ role: "user", content: "hi" }, { role: "assistant", content: "Hello" }])
  assert.equal(body.input[2].content[0].text, "again")
  assert.equal(body.model, "gpt-6.1-sol")

  assert.equal((await call("ask", { prompt: "x", conversation_id: "c_doesnotexist1" })).isError, true)
})

test("ask: response.failed becomes a tool error", async () => {
  await signIn()
  routes["POST https://chatgpt.com/backend-api/codex/responses"] = () => sseRes([{ type: "response.failed", response: { error: { message: "model not allowed" } } }])
  const r = await call("ask", { prompt: "x", model: "m" })
  assert.equal(r.isError, true)
  assert.match(r.content[0].text, /model not allowed/)
})

test("import a Codex auth.json", async () => {
  const res = await app.fetch(new Request(`${ORIGIN}/s/${SECRET}/auth`, { method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ auth_mode: "chatgpt", tokens: { access_token: access(5), refresh_token: "rt5", id_token: idToken, account_id: "acct_1" } }) }), env)
  const s = await res.json()
  assert.equal(s.logged_in, true)
  assert.equal(s.plan, "pro")
  assert.equal((await app.fetch(new Request(`${ORIGIN}/s/${SECRET}/auth`, { method: "PUT", body: "{}" }), env)).status, 400)
})
