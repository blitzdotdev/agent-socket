// 68-hosted-limits — the optional hosted-relay limits, on a second relay
// booted with small ones (the main harness relay runs with them off):
//   - LIVE_SESSIONS_PER_IP=3: a 4th open session from the address is refused
//     with close 4429 and a reason; ending one frees a place;
//   - a socket that drops before it registers frees its place at once;
//   - SESSIONS_PER_IP_DAY=8: the 9th new session in the day is refused, even
//     after the others ended; a client-sent x-as-limit-key changes nothing;
//   - a resume isn't a new session: it still works at the day limit;
//   - LINK_CALLS_PER_SEC=2, LINK_CALL_BURST=4: a 5th quick call on one link
//     gets 429 rate_limited with Retry-After, another link isn't affected, and
//     the link works again after a second; an MCP task poll refused by that
//     rate is "working", not the task's result.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const VARS = {
  // Raw sockets send no heartbeat: a long timeout keeps s2 alive until the resume check.
  DEBUG: "1", MAX_SYNC_TOOL_MS: "3000", HEARTBEAT_TIMEOUT_MS: "300000", RESUME_GRACE_MS: "5000", MCP_TASK_SECRET: "harness-only-mcp-task-secret",
  SESSIONS_PER_IP_DAY: "8", LIVE_SESSIONS_PER_IP: "3", LINK_CALLS_PER_SEC: "2", LINK_CALL_BURST: "4",
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("68-hosted-limits")
  const relay = await bootRelay({ vars: VARS })
  try {
    const base = relay.url

    async function open(opts = {}) {
      const c = openRawWs({ base, ...opts })
      await c.waitOpen()
      c.send({ type: "register", appId: "as_app_anon", agentsMd: "# limits", tools: [] })
      const outcome = await Promise.race([
        c.waitFor((m) => m.type === "register_reply", 5000).then((reply) => ({ reply })),
        c.closed.then((closed) => ({ closed })),
      ])
      return { c, ...outcome }
    }
    async function end(s) {
      s.c.close()  // 1000: the session ends, and the limits object is told
      await s.c.closed
      await sleep(300)
    }

    // Sockets that drop before registering (3 of the day's 8) free their place at once.
    for (let i = 0; i < 3; i++) { const t = openRawWs({ base }); await t.waitOpen(); t.ws.terminate(); await t.closed }
    await sleep(300)

    // Live sessions: 3 at once.
    const s1 = await open(), s2 = await open(), s3 = await open()
    a.ok([s1, s2, s3].every((s) => s.reply?.ok), "three sessions register", { s1: s1.reply, s2: s2.reply, s3: s3.reply })
    const s4 = await open()
    a.equal(s4.closed?.code, 4429, "a 4th open session is refused with close 4429", { s4: s4.reply ?? s4.closed })
    a.ok(/3 open at once/.test(s4.closed?.reason ?? ""), "…with a reason naming the limit", { reason: s4.closed?.reason })

    await end(s1)
    const s5 = await open()
    a.ok(s5.reply?.ok, "after one ends, a new session registers (7th of the day)", { s5: s5.reply ?? s5.closed })
    await end(s5)
    const s6 = await open()
    a.ok(s6.reply?.ok, "8th session of the day registers", { s6: s6.reply ?? s6.closed })
    await end(s6)

    // Day: 8 new sessions. Two are open now (s2, s3), so only the day limit applies.
    const s7 = await open()
    a.equal(s7.closed?.code, 4429, "the 9th new session of the day is refused", { s7: s7.reply ?? s7.closed })
    a.ok(/8 a day/.test(s7.closed?.reason ?? ""), "…with a reason naming the day limit", { reason: s7.closed?.reason })
    const s8 = await open({ headers: { "x-as-limit-key": "00000000000000000000000000000000" } })
    a.equal(s8.closed?.code, 4429, "a client-sent x-as-limit-key doesn't get around it", { s8: s8.reply ?? s8.closed })

    // A resume is not a new session.
    const { sessionId, resumeSecret } = s2.reply
    s2.c.ws.terminate()
    await s2.c.closed
    await sleep(300)
    const r = openRawWs({ base, resumeSession: sessionId })
    await r.waitOpen()
    r.send({ type: "resume", sessionId, secret: resumeSecret, appId: "as_app_anon", agentsMd: "# limits", tools: [{ path: "/slow", description: "Answers later." }] })
    const rr = await Promise.race([r.waitFor((m) => m.type === "register_reply", 5000), r.closed])
    a.ok(rr?.ok === true && rr.sessionId === sessionId, "a resume still works at the day limit", { rr })

    // Per link: burst 4, then 2 a second.
    r.send({ type: "mint_agent_token", id: "m1", label: "one" })
    r.send({ type: "mint_agent_token", id: "m2", label: "two" })
    const t1 = (await r.waitFor((m) => m.id === "m1")).token
    const t2 = (await r.waitFor((m) => m.id === "m2")).token
    const get = (t) => fetch(`${base}/v1/t/${t}/agents.md`)
    const statuses = []
    let limited = null
    for (let i = 0; i < 5; i++) {
      const res = await get(t1)
      statuses.push(res.status)
      if (res.status === 429) limited = { res, body: await res.json() }
      else await res.text()
    }
    a.equal(statuses.slice(0, 4).join(","), "200,200,200,200", "four quick calls on a link pass", { statuses })
    a.equal(statuses[4], 429, "the 5th quick call gets 429", { statuses })
    a.equal(limited?.body?.error?.code, "rate_limited", "…code rate_limited", { body: limited?.body })
    a.equal(limited?.res.headers.get("retry-after"), "1", "…with Retry-After: 1")
    a.equal((await get(t2)).status, 200, "another link of the same session isn't limited")
    await sleep(1100)
    a.equal((await get(t1)).status, 200, "the link works again after a second")

    // An MCP task poll refused by the link's rate stays "working".
    const mcp = async (method, params) => (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()
    r.ws.on("message", (d) => { const m = JSON.parse(d.toString()); if (m.type === "tool_call" && m.path === "/slow") r.send({ type: "tool_reply", id: m.id, status: 202, taskId: "slow-1" }) })
    r.send({ type: "mint_agent_token", id: "m3", label: "three" })
    const t3 = (await r.waitFor((m) => m.id === "m3")).token
    await sleep(2100)  // the bucket refills
    const taskMeta = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }
    const started = (await mcp("tools/call", { name: "call", arguments: { link: `${base}/v1/t/${t3}`, path: "/slow", body: {} }, _meta: taskMeta })).result
    a.equal(started?.resultType, "task", "a slow /mcp call becomes a task", { started })
    for (let i = 0; i < 3; i++) await (await get(t3)).text()
    const polled = (await mcp("tasks/get", { taskId: started?.taskId })).result
    a.ok(polled?.status === "working" && /too fast/.test(polled?.statusMessage ?? ""), "a task poll refused by the link's rate → working, not a result", { polled })
    await sleep(1100)
    r.send({ type: "task_complete", taskId: "slow-1", status: 200, body: { done: "after the limit" } })
    await sleep(200)
    const done = (await mcp("tasks/get", { taskId: started?.taskId })).result
    a.ok(done?.status === "completed" && /after the limit/.test(done?.result?.content?.[0]?.text ?? ""), "…and completes once the call finishes", { done })

    r.close()
    s3.c.close()
  } finally {
    relay.stop()
  }
}
