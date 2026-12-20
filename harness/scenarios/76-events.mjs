// 76-events — the MCP Events extension (relay/src/events.ts) on both MCP
// servers, protocol 2026-07-28 only:
//   - discovery: server/discover declares io.modelcontextprotocol/events, the
//     initialize-based era doesn't (and answers events/* with -32601);
//     events/list gives app.event (app mode) and task.completed (/mcp) with
//     poll, webhook and push;
//   - app.event by poll: start from now, the page's wake events in order,
//     maxEvents/hasMore, maxAgeMs and the rolling window as truncated, the
//     errors (unknown name, a session that isn't the app's, bad arguments and
//     cursors, a Mcp-Name that doesn't match);
//   - app.event by webhook: the URL and secret checks, the verification
//     challenge (and an endpoint that doesn't echo it), signed deliveries
//     (Standard Webhooks, X-MCP-Subscription-Id), a refresh (same id, no second
//     challenge, deliveryStatus), a retry after a 503 (same webhook-id, new
//     signature), no retry after a 410, secret rotation (signed with both),
//     replay from a cursor, unsubscribe;
//   - app.event by stream: active, events, heartbeats, replay from a cursor, at
//     most EVENTS_MAX_STREAMS (3 here) open, and a session's end terminating it;
//   - task.completed by poll, webhook and stream: one link's tasks only, one
//     task (also when it finished just before), an MCP task's sealed id, and a
//     revoked link terminating webhook and stream.

import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, openRawWs, needsDebug } from "../lib/relay.mjs"
import { serveApp, goodManifest, postEvent } from "../lib/apps.mjs"
import { CODES, EVENTS_EXT, SUB_META, catcher, legacy, mcp, newSecret, sleep, wellSigned } from "../lib/events.mjs"

const TASK_META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("76-events")
  const app = await serveApp({ manifest: goodManifest() })
  const hooks = await catcher()
  const streams = []
  const appUrl = `${RELAY_HTTP}/apps/${app.host}/mcp`
  const linkUrl = `${RELAY_HTTP}/mcp`
  const result = (r) => r.json?.result
  const errCode = (r) => r.json?.error?.code
  const open = async () => (await mcp(appUrl, "tools/call", { name: "open_counter", arguments: {} })).json.result.structuredContent.session
  const ev = (session, method, extra = {}) => mcp(appUrl, method, { name: "app.event", arguments: { session }, ...extra })
  let ws = null

  try {
    // ── Discovery ──
    for (const [what, url] of [["app mode", appUrl], ["/mcp", linkUrl]]) {
      const init = await legacy(url, "initialize", { protocolVersion: "2025-11-25", capabilities: {} })
      a.ok(init.result && !(EVENTS_EXT in (init.result.capabilities.extensions ?? {})), `${what}: the 2025 era doesn't declare Events`, { caps: init.result?.capabilities })
      a.equal((await legacy(url, "events/list")).error?.code, -32601, `${what}: events/list on the 2025 era → -32601`)
      const disc = result(await mcp(url, "server/discover"))
      a.ok(disc?.capabilities?.extensions?.[EVENTS_EXT] && JSON.stringify(disc.capabilities.extensions[EVENTS_EXT]) === "{}", `${what}: server/discover declares Events`, { disc })
    }
    const appList = result(await mcp(appUrl, "events/list"))
    const appType = appList?.events?.[0]
    a.ok(appList?.events?.length === 1 && appType.name === "app.event" && JSON.stringify(appType.delivery) === '["poll","webhook","push"]' &&
      appType.inputSchema.required[0] === "session" && appType.payloadSchema.properties.kind.enum.join() === "opened,action,message,result,tab_replaced", "events/list (app mode): app.event, all three modes, its kinds with the relay's tab_replaced", { appList })
    const linkList = result(await mcp(linkUrl, "events/list"))
    a.ok(linkList?.events?.length === 1 && linkList.events[0].name === "task.completed" && linkList.events[0].inputSchema.required[0] === "link" && linkList.resultType === "complete", "events/list (/mcp): task.completed", { linkList })

    // ── app.event by poll ──
    const s1 = await open()
    const p0 = result(await ev(s1, "events/poll", { cursor: null }))
    a.ok(p0 && p0.events.length === 0 && p0.cursor === "0" && p0.truncated === false && p0.hasMore === false && p0.nextPollMs > 0 && p0.resultType === "complete", "poll with a null cursor: no events, a cursor to start from (nothing stored yet)", { p0 })
    await postEvent(app.host, s1, { kind: "host", text: "not a wake event" })
    await postEvent(app.host, s1, { kind: "opened" })
    await postEvent(app.host, s1, { kind: "action", text: "clicked +", data: { n: 1 } })
    const p1 = result(await ev(s1, "events/poll", { cursor: p0.cursor }))
    a.ok(p1?.events.map((e) => e.data.kind).join() === "opened,action" && p1.events[1].data.text === "clicked +" && p1.events[1].data.data.n === 1 && p1.events[1].name === "app.event" &&
      /^\d+$/.test(p1.events[0].eventId) && !Number.isNaN(Date.parse(p1.events[0].timestamp)) && !("cursor" in p1.events[0]) && Number(p1.cursor) > Number(p0.cursor),
    "poll: the wake events since the cursor, in order (no host event); entries carry no cursor", { p1 })
    a.equal(result(await ev(s1, "events/poll", { cursor: p1.cursor }))?.events.length, 0, "poll again from its cursor: nothing new")
    const pOne = result(await ev(s1, "events/poll", { cursor: p0.cursor, maxEvents: 1 }))
    a.ok(pOne?.events.length === 1 && pOne.hasMore === true && pOne.cursor === pOne.events[0].eventId, "maxEvents 1: one event, hasMore, the cursor after it", { pOne })
    const pRest = result(await ev(s1, "events/poll", { cursor: pOne.cursor }))
    a.ok(pRest?.events.length === 1 && pRest.events[0].data.kind === "action" && pRest.hasMore === false, "…then the rest")
    await sleep(1200)
    const pOld = result(await ev(s1, "events/poll", { cursor: p0.cursor, maxAgeMs: 500 }))
    a.ok(pOld?.events.length === 0 && pOld.truncated === true, "maxAgeMs past the events: none, truncated", { pOld })
    // APP_EVENTS_MAX=10 in the harness: 12 more push the first ones out of the window.
    for (let i = 0; i < 12; i++) await postEvent(app.host, s1, { kind: "message", text: `m${i}` })
    const pWin = result(await ev(s1, "events/poll", { cursor: p0.cursor }))
    a.ok(pWin?.truncated === true && pWin.events.length === 10 && pWin.events[9].data.text === "m11", "a cursor the rolling window passed: truncated, the events still kept", { pWin })
    a.ok(result(await ev(s1, "events/poll", { cursor: pWin.cursor }))?.truncated === false, "…and from the new cursor, no gap")

    a.ok(errCode(await mcp(appUrl, "events/poll", { name: "app.nope", arguments: { session: s1 } })) === CODES.NotFound, "unknown event name → NotFound")
    const nf = await mcp(appUrl, "events/poll", { name: "app.nope", arguments: { session: s1 } })
    a.equal(nf.json?.error?.data, { kind: "event" }, "…with data.kind event")
    a.equal(errCode(await ev("ass." + "A".repeat(60), "events/poll")), CODES.Forbidden, "a session that isn't the app's → Forbidden")
    a.equal(errCode(await mcp(appUrl, "events/poll", { name: "app.event", arguments: { session: s1, x: 1 } })), CODES.InvalidParams, "an unknown argument → InvalidParams")
    a.equal(errCode(await ev(s1, "events/poll", { cursor: "abc" })), CODES.InvalidParams, "a cursor that isn't one → InvalidParams")
    a.equal(errCode(await ev(s1, "events/poll", { cursor: "999999" })), CODES.InvalidParams, "a cursor ahead of the log → InvalidParams")
    const wrongName = await mcp(appUrl, "events/poll", { name: "app.event", arguments: { session: s1 } }, { headers: { "mcp-name": "other" } })
    a.ok(wrongName.status === 400 && errCode(wrongName) === -32020, "a Mcp-Name that doesn't match → 400, -32020", { r: wrongName.json })
    a.equal((await mcp(appUrl, "events/nope", {})).status, 404, "an unknown events/ method → 404")

    // ── app.event by webhook ──
    const s2 = await open()
    // Opened, so the session lives APP_SESSION_TTL_MS past its last event (not the 8 s of an unopened one).
    await postEvent(app.host, s2, { kind: "opened" })
    const secret = newSecret()
    const sub = (extra = {}, sess = s2) => ev(sess, "events/subscribe", { delivery: { mode: "webhook", url: hooks.url("/h1"), secret }, ...extra })
    for (const [what, delivery] of [
      ["an http URL", { mode: "webhook", url: "http://example.com/h", secret }],
      ["an IP address", { mode: "webhook", url: "https://1.2.3.4/h", secret }],
      ["a port", { mode: "webhook", url: "https://example.com:8443/h", secret }],
      ["a short secret", { mode: "webhook", url: hooks.url(), secret: "whsec_" + Buffer.alloc(8).toString("base64") }],
      ["a secret without whsec_", { mode: "webhook", url: hooks.url(), secret: Buffer.alloc(32).toString("base64") }],
      ["no mode", { url: hooks.url(), secret }],
    ]) a.equal(errCode(await ev(s2, "events/subscribe", { delivery })), CODES.InvalidParams, `subscribe with ${what} → InvalidParams`)
    hooks.plan((r) => r.body?.type === "verification" ? { status: 200, body: '{"challenge":"wrong"}' } : undefined)
    const noEcho = await sub()
    a.ok(errCode(noEcho) === CODES.CallbackEndpointError && noEcho.json.error.data.reason === "challenge_failed", "an endpoint that doesn't echo the challenge → CallbackEndpointError challenge_failed", { r: noEcho.json })
    hooks.plan((r) => r.body?.type === "verification" ? { status: 500 } : undefined)
    const five = await sub()
    a.ok(errCode(five) === CODES.CallbackEndpointError && five.json.error.data.reason === "http_5xx" && !JSON.stringify(five.json.error).includes("500"), "…one that answers 500 → http_5xx, a category only", { r: five.json })
    hooks.plan(() => undefined)
    const before = hooks.requests.length
    const subbed = await sub({ cursor: null, ttlMs: 120_000 })
    const sr = result(subbed)
    a.ok(sr && /^sub_[0-9a-f]{32}$/.test(sr.id) && /^\d+$/.test(sr.cursor) && sr.truncated === false && Math.abs(Date.parse(sr.refreshBefore) - Date.now() - 120_000) < 5000, "subscribe: {id, refreshBefore (the suggested TTL), cursor, truncated}", { r: subbed.json })
    const challenge = hooks.requests.slice(before).find((r) => r.body?.type === "verification")
    a.ok(challenge && wellSigned(challenge, secret) && /^msg_verification_/.test(challenge.headers["webhook-id"]) && challenge.headers["x-mcp-subscription-id"] === sr.id && challenge.body.challenge.length >= 16,
      "the challenge was signed with the client's secret, with the subscription id", { challenge: challenge && { headers: challenge.headers, body: challenge.body } })
    await postEvent(app.host, s2, { kind: "message", text: "hello hook" })
    const d1 = await hooks.waitFor((r) => r.path === "/h1" && r.body?.data?.text === "hello hook")
    a.ok(d1 && wellSigned(d1, secret) && d1.headers["x-mcp-subscription-id"] === sr.id && /^msg_[A-Za-z0-9_-]+$/.test(d1.headers["webhook-id"]) && !/^msg_(verification|gap|terminated)_/.test(d1.headers["webhook-id"]),
      "a page event → a signed POST with X-MCP-Subscription-Id", { d1: d1 && { headers: d1.headers, body: d1.body } })
    a.ok(d1.body.name === "app.event" && d1.body.data.kind === "message" && /^\d+$/.test(d1.body.cursor) && d1.body.eventId === d1.body.cursor, "…its body: the occurrence, with a cursor", { body: d1.body })
    const nChallenges = hooks.requests.filter((r) => r.body?.type === "verification").length
    const refresh = result(await sub({ cursor: d1.body.cursor }))
    a.ok(refresh?.id === sr.id && refresh.deliveryStatus?.active === true && refresh.deliveryStatus.lastError === null && refresh.cursor === d1.body.cursor, "a refresh: the same id, deliveryStatus, the cursor", { refresh })
    a.equal(hooks.requests.filter((r) => r.body?.type === "verification").length, nChallenges, "…and no second challenge")

    // A failed delivery is retried with the same webhook-id and a new signature.
    let failed = 0
    hooks.plan((r) => r.path === "/h1" && r.body?.data?.text === "retry me" && failed++ === 0 ? { status: 503 } : undefined)
    await postEvent(app.host, s2, { kind: "message", text: "retry me" })
    const firstTry = await hooks.waitFor((r) => r.body?.data?.text === "retry me")
    await sleep(300)
    const midway = result(await sub())
    a.equal(midway?.deliveryStatus?.lastError, "http_5xx", "while it waits for its retry, a refresh shows lastError http_5xx")
    a.ok(Number(midway.cursor) < Number(firstTry.body.eventId), "…and a cursor before the event still being retried", { midway, eventId: firstTry.body.eventId })
    const retried = await hooks.waitFor((r) => r.body?.data?.text === "retry me" && r !== firstTry, 9000)
    a.ok(retried && retried.headers["webhook-id"] === firstTry.headers["webhook-id"] && retried.at - firstTry.at >= 4000 && wellSigned(retried, secret), "a 503 is retried after about 5 s: the same webhook-id, signed again", { gap: retried && retried.at - firstTry.at })
    await sleep(300)
    a.equal(result(await sub())?.deliveryStatus?.lastError, null, "…after it succeeds, lastError is cleared")
    hooks.plan((r) => r.body?.data?.text === "gone" ? { status: 410 } : undefined)
    await postEvent(app.host, s2, { kind: "message", text: "gone" })
    await hooks.waitFor((r) => r.body?.data?.text === "gone")
    await sleep(6500)
    a.equal(hooks.requests.filter((r) => r.body?.data?.text === "gone").length, 1, "a 410 is not retried")
    hooks.plan(() => undefined)

    // Rotation: the new secret signs, and the old one too for a while.
    const secret2 = newSecret()
    const rotSub = await ev(s2, "events/subscribe", { delivery: { mode: "webhook", url: hooks.url("/h1"), secret: secret2 } })
    a.ok(result(rotSub)?.id === sr.id, "a refresh with a new secret keeps the id", { r: rotSub.json })
    await postEvent(app.host, s2, { kind: "message", text: "rotated" })
    const rot = await hooks.waitFor((r) => r.body?.data?.text === "rotated")
    a.ok(rot && wellSigned(rot, secret2) && wellSigned(rot, secret) && rot.headers["webhook-signature"].split(" ").length === 2, "after rotation a delivery is signed with both secrets", { sig: rot?.headers["webhook-signature"] })

    // Replay: a new subscription from an old cursor gets what happened since.
    const replayed = result(await ev(s2, "events/subscribe", { cursor: sr.cursor, delivery: { mode: "webhook", url: hooks.url("/h2"), secret } }))
    a.ok(replayed && replayed.id !== sr.id && replayed.cursor === sr.cursor, "a second URL: another subscription, starting at the cursor", { replayed })
    await hooks.waitFor(() => hooks.events("/h2").length >= 4)
    a.equal(hooks.events("/h2").map((r) => r.body.data.text).sort().join(), ["gone", "hello hook", "retry me", "rotated"].sort().join(), "…replayed: every event since the cursor")
    a.equal(hooks.requests.filter((r) => r.path === "/h2" && r.body?.type === "verification").length, 1, "…verified once for its URL")

    const un = await ev(s2, "events/unsubscribe", { delivery: { url: hooks.url("/h1") } })
    a.ok(un.status === 200 && un.json?.result?.resultType === "complete", "unsubscribe → an empty result", { r: un.json })
    await postEvent(app.host, s2, { kind: "message", text: "after unsubscribe" })
    await hooks.waitFor((r) => r.path === "/h2" && r.body?.data?.text === "after unsubscribe")
    await sleep(300)
    a.equal(hooks.events("/h1").filter((r) => r.body.data.text === "after unsubscribe").length, 0, "…no more deliveries to it (the other subscription still gets them)")
    const un2 = await ev(s2, "events/unsubscribe", { delivery: { url: hooks.url("/h1") } })
    a.ok(errCode(un2) === CODES.NotFound && un2.json.error.data.kind === "subscription", "unsubscribe again → NotFound, kind subscription")

    // ── app.event by stream ──
    // The cap (EVENTS_MAX_STREAMS=3 here), on one opened session; its end (APP_SESSION_TTL_MS, 15 s after its
    // last event) then terminates its streams.
    const s4 = await open()
    await postEvent(app.host, s4, { kind: "opened" })
    const capped = []
    for (let i = 0; i < 3; i++) {
      const r = await ev(s4, "events/stream", { heartbeatMs: 5000 })
      streams.push(r.stream)
      capped.push(r)
    }
    a.ok(capped.every((r) => r.stream), "three streams open", { r: capped.map((r) => r.json ?? "stream") })
    for (const r of capped) await r.stream.next((f) => f.method === "notifications/events/active")
    const st4 = await ev(s4, "events/stream")
    a.ok(errCode(st4) === CODES.ResourceExhausted && st4.json.error.data.limit === "streams" && st4.json.error.data.max === 3, "a fourth → ResourceExhausted, limit streams", { r: st4.json ?? "a stream" })
    capped[0].stream.abort()
    let reopened = null
    // A client that left is noticed when a write to it fails: by its second heartbeat at the latest.
    for (const end = Date.now() + 13_000; !reopened?.stream && Date.now() < end; await sleep(250)) reopened = await ev(s4, "events/stream", { heartbeatMs: 5000 })
    if (reopened?.stream) streams.push(reopened.stream)
    a.ok(reopened?.stream, "after a client leaves, its place frees (by its second heartbeat)", { r: reopened?.json })
    const term = await reopened.stream.next((f) => f.method === "notifications/events/terminated", 15_000)
    a.ok(term && term.params.error.code === CODES.Forbidden && term.params._meta[SUB_META] === reopened.id, "the session's end → notifications/events/terminated (Forbidden)", { term })
    const fin = await reopened.stream.next((f) => f.id === reopened.id && f.result, 3000)
    await reopened.stream.done
    a.ok(fin && fin.result.resultType === "complete" && fin.result._meta[SUB_META] === reopened.id && reopened.stream.closed, "…then the StreamEventsResult, and the stream closes", { fin })
    a.ok(await capped[1].stream.next((f) => f.method === "notifications/events/terminated", 3000), "…every stream of the session ends")
    a.equal(errCode(await ev(s4, "events/poll")), CODES.Forbidden, "polling an ended session → Forbidden")

    const s3 = await open()
    const st = await ev(s3, "events/stream", { heartbeatMs: 5000 })
    streams.push(st.stream)
    a.ok(st.stream, "events/stream → an SSE response", { st: st.json })
    const active = await st.stream.next((f) => f.method === "notifications/events/active")
    a.ok(active && active.params.heartbeatMs === 5000 && active.params.truncated === false && /^\d+$/.test(active.params.cursor) && active.params._meta[SUB_META] === st.id && st.stream.frames[0] === active,
      "first: notifications/events/active with the granted heartbeat and the request id as subscriptionId", { active })
    await postEvent(app.host, s3, { kind: "opened" })
    const sev = await st.stream.next((f) => f.method === "notifications/events/event")
    a.ok(sev && sev.params.data.kind === "opened" && sev.params.name === "app.event" && /^\d+$/.test(sev.params.cursor) && sev.params._meta[SUB_META] === st.id, "a page event → notifications/events/event", { sev })
    const hb = await st.stream.next((f) => f.method === "notifications/events/heartbeat", 8000)
    a.ok(hb && hb.params.cursor === sev.params.cursor && hb.params._meta[SUB_META] === st.id, "a heartbeat after heartbeatMs, with the cursor", { hb })
    const st2 = await ev(s3, "events/stream", { cursor: active.params.cursor, heartbeatMs: 1 })
    streams.push(st2.stream)
    const act2 = await st2.stream.next((f) => f.method === "notifications/events/active")
    const rep2 = await st2.stream.next((f) => f.method === "notifications/events/event")
    a.ok(act2?.params.heartbeatMs === 5000 && rep2?.params.data.kind === "opened", "a stream from an old cursor replays; a too-short heartbeat is raised to the minimum", { act2, rep2 })
    st2.stream.abort()

    // ── task.completed ──
    ws = openRawWs()
    await ws.waitOpen()
    ws.send({ type: "register", appId: "as_app_anon", agentsMd: "# events", tools: [{ path: "/later", description: "202" }, { path: "/hold", description: "held" }] })
    await ws.waitFor((m) => m.type === "register_reply" && m.ok)
    const mint = async (id) => { ws.send({ type: "mint_agent_token", id, label: id }); return (await ws.waitFor((m) => m.type === "mint_agent_token_reply" && m.id === id)).token }
    const l1 = await mint("l1"), l2 = await mint("l2")
    let n = 0
    const held = []
    ws.ws.on("message", (d) => {
      const m = JSON.parse(d.toString())
      if (m.type !== "tool_call") return
      if (m.path === "/later") ws.send({ type: "tool_reply", id: m.id, status: 202, taskId: `t${++n}` })
      if (m.path === "/hold") held.push(m)
    })
    const done = (taskId, body = { ok: taskId }) => ws.send({ type: "task_complete", taskId, status: 200, body })
    const later = async (token) => (await (await fetch(`${RELAY_HTTP}/v1/t/${token}/later`, { method: "POST", body: "{}" })).json()).taskId
    const tev = (link, method, extra = {}) => mcp(linkUrl, method, { name: "task.completed", arguments: { link, ...(extra.task_id ? { task_id: extra.task_id } : {}) }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "task_id")) })

    const c1 = result(await tev(`${RELAY_HTTP}/v1/t/${l1}/agents.md`, "events/poll", { cursor: null }))
    const c2 = result(await tev(l2, "events/poll", { cursor: null }))
    a.ok(c1 && c2 && c1.events.length === 0, "task.completed poll with a null cursor (the link as a URL or a token)", { c1, c2 })
    const t1 = await later(l1)
    done(t1)
    await sleep(200)
    const tp = result(await tev(l1, "events/poll", { cursor: c1.cursor }))
    a.ok(tp?.events.length === 1 && tp.events[0].data.task_id === t1 && tp.events[0].data.status === 200 && tp.events[0].name === "task.completed", "a task of the link finished → its event", { tp })
    a.equal(result(await tev(l2, "events/poll", { cursor: c2.cursor }))?.events.length, 0, "…another link of the same session doesn't see it")
    a.equal(errCode(await tev(l2, "events/poll", { cursor: null, task_id: t1 })), CODES.InvalidParams, "…nor can it name it as task_id")
    // One task that finished before the subscription: "now" is just before it.
    const t2 = await later(l1)
    done(t2)
    await sleep(200)
    const one0 = result(await tev(l1, "events/poll", { cursor: null, task_id: t2 }))
    a.ok(one0?.events.length === 0, "one task, already finished, null cursor: no events yet (the spec), but…", { one0 })
    const one1 = result(await tev(l1, "events/poll", { cursor: one0.cursor, task_id: t2 }))
    a.ok(one1?.events.length === 1 && one1.events[0].data.task_id === t2, "…the next poll from that cursor has its completion", { one1 })
    // An MCP task's sealed id names the same task.
    const call = await mcp(linkUrl, "tools/call", { name: "call", arguments: { link: l1, path: "/hold", async: true } }, { meta: TASK_META })
    const mcpTask = result(call)?.taskId
    a.ok(/^as2\./.test(mcpTask ?? ""), "a held call with tasks offered → an MCP task", { r: call.json })
    const sealed0 = result(await tev(l1, "events/poll", { cursor: null, task_id: mcpTask }))
    a.ok(sealed0 && sealed0.events.length === 0, "task.completed with the MCP task's id", { sealed0 })

    // Webhook and stream for l1, then l1 is revoked.
    const tsecret = newSecret()
    const tsub = result(await tev(l1, "events/subscribe", { delivery: { mode: "webhook", url: hooks.url("/t1"), secret: tsecret } }))
    a.ok(/^sub_/.test(tsub?.id ?? ""), "task.completed: subscribe a webhook", { tsub })
    const tst = await tev(l1, "events/stream", { task_id: mcpTask })
    streams.push(tst.stream)
    a.ok(await tst.stream?.next((f) => f.method === "notifications/events/active"), "task.completed: a stream for the MCP task")
    const h = held.shift()
    ws.send({ type: "tool_reply", id: h.id, status: 200, body: { held: "done" } })
    const tdel = await hooks.waitFor((r) => r.path === "/t1" && r.body?.name === "task.completed")
    a.ok(tdel && wellSigned(tdel, tsecret) && tdel.body.data.status === 200 && tdel.headers["x-mcp-subscription-id"] === tsub.id, "the held call finished → the webhook gets task.completed", { body: tdel?.body })
    const tse = await tst.stream.next((f) => f.method === "notifications/events/event")
    a.ok(tse && tse.params.data.task_id === tdel.body.data.task_id, "…and the stream too", { tse })
    const sealed1 = result(await tev(l1, "events/poll", { cursor: sealed0.cursor, task_id: mcpTask }))
    a.ok(sealed1?.events.length === 1 && sealed1.events[0].data.task_id === tdel.body.data.task_id, "…and a poll by the MCP task's id", { sealed1 })
    ws.send({ type: "revoke_agent_token", id: "r1", token: l1 })
    await ws.waitFor((m) => m.type === "revoke_agent_token_reply" && m.id === "r1")
    const tterm = await hooks.waitFor((r) => r.path === "/t1" && r.body?.type === "terminated")
    a.ok(tterm && wellSigned(tterm, tsecret) && tterm.body.error.code === CODES.Forbidden && /^msg_terminated_/.test(tterm.headers["webhook-id"]), "revoking the link → a signed terminated envelope to its webhook", { tterm: tterm?.body })
    const sterm = await tst.stream.next((f) => f.method === "notifications/events/terminated")
    a.ok(sterm?.params.error.code === CODES.Forbidden, "…and terminated on its stream", { sterm })
    a.equal(errCode(await tev(l1, "events/poll", { cursor: null })), CODES.Forbidden, "polling a revoked link → Forbidden")
    a.equal(result(await tev(l2, "events/poll", { cursor: c2.cursor }))?.events.length, 0, "the other link still works")
  } finally {
    for (const s of streams) try { s?.abort() } catch {}
    ws?.close()
    await hooks.close()
    await app.close()
  }
}
