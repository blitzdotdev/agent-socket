// 75-feedback — agent feedback (relay/src/feedback.ts), on a second relay with
// FEEDBACK_PER_ADDRESS_HOUR=5:
//   - POST /v1/feedback keeps the text, with no app or link;
//   - POST $BASE/_as_feedback keeps the text with the app id and the link's label;
//   - agents.md tells the agent where to send it;
//   - the MCP tool `feedback` sends either one;
//   - empty → 400, over 1 MB → 413, GET → 405, from a web page → 403 (none counted);
//   - the 6th in the hour from one address → 429;
//   - relay-wide (FEEDBACK_PER_HOUR=7): another address gets 2 more, then 429;
//   - a third relay with FEEDBACK_MAX_DB_BYTES=1: the first feedback is kept,
//     after it the database is "full" → 507 storage_full.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const VARS = { DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "300000", FEEDBACK_PER_ADDRESS_HOUR: "5", FEEDBACK_PER_HOUR: "7" }

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("75-feedback")
  const relay = await bootRelay({ vars: VARS })
  const base = relay.url
  try {
    const c = openRawWs({ base })
    await c.waitOpen()
    c.send({ type: "register", appId: "as_app_anon", agentsMd: "# feedback", tools: [{ path: "/x", description: "x" }] })
    await c.waitFor((m) => m.type === "register_reply" && m.ok)
    c.send({ type: "mint_agent_token", id: "m", label: "fb-link" })
    const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
    const link = `${base}/v1/t/${token}`
    const rows = async () => (await fetch(`${base}/_debug/feedback`)).json()
    const post = (url, body, headers = {}) => fetch(url, { method: "POST", headers: { "content-type": "text/plain", "user-agent": "fb-test/1", ...headers }, body })

    const g = await post(`${base}/v1/feedback`, "the relay is great")
    a.equal(g.status, 201, "POST /v1/feedback → 201")
    let r = (await rows())[0]
    a.ok(r?.text === "the relay is great" && r.app === null && r.link_label === null && r.user_agent === "fb-test/1", "kept with no app or link, and the user agent", { r })
    a.ok(!Object.keys(r).some((k) => /ip|addr/i.test(k)), "no client address stored", { keys: Object.keys(r) })

    const l = await post(`${link}/_as_feedback`, "  the /x tool needs a limit argument  ")
    a.equal(l.status, 201, "POST $BASE/_as_feedback → 201")
    r = (await rows())[0]
    a.ok(r?.text === "the /x tool needs a limit argument" && r.app === "as_app_anon" && r.link_label === "fb-link", "kept with the app id and the link's label (trimmed)", { r })

    const md = await (await fetch(`${link}/agents.md`)).text()
    a.ok(md.includes("POST $BASE/_as_feedback"), "agents.md says how to send feedback")

    const mcp = async (args) => (await (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "feedback", arguments: args } }) })).json()).result
    const list = (await (await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) })).json()).result
    a.ok(list.tools.some((t) => t.name === "feedback"), "/mcp lists the feedback tool")
    const m1 = await mcp({ text: "via mcp, about the app", link: `${link}/agents.md` })
    a.ok(m1 && !m1.isError, "MCP feedback with a link → ok", { m1 })
    r = (await rows())[0]
    a.ok(r?.text === "via mcp, about the app" && r.link_label === "fb-link", "MCP feedback with a link is kept with the link's label", { r })
    const m2 = await mcp({ text: "via mcp, about agent socket" })
    a.ok(m2 && !m2.isError, "MCP feedback without a link → ok", { m2 })
    r = (await rows())[0]
    a.ok(r?.text === "via mcp, about agent socket" && r.app === null, "MCP feedback without a link is kept with no app", { r })
    const m3 = await mcp({ text: "" })
    a.ok(m3?.isError, "MCP feedback with no text → a tool error", { m3 })

    a.equal((await post(`${base}/v1/feedback`, "   ")).status, 400, "empty feedback → 400")
    a.equal((await post(`${base}/v1/feedback`, "x".repeat(1_000_001))).status, 413, "feedback over 1 MB → 413")
    a.equal((await fetch(`${base}/v1/feedback`)).status, 405, "GET /v1/feedback → 405")
    a.equal((await post(`${link}/_as_feedback`, "from a page", { "sec-fetch-site": "cross-site" })).status, 403, "from a web page → 403")
    a.equal((await post(`${base}/v1/feedback`, "x".repeat(999_000))).status, 201, "feedback just under 1 MB → 201 (the 5th this hour)")
    const sixth = await post(`${base}/v1/feedback`, "one too many")
    const body = await sixth.json()
    a.ok(sixth.status === 429 && body.error?.code === "rate_limited" && /this address/.test(body.error.message), "the 6th in the hour from one address → 429", { status: sixth.status, body })
    // The relay-wide hour: 5 kept so far (the refused 6th doesn't count); another address gets 2 more.
    const other = { "cf-connecting-ip": "10.9.8.7" }
    const fromOther = [await post(`${base}/v1/feedback`, "other 1", other), await post(`${base}/v1/feedback`, "other 2", other), await post(`${base}/v1/feedback`, "other 3", other)]
    const third = await fromOther[2].json()
    a.ok(fromOther[0].status === 201 && fromOther[1].status === 201 && fromOther[2].status === 429 && /relay has had too much/.test(third.error?.message ?? ""),
      "relay-wide: another address gets the 6th and 7th, then 429 (the relay's hour is full)", { statuses: fromOther.map((r) => r.status), third })
    c.close()
  } finally {
    await relay.stop()
  }

  // The database size cap: D1 reports the size after each write.
  const full = await bootRelay({ vars: { DEBUG: "1", FEEDBACK_MAX_DB_BYTES: "1" } })
  try {
    const send = (t) => fetch(`${full.url}/v1/feedback`, { method: "POST", headers: { "content-type": "text/plain" }, body: t })
    a.equal((await send("first")).status, 201, "FEEDBACK_MAX_DB_BYTES=1: the first feedback is kept (the size isn't known before a write)")
    const r = await send("second")
    const j = await r.json()
    a.ok(r.status === 507 && j.error?.code === "storage_full", "after it the database is over the cap → 507 storage_full", { status: r.status, j })
  } finally {
    await full.stop()
  }
}
