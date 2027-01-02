// 96-app-messages — an app that shows the session's messages to a person (register {messages: true}; SDK onMessage, say):
//   - what an agent /says reaches the app, in order, with its name; what the person says reaches every agent, by /read and
//     riding on the replies to their calls (person_says; other agents' as agents_say), again for a minute on a shared link,
//     also after a reset; the app's own bytes stay; long ones one at a time; over MCP too;
//   - only on JSON objects without a sealed secret; the app's reply is otherwise as it was;
//   - a question (options, wait) → 202, and only the app's answer completes it; at most 5 at once; bad options → 400;
//   - a restarted app: questions it lost end, those it names or hasn't heard go on; messages wait for connect();
//   - while the app is away messages and questions are kept, and reach it after it resumes; none is given twice;
//   - what everyone, the app included, has read is deleted;
//   - two agents on one link hear each other once both gave their names;
//   - the app hears when an agent has read its message, and a tool can pass on what its agent says;
//   - such an app can't have its own /say or /read; an app without messages: true gets no frames and can't say.

import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { connect } from "@agent-socket/sdk"
import { Assert } from "../lib/assert.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { RELAY_HTTP, debugState, evict, killWs, needsDebug, openRawWs, until } from "../lib/relay.mjs"

const KEEP = Number(process.env.MESSAGE_READ_KEEP_MS)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function app(tools = []) {
  const got = [], heard = []
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# app messages", baseUrl: RELAY_HTTP, tools,
    onDisconnect: ({ reconnect }) => { if (app.held) app.resume = reconnect; else setTimeout(reconnect, 100) },
    onMessage: (m) => { got.push(m) },
    onHeard: (n) => { heard.push(n) },
  })
  return { session, got, heard, link: async () => agent((await session.mintAgentToken({ label: "a" })).url.replace(/\/agents\.md$/, "")) }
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
  await Promise.all([talking(a), questions(a), refused(a), order(a), riding(a), heardAndPassedOn(a), oneLinkForTwo(a), restarted(a), olderStore(a)])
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
  a.ok(tj.slice(-3).map((t) => t.path).join() === "/say,/read,/_as_files" && tj.at(-3).input_schema.properties.options, "tools.json: the relay's /say (with options), /read and files, after the app's tools")

  await A.say("one", "Claude"); await B.say("two", "Codex")
  await until(() => got.length === 2, "the app hearing both")
  a.equal(got.map((m) => `${m.n} ${m.by}: ${m.text}`), ["1 Claude: one", "2 Codex: two"], "what agents say reaches the app, in order, with their names")

  const slow = A.call("/slow")
  await sleep(200)
  const r1 = await A.call("/info")
  a.equal(r1.json, { title: "Page", agents_say: [{ n: 2, by: "Codex", text: "two", at: got[1].at }] }, "what another agent said rides on the reply to a call, not one's own, with its number")
  await session.say("from the person")
  const wait = await B.get("/read?after=2&wait=true")
  a.ok(wait.json.messages[0].text === "from the person" && wait.json.messages[0].from === "person" && wait.json.messages[0].by === null, "what the person says is read as theirs", wait.json)
  const r2 = await A.call("/info")
  a.ok(r2.json.person_says?.[0].text === "from the person" && r2.json.person_says[0].n === wait.json.messages[0].n && r2.json.title === "Page" && r2.headers.get("x-as-unread") === null, "…and rides on the reply as person_says, with its number", r2.json)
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
  // The answer as a reply: the app says it with the question's number, and every agent sees what it answers.
  const said = await session.say("No", { reply_to: got[0].n })
  const reply = (await B.get("/read")).json.messages.find((m) => m.n === said.n)
  a.ok(reply?.reply_to === got[0].n && reply.from === "person", "the person's answer, said with reply_to, is read as a reply to the question", reply)
  await B.say({ text: "Noted", reply_to: said.n })
  await until(() => got.some((m) => m.text === "Noted"), "the app hearing an agent's reply")
  a.equal(got.find((m) => m.text === "Noted").reply_to, said.n, "an agent replies to a message, and the app gets reply_to")
  for (const bad of [0, -1, 1.5, "2"]) a.equal((await A.say({ text: "?", reply_to: bad })).status, 400, `reply_to ${JSON.stringify(bad)} → 400`)
  a.equal((await A.say({ text: "Which day?", wait: true })).status, 202, "wait: true asks for a typed answer")
  for (let i = 0; i < 4; i++) await A.say({ text: `q${i}`, wait: true })
  const sixth = await A.say({ text: "one more", wait: true })
  a.ok(sixth.status === 429 && sixth.json.error.code === "too_many_questions", "a sixth open question → 429", sixth.json)
  for (const options of [["one"], ["a", "a"], ["a", ""], "yes", ["a", "x".repeat(61)]]) a.equal((await A.say({ text: "?", options })).status, 400, `options ${JSON.stringify(options).slice(0, 20)} → 400`)
  session.close()
}

async function away(a) {
  const { session, got, heard, link } = await app()
  const A = await link()
  await A.say("before")
  const { n: saidBefore } = await session.say("said before")
  await until(() => got.length === 1, "the first message")
  await sleep(200)
  app.held = true
  await killWs(session.sessionId, { holdMs: 60_000 })
  a.equal((await A.say("while away")).status, 200, "/say while the app is away")
  a.equal((await A.get("/read")).json.messages.some((m) => m.text === "said before"), true, "an agent reads what the person said before")
  const q = await A.say({ text: "Still there?", options: ["Yes", "No"] })
  a.ok(q.status === 202 && q.json.app === "offline", "a question while it is away: a task, that says the app is offline", q.json)
  await until(() => app.resume, "the app noticing")
  app.held = false
  app.resume()
  await until(() => got.length === 3, "the app hearing the rest after its resume")
  a.equal(got.map((m) => m.text), ["before", "while away", "Still there?"], "what came meanwhile, in order, nothing twice")
  await until(() => heard.at(-1) === saidBefore, "the app learning that its message was read while it was away")
  a.equal((await A.get(`/_as_tasks/${q.json.taskId}`)).status, 202, "the resume didn't end the question")
  session.completeTask(q.json.taskId, { body: { answer: "Yes" } })
  await until(async () => (await A.get(`/_as_tasks/${q.json.taskId}`)).json.answer === "Yes", "its answer")
  await sleep(200)
  a.ok((await debugState(session.sessionId)).messages.every((m) => m.unread === 0), "the relay knows the app has them all")
  session.close()
}

// What rides on replies, and how.
async function riding(a) {
  const { session, link } = await app([
    { path: "/exact", description: "JSON text of its own", handler: () => ({ status: 200, body: '{"id":12345678901234567890, "v":1.0}', headers: { "content-type": "application/json" } }) },
    { path: "/empty", description: "{}", handler: () => ({}) },
    { path: "/native", description: "MCP's shape", handler: () => ({ content: [{ type: "text", text: "native" }] }) },
  ])
  const A = await link()
  a.ok((await A.get("/agents.md")).text.includes("`person_says` is the person"), "agents.md says who is who")
  const big = "x".repeat(17_000)
  await session.say(big)
  await session.say("STOP!")
  const r1 = (await A.call("/empty")).json
  a.ok(r1.person_says.length === 1 && r1.person_says[0].text === big && r1.unread_messages === 1, "a long message rides alone, and the reply says that one more waits", { n: r1.person_says?.length, left: r1.unread_messages })
  a.ok((await A.call("/empty")).json.person_says.some((m) => m.text === "STOP!"), "…which rides on the next one")
  const exact = (await A.call("/exact")).text
  a.ok(exact.startsWith('{"id":12345678901234567890, "v":1.0,"person_says":[') && JSON.parse(exact).person_says.length, "the app's own text is untouched, numbers included", { exact: exact.slice(0, 120) })
  await evict(session.sessionId)
  await until(async () => (await A.call("/empty")).status === 200, "the app back after a reset")
  a.ok((await A.call("/empty")).json.person_says?.some((m) => m.text === "STOP!"), "it rides again also after the object was reset (it hibernates between calls)")
  await session.say("not for a refusal")
  const refusal = await fetch(`${A.base}/empty`, { method: "POST", body: "{}", headers: { "sec-fetch-site": "cross-site" } })
  const nothing = await A.call("/nosuch")
  a.ok(refusal.status === 403 && !(await refusal.text()).includes("person_says") && nothing.status === 404 && !nothing.json.person_says, "not on the relay's own refusals")
  const both = await Promise.all([A.call("/empty"), A.call("/empty")])
  a.ok(both.every((r) => r.json.person_says?.some((m) => m.text === "not for a refusal")), "…so the next replies have it, two at once too")
  await session.say("over MCP")
  const rpc = await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call", arguments: { link: `${A.base}/agents.md`, path: "/native" } } }) })
  const content = (await rpc.json()).result.content.map((c) => c.text)
  a.ok(content[0].endsWith("native") && content.some((t) => t.includes('"person_says"') && t.includes("over MCP")), "over MCP it comes too when the app answers in MCP's own shape", { content: content.map((t) => t.slice(0, 80)) })
  const L = await link()
  await session.say(big)
  await L.call("/empty")
  a.ok((await L.call("/empty")).json.person_says?.[0].text === big, "a long one rides again too")
  session.close()
}

// Messages stored by a relay from before there were rides (that table is taken away between two boots).
async function olderStore(a) {
  const state = mkdtempSync(join(tmpdir(), "as-harness-state-"))
  const vars = { DEBUG: "1", SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "0", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0" }
  let relay = await bootRelay({ vars, state })
  try {
    const made = await (await fetch(`${relay.url}/v1/link`, { method: "POST" })).json()
    const at = (link) => agent(new URL(link).pathname.replace(/\/agents\.md$/, "").replace(/^/, relay.url))
    await at(made.link).say("from before")
    await relay.stop()
    const { DatabaseSync } = await import("node:sqlite")
    let dropped = 0
    for (const f of readdirSync(state, { recursive: true }).filter((f) => f.endsWith(".sqlite"))) {
      const db = new DatabaseSync(join(state, f))
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'rides'").get()) { db.exec("DROP TABLE rides"); dropped++ }
      db.close()
    }
    relay = await bootRelay({ vars, state })
    const read = await at(made.invite).get("/read")
    const say = await at(made.invite).say("and after")
    a.ok(dropped === 1 && read.json?.messages?.[0].text === "from before" && say.status === 200, "messages an older relay stored are read, and the session goes on", { dropped, read: read.status, say: say.status })
  } finally {
    await relay.stop()
    rmSync(state, { recursive: true, force: true })
  }
}

// An app that starts anew with its saved session.
async function restarted(a) {
  const raw = async (resume, extra = {}) => {
    const c = openRawWs(resume ? { resumeSession: resume.sessionId } : {})
    await c.waitOpen()
    c.send({ type: resume ? "resume" : "register", appId: "as_app_anon", agentsMd: "", tools: [], messages: true, ...(resume ? { sessionId: resume.sessionId, secret: resume.resumeSecret } : {}), ...extra })
    return { c, reg: await c.waitFor((m) => m.type === "register_reply") }
  }
  const { c, reg } = await raw(null)
  c.send({ type: "mint_agent_token", id: "m", label: "a" })
  const A = agent(`${RELAY_HTTP}/v1/t/${(await c.waitFor((m) => m.type === "mint_agent_token_reply")).token}`)
  c.send({ type: "messages_read", n: 0, send: true })
  const ask = async (text) => (await A.say({ text, wait: true })).json.taskId
  const taken = await ask("taken"), kept = await ask("kept")
  await until(async () => (await debugState(reg.sessionId)).messages.length === 2, "both questions")
  c.send({ type: "messages_read", n: 2 })
  await until(async () => (await debugState(reg.sessionId)).messages.every((m) => m.unread === 0), "the app confirming them")
  await killWs(reg.sessionId, { holdMs: 60_000 })
  const waiting = await ask("asked while away")
  const again = await raw(reg, { tasks: [kept] })
  const status = async (id) => (await A.get(`/_as_tasks/${id}`)).status
  a.equal([await status(taken), await status(kept), await status(waiting)], [410, 202, 202], "a restart: a question the app no longer has ends (410), one it names and one it hasn't heard yet go on")
  again.c.ws.terminate()
  await sleep(200)

  // The SDK: the handler answers with the session connect() returns.
  const session = await connect({
    appId: "as_app_anon", agentsMd: "", baseUrl: RELAY_HTTP, tools: [], resume: { sessionId: reg.sessionId, secret: reg.resumeSecret, tasks: [kept] },
    onMessage: (m) => { if (m.ask) session.completeTask(m.ask.id, { body: { answer: `re: ${m.text}` } }) },
  })
  await until(async () => await status(waiting) === 200, "the answer of an onMessage that uses the session")
  a.equal((await A.get(`/_as_tasks/${waiting}`)).json.answer, "re: asked while away", "messages come only once connect() has returned")
  await killWs(reg.sessionId, { end: false, holdMs: 60_000 })
  session.close()
  await sleep(300)

  const x = await raw(null)
  x.c.send({ type: "mint_agent_token", id: "m", label: "a" })
  const X = agent(`${RELAY_HTTP}/v1/t/${(await x.c.waitFor((m) => m.type === "mint_agent_token_reply")).token}`)
  const q = (await X.say({ text: "?", wait: true })).json.taskId
  await killWs(x.reg.sessionId, { holdMs: 60_000 })
  const plain = await raw(x.reg, { messages: false })
  a.equal((await X.get(`/_as_tasks/${q}`)).status, 410, "an app that comes back without messages ends the open questions")
  plain.c.close()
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

async function heardAndPassedOn(a) {
  let late
  const { session, got, heard, link } = await app([
    { path: "/info", description: "an object", handler: () => ({ ok: true }) },
    { path: "/notify", description: "passes on what its agent says", handler: async (ctx) => { late = ctx; return { said: (await ctx.say(JSON.parse(ctx.body).text, { by: JSON.parse(ctx.body).by })).n } } },
    { path: "/slow", description: "says something after the relay made it a task", handler: async (ctx) => { await sleep(500); return { said: (await ctx.say("slowly", { by: "Claude" })).n } } },
  ])
  const [A, B] = [await link(), await link()]
  const n1 = (await session.say("first")).n, n2 = (await session.say("second")).n
  a.ok(n1 === 1 && n2 === 2, "say resolves with the message's number", { n1, n2 })
  await sleep(200)
  a.equal(heard, [], "nobody has read it yet")
  await A.call("/info")
  await until(() => heard.length === 1, "what rode on a reply was heard")
  await A.call("/info")
  await B.get("/read")
  await until(() => heard.length === 2, "the other agent's reading")
  a.equal(heard, [2, 2], "the app hears up to where each agent has read, riding or by /read")
  await (await link()).get("/read")
  await until(() => heard.length === 3, "a link made later reads them too")

  const notify = (l, body) => fetch(`${l.base}/notify`, { method: "POST", body: JSON.stringify(body) }).then((r) => r.json())
  const r = await notify(A, { text: "All done", by: "Claude" })
  a.ok(r.said === 3 && !r.agents_say, "a tool passes on what its agent says, and it doesn't come back to that agent", r)
  const read = (await B.get("/read?after=2")).json.messages
  a.equal(read.map((m) => [m.from, m.by, m.text, m.mine]), [["agent", "Claude", "All done", undefined]], "…the others get it as that agent's")
  a.equal((await A.get("/read?after=2")).json.messages[0].mine, true, "…and it is the agent's own")
  const twice = [(await session.say("add one", { once: "x1" })).n, (await session.say("add one", { once: "x1" })).n]
  a.ok(twice[0] === twice[1] && (await B.get("/read?after=3")).json.messages.length === 1, "said again with the same id: said once, with the same number", twice)
  await until(() => heard.at(-1) === twice[0], "B read it")
  await A.say("named", "Claude")
  await notify(A, { text: "no name given" })
  a.equal((await B.get("/read?after=5")).json.messages[0].by, "Claude", "without a name, the one its agent gave last")
  a.equal(got.map((m) => m.text), ["named"], "the app isn't sent what it passed on")
  const slow = await fetch(`${A.base}/slow`, { method: "POST", body: "{}", headers: { prefer: "respond-async" } })
  const { taskId } = await slow.json()
  await until(async () => (await A.get(`/_as_tasks/${taskId}`)).status === 200, "the slow call")
  a.ok(slow.status === 202 && (await A.get(`/_as_tasks/${taskId}`)).json.said === 7, "also from a call that is a task by now")
  a.equal(await late.say("too late").then(() => "taken", (e) => e.code), "protocol_error", "not once the call is answered")
  await sleep(200)
  await notify(A, { text: "I have this link too", by: "Codex" })
  a.equal((await A.call("/info")).json.agents_say?.map((m) => m.by), ["Codex"], "a second name given that way shows that two agents have the link")
  a.equal([...new Set(heard)], [n2, twice[0]], "the app doesn't hear about messages that aren't its own")
  session.close()
}

// A person pastes the same link into two agents.
async function oneLinkForTwo(a) {
  const { session, link } = await app([{ path: "/info", description: "an object", handler: () => ({ ok: true }) }])
  const L = await link(), other = await link()
  await L.say("I'll take the header", "Claude")
  a.ok((await L.get("/read")).json.messages[0].mine === true && !(await L.call("/info")).json.agents_say, "one name on a link: its messages are its own")
  const waiting = L.get("/read?after=1&wait=true")
  await sleep(300)
  await L.say("Then I'll take the footer", "Codex")
  const got = (await waiting).json.messages
  a.equal(got.map((m) => [m.by, m.text, m.mine, m.your_link]), [["Codex", "Then I'll take the footer", undefined, true]], "a second name on it: the first agent's wait ends with what the second said")
  await L.say("Good", "Claude")
  a.equal((await L.call("/info")).json.agents_say?.map((m) => [m.by, m.your_link]), [["Claude", true]], "…and what is said on the link comes with its replies")
  a.equal((await other.get("/read")).json.messages.map((m) => m.text), ["I'll take the header", "Then I'll take the footer", "Good"], "an agent on its own link has them all, once")
  session.close()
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
  d.send({ type: "mint_agent_token", id: "m", label: "a" })
  const { token } = await d.waitFor((m) => m.type === "mint_agent_token_reply")
  a.equal((await fetch(`${RELAY_HTTP}/v1/t/${token}`)).status, 404, "a link without its /agents.md → 404, as before")
  a.ok(!("messages" in reg) && !no.ok && no.error.code === "protocol_error", "without messages: true an app can't say", no)
  d.close()
}
