// 84-task-lost — a task that can't finish ends clearly:
//   - while the app is away (held for a resume), a poll of a running task
//     still answers 202, with {app: "offline", offline_for_s, message} and
//     x-as-app: offline; /mcp's task_result says so in its text, and tasks/get
//     in its status, then (past 30 s offline) as the MCP task's result;
//   - a relay-made task still waiting on its call ends at the drop with
//     410 task_lost (that call's reply was meant for the socket that went);
//   - a resume with `tasks` ends the session's other app-made tasks at once
//     with 410 task_lost; the ones it names (and a relay-made task the app
//     took over with its own 202, by that id) stay pending and complete;
//   - a resume without `tasks` (older apps) ends nothing;
//   - the SDK's own resume names its running tasks (they complete after it),
//     and a restarted app that resumes without a task ends it.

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
  await until(() => hung.length === 2, "the app getting both /hang calls")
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
  const dropped = await poll(token, relayMade)
  a.ok(dropped.status === 410 && dropped.json?.error?.code === "task_lost" && dropped.state === "done", "a relay-made task waiting on its call ends at the drop: 410 task_lost", dropped)
  const via = await poll(token, takenOver)
  a.ok(via.status === 202 && via.app === "offline", "a relay-made task the app took over with its own 202 waits like the app's own", via)
  const trOff = (await mcp("tools/call", { name: "task_result", arguments: { link: token, task_id: "lost-1" } })).result
  a.ok(/app is offline/.test(trOff?.content?.[0]?.text ?? "") && /Tell the user/.test(trOff.content[0].text), "/mcp task_result says the app is offline, as text", { trOff })
  const tgOff = (await mcp("tasks/get", { taskId: mcpTask?.taskId })).result
  a.ok(tgOff?.status === "working" && /offline/.test(tgOff?.statusMessage ?? ""), "/mcp tasks/get: still working, its status says the app is offline", { tgOff })

  return { c, sessionId, resumeSecret, token, serve, call, mcpTask, takenOver }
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
  a.ok(tgLong?.status === "completed" && /app is offline/.test(tgText) && /task_result with task_id "mcp-1"/.test(tgText), "/mcp tasks/get past 30 s offline: completed, with the offline news and the task id to poll", { tgLong })

  const c2 = openRawWs({ resumeSession: s.sessionId })
  await c2.waitOpen()
  c2.send({ type: "resume", sessionId: s.sessionId, secret: s.resumeSecret, appId: "as_app_anon", agentsMd: "# task lost", tools: [{ path: "/later", description: "/later" }], tasks: ["keep-1", "via-1"] })
  a.ok((await c2.waitFor((m) => m.type === "register_reply")).ok, "resume with tasks: [keep-1, via-1]")
  s.serve(c2)
  for (const id of ["lost-1", "mcp-1"]) {
    const p = await poll(s.token, id)
    a.ok(p.status === 410 && p.json?.error?.code === "task_lost" && /restarted/.test(p.json?.error?.message ?? "") && p.state === "done", `a task the resume didn't name (${id}) → 410 task_lost at once`, p)
  }
  const tgLost = (await mcp("tasks/get", { taskId: s.mcpTask?.taskId })).result
  a.ok(tgLost?.status === "completed" && tgLost.result?.isError && /task_lost/.test(tgLost.result.content?.[0]?.text ?? ""), "…and /mcp tasks/get gives that error", { tgLost })
  const kept = await poll(s.token, "keep-1")
  a.ok(kept.status === 202 && kept.app === null, "a named task stays pending (and the app is back)", kept)
  c2.send({ type: "task_complete", taskId: "keep-1", status: 200, body: { kept: true } })
  c2.send({ type: "task_complete", taskId: "via-1", status: 200, body: { via: true } })
  await new Promise((r) => setTimeout(r, 300))
  a.equal((await poll(s.token, "keep-1")).json, { kept: true }, "…and completes")
  a.equal((await poll(s.token, s.takenOver)).json, { via: true }, "the taken-over task, named by the app's id, completes")

  // An app that doesn't send `tasks` ends nothing.
  a.equal((await s.call("/later", { id: "old-1" })).status, 202, "another app task starts")
  await killWs(s.sessionId, { holdMs: HOLD_MS })
  await c2.closed
  const c3 = openRawWs({ resumeSession: s.sessionId })
  await c3.waitOpen()
  c3.send({ type: "resume", sessionId: s.sessionId, secret: s.resumeSecret, appId: "as_app_anon", agentsMd: "# task lost", tools: [] })
  a.ok((await c3.waitFor((m) => m.type === "register_reply")).ok, "resume without tasks")
  a.equal((await poll(s.token, "old-1")).status, 202, "…ends nothing: the task is still pending")
  c3.send({ type: "task_complete", taskId: "old-1", status: 200, body: { old: true } })
  await new Promise((r) => setTimeout(r, 200))
  a.equal((await poll(s.token, "old-1")).json, { old: true }, "…and completes")
  c3.ws.close(1000, "done")
  await c3.closed

  // ── SDK ─────────────────────────────────────────────────────────────
  let n = 0
  let reconnecting = true
  const sdkOpts = {
    appId: "as_app_anon",
    agentsMd: "# sdk task lost",
    tools: [{ path: "/slow", description: "202, completed later", handler: async () => ({ status: 202, taskId: `sdk-${++n}` }) }],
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
  await killWs(app.sessionId, { holdMs: HOLD_MS })
  await until(() => reconnected.length === 1, "the SDK resuming")
  a.ok(reconnected[0].resumed, "the SDK resumed the same session")
  const still = await poll(token, running)
  a.ok(still.status === 202 && still.app === null, "a task the SDK still has stays pending through its resume", still)
  a.equal((await poll(token, done)).json, { early: true }, "a task it completed before keeps its result")
  app.completeTask(running, { body: { late: true } })
  await new Promise((r) => setTimeout(r, 200))
  a.equal((await poll(token, running)).json, { late: true }, "…and completes after the resume")

  // The app restarts (the page reloads) and resumes without the task.
  const orphan = await start()
  const saved = { sessionId: app.sessionId, secret: app.resumeSecret }
  reconnecting = false
  await killWs(app.sessionId, { holdMs: HOLD_MS })
  await until(() => !app.connected, "the first instance losing its socket")
  const away = await poll(token, orphan)
  a.ok(away.status === 202 && away.app === "offline", "while the restarted app is away: 202 with app: offline", away)
  const restarted = await connect({ ...sdkOpts, resume: saved, autoReconnect: false })
  a.equal(restarted.sessionId, saved.sessionId, "the restarted app resumed the session")
  const lost = await poll(token, orphan)
  a.ok(lost.status === 410 && lost.json?.error?.code === "task_lost", "its old instance's task → 410 task_lost at the resume", lost)
  restarted.close()
  app.close()
}
