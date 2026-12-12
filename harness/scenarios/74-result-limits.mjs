// 74-result-limits — the per-session caps on stored results and their expiry,
// on a second relay booted with small ones (RESULTS_PER_HOUR=3,
// RESULT_BYTES_PER_HOUR=2000, RESULT_KEEP_MS=3000):
//   - a 4th result in the hour → 429 too_many_results (a link isn't made; a
//     task gets it as its result);
//   - results over the hour's bytes → 429 too_many_results;
//   - while the app is away, the alarm deletes a result when it expires
//     (nothing read it), and its URL answers 404.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const VARS = {
  // Raw sockets send no heartbeat: a long timeout keeps them alive throughout.
  DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "300000", RESUME_GRACE_MS: "60000",
  RESULTS_PER_HOUR: "3", RESULT_BYTES_PER_HOUR: "2000", RESULT_KEEP_MS: "3000",
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("74-result-limits")
  const relay = await bootRelay({ vars: VARS })
  const base = relay.url
  try {
    async function session() {
      const c = openRawWs({ base })
      await c.waitOpen()
      c.send({ type: "register", appId: "as_app_anon", agentsMd: "# limits", tools: [{ path: "/say", description: "replies with the body" }, { path: "/later", description: "202" }] })
      const { sessionId } = await c.waitFor((m) => m.type === "register_reply" && m.ok)
      c.send({ type: "mint_agent_token", id: "m", label: "limits" })
      const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
      c.ws.on("message", (d) => {
        const m = JSON.parse(d.toString())
        if (m.type !== "tool_call") return
        if (m.path === "/say") c.send({ type: "tool_reply", id: m.id, status: 200, body: m.body, headers: { "content-type": "text/plain" } })
        if (m.path === "/later") c.send({ type: "tool_reply", id: m.id, status: 202, taskId: `t-${m.id.slice(0, 8)}` })
      })
      const link = async (text) => {
        const r = await fetch(`${base}/v1/t/${token}/say`, { method: "POST", body: text, headers: { prefer: "return=link" } })
        return { status: r.status, json: await r.json() }
      }
      return { c, sessionId, token, link }
    }

    // Count: 3 results an hour.
    const s1 = await session()
    const counts = []
    for (let i = 0; i < 3; i++) counts.push((await s1.link(`small ${i}`)).status)
    a.equal(counts.join(","), "200,200,200", "three stored results in the hour")
    const fourth = await s1.link("small 3")
    a.ok(fourth.status === 429 && fourth.json.error?.code === "too_many_results" && /3 results/.test(fourth.json.error.message), "the 4th → 429 too_many_results naming the limit", { fourth })
    const started = await (await fetch(`${base}/v1/t/${s1.token}/later`, { method: "POST", body: "{}" })).json()
    s1.c.send({ type: "task_complete", taskId: started.taskId, status: 200, body: { kept: false } })
    await sleep(200)
    const polled = await fetch(`${base}/v1/t/${s1.token}/_as_tasks/${started.taskId}`)
    a.ok(polled.status === 429 && (await polled.json()).error?.code === "too_many_results", "a task finishing past the cap gets 429 too_many_results as its result")

    // Bytes: 2000 an hour, per session.
    const s2 = await session()
    a.equal((await s2.link("y".repeat(1500))).status, 200, "another session has its own count: 1500 bytes stored")
    const over = await s2.link("y".repeat(600))
    a.ok(over.status === 429 && over.json.error?.code === "too_many_results", "past 2000 bytes in the hour → 429 too_many_results", { over })

    // Expiry while the app is away: the alarm deletes the result unread.
    const s3 = await session()
    const kept = await s3.link("expires soon")
    const path = new URL(kept.json.result_url).pathname
    const state = async () => (await fetch(`${base}/_debug/state/${s3.sessionId}`)).json()
    a.equal((await state()).results, 1, "one stored result")
    await fetch(`${base}/_debug/kill-ws/${s3.sessionId}`, { method: "POST" })
    await s3.c.closed
    const st = await state()
    a.ok(st.heldUntil - st.alarm > 50_000, "while held, the alarm is set for the result's expiry, not the hold's end", { st })
    await sleep(4500)
    a.equal((await state()).results, 0, "the alarm deleted the expired result")
    a.equal((await fetch(`${base}${path}`)).status, 404, "its URL → 404")
    s1.c.close()
    s2.c.close()
  } finally {
    await relay.stop()
  }
}
