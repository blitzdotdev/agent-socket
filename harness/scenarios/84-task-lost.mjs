// 84-task-lost — a task that can't finish ends clearly:
//   - while the app is away (held for a resume), a poll of a running task
//     still answers 202, with {app: "offline", offline_for_s, message} and
//     x-as-app: offline; /mcp's task_result says so in its text, and tasks/get
//     in its status, then (past 30 s offline) as the MCP task's result;
//   - a relay-made task still waiting on its call keeps waiting through the
//     drop (offline); the resume's `calls` decide: a named call's late reply
//     completes it, the others end with 410 task_lost;
//   - a resume with `tasks` ends the session's other app-made tasks at once
//     with 410 task_lost; the ones it names (and a relay-made task the app
//     took over with its own 202, by that id) stay pending and complete;
//   - a resume without `tasks` (older apps) ends none of the app's tasks, and
//     without `calls` it ends every relay-made task waiting on a call;
//   - the SDK's own resume names its running tasks (they complete after it)
//     and a call still running across the drop (its reply completes the task);
//     a restarted app's first resume without resume.tasks ends nothing, and
//     one with resume.tasks: [] ends its old instance's task.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, httpGet, killWs, needsDebug, until, sdkHeartbeat } from "../lib/relay.mjs"
import { connect } from "@agent-socket/sdk"

const RELAY = process.env.RELAY_URL
const HOLD_MS = 120_000

const poll = async (token, id) => {
  const r = await httpGet(`/v1/t/${token}/_as_tasks/${id}`)
  let json = null
  try { json = JSON.parse(r.body) } catch {}
  return { status: r.status, json, app: r.headers.get("x-as-app"), state: r.headers.get("x-as-task-state") }
}
const mcp = async (method, params) => (await fetch(`${RELAY}/mcp`, {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
})).json()
const taskMeta = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }

async function rawApp(a) {
  const c = openRawWs()
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "# task lost", tools: ["/later", "/hang"].map((path) => ({ path, description: path })) })
  const { sessionId, resumeSecret } = await c.waitFor((m) => m.type === "register_reply" && m.ok)
  c.send({ type: "mint_agent_token", id: "m1", label: "lost" })
  const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
  const hung = []
  // /later: the app's own task, named by the body; /hang: never answered (the test does).
  const serve = (ws) => ws.ws.on("message", (d) => {
    const m = JSON.parse(d.toString())
    if (m.type !== "tool_call") return
    if (m.path === "/later") ws.send({ type: "tool_reply", id: m.id, status: 202, taskId: JSON.parse(m.body).id })
    if (m.path === "/hang") hung.push(m)
  })
  serve(c)
  const call = (path, body = {}, prefer) => fetch(`${RELAY}/v1/t/${token}${path}`, { method: "POST", body: JSON.stringify(body), headers: prefer ? { prefer } : {} })

  for (const id of ["keep-1", "lost-1"]) a.equal((await call("/later", { id })).status, 202, `the app's task ${id} starts`)
  const mcpTask = (await mcp("tools/call", { name: "call", arguments: { link: token, path: "/later", body: { id: "mcp-1" } }, _meta: taskMeta })).result
  a.ok(mcpTask?.resultType === "task", "/mcp call → an MCP task for the app's task mcp-1", { mcpTask })
  const relayMade = (await (await call("/hang", {}, "respond-async")).json()).taskId
  const takenOver = (await (await call("/hang", {}, "respond-async")).json()).taskId
  const relayKept = (await (await call("/hang", {}, "respond-async")).json()).taskId
  await until(() => hung.length === 3, "the app getting the /hang calls")
  // The second: the app answers with its own 202 after the relay made the task (the shell's 25 s hold).
  c.send({ type: "tool_reply", id: hung[1].id, status: 202, taskId: "via-1" })
  await new Promise((r) => setTimeout(r, 200))
  const live = await poll(token, "keep-1")
  a.ok(live.status === 202 && live.app === null && live.json?.app === undefined, "while the app is connected, a poll says nothing about it", live)

  await killWs(sessionId, { holdMs: HOLD_MS })
  await c.closed
  const off = await poll(token, "lost-1")
  a.ok(off.status === 202 && off.state === "pending" && off.app === "offline" && off.json?.app === "offline" && typeof off.json?.offline_for_s === "number" && /offline/.test(off.json?.message ?? ""),
    "app away: a poll answers 202 with app: offline, offline_for_s, a message and x-as-app: offline", off)
  for (const id of [relayMade, relayKept]) {
    const p = await poll(token, id)
    a.ok(p.status === 202 && p.app === "offline", "a relay-made task waiting on its call keeps waiting through the drop (offline)", p)
  }
  const via = await poll(token, takenOver)
  a.ok(via.status === 202 && via.app === "offline", "a relay-made task the app took over with its own 202 waits like the app's own", via)
  const trOff = (await mcp("tools/call", { name: "task_result", arguments: { link: token, task_id: "lost-1" } })).result
  a.ok(/app is offline/.test(trOff?.content?.[0]?.text ?? "") && /Tell the user/.test(trOff.content[0].text), "/mcp task_result says the app is offline, as text", { trOff })
  const tgOff = (await mcp("tasks/get", { taskId: mcpTask?.taskId })).result
  a.ok(tgOff?.status === "working" && /offline/.test(tgOff?.statusMessage ?? ""), "/mcp tasks/get: still working, its status says the app is offline", { tgOff })

  return { c, sessionId, resumeSecret, token, serve, call, mcpTask, takenOver, relayMade, relayKept, hung }
}

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("84-task-lost")

  // ── Raw protocol ────────────────────────────────────────────────────
  const s = await rawApp(a)
  // An MCP client polls a working task without showing the agent anything:
  // past 30 s offline, tasks/get hands it the news as the task's result.
  await new Promise((r) => setTimeout(r, 31_000))
  const tgLong = (await mcp("tasks/get", { taskId: s.mcpTask?.taskId })).result
  const tgText = tgLong?.result?.content?.[0]?.text ?? ""
  a.ok(tgLong?.status === "completed" && /app is offline/.test(tgText) && /task_result with the same link and task_id "mcp-1"/.test(tgText), "/mcp tasks/get past 30 s offline: completed, with the offline news and the task id to poll", { tgLong })

  const c2 = openRawWs({ resumeSession: s.sessionId })
  await c2.waitOpen()
  c2.send({ type: "resume", sessionId: s.sessionId, secret: s.resumeSecret, appId: "as_app_anon", agentsMd: "# task lost", tools: [{ path: "/later", description: "/later" }, { path: "/hang", description: "/hang" }], tasks: ["keep-1", "via-1"], calls: [s.hung[2].id] })
  a.ok((await c2.waitFor((m) => m.type === "register_reply")).ok, "resume with tasks: [keep-1, via-1] and calls: [the third /hang]")
  s.serve(c2)
  for (const id of ["lost-1", "mcp-1"]) {
    const p = await poll(s.token, id)
    a.ok(p.status === 410 && p.json?.error?.code === "task_lost" && /restarted/.test(p.json?.error?.message ?? "") && p.state === "done", `a task the resume didn't name (${id}) → 410 task_lost at once`, p)
  }
  const callGone = await poll(s.token, s.relayMade)
  a.ok(callGone.status === 410 && callGone.json?.error?.code === "task_lost" && /came back without it/.test(callGone.json?.error?.message ?? ""), "a relay-made task whose call the resume didn't name → 410 task_lost", callGone)
  a.equal((await poll(s.token, s.relayKept)).status, 202, "one whose call it named keeps waiting")
  c2.send({ type: "tool_reply", id: s.hung[2].id, status: 200, body: { late: true } })
  await new Promise((r) => setTimeout(r, 200))
  a.equal((await poll(s.token, s.relayKept)).json, { late: true }, "…and the late reply, on the new socket, completes it")
  const tgLost = (await mcp("tasks/get", { taskId: s.mcpTask?.taskId })).result
  a.ok(tgLost?.status === "completed" && tgLost.result?.isError && /task_lost/.test(tgLost.result.content?.[0]?.text ?? ""), "…and /mcp tasks/get gives that error", { tgLost })
  const kept = await poll(s.token, "keep-1")
  a.ok(kept.status === 202 && kept.app === null, "a named task stays pending (and the app is back)", kept)
  c2.send({ type: "task_complete", taskId: "keep-1", status: 200, body: { kept: true } })
  c2.send({ type: "task_complete", taskId: "via-1", status: 200, body: { via: true } })
  await new Promise((r) => setTimeout(r, 300))
  a.equal((await poll(s.token, "keep-1")).json, { kept: true }, "…and completes")
  a.equal((await poll(s.token, s.takenOver)).json, { via: true }, "the taken-over task, named by the app's id, completes")

  // An app that sends neither `tasks` nor `calls` ends none of its own tasks; its calls are gone.
  a.equal((await s.call("/later", { id: "old-1" })).status, 202, "another app task starts")
  const oldCall = (await (await s.call("/hang", {}, "respond-async")).json()).taskId
  await until(() => s.hung.length === 4, "the app getting the last /hang call")
  await killWs(s.sessionId, { holdMs: HOLD_MS })
  await c2.closed
  const c3 = openRawWs({ resumeSession: s.sessionId })
  await c3.waitOpen()
  c3.send({ type: "resume", sessionId: s.sessionId, secret: s.resumeSecret, appId: "as_app_anon", agentsMd: "# task lost", tools: [] })
  a.ok((await c3.waitFor((m) => m.type === "register_reply")).ok, "resume without tasks")
  a.equal((await poll(s.token, "old-1")).status, 202, "…ends none of the app's tasks: still pending")
  a.equal((await poll(s.token, oldCall)).status, 410, "…and ends the relay-made task waiting on a call (no `calls`)")
  c3.send({ type: "task_complete", taskId: "old-1", status: 200, body: { old: true } })
  await new Promise((r) => setTimeout(r, 200))
  a.equal((await poll(s.token, "old-1")).json, { old: true }, "…and completes")
  c3.ws.close(1000, "done")
  await c3.closed

  // ── SDK ─────────────────────────────────────────────────────────────
  let n = 0
  let release = null
  let reconnecting = true
  const sdkOpts = {
    appId: "as_app_anon",
    agentsMd: "# sdk task lost",
    tools: [
      { path: "/slow", description: "202, completed later", handler: async () => ({ status: 202, taskId: `sdk-${++n}` }) },
      { path: "/wait", description: "answers when the test says", handler: () => new Promise((r) => { release = r }) },
    ],
    baseUrl: RELAY,
    ...sdkHeartbeat(),
  }
  const reconnected = []
  const app = await connect({
    ...sdkOpts,
    // The test decides when the app comes back (or, for the restart, that this one doesn't).
    onDisconnect: ({ reconnect }) => { if (reconnecting) setTimeout(reconnect, 50) },
    onReconnect: (i) => reconnected.push(i),
  })
  const { token } = await app.mintAgentToken({ label: "sdk" })
  const start = async () => (await (await fetch(`${RELAY}/v1/t/${token}/slow`, { method: "POST", body: "{}" })).json()).taskId
  const running = await start()
  const done = await start()
  app.completeTask(done, { body: { early: true } })
  await until(() => app.sentResults.size === 0, "the relay confirming the early result")
  // A call still running across the drop: a relay-made task.
  const waiting = (await (await fetch(`${RELAY}/v1/t/${token}/wait`, { method: "POST", body: "{}", headers: { prefer: "respond-async" } })).json()).taskId
  await until(() => release, "the handler running")
  await killWs(app.sessionId, { holdMs: HOLD_MS })
  await until(() => reconnected.length === 1, "the SDK resuming")
  a.ok(reconnected[0].resumed, "the SDK resumed the same session")
  const still = await poll(token, running)
  a.ok(still.status === 202 && still.app === null, "a task the SDK still has stays pending through its resume", still)
  a.equal((await poll(token, done)).json, { early: true }, "a task it completed before keeps its result")
  app.completeTask(running, { body: { late: true } })
  await new Promise((r) => setTimeout(r, 200))
  a.equal((await poll(token, running)).json, { late: true }, "…and completes after the resume")
  a.equal((await poll(token, waiting)).status, 202, "a call still running across the drop: its task keeps waiting")
  release({ ran: "across the drop" })
  await new Promise((r) => setTimeout(r, 200))
  a.equal((await poll(token, waiting)).json, { ran: "across the drop" }, "…and its reply after the resume completes it")

  // The app restarts (the page reloads) and resumes without the task.
  const orphan = await start()
  const saved = { sessionId: app.sessionId, secret: app.resumeSecret }
  reconnecting = false
  await killWs(app.sessionId, { holdMs: HOLD_MS })
  await until(() => !app.connected, "the first instance losing its socket")
  const away = await poll(token, orphan)
  a.ok(away.status === 202 && away.app === "offline", "while the restarted app is away: 202 with app: offline", away)
  const unsure = await connect({ ...sdkOpts, resume: saved, autoReconnect: false })
  a.equal(unsure.sessionId, saved.sessionId, "the restarted app resumed the session")
  a.equal((await poll(token, orphan)).status, 202, "without resume.tasks its old instance's task is left alone")
  await killWs(saved.sessionId, { holdMs: HOLD_MS })
  await until(() => !unsure.connected, "that instance going away too")
  const restarted = await connect({ ...sdkOpts, resume: { ...saved, tasks: [] }, autoReconnect: false })
  const lost = await poll(token, orphan)
  a.ok(lost.status === 410 && lost.json?.error?.code === "task_lost", "with resume.tasks: [] it ends: 410 task_lost at the resume", lost)
  restarted.close()
  unsure.close()
  app.close()
}
