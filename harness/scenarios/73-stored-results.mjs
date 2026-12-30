// 73-stored-results — results the relay keeps (SQLite-backed session objects):
//   - Prefer: return=link → 200 {result_url, status, content_type, bytes,
//     expires_at}; the URL serves the exact bytes and content type (binary-ish
//     text too), script-capable types downgraded as for any reply;
//   - a result over 256 KiB → a link without asking;
//   - Prefer: respond-async → 202 at once, with Preference-Applied;
//   - a task's result as a link: asked for with the call, ?as=link, or over 256 KiB;
//   - a relay-made task whose app goes away keeps waiting (offline) for the resume;
//   - /mcp: call {async: true} → an MCP task at once; {result: "link"} → a resource_link (protocol 2025-06-18 on;
//     the URL as text only before); a screenshot over 256 KiB still comes back as an image (no automatic link);
//   - a stored result's content-type is capped (502); an app's task id can't be reused (502);
//   - the session's end deletes its stored results;
//   - on disk they are encrypted (what a person answered, a call's result, a linked one); ones an older relay left open are still served.

import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Assert } from "../lib/assert.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { openRawWs, httpGet, killWs, debugState, needsDebug, until } from "../lib/relay.mjs"

const RELAY = process.env.RELAY_URL
// Every byte value up to 0xFF (NUL and control characters included) and a
// character outside the BMP: the stored bytes are this text's UTF-8.
const BIN = Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)).join("") + "🦊"
const BIG = { data: "x".repeat(300 * 1024) }
// A PNG-typed data URL of about 300 KiB: past LINK_OVER_BYTES.
const SHOT = "data:image/png;base64," + "iVBORw0KGgo".padEnd(300 * 1024, "A")

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("73-stored-results")
  const c = openRawWs()
  await c.waitOpen()
  const tools = ["/bin", "/html", "/big", "/hold", "/hang", "/later", "/shot", "/longct"].map((path) => ({ path, description: path }))
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "# stored results", tools })
  const { sessionId } = await c.waitFor((m) => m.type === "register_reply" && m.ok)
  c.send({ type: "mint_agent_token", id: "m1", label: "results" })
  const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
  const held = []  // /hold calls, answered by the test
  c.ws.on("message", (d) => {
    const m = JSON.parse(d.toString())
    if (m.type !== "tool_call") return
    const reply = (r) => c.send({ type: "tool_reply", id: m.id, ...r })
    if (m.path === "/bin") reply({ status: 200, body: BIN, headers: { "content-type": "application/octet-stream" } })
    if (m.path === "/html") reply({ status: 200, body: "<script>alert(1)</script>", headers: { "content-type": "text/html" } })
    if (m.path === "/big") reply({ status: 200, body: BIG })
    if (m.path === "/hold") held.push(m)
    if (m.path === "/later") reply({ status: 202, taskId: "later-1" })
    if (m.path === "/shot") reply({ status: 200, body: { data_url: SHOT } })
    if (m.path === "/longct") reply({ status: 200, body: "x", headers: { "content-type": `text/plain; x=${"y".repeat(400)}` } })
  })
  const call = (path, prefer) => fetch(`${RELAY}/v1/t/${token}${path}`, { method: "POST", body: "{}", headers: prefer ? { prefer } : {} })
  const bytes = async (url) => {
    const r = await fetch(url)
    return { r, buf: Buffer.from(await r.arrayBuffer()) }
  }

  // Prefer: return=link.
  const l1 = await call("/bin", "return=link")
  const link1 = await l1.json()
  a.ok(l1.status === 200 && l1.headers.get("x-as-result") === "link" && l1.headers.get("preference-applied") === "return=link", "return=link → 200, x-as-result: link, Preference-Applied", { status: l1.status, link1 })
  const binBytes = Buffer.from(BIN, "utf8")
  a.ok(link1.result_url?.endsWith(`/v1/t/${token}/_as_results/${link1.result_url.split("/").pop()}`) && link1.status === 200 && link1.content_type === "application/octet-stream" && link1.bytes === binBytes.length, "…{result_url under the link, status, content_type, bytes}", { link1 })
  const ttl = Date.parse(link1.expires_at) - Date.now()
  a.ok(ttl > 23.9 * 3_600_000 && ttl <= 24 * 3_600_000, "…expires_at 24 h out", { expires_at: link1.expires_at })
  const d1 = await bytes(`${RELAY}${new URL(link1.result_url).pathname}`)
  a.ok(d1.r.status === 200 && d1.buf.equals(binBytes), "the URL serves the exact bytes", { status: d1.r.status, got: d1.buf.length, want: binBytes.length })
  a.ok(d1.r.headers.get("content-type") === "application/octet-stream" && d1.r.headers.get("x-content-type-options") === "nosniff" && /sandbox/.test(d1.r.headers.get("content-security-policy") ?? ""), "…with its content type, nosniff and the sandbox CSP", { headers: Object.fromEntries(d1.r.headers) })
  a.ok((await bytes(`${RELAY}${new URL(link1.result_url).pathname}`)).buf.equals(binBytes), "…again: a read result stays")

  const l2 = await (await call("/html", "return=link")).json()
  const d2 = await fetch(`${RELAY}${new URL(l2.result_url).pathname}`)
  a.ok(l2.content_type === "text/plain; charset=utf-8" && d2.headers.get("content-type") === "text/plain; charset=utf-8" && (await d2.text()) === "<script>alert(1)</script>", "an HTML result is served as text/plain", { l2 })

  // Over 256 KiB → a link without asking.
  const l3 = await call("/big")
  const link3 = await l3.json()
  a.ok(l3.headers.get("x-as-result") === "link" && !l3.headers.get("preference-applied") && link3.bytes === JSON.stringify(BIG).length, "a 300 KiB result → a link without asking", { link3 })
  const d3 = await fetch(`${RELAY}${new URL(link3.result_url).pathname}`)
  a.equal(await d3.text(), JSON.stringify(BIG), "…which serves the whole result")
  a.equal((await httpGet(`/v1/t/${token}/_as_results/nosuchresult`)).status, 404, "an unknown result → 404")

  // Prefer: respond-async.
  const t0 = Date.now()
  const r4 = await call("/hold", "respond-async")
  const task4 = await r4.json()
  a.ok(r4.status === 202 && Date.now() - t0 < 2000 && r4.headers.get("preference-applied") === "respond-async" && r4.headers.get("x-as-task") === task4.taskId, "respond-async → 202 at once, Preference-Applied, x-as-task", { status: r4.status, ms: Date.now() - t0, task4 })
  a.equal((await httpGet(`/v1/t/${token}/_as_results/${task4.taskId}`)).status, 404, "a running task has no result URL yet")
  await until(() => held.length === 1, "the app getting the call")
  c.send({ type: "tool_reply", id: held[0].id, status: 200, body: { answer: 42 } })
  await new Promise((r) => setTimeout(r, 200))
  const asLink = await httpGet(`/v1/t/${token}/_as_tasks/${task4.taskId}?as=link`)
  const link4 = JSON.parse(asLink.body)
  a.ok(asLink.headers.get("x-as-result") === "link" && asLink.headers.get("x-as-task-state") === "done" && link4.result_url.endsWith(`/_as_results/${task4.taskId}`), "?as=link → the finished task as a link", { link4 })
  a.equal(await (await fetch(`${RELAY}${new URL(link4.result_url).pathname}`)).json(), { answer: 42 }, "…which serves its result")
  a.equal(JSON.parse((await httpGet(`/v1/t/${token}/_as_tasks/${task4.taskId}`)).body), { answer: 42 }, "without ?as=link the poll gets the result itself")

  // A task asked for as a link, and one over 256 KiB, are answered as links.
  const r5 = await (await call("/hold", "respond-async, return=link")).json()
  await until(() => held.length === 2, "the app getting the second call")
  c.send({ type: "tool_reply", id: held[1].id, status: 200, body: BIN, headers: { "content-type": "application/octet-stream" } })
  await new Promise((r) => setTimeout(r, 200))
  const p5 = await fetch(`${RELAY}/v1/t/${token}/_as_tasks/${r5.taskId}`)
  const link5 = await p5.json()
  a.ok(p5.headers.get("x-as-result") === "link" && link5.bytes === binBytes.length, "a task called with return=link is polled as a link", { link5 })
  a.ok((await bytes(`${RELAY}${new URL(link5.result_url).pathname}`)).buf.equals(binBytes), "…serving the exact bytes")
  a.equal((await call("/later")).status, 202, "the app's own task starts")
  c.send({ type: "task_complete", taskId: "later-1", status: 200, body: BIG })
  await new Promise((r) => setTimeout(r, 300))
  const p6 = await fetch(`${RELAY}/v1/t/${token}/_as_tasks/later-1`)
  a.ok(p6.headers.get("x-as-result") === "link" && (await p6.json()).bytes === JSON.stringify(BIG).length, "an app task's 300 KiB result is polled as a link")
  const again = await call("/later")
  a.ok(again.status === 502 && (await again.json()).error?.code === "protocol_error", "an app's task id already used in the session → 502, not replaced", { status: again.status })
  const lct = await call("/longct", "return=link")
  a.ok(lct.status === 502 && (await lct.json()).error?.code === "protocol_error", "a result with a content-type over 256 characters isn't stored → 502", { status: lct.status })

  // /mcp.
  const mcp = async (method, params, version = "2025-06-18") => (await fetch(`${RELAY}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(version ? { "mcp-protocol-version": version } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json()
  const taskMeta = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }
  const t1 = Date.now()
  const m1 = (await mcp("tools/call", { name: "call", arguments: { link: token, path: "/hold", async: true }, _meta: taskMeta })).result
  a.ok(m1?.resultType === "task" && m1.status === "working" && Date.now() - t1 < 2000, "/mcp call {async: true} → an MCP task at once", { m1 })
  await until(() => held.length === 3, "the app getting the /mcp call")
  c.send({ type: "tool_reply", id: held[2].id, status: 200, body: { via: "mcp" } })
  await new Promise((r) => setTimeout(r, 200))
  const m2 = (await mcp("tasks/get", { taskId: m1?.taskId })).result
  a.ok(m2?.status === "completed" && /"via":"mcp"/.test(m2?.result?.content?.[0]?.text ?? ""), "…completed with the app's reply", { m2 })
  const m3 = (await mcp("tools/call", { name: "call", arguments: { link: token, path: "/bin", result: "link" } })).result
  const rl = m3?.content?.find((x) => x.type === "resource_link")
  a.ok(rl && rl.mimeType === "application/octet-stream" && rl.size === binBytes.length && m3.content[0].text.includes(rl.uri) && !m3.isError, "/mcp call {result: \"link\"} → a resource_link and the URL as text", { m3 })
  a.ok((await bytes(`${RELAY}${new URL(rl.uri).pathname}`)).buf.equals(binBytes), "…whose URL serves the exact bytes")
  const m3old = (await mcp("tools/call", { name: "call", arguments: { link: token, path: "/bin", result: "link" } }, null)).result
  a.ok(m3old && !m3old.content.some((x) => x.type === "resource_link") && /_as_results\//.test(m3old.content[0].text), "…a client without MCP-Protocol-Version (before 2025-06-18) gets the URL as text only", { m3old })
  const m8 = (await mcp("tools/call", { name: "call", arguments: { link: token, path: "/shot" } })).result
  a.ok(m8?.content?.some((x) => x.type === "image" && x.mimeType === "image/png") && !m8.content.some((x) => x.type === "resource_link"), "/mcp: a 300 KiB screenshot comes back as an image, not a link", { types: m8?.content?.map((x) => x.type) })

  // The app goes away while a relay-made task waits for its reply.
  const r7 = await (await call("/hang", "respond-async")).json()
  const before = (await debugState(sessionId)).results
  a.ok(before > 0, "the session holds stored results", { before })
  await killWs(sessionId, { holdMs: 60_000 })
  await c.closed
  const p7 = await httpGet(`/v1/t/${token}/_as_tasks/${r7.taskId}`)
  a.ok(p7.status === 202 && p7.headers.get("x-as-app") === "offline" && p7.headers.get("x-as-task-state") === "pending", "a task whose app went away keeps waiting for the resume (offline)", { status: p7.status, body: p7.body })

  // The session's end deletes them all.
  await killWs(sessionId, { end: true })
  const after = await debugState(sessionId)
  a.ok(!after.session && after.results === null && after.storageKeys.length === 0, "the session's end deletes its stored results", { after })
  a.equal((await httpGet(`/v1/t/${token}/_as_results/${task4.taskId}`)).status, 503, "…and their URLs answer like any ended session")
  await onDisk(a)
}

async function onDisk(a) {
  const state = mkdtempSync(join(tmpdir(), "as-harness-state-"))
  const vars = { DEBUG: "1", RESUME_GRACE_MS: "600000", SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "0", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0" }
  let relay = await bootRelay({ vars, state })
  try {
    const c = openRawWs({ base: relay.url })
    await c.waitOpen()
    c.send({ type: "register", appId: "as_app_anon", agentsMd: "", messages: true, tools: ["/page", "/notify", "/nothing", "/nothing-later"].map((path) => ({ path, description: path })) })
    await c.waitFor((m) => m.type === "register_reply" && m.ok)
    c.send({ type: "messages_read", n: 0, send: true })
    c.send({ type: "mint_agent_token", id: "m", label: "a" })
    const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
    c.ws.on("message", (d) => {
      const m = JSON.parse(d.toString())
      if (m.type === "message" && m.ask) c.send({ type: "task_complete", taskId: m.ask.id, status: 200, body: { answer: "SECRET-ANSWER" } })
      if (m.type !== "tool_call") return
      if (m.path === "/page") c.send({ type: "tool_reply", id: m.id, status: 200, body: "SECRET-PAGE é" })
      if (m.path === "/nothing") c.send({ type: "tool_reply", id: m.id, status: 200 })
      if (m.path === "/nothing-later") {
        c.send({ type: "tool_reply", id: m.id, status: 202, taskId: "empty" })
        setTimeout(() => c.send({ type: "task_complete", taskId: "empty", status: 200 }), 100)
      }
      if (m.path === "/notify") {
        c.send({ type: "tool_reply", id: m.id, status: 202, taskId: "n1" })
        setTimeout(() => c.send({ type: "task_complete", taskId: "n1", status: 200, body: { answer: "SECRET-BUTTON" } }), 100)
      }
    })
    const post = (path, body, headers = {}) => fetch(`${relay.url}/v1/t/${token}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json", ...headers } }).then((r) => r.json())
    const get = async (path) => { const r = await fetch(`${relay.url}/v1/t/${token}${path}`); return { status: r.status, text: await r.text() } }
    const asked = await post("/say", { text: "Which day?", wait: true })
    const kept = await post("/page", {}, { prefer: "return=link" })
    await post("/notify", {})
    const paths = [`/_as_tasks/${asked.taskId}`, `/_as_results/${kept.result_url.split("/").pop()}`, "/_as_tasks/n1"]
    const all = async () => { const got = []; for (const p of paths) got.push(await get(p)); return got }
    await until(async () => (await all()).every((r) => r.status === 200), "the three results")
    const want = ["SECRET-ANSWER", "SECRET-PAGE é", "SECRET-BUTTON"]
    const right = (got) => got.every((r, i) => r.status === 200 && r.text.includes(want[i]))
    a.ok(right(await all()), "an answer, a linked result and a task's, read with the link")
    // Nothing to store: no body at all.
    const none = await post("/nothing", {}, { prefer: "return=link" })
    a.ok(none.bytes === 0 && (await get(`/_as_results/${none.result_url?.split("/").pop()}`)).text === "", "an empty result as a link", { none })
    await post("/nothing-later", {})
    await until(async () => (await get("/_as_tasks/empty")).status === 200, "the empty task")
    const events = await post("/_as_events/poll", { params: { name: "task.completed", cursor: "0" }, task: null })
    a.ok(events.result?.events.some((e) => e.data.task_id === "empty"), "an empty task's end is told like any other", { events })
    await relay.stop()
    const files = () => readdirSync(state, { recursive: true }).map((f) => join(state, f)).filter((f) => statSync(f).isFile())
    const found = files().filter((f) => readFileSync(f).includes("SECRET-"))
    a.equal(found.length, 0, "…none of them is readable on the relay's disk")

    // As an older relay left them: not encrypted, and no column that says so.
    const { DatabaseSync } = await import("node:sqlite")
    let opened = 0
    for (const f of files().filter((f) => f.endsWith(".sqlite"))) {
      const db = new DatabaseSync(f)
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'results'").get()) {
        for (const [i, p] of paths.entries()) opened += db.prepare("UPDATE result_parts SET data = ? WHERE id = ?").run(Buffer.from(want[i]), p.split("/").pop()).changes
        db.exec("ALTER TABLE results DROP COLUMN sealed")
      }
      db.close()
    }
    relay = await bootRelay({ vars, state })
    a.ok(right(await all()) && opened === 3, "ones an older relay stored are still served", { opened })
    c.ws.terminate()
  } finally {
    await relay.stop()
    rmSync(state, { recursive: true, force: true })
  }
}
