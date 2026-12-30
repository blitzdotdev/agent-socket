// 96-app-messages — an app that shows the session's messages to a person (register {messages: true}; SDK onMessage, say):
//   - what an agent /says reaches the app, in order, with its name; what the person says reaches every agent, by /read and
//     riding on the replies to their calls (person_says; other agents' as agents_say), again for a minute on a shared link;
//   - only on JSON objects without a sealed secret; the app's reply is otherwise as it was;
//   - a question (options, wait) → 202, and only the app's answer completes it; at most 5 at once; bad options → 400;
//   - while the app is away messages and questions are kept, and reach it after it resumes; none is given twice;
//   - what everyone, the app included, has read is deleted;
//   - such an app can't have its own /say or /read; an app without messages: true gets no frames and can't say.

import { connect } from "@agent-socket/sdk"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, debugState, killWs, needsDebug, openRawWs, until } from "../lib/relay.mjs"

const KEEP = Number(process.env.MESSAGE_READ_KEEP_MS)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function app(tools = []) {
  const got = []
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# app messages", baseUrl: RELAY_HTTP, tools,
    onDisconnect: ({ reconnect }) => { if (app.held) app.resume = reconnect; else setTimeout(reconnect, 100) },
    onMessage: (m) => { got.push(m) },
  })
  return { session, got, link: async () => agent((await session.mintAgentToken({ label: "a" })).url.replace(/\/agents\.md$/, "")) }
}
function agent(base) {
  const req = async (path, init) => { const r = await fetch(base + path, init); const text = await r.text(); let json; try { json = JSON.parse(text) } catch {} return { status: r.status, headers: r.headers, text, json } }
  return {
    base,
    get: (path) => req(path),
    say: (body, by) => req("/say", typeof body === "string" ? { method: "POST", body, headers: { "content-type": "text/plain", ...(by ? { "x-by": by } : {}) } } : { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
    call: (path) => req(path, { method: "POST", body: "{}" }),
  }
}

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("96-app-messages")
  await Promise.all([talking(a), questions(a), refused(a), order(a)])
  await away(a)
}

async function talking(a) {
  const { session, got, link } = await app([
    { path: "/info", description: "an object", handler: () => ({ title: "Page" }) },
    { path: "/list", description: "an array", handler: () => [1, 2] },
    { path: "/secret", description: "a sealed one", handler: () => ({ sealed: "abc" }) },
    { path: "/fail", description: "an error", handler: () => ({ status: 404, body: { error: { code: "nope" } } }) },
    { path: "/slow", description: "7 s", handler: async () => { await sleep(7000); return { slow: true } } },
  ])
  a.equal(session.messages, true, "the relay says that it has messages")
  const [A, B] = [await link(), await link()]
  const tj = (await A.get("/tools.json")).json.tools
  a.ok(tj.slice(-2).map((t) => t.path).join() === "/say,/read" && tj.at(-2).input_schema.properties.options, "tools.json: the relay's /say (with options) and /read, after the app's tools")

  await A.say("one", "Claude"); await B.say("two", "Codex")
  await until(() => got.length === 2, "the app hearing both")
  a.equal(got.map((m) => `${m.n} ${m.by}: ${m.text}`), ["1 Claude: one", "2 Codex: two"], "what agents say reaches the app, in order, with their names")

  const slow = A.call("/slow")
  await sleep(200)
  const r1 = await A.call("/info")
  a.equal(r1.json, { title: "Page", agents_say: [{ by: "Codex", text: "two", at: got[1].at }] }, "what another agent said rides on the reply to a call, not one's own")
  await session.say("from the person")
  const wait = await B.get("/read?after=2&wait=true")
  a.ok(wait.json.messages[0].text === "from the person" && wait.json.messages[0].from === "person" && wait.json.messages[0].by === null, "what the person says is read as theirs", wait.json)
  const r2 = await A.call("/info")
  a.ok(r2.json.person_says?.[0].text === "from the person" && r2.json.title === "Page" && r2.headers.get("x-as-unread") === null, "…and rides on the reply as person_says", r2.json)
  a.ok((await A.call("/info")).json.person_says?.length === 1, "…again on the next one: agents may share a link")
  a.equal((await A.call("/list")).text, "[1,2]", "not on an array")
  a.equal((await A.call("/secret")).text, '{"sealed":"abc"}', "…nor on a sealed secret")
  a.ok((await A.call("/fail")).status === 404 && (await A.call("/fail")).json.person_says, "on an error reply too, with its status")
  a.ok(!(await A.get("/tools.json")).json.person_says, "not on the relay's own answers")
  await session.say("from the app", { from: "app", by: "My app" })
  a.ok((await B.call("/info")).json.agents_say?.some((m) => m.by === "My app" && m.text === "from the app"), "the app itself can say something")
  const late = await slow
  a.equal(late.status, 202, "a slow call becomes a task")
  await session.say("while it ran")
  await until(async () => (await A.get(`/_as_tasks/${late.json.taskId}`)).status === 200, "the task finishing")
  const done = await A.get(`/_as_tasks/${late.json.taskId}`)
  a.ok(done.json.slow === true && done.json.person_says?.some((m) => m.text === "while it ran"), "…and what was said meanwhile rides on its result", done.json)

  await A.get("/read"); await B.get("/read")
  await sleep(KEEP + 500)
  a.equal((await A.get("/read")).json.messages, [], "everyone, the app included, has read them: deleted")
  session.close()
}

async function questions(a) {
  const { session, got, link } = await app()
  const [A, B] = [await link(), await link()]
  const q = await A.say({ text: "Book it?", options: ["Yes", " No "], by: "Claude" })
  a.ok(q.status === 202 && q.json.taskId && q.headers.get("x-as-task") === q.json.taskId, "a question → 202 with a task", q.json)
  await until(() => got.length === 1, "the app hearing it")
  a.equal(got[0].ask, { id: q.json.taskId, options: ["Yes", "No"] }, "the app gets the question and its options")
  await B.say("Yes", "Codex")
  a.equal((await A.get(`/_as_tasks/${q.json.taskId}`)).status, 202, "another agent's Yes doesn't answer it")
  a.ok((await B.get("/read")).json.messages[0].text === "Book it?", "…the others see that it was asked")
  session.completeTask(got[0].ask.id, { body: { answer: "No" } })
  await until(async () => (await A.get(`/_as_tasks/${q.json.taskId}`)).status === 200, "the answer")
  a.equal((await A.get(`/_as_tasks/${q.json.taskId}`)).json.answer, "No", "the person's answer is the call's result")
  a.equal((await A.say({ text: "Which day?", wait: true })).status, 202, "wait: true asks for a typed answer")
  for (let i = 0; i < 4; i++) await A.say({ text: `q${i}`, wait: true })
  const sixth = await A.say({ text: "one more", wait: true })
  a.ok(sixth.status === 429 && sixth.json.error.code === "too_many_questions", "a sixth open question → 429", sixth.json)
  for (const options of [["one"], ["a", "a"], ["a", ""], "yes", ["a", "x".repeat(61)]]) a.equal((await A.say({ text: "?", options })).status, 400, `options ${JSON.stringify(options).slice(0, 20)} → 400`)
  session.close()
}

async function away(a) {
  const { session, got, link } = await app()
  const A = await link()
  await A.say("before")
  await until(() => got.length === 1, "the first message")
  await sleep(200)
  app.held = true
  await killWs(session.sessionId, { holdMs: 60_000 })
  a.equal((await A.say("while away")).status, 200, "/say while the app is away")
  const q = await A.say({ text: "Still there?", options: ["Yes", "No"] })
  a.ok(q.status === 202 && q.json.app === "offline", "a question while it is away: a task, that says the app is offline", q.json)
  await until(() => app.resume, "the app noticing")
  app.held = false
  app.resume()
  await until(() => got.length === 3, "the app hearing the rest after its resume")
  a.equal(got.map((m) => m.text), ["before", "while away", "Still there?"], "what came meanwhile, in order, nothing twice")
  a.equal((await A.get(`/_as_tasks/${q.json.taskId}`)).status, 202, "the resume didn't end the question")
  session.completeTask(q.json.taskId, { body: { answer: "Yes" } })
  await until(async () => (await A.get(`/_as_tasks/${q.json.taskId}`)).json.answer === "Yes", "its answer")
  await sleep(200)
  a.ok((await debugState(session.sessionId)).messages.every((m) => m.unread === 0), "the relay knows the app has them all")
  session.close()
}

// An agent writes after the app resumed and before it asks for what came meanwhile: nothing overtakes the backlog.
async function order(a) {
  const reg = { appId: "as_app_anon", agentsMd: "", messages: true, tools: [] }
  let c = openRawWs()
  await c.waitOpen()
  c.send({ type: "register", ...reg })
  const { sessionId, resumeSecret } = await c.waitFor((m) => m.type === "register_reply" && m.ok)
  c.send({ type: "mint_agent_token", id: "m", label: "a" })
  const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
  const A = agent(`${RELAY_HTTP}/v1/t/${token}`)
  await killWs(sessionId, { holdMs: 60_000 })
  await A.say("one, while away")
  c = openRawWs({ resumeSession: sessionId })
  await c.waitOpen()
  const heard = []
  c.ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (m.type === "message") heard.push(m.text) })
  c.send({ type: "resume", sessionId, secret: resumeSecret, ...reg })
  await c.waitFor((m) => m.type === "register_reply" && m.ok)
  await A.say("two, before the app is ready")
  await sleep(300)
  a.equal(heard, [], "nothing is sent before the app asks for it")
  c.send({ type: "messages_read", n: 0, send: true })
  await until(() => heard.length === 2, "the backlog")
  await A.say("three")
  await until(() => heard.length === 3, "a live message")
  a.equal(heard, ["one, while away", "two, before the app is ready", "three"], "then all of it, in order, and live ones after it")
  c.close()
}

async function refused(a) {
  const c = openRawWs()
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "", messages: true, tools: [{ path: "/say", description: "own" }] })
  const r = await c.waitFor((m) => m.type === "register_reply")
  a.ok(!r.ok && r.error.code === "reserved_path", "messages: true with a /say of its own → reserved_path", r)
  const d = openRawWs()
  await d.waitOpen()
  d.send({ type: "register", appId: "as_app_anon", agentsMd: "", tools: [] })
  const reg = await d.waitFor((m) => m.type === "register_reply")
  d.send({ type: "say", id: "s1", text: "x", from: "person" })
  const no = await d.waitFor((m) => m.type === "say_reply")
  a.ok(!("messages" in reg) && !no.ok && no.error.code === "protocol_error", "without messages: true an app can't say", no)
  d.close()
}
