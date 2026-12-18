// 87-app-usage — app mode's anonymous usage events (relay/src/usage.ts), as
// GET /_debug/usage shows what the relay wrote to its USAGE Analytics Engine
// binding (wrangler dev takes the binding and keeps nothing). A relay with a
// connector domain for the example app, a short listen wait and 4 page events a
// minute per session:
//   - open (with MCP clientInfo) → card read → listen task → the page's opened
//     event → tasks/get woken, on the connector hostname: each step once, with
//     the serving host, door, app host and name, the client and the era;
//   - a page event nobody listens for, its fallback, a listen that returns at
//     once, and one (initialize era, so the User-Agent's first token) that ends
//     without an event after its wait;
//   - errors: an unlisted app host, the 5th event a minute (rate_limited), a
//     page event from another origin (csrf_denied), a manifest that doesn't
//     load, a forged session on app.event (Forbidden), events/stream off
//     (Unsupported);
//   - no event holds a session or task id, a token, the client's address, the
//     page's text, the full User-Agent or the task secret.

import path from "node:path"
import { fileURLToPath } from "node:url"
import { Assert } from "../lib/assert.mjs"
import { RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { serveApp, mcpClient, appClient, postEvent, sandboxOrigin, uiMeta, viaHost, sleep } from "../lib/apps.mjs"

const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")
const SECRET = "harness-only-mcp-task-secret-87"
const SOCKET = "socket.example.test"
const VARS = { DEBUG: "1", MCP_TASK_SECRET: SECRET, APP_DEV_LOCALHOST: "1", HEARTBEAT_TIMEOUT_MS: "300000", APP_LISTEN_WAIT_MS: "1500", APP_EVENTS_PER_MIN: "4", CONNECTOR_DOMAINS: "on" }
const IP = "203.0.113.77"
const TEXT = "SECRET-EVENT-TEXT the person typed"
const UA = "Claude-User/1.0 (secret-ua-marker; +https://example.test)"
const CLIENT = { "io.modelcontextprotocol/clientInfo": { name: "claude-ai", version: "0.1.0" } }

// A data point as GET /_debug/usage returns it, by field (usage.ts's layout).
const fields = (p) => ({
  serving: p.blobs[0], door: p.blobs[1], host: p.blobs[2], name: p.blobs[3], step: p.blobs[4], detail: p.blobs[5], outcome: p.blobs[6], client: p.blobs[7], era: p.blobs[8],
  ms: p.doubles[0], count: p.doubles[1], listening: p.doubles[2], index: p.indexes[0],
})

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relay" }
  const a = new Assert("87-app-usage")
  const counter = await serveApp({ dir: EXAMPLE })
  const relay = await bootRelay({ vars: { ...VARS, CONNECTORS_JSON: JSON.stringify([{ hostname: SOCKET, apps: [{ name: "counter", host: counter.host }] }]) } })
  const send = viaHost(relay.url)
  const all = async () => (await (await fetch(`${relay.url}/_debug/usage`)).json()).map(fields)
  let seen = 0
  // The events written since the last call.
  const fresh = async () => { const e = await all(); const out = e.slice(seen); seen = e.length; return out }
  const one = (evs, step, what) => {
    const got = evs.filter((e) => e.step === step)
    a.ok(got.length === 1, `${what}: one ${step} event`, { evs })
    return got[0] ?? {}
  }
  const origin = `http://${SOCKET}`
  const pageOrigin = sandboxOrigin(`${origin}/mcp`)
  const post = (session, ev, o = {}) => postEvent(counter.host, session, ev, { base: origin, origin: pageOrigin, send, ip: IP, ...o })
  const ids = []

  try {
    const mcp = mcpClient(`${origin}/mcp`, send)
    const modern = (method, params, { tasks = false } = {}) => mcp.modern(method, params, { meta: { ...uiMeta({ tasks }), ...CLIENT }, headers: { "user-agent": UA } })
    await fresh()

    // ── open → card → listen task → opened → woken ──
    const opened = (await modern("tools/call", { name: "open_counter", arguments: { start: 1 } })).json?.result
    const session = opened?.structuredContent?.session
    ids.push(session)
    let e = one(await fresh(), "open", "open_counter")
    a.ok(e.outcome === "ok" && e.serving === SOCKET && e.door === "mcp" && e.host === counter.host && e.index === counter.host && e.name === "counter" && e.client === "claude-ai/0.1.0" && e.era === "2026-07-28",
      "open: ok, on the connector hostname's /mcp, the app's host (the index) and name, clientInfo, the era", { e })
    await modern("resources/read", { uri: "ui://counter/app" })
    e = one(await fresh(), "card", "the card read")
    a.ok(e.outcome === "ok" && e.name === "counter", "card: ok", { e })
    const task = (await modern("tools/call", { name: "counter_listen", arguments: { session } }, { tasks: true })).json?.result
    ids.push(task?.taskId)
    e = one(await fresh(), "listen", "a listen with tasks")
    a.ok(e.detail === "task" && e.outcome === "started", "listen: a task, started", { e })
    a.equal((await post(session, { kind: "opened", text: TEXT })).status, 200, "the page's opened event is taken")
    e = one(await fresh(), "page_event", "the opened event")
    a.ok(e.detail === "opened" && e.outcome === "stored" && e.listening === 1 && e.door === "page" && e.client === "claude.ai" && e.era === "", "page_event: opened, stored, while the agent listened, from claude.ai's page origin", { e })
    await sleep(50)
    const done = (await modern("tasks/get", { taskId: task.taskId }, { tasks: true })).json?.result
    a.equal(done?.status, "completed", "tasks/get completes with the event")
    e = one(await fresh(), "woken", "tasks/get")
    a.ok(e.detail === "task" && e.outcome === "ok" && e.count === 1 && e.ms >= 50, "woken: by a task, 1 event, how long it waited", { e })
    for (let i = 0; i < 2; i++) await modern("tasks/get", { taskId: task.taskId }, { tasks: true })
    a.equal((await fresh()).length, 0, "polling the completed task again records nothing more (one woken per wake)")

    // ── a page event nobody hears, its fallback, a listen at once, a listen that times out ──
    const action = await post(session, { kind: "action", text: TEXT, data: { secret: TEXT } }, { hold: 0 })
    e = one(await fresh(), "page_event", "an action nobody listens for")
    a.ok(e.detail === "action" && e.outcome === "stored" && e.listening === 0, "page_event: action, stored, nobody listening", { e })
    const fb = await send(`${origin}/apps/${counter.host}/s/${session}/fallback`, { method: "POST", headers: { origin: pageOrigin, "content-type": "text/plain" }, body: JSON.stringify({ seqs: [action.json?.seq] }) })
    a.equal(fb.status, 200, "the fallback is taken")
    e = one(await fresh(), "fallback", "the fallback")
    a.ok(e.outcome === "sent" && e.count === 1, "fallback: sent, 1 event", { e })
    await post(session, { kind: "message", text: TEXT }, { hold: 60000 })
    await fresh()
    const legacy = (args) => mcp.post({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "counter_listen", arguments: args } }, { "user-agent": UA })
    await legacy({ session })
    let evs = await fresh()
    e = one(evs, "listen", "a listen with something waiting")
    a.ok(e.detail === "at_once" && e.outcome === "started" && e.client === "ua:Claude-User/1.0" && e.era === "", "listen: at once, on the initialize era: the User-Agent's first token only", { e })
    e = one(evs, "woken", "a listen with something waiting")
    a.ok(e.detail === "at_once" && e.count >= 1, "woken: at once", { e })
    await legacy({ session })
    evs = await fresh()
    a.ok(one(evs, "listen", "a listen with nothing waiting").detail === "wait", "listen: a wait")
    e = one(evs, "listen_end", "a listen with nothing waiting")
    a.ok(e.detail === "wait" && e.outcome === "timeout" && e.ms >= 1000, "listen_end: the wait timed out, with how long", { e })

    // ── a listen replaced by a newer one: recorded once, by the newer listen ──
    const older = (await modern("tools/call", { name: "counter_listen", arguments: { session } }, { tasks: true })).json?.result
    ids.push(older?.taskId, (await modern("tools/call", { name: "counter_listen", arguments: { session } }, { tasks: true })).json?.result?.taskId)
    for (let i = 0; i < 2; i++) await modern("tasks/get", { taskId: older.taskId }, { tasks: true })
    evs = await fresh()
    a.equal(evs.map((x) => `${x.step} ${x.detail} ${x.outcome}`), ["listen task started", "listen task started", "listen_end task replaced"], "listen_end: replaced once, by the newer listen; the older task's polls record nothing", { evs })

    // ── errors ──
    const unlisted = await send(`${origin}/apps/unlisted.example.com/s/${session}/event`, { method: "POST", headers: { origin: pageOrigin }, body: "{}" })
    a.equal(unlisted.status, 404, "an unlisted app host on the connector → 404")
    e = one(await fresh(), "page_event", "an unlisted app host")
    a.ok(e.outcome === "unlisted_app" && e.host === "unlisted.example.com" && e.serving === SOCKET, "page_event: unlisted_app, with that host", { e })

    const burst = (await modern("tools/call", { name: "open_counter", arguments: {} })).json?.result?.structuredContent?.session
    ids.push(burst)
    const statuses = []
    for (let i = 0; i < 5; i++) statuses.push((await post(burst, { kind: "action", text: TEXT })).status)
    a.equal(statuses, [200, 200, 200, 200, 429], "the 5th event in a minute → 429")
    evs = (await fresh()).filter((x) => x.step === "page_event")
    a.equal(evs.map((x) => x.outcome), ["stored", "stored", "stored", "stored", "rate_limited"], "page_event: stored ×4, then rate_limited")

    a.equal((await post(session, { kind: "action", text: TEXT }, { origin: "https://evil.example" })).status, 403, "a page event from another origin → 403")
    e = one(await fresh(), "page_event", "a bad page origin")
    a.equal(e.outcome, "csrf_denied", "page_event: csrf_denied")

    const gone = appClient("127.0.0.1:1", relay.url)
    const failed = await gone.modern("tools/call", { name: "open_x", arguments: {} }, { meta: CLIENT })
    a.ok(/manifest didn't load/.test(failed.json?.error?.message ?? ""), "a host that serves no manifest: the open fails", { r: failed.json })
    e = one(await fresh(), "open", "a manifest that doesn't load")
    a.ok(e.outcome === "manifest_failed" && e.door === "app_mcp" && e.host === "127.0.0.1:1" && e.client === "claude-ai/0.1.0", "open: manifest_failed, on /apps/<host>/mcp", { e })
    await gone.modern("secret/method-name", {}, { meta: CLIENT })
    e = one(await fresh(), "request", "an unknown MCP method")
    a.ok(e.detail === "other" && e.outcome === "manifest_failed", "an MCP method the relay doesn't know is recorded as other", { e })

    const forged = "ass." + "A".repeat(60)
    await modern("events/poll", { name: "app.event", arguments: { session: forged }, cursor: null })
    e = one(await fresh(), "events", "app.event with a forged session")
    a.ok(e.detail === "poll" && e.outcome === "Forbidden" && e.host === "(unknown)", "events: poll, Forbidden", { e })
    await modern("events/stream", { name: "app.event", arguments: { session } })
    e = one(await fresh(), "events", "events/stream on a relay without streams")
    a.ok(e.detail === "stream" && e.outcome === "Unsupported" && e.host === counter.host, "events: stream, Unsupported", { e })
    await modern("events/poll", { name: "app.event", arguments: { session }, cursor: null })
    a.equal((await fresh()).length, 0, "a poll that works isn't recorded")

    // ── nothing private ──
    const written = JSON.stringify(await all())
    const leaks = ["secret/method-name", ...ids.filter(Boolean), ...ids.filter(Boolean).map((s) => s.slice(4, 24)), TEXT.slice(0, 17), IP, "secret-ua-marker", SECRET, "ass.", "asl."]
      .filter((s) => written.includes(s))
    a.ok(!leaks.length, "no event holds a session or task id, the page's text, the client's address, the full User-Agent or the secret", { leaks })
  } finally {
    await relay.stop()
    await counter.close()
  }
}
