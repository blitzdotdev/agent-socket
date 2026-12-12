// 28-slow-call — a call the app hasn't answered after 5 s becomes a task the
// relay makes: 202 {taskId, completed: false} with x-as-task. Other calls
// keep working meanwhile. The app's reply, whenever it comes, is the task's
// result; a late 202 of the app's own (the shell's and Blender's 25 s hold)
// hands the task over to its task_complete.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, httpGet, httpPost } from "../lib/relay.mjs"

const ASYNC_AFTER_MS = 5000

export default async function () {
  const a = new Assert("28-slow-call")
  const c = openRawWs()
  await c.waitOpen()
  c.send({
    type: "register",
    appId: "as_app_anon",
    agentsMd: "slow call test",
    tools: [
      { method: "POST", path: "/stall", description: "answers when the test says so" },
      { method: "POST", path: "/echo", description: "echoes" },
    ],
  })
  await c.waitFor((m) => m.type === "register_reply" && m.ok)
  c.send({ type: "mint_agent_token", id: "m1", label: "test" })
  const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply" && m.id === "m1")
  c.ws.on("message", (d) => {
    const m = JSON.parse(d.toString())
    if (m.type === "tool_call" && m.path === "/echo") c.send({ type: "tool_reply", id: m.id, status: 200, body: { ok: true } })
  })

  // The relay answers for the app after 5 s.
  const startedAt = Date.now()
  const r = await fetch(`${process.env.RELAY_URL}/v1/t/${token}/stall`, { method: "POST", body: "{}" })
  const elapsed = Date.now() - startedAt
  const body = await r.json()
  a.equal(r.status, 202, "a stalled call → 202")
  a.ok(elapsed >= ASYNC_AFTER_MS * 0.9 && elapsed < ASYNC_AFTER_MS * 2, `…after about 5 s (elapsed ${elapsed} ms)`, { elapsed })
  a.ok(typeof body.taskId === "string" && body.completed === false && r.headers.get("x-as-task") === body.taskId, "…with the relay's task id in the body and x-as-task", { body, header: r.headers.get("x-as-task") })
  a.equal(r.headers.get("preference-applied"), null, "…and no Preference-Applied (nothing was asked)")
  const call = await c.waitFor((m) => m.type === "tool_call" && m.path === "/stall")

  const pending = await httpGet(`/v1/t/${token}/_as_tasks/${body.taskId}`)
  a.ok(pending.status === 202 && JSON.parse(pending.body).completed === false && pending.headers.get("x-as-task-state") === "pending", "poll while the app works → 202 pending", { pending: pending.body })
  a.equal((await httpPost(`/v1/t/${token}/echo`, {})).status, 200, "other calls work meanwhile")

  // The late reply is the task's result.
  c.send({ type: "tool_reply", id: call.id, status: 201, body: { late: "but kept" } })
  await new Promise((res) => setTimeout(res, 200))
  const done = await httpGet(`/v1/t/${token}/_as_tasks/${body.taskId}`)
  a.ok(done.status === 201 && JSON.parse(done.body).late === "but kept" && done.headers.get("x-as-task-state") === "done", "the app's late reply is the task's result, status and body", { status: done.status, body: done.body })
  a.equal((await httpGet(`/v1/t/${token}/_as_tasks/${body.taskId}`)).status, 201, "a repeated poll gets it again")

  // A late 202 of the app's own: its task_complete finishes the relay's task.
  const r2 = await httpPost(`/v1/t/${token}/stall`, {})
  a.equal(r2.status, 202, "a second stalled call → 202")
  const call2 = await c.waitFor((m) => m.type === "tool_call" && m.path === "/stall" && m.id !== call.id)
  c.send({ type: "tool_reply", id: call2.id, status: 202, taskId: "app-own-1" })
  await new Promise((res) => setTimeout(res, 200))
  a.equal((await httpGet(`/v1/t/${token}/_as_tasks/${r2.json.taskId}`)).status, 202, "the app's own late 202 → still pending")
  c.send({ type: "task_complete", taskId: "app-own-1", status: 200, body: { via: "the app's task" } })
  await new Promise((res) => setTimeout(res, 200))
  const done2 = await httpGet(`/v1/t/${token}/_as_tasks/${r2.json.taskId}`)
  a.ok(done2.status === 200 && JSON.parse(done2.body).via === "the app's task", "…and its task_complete is the relay task's result", { status: done2.status, body: done2.body })

  c.close()
}
