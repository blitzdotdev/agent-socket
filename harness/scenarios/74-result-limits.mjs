// 74-result-limits — the per-session caps on stored results and their expiry,
// on a second relay booted with small ones (RESULTS_PER_HOUR=3,
// RESULT_BYTES_PER_HOUR=2000, RESULT_BYTES_HELD=1800, RESULT_KEEP_MS=3000,
// RESULT_READ_KEEP_MS=1200):
//   - a 4th result in the hour → 429 too_many_results (a link asked for isn't
//     made; an automatic one answers the body inline instead; a
//     task gets it as its result);
//   - results over the hour's bytes → 429 too_many_results;
//   - results over the bytes a session may hold at once → 429 too_many_results;
//   - Prefer: images=link counts each image: one past the cap stays inline
//     (and no Preference-Applied), and so does every image after it, even one
//     that would fit;
//   - a task whose app never answers ends with 504 tool_timeout after RESULT_KEEP_MS;
//   - a result that was read is gone after RESULT_READ_KEEP_MS, one that wasn't stays;
//   - while the app is away, the alarm deletes a result when it expires
//     (nothing read it), and its URL answers 404.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const VARS = {
  // Raw sockets send no heartbeat: a long timeout keeps them alive throughout.
  DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "300000", RESUME_GRACE_MS: "60000",
  RESULTS_PER_HOUR: "3", RESULT_BYTES_PER_HOUR: "2000", RESULT_BYTES_HELD: "1800", RESULT_KEEP_MS: "3000", RESULT_READ_KEEP_MS: "1200",
  MCP_TASK_SECRET: "harness-only-mcp-task-secret",
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
// Two tiny images in one JSON result.
const IMG_A = "data:image/png;base64," + Buffer.from([1, 2, 3, 4]).toString("base64")
const IMG_B = "data:image/gif;base64," + Buffer.from([5, 6, 7, 8]).toString("base64")
// Over the 1800 bytes a session may hold.
const IMG_BIG = "data:image/png;base64," + Buffer.alloc(1900, 9).toString("base64")

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("74-result-limits")
  const relay = await bootRelay({ vars: VARS })
  const base = relay.url
  try {
    async function session() {
      const c = openRawWs({ base })
      await c.waitOpen()
      c.send({ type: "register", appId: "as_app_anon", agentsMd: "# limits", tools: [{ path: "/say", description: "replies with the body" }, { path: "/later", description: "202" }, { path: "/hang", description: "never answers" }, { path: "/shots", description: "two images" }, { path: "/bigfirst", description: "a big image, then a small one" }] })
      const { sessionId } = await c.waitFor((m) => m.type === "register_reply" && m.ok)
      c.send({ type: "mint_agent_token", id: "m", label: "limits" })
      const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
      c.ws.on("message", (d) => {
        const m = JSON.parse(d.toString())
        if (m.type !== "tool_call") return
        if (m.path === "/say") c.send({ type: "tool_reply", id: m.id, status: 200, body: m.body, headers: { "content-type": "text/plain" } })
        if (m.path === "/later") c.send({ type: "tool_reply", id: m.id, status: 202, taskId: `t-${m.id.slice(0, 8)}` })
        if (m.path === "/shots") c.send({ type: "tool_reply", id: m.id, status: 200, body: { a: IMG_A, b: IMG_B } })
        if (m.path === "/bigfirst") c.send({ type: "tool_reply", id: m.id, status: 200, body: { a: IMG_BIG, b: IMG_A } })
      })
      const link = async (text) => {
        const r = await fetch(`${base}/v1/t/${token}/say`, { method: "POST", body: text, headers: { prefer: "return=link" } })
        return { status: r.status, json: await r.json() }
      }
      return { c, sessionId, token, link }
    }

    // Read: gone soon after.
    const s0 = await session()
    const [readOne, unread] = [(await s0.link("read")).json.result_url, (await s0.link("not read")).json.result_url]
    const reads = [(await fetch(readOne)).status, (await fetch(readOne)).status]
    await sleep(1500)
    a.equal([...reads, (await fetch(readOne)).status, (await fetch(unread)).status], [200, 200, 404, 200], "a read result: again for a while, then gone; one not read stays")

    const mcp = async (method, params) => (await (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()).result
    const task = await mcp("tools/call", { name: "call", arguments: { link: `${base}/v1/t/${s0.token}/agents.md`, path: "/say", body: "x", async: true }, _meta: { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } } })
    await sleep(300)
    const done = await mcp("tasks/get", { taskId: task.taskId })
    a.ok(done.status === "completed" && done.ttlMs >= 1200 && done.ttlMs < 10_000, "…and /mcp says how long its task's result stays", { done })

    // Count: 3 results an hour.
    const s1 = await session()
    const counts = []
    for (let i = 0; i < 3; i++) counts.push((await s1.link(`small ${i}`)).status)
    a.equal(counts.join(","), "200,200,200", "three stored results in the hour")
    const fourth = await s1.link("small 3")
    a.ok(fourth.status === 429 && fourth.json.error?.code === "too_many_results" && /3 results/.test(fourth.json.error.message), "the 4th → 429 too_many_results naming the limit", { fourth })
    // An automatic link (a result over 256 KiB, no Prefer) past the cap: the body itself, not a lost result.
    const bigBody = "b".repeat(300 * 1024)
    const auto = await fetch(`${base}/v1/t/${s1.token}/say`, { method: "POST", body: bigBody })
    const autoText = await auto.text()
    a.ok(auto.status === 200 && autoText === bigBody && !auto.headers.get("x-as-result"), "an automatic link past the cap → 200 with the body inline", { status: auto.status, bytes: autoText.length })
    const started = await (await fetch(`${base}/v1/t/${s1.token}/later`, { method: "POST", body: "{}" })).json()
    s1.c.send({ type: "task_complete", taskId: started.taskId, status: 200, body: { kept: false } })
    await sleep(200)
    const polled = await fetch(`${base}/v1/t/${s1.token}/_as_tasks/${started.taskId}`)
    a.ok(polled.status === 429 && (await polled.json()).error?.code === "too_many_results", "a task finishing past the cap gets 429 too_many_results as its result")

    // Prefer: images=link: each image is a stored result; past the cap one stays inline.
    const s5 = await session()
    for (const t of ["p", "q"]) await s5.link(t)
    const shots = await fetch(`${base}/v1/t/${s5.token}/shots`, { method: "POST", body: "{}", headers: { prefer: "images=link" } })
    const sj = await shots.json()
    a.ok(shots.status === 200 && sj.a.startsWith(`${base}/v1/t/${s5.token}/_as_results/`) && sj.b === IMG_B && !shots.headers.get("preference-applied"),
      "images=link with room for one more result: the first image is a link, the second stays inline, no Preference-Applied", { sj, applied: shots.headers.get("preference-applied") })
    const first = await fetch(`${base}${new URL(sj.a).pathname}`)
    a.ok(first.headers.get("content-type") === "image/png" && Buffer.from(await first.arrayBuffer()).equals(Buffer.from([1, 2, 3, 4])), "…the linked one serves its bytes")
    // An image the session can't keep stops the linking: the next one stays inline even though it would fit.
    const s6 = await session()
    const bf6 = await fetch(`${base}/v1/t/${s6.token}/bigfirst`, { method: "POST", body: "{}", headers: { prefer: "images=link" } })
    const bfj = await bf6.json()
    a.ok(bfj.a === IMG_BIG && bfj.b === IMG_A && !bf6.headers.get("preference-applied"), "an image past the limits stops the rest: both stay inline", { bfj })
    s5.c.close()
    s6.c.close()

    // Bytes: 2000 an hour, per session.
    const s2 = await session()
    a.equal((await s2.link("y".repeat(1500))).status, 200, "another session has its own count: 1500 bytes stored")
    const over = await s2.link("y".repeat(600))
    a.ok(over.status === 429 && over.json.error?.code === "too_many_results", "past 2000 bytes in the hour → 429 too_many_results", { over })

    // Held: 1800 bytes at once, under the hour's 2000.
    const s4 = await session()
    a.equal((await s4.link("z".repeat(1500))).status, 200, "1500 bytes stored")
    const held = await s4.link("z".repeat(400))
    a.ok(held.status === 429 && /holds its limit/.test(held.json.error?.message ?? ""), "past the 1800 bytes a session holds (under the hour's 2000) → 429 too_many_results", { held })

    // A task whose app never answers ends after RESULT_KEEP_MS (3 s), freeing its place.
    const hung = await (await fetch(`${base}/v1/t/${s4.token}/hang`, { method: "POST", body: "{}", headers: { prefer: "respond-async" } })).json()
    a.equal((await fetch(`${base}/v1/t/${s4.token}/_as_tasks/${hung.taskId}`)).status, 202, "the hung call is a running task")
    await sleep(3500)
    const gaveUp = await fetch(`${base}/v1/t/${s4.token}/_as_tasks/${hung.taskId}`)
    a.ok(gaveUp.status === 504 && (await gaveUp.json()).error?.code === "tool_timeout" && gaveUp.headers.get("x-as-task-state") === "done", "after RESULT_KEEP_MS its result is 504 tool_timeout", { status: gaveUp.status })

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
    s4.c.close()
  } finally {
    await relay.stop()
  }
}
