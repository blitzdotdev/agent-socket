// 67-big-replies — results over the relay's limits don't cost the link.
// SDK app: a reply over 4 MiB becomes 413 result_too_large for that call and
// the connection stays up; an async result over 64 KiB becomes the task's
// 413 result instead of leaving the agent polling forever. Raw app (no SDK
// guard): an oversized frame resets its socket, the call in flight gets
// 502 reply_too_large, and the session is held, so the same link works after
// the app resumes. Before, the relay ended the session (a new link needed)
// and dropped oversized task results.

import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, openRawWs, httpPost } from "../lib/relay.mjs"
import { connect } from "@agent-socket/sdk"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export default async function () {
  const a = new Assert("67-big-replies")
  let pending = null
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# big", baseUrl: RELAY_HTTP, autoReconnect: false,
    tools: [
      { path: "/huge", description: "a 5 MiB reply", handler: () => ({ data_url: "data:image/png;base64," + "A".repeat(5 * 1024 * 1024) }) },
      { path: "/ok", description: "a 3 MiB reply", handler: () => ({ data_url: "data:image/jpeg;base64," + "A".repeat(3 * 1024 * 1024) }) },
      { path: "/later", description: "async", handler: () => { pending = "t-" + Math.random().toString(36).slice(2, 10); return { status: 202, taskId: pending } } },
      { path: "/ping", description: "small", handler: () => ({ pong: true }) },
      { path: "/throws", description: "throws with a 5 MiB message", handler: () => { throw new Error("x".repeat(5 * 1024 * 1024)) } },
    ],
  })
  try {
    const { url } = await session.mintAgentToken({ label: "big" })
    const base = url.replace(/\/agents\.md$/, "")
    const huge = await fetch(`${base}/huge`, { method: "POST", body: "{}" })
    const hugeBody = await huge.json()
    a.ok(huge.status === 413 && hugeBody.error?.code === "result_too_large" && /at most 4\.0 MiB/.test(hugeBody.error.message), "SDK: a 5 MiB reply → 413 result_too_large", { status: huge.status, body: hugeBody })
    a.equal((await fetch(`${base}/ping`, { method: "POST", body: "{}" })).status, 200, "SDK: the connection stays up after it")
    a.equal((await fetch(`${base}/ok`, { method: "POST", body: "{}" })).status, 200, "SDK: a 3 MiB reply still goes through")
    const thrown = await fetch(`${base}/throws`, { method: "POST", body: "{}" })
    const thrownBody = await thrown.json()
    a.ok(thrown.status === 413 && thrownBody.error?.code === "result_too_large", "SDK: a handler that throws a 5 MiB message → 413, not a frame over the cap", { status: thrown.status, code: thrownBody.error?.code })
    a.equal((await fetch(`${base}/ping`, { method: "POST", body: "{}" })).status, 200, "SDK: the connection stays up after the throw")

    const r202 = await fetch(`${base}/later`, { method: "POST", body: "{}" })
    a.equal(r202.status, 202, "async call → 202")
    session.completeTask(pending, { body: { blob: "x".repeat(100 * 1024) } })
    await sleep(300)
    const task = await fetch(`${base}/_as_tasks/${pending}`)
    const taskBody = await task.json()
    a.ok(task.status === 413 && taskBody.error?.code === "result_too_large", "SDK: a 100 KiB async result → the task answers 413 result_too_large", { status: task.status, body: taskBody })
  } finally {
    await session.close()
  }

  // Raw app: no SDK guard, an oversized frame reaches the relay.
  const c1 = openRawWs()
  await c1.waitOpen()
  c1.send({ type: "register", appId: "as_app_anon", agentsMd: "# raw", tools: [{ path: "/big", description: "big" }] })
  const reg = await c1.waitFor((m) => m.type === "register_reply")
  c1.send({ type: "mint_agent_token", id: "m1", label: "raw" })
  const { token } = await c1.waitFor((m) => m.type === "mint_agent_token_reply" && m.id === "m1")
  c1.ws.on("message", (d) => {
    const m = JSON.parse(d.toString())
    if (m.type === "tool_call") c1.ws.send(JSON.stringify({ type: "tool_reply", id: m.id, status: 200, body: { pad: "x".repeat(5 * 1024 * 1024) } }))
  })
  const bigCall = await httpPost(`/v1/t/${token}/big`, {})
  const closed = await c1.closed
  a.ok(bigCall.status === 502 && bigCall.json?.error?.code === "reply_too_large", "raw: the call in flight → 502 reply_too_large", { bigCall })
  a.equal(closed.code, 1009, "raw: the socket closes with 1009")
  const md = await fetch(`${RELAY_HTTP}/v1/t/${token}/agents.md`)
  a.equal(md.status, 200, "raw: the session is held (agents.md still answers), not ended")
  const c2 = openRawWs({ resumeSession: reg.sessionId })
  await c2.waitOpen()
  c2.send({ type: "resume", sessionId: reg.sessionId, secret: reg.resumeSecret, appId: "as_app_anon", agentsMd: "# raw", tools: [{ path: "/big", description: "big" }] })
  const rr = await c2.waitFor((m) => m.type === "register_reply")
  c2.ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (m.type === "tool_call") c2.ws.send(JSON.stringify({ type: "tool_reply", id: m.id, status: 200, body: { small: true } })) })
  const after = await httpPost(`/v1/t/${token}/big`, {})
  a.ok(rr.ok && rr.resumed && after.status === 200 && after.json?.small === true, "raw: after the resume the same link works", { rr, after })
  c2.close()
  return a
}
