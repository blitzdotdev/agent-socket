// 65-mcp — POST /mcp, the MCP way into the same sessions (relay/src/mcp.ts).
// An SDK app offers a POST tool, a GET tool, a tool that reads a header, an
// async tool and one that returns a screenshot-like data URL; an MCP client
// (plain JSON-RPC over fetch) initializes, lists the eight tools, reads
// agents.md and tools.json through the link, calls each tool, polls the async
// one with task_result, and gets images back as image content. Also: bad and
// foreign links, a revoked link, browser pages refused, GET 405, batches,
// notifications, unknown methods. And protocol 2026-07-28: server/discover,
// per-request version and capabilities, the header checks, tasks.

import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { connect } from "@agent-socket/sdk"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

export default async function () {
  const a = new Assert("65-mcp")
  let pending = null
  let seenWhy = null

  const session = await connect({
    appId: "as_app_anon",
    agentsMd: "# MCP e2e\nCall /add with {a, b}.",
    appDescription: "MCP e2e",
    tools: [
      { path: "/add", description: "Adds a and b.", handler: ({ body }) => { const { a: x, b: y } = JSON.parse(body); return { sum: x + y } } },
      { method: "GET", path: "/info", description: "A GET tool.", handler: ({ method }) => ({ method }) },
      { path: "/echo", description: "Echoes the text body and the x-note header.", handler: ({ body, headers }) => { seenWhy = headers["x-note"] ?? null; return { text: body, why: seenWhy } } },
      { path: "/slow", description: "Answers later.", handler: () => { pending = "t-" + Math.random().toString(36).slice(2, 10); return { status: 202, taskId: pending } } },
      { path: "/queued", description: "Its own final reply is a 202 that mentions a taskId.", handler: () => ({ status: 202, body: { taskId: "job-42", queued: true } }) },
      { path: "/shot", description: "A screenshot.", handler: () => ({ data_url: `data:image/png;base64,${PNG}`, format: "png" }) },
      { path: "/native-error", description: "A failure in MCP's tool-result shape, with HTTP 200.", handler: () => ({ content: [{ type: "text", text: "it broke" }], isError: true }) },
      { path: "/native", description: "Answers in MCP's tool-result shape.", handler: () => ({ content: [{ type: "text", text: "line one\nline \"two\"" }, { type: "image", data: PNG, mimeType: "image/png" }], structuredContent: { lines: 2 } }) },
    ],
    baseUrl: RELAY_HTTP,
    autoReconnect: false,
  })
  const link = await session.mintAgentToken({ label: "mcp" })

  let nextId = 1
  const post = (body, headers = {}) => fetch(`${RELAY_HTTP}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) })
  const rpc = async (method, params) => (await post({ jsonrpc: "2.0", id: nextId++, method, params })).json()
  const tool = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args })
    if (r.error) throw new Error(`${name}: JSON-RPC error ${JSON.stringify(r.error)}`)
    return { ...r.result, text: r.result.content.filter((c) => c.type === "text").map((c) => c.text).join("\n"), images: r.result.content.filter((c) => c.type === "image") }
  }

  try {
    // Handshake.
    const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "harness", version: "0" } })
    a.equal([init.result?.protocolVersion, init.result?.serverInfo?.name, !!init.result?.capabilities?.tools], ["2025-06-18", "agent-socket", true], "initialize: version, server, tools capability")
    a.ok(/agents_md/.test(init.result?.instructions ?? ""), "initialize: instructions name the tools")
    const v1125 = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {} })
    a.ok(v1125.result?.protocolVersion === "2025-11-25" && "io.modelcontextprotocol/tasks" in (v1125.result?.capabilities?.extensions ?? {}), "initialize 2025-11-25: kept, and the tasks extension is declared", { r: v1125.result })
    const old = await rpc("initialize", { protocolVersion: "2024-11-05" })
    a.equal(old.result?.protocolVersion, "2024-11-05", "initialize: an older supported version is kept")
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" })
    a.equal(note.status, 202, "a notification → 202, no body")
    const list = await rpc("tools/list", {})
    a.equal(list.result?.tools?.map((t) => t.name), ["link", "say", "read", "agents_md", "tools_json", "call", "task_result", "feedback"], "tools/list: the eight tools")

    // Reading the link, as the full URL and as a bare token.
    const md = await tool("agents_md", { link: link.url })
    a.ok(!md.isError && md.text.startsWith("HTTP 200") && md.text.includes("# MCP e2e"), "agents_md through the full link", { text: md.text.slice(0, 200) })
    const tj = await tool("tools_json", { link: link.token })
    a.ok(!tj.isError && /"\/add"/.test(tj.text) && /"\/shot"/.test(tj.text), "tools_json through the bare token")

    // Calls.
    const add = await tool("call", { link: link.url, path: "/add", body: { a: 2, b: 40 } })
    a.ok(!add.isError && add.text.startsWith("HTTP 200") && /"sum":42/.test(add.text), "call: JSON body → tool result", { text: add.text })
    const info = await tool("call", { link: link.url, path: "/info" })
    a.ok(/"method":"GET"/.test(info.text), "call without method uses the GET from tools.json", { text: info.text })
    const echo = await tool("call", { link: link.url, path: "/echo", body: "plain words", headers: { "x-note": "testing", cookie: "dropped" } })
    a.ok(/"text":"plain words"/.test(echo.text) && seenWhy === "testing", "call: text body and an x-header reach the tool", { text: echo.text, seenWhy })

    const slow = await tool("call", { link: link.url, path: "/slow", body: {} })
    a.ok(slow.text.startsWith("HTTP 202") && slow.text.includes(`task_id "${pending}"`), "call: 202 says to poll task_result with the id", { text: slow.text })
    const still = await tool("task_result", { link: link.url, task_id: pending })
    a.ok(still.text.startsWith("HTTP 202") && !still.isError, "task_result while running → 202")
    session.completeTask(pending, { status: 200, body: { done: true } })
    await new Promise((r) => setTimeout(r, 150))
    const done = await tool("task_result", { link: link.url, task_id: pending })
    a.ok(done.text.startsWith("HTTP 200") && /"done":true/.test(done.text), "task_result after completeTask → the result", { text: done.text })

    // An app that finishes a task with its own 202: a result, not "still running".
    const slow2 = await tool("call", { link: link.url, path: "/slow", body: {} })
    a.ok(/still running/.test(slow2.text), "a call that went async says still running")
    session.completeTask(pending, { status: 202, body: { final: true } })
    await new Promise((r) => setTimeout(r, 150))
    const final202 = await tool("task_result", { link: link.url, task_id: pending })
    a.ok(final202.text.startsWith("HTTP 202") && /"final":true/.test(final202.text) && !/still running/.test(final202.text), "a task finished with status 202 is reported as the result", { text: final202.text })

    // MCP tasks: a client that offers the extension on the call gets a task for
    // a call that is still running, polls tasks/get, and gets the result there.
    const taskMeta = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }
    const quick = await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/add", body: { a: 1, b: 1 } }, _meta: taskMeta })
    a.ok(quick.result && quick.result.resultType !== "task" && /"sum":2/.test(quick.result.content?.[0]?.text ?? ""), "tasks offered, a quick call: the plain result", { r: quick.result })
    const started = await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} }, _meta: taskMeta })
    const t = started.result
    a.ok(t?.resultType === "task" && t.status === "working" && /^as2\./.test(t.taskId ?? "") && t.pollIntervalMs > 0 && t.ttlMs === null && !Number.isNaN(Date.parse(t.createdAt)), "tasks offered, a call still running: a working task", { t })
    const idBytes = Buffer.from(t.taskId.slice(4), "base64url").toString("latin1")
    a.ok(!idBytes.includes(link.token) && !idBytes.includes("as_"), "the task id is sealed: the link token can't be read from it")
    const g1 = await rpc("tasks/get", { taskId: t.taskId })
    a.ok(g1.result?.resultType === "complete" && g1.result.status === "working" && g1.result.taskId === t.taskId, "tasks/get while the app works → working", { r: g1.result })
    session.completeTask(pending, { status: 200, body: { done: "via an MCP task" } })
    await new Promise((r) => setTimeout(r, 150))
    const g2 = await rpc("tasks/get", { taskId: t.taskId })
    a.ok(g2.result?.status === "completed" && /via an MCP task/.test(g2.result.result?.content?.[0]?.text ?? "") && g2.result.result?.isError === false, "tasks/get after the app finishes → completed, with the tool result", { r: g2.result })
    const g3 = await rpc("tasks/get", { taskId: t.taskId })
    a.ok(g3.result?.status === "completed" && /via an MCP task/.test(g3.result.result?.content?.[0]?.text ?? ""), "a second tasks/get still has the result (kept, not read once)", { r: g3.result ?? g3.error })
    const cancel = await rpc("tasks/cancel", { taskId: t.taskId })
    a.ok(cancel.error && /can't cancel/.test(cancel.error.message), "tasks/cancel → an error saying the call can't be stopped from here", { r: cancel })
    a.equal((await rpc("tasks/get", { taskId: "as2." + "A".repeat(60) })).error?.code, -32602, "tasks/get of a forged task id → -32602")
    // A link-task id sealed the way PR #5's build did (no associated data) still opens. Needs the harness relay's
    // known MCP_TASK_SECRET, so only against a local relay.
    if (RELAY_IS_LOCAL) {
      await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} }, _meta: taskMeta })
      const legacyKey = await crypto.subtle.importKey("raw", await crypto.subtle.digest("SHA-256", new TextEncoder().encode("agent-socket mcp task id\nharness-only-mcp-task-secret")), "AES-GCM", false, ["encrypt"])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, legacyKey, new TextEncoder().encode(JSON.stringify([link.token, pending, Date.now()]))))
      const legacyId = "as2." + Buffer.from([...iv, ...ct]).toString("base64url")
      a.equal((await rpc("tasks/get", { taskId: legacyId })).result?.status, "working", "a link-task id from before the kind was sealed in (PR #5's build) still opens")
      session.completeTask(pending, { status: 200, body: { done: "legacy id" } })
      await new Promise((r) => setTimeout(r, 150))
      a.ok(/legacy id/.test((await rpc("tasks/get", { taskId: legacyId })).result?.result?.content?.[0]?.text ?? ""), "… and completes with the result")
    }
    // An app that finishes with its own 202: completed, with its body (not "working").
    const t2 = (await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} }, _meta: taskMeta })).result
    session.completeTask(pending, { status: 202, body: { final: "a 202 result" } })
    await new Promise((r) => setTimeout(r, 150))
    const f202 = await rpc("tasks/get", { taskId: t2.taskId })
    a.ok(f202.result?.status === "completed" && /a 202 result/.test(f202.result.result?.content?.[0]?.text ?? ""), "a task finished with the app's own 202 → completed with its body", { r: f202.result })
    // …and with the app's own 404: the result, not "task gone".
    const t404 = (await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} }, _meta: taskMeta })).result
    session.completeTask(pending, { status: 404, body: { missing: "the app's own 404" } })
    await new Promise((r) => setTimeout(r, 150))
    const f404 = await rpc("tasks/get", { taskId: t404.taskId })
    a.ok(f404.result?.status === "completed" && /the app's own 404/.test(f404.result.result?.content?.[0]?.text ?? ""), "a task finished with the app's own 404 → completed with its body, not 'task gone'", { r: f404 })
    // A tool whose own reply is a 202 mentioning a taskId stays a plain result.
    const q = await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/queued", body: {} }, _meta: taskMeta })
    a.ok(q.result && q.result.resultType !== "task" && /job-42/.test(q.result.content?.[0]?.text ?? ""), "an app's own 202 with a taskId in its body is not taken for an async start", { r: q.result })
    // One more running task, polled after the link is revoked (below).
    var t3 = (await rpc("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} }, _meta: taskMeta })).result
    const plain = await tool("call", { link: link.url, path: "/slow", body: {} })
    a.ok(plain.text.startsWith("HTTP 202") && /task_result/.test(plain.text), "no tasks offered: the 202 text as before", { text: plain.text })
    session.completeTask(pending, { status: 200, body: { ok: true } })

    // Protocol 2026-07-28: no initialize; each request names its version and
    // the client's capabilities in _meta, the headers match the body, results
    // carry resultType. Clients offer MCP tasks this way (claude.ai did only here).
    const MODERN = "2026-07-28"
    const VERSION_KEY = "io.modelcontextprotocol/protocolVersion"
    const modern = (method, params = {}, { headers = {}, meta = {}, id = nextId++ } = {}) => {
      const h = { "mcp-protocol-version": MODERN, "mcp-method": method, ...(method === "tools/call" ? { "mcp-name": params.name } : {}) }
      return post({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params: { ...params, _meta: { [VERSION_KEY]: MODERN, ...meta } } }, { ...h, ...headers })
    }
    const mjson = async (res) => ({ status: res.status, body: await res.json().catch(() => null) })
    const disc = await mjson(await modern("server/discover"))
    const d = disc.body?.result
    a.ok(disc.status === 200 && d?.resultType === "complete" && d.supportedVersions?.[0] === MODERN && d.supportedVersions.includes("2025-11-25") &&
      "io.modelcontextprotocol/tasks" in (d.capabilities?.extensions ?? {}) && d._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "agent-socket" && /agents_md/.test(d.instructions ?? "") && d.ttlMs > 0,
      "2026-07-28 server/discover: both eras, tools, the tasks extension, server info, instructions, a cache hint", { r: disc })
    const mlist = (await mjson(await modern("tools/list"))).body?.result
    a.ok(mlist?.resultType === "complete" && mlist.tools?.length === 8, "2026-07-28 tools/list: resultType complete, the eight tools", { r: mlist })
    a.equal((await mjson(await modern("ping"))).body?.result?.resultType, "complete", "2026-07-28 ping: resultType complete")
    const mquick = (await mjson(await modern("tools/call", { name: "call", arguments: { link: link.url, path: "/add", body: { a: 2, b: 3 } } }, { meta: taskMeta }))).body?.result
    a.ok(mquick?.resultType === "complete" && /"sum":5/.test(mquick.content?.[0]?.text ?? ""), "2026-07-28, tasks offered, a quick call: a complete result", { r: mquick })
    const mstart = (await mjson(await modern("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} } }, { meta: taskMeta }))).body?.result
    a.ok(mstart?.resultType === "task" && mstart.status === "working" && /^as2\./.test(mstart.taskId ?? ""), "2026-07-28, tasks offered, a call still running: a working task", { r: mstart })
    const mg1 = (await mjson(await modern("tasks/get", { taskId: mstart?.taskId }))).body?.result
    a.ok(mg1?.resultType === "complete" && mg1.status === "working", "2026-07-28 tasks/get while the app works → working", { r: mg1 })
    session.completeTask(pending, { status: 200, body: { done: "via a 2026-07-28 task" } })
    await new Promise((r) => setTimeout(r, 150))
    const mg2 = (await mjson(await modern("tasks/get", { taskId: mstart?.taskId }))).body?.result
    a.ok(mg2?.status === "completed" && /via a 2026-07-28 task/.test(mg2.result?.content?.[0]?.text ?? ""), "2026-07-28 tasks/get after the app finishes → completed, with the tool result", { r: mg2 })
    const mcancel = await mjson(await modern("tasks/cancel", { taskId: mstart?.taskId }))
    a.ok(mcancel.status === 200 && mcancel.body?.error?.code === -32601 && /can't cancel/.test(mcancel.body.error.message ?? ""), "2026-07-28 tasks/cancel → 200 with an error saying it can't be stopped (not 404: the method exists)", { r: mcancel })
    const mplain = (await mjson(await modern("tools/call", { name: "call", arguments: { link: link.url, path: "/slow", body: {} } }))).body?.result
    a.ok(mplain?.resultType === "complete" && /^HTTP 202/.test(mplain.content?.[0]?.text ?? ""), "2026-07-28, no tasks offered: the 202 text, resultType complete", { r: mplain })
    session.completeTask(pending, { status: 200, body: { ok: true } })
    const enc = (await mjson(await modern("tools/call", { name: "call", arguments: { link: link.url, path: "/add", body: { a: 1, b: 2 } } }, { headers: { "mcp-name": "=?base64?" + btoa("call") + "?=" } }))).body?.result
    a.ok(/"sum":3/.test(enc?.content?.[0]?.text ?? ""), "2026-07-28: an Mcp-Name in the =?base64?…?= form is decoded", { r: enc })
    for (const [why, opts] of [
      ["Mcp-Method differs", { headers: { "mcp-method": "tools/call" } }],
      ["MCP-Protocol-Version differs", { headers: { "mcp-protocol-version": "2025-11-25" } }],
    ]) {
      const r = await mjson(await modern("tools/list", {}, opts))
      a.ok(r.status === 400 && r.body?.error?.code === -32020, `2026-07-28: ${why} → 400, -32020`, { r })
    }
    const noName = await mjson(await modern("tools/call", { name: "call", arguments: { link: link.url, path: "/add", body: { a: 1, b: 1 } } }, { headers: { "mcp-name": "agents_md" } }))
    a.ok(noName.status === 400 && noName.body?.error?.code === -32020, "2026-07-28: an Mcp-Name that isn't the tool → 400, -32020", { r: noName })
    const future = await mjson(await post({ jsonrpc: "2.0", id: nextId++, method: "tools/list", params: { _meta: { [VERSION_KEY]: "2099-01-01" } } }, { "mcp-protocol-version": "2099-01-01", "mcp-method": "tools/list" }))
    a.ok(future.status === 400 && future.body?.error?.code === -32022 && future.body.error.data?.supported?.includes(MODERN), "a version this relay doesn't speak → 400, -32022 with the supported list", { r: future })
    const munknown = await mjson(await modern("resources/list"))
    a.ok(munknown.status === 404 && munknown.body?.error?.code === -32601, "2026-07-28: an unknown method → 404, -32601", { r: munknown })
    a.equal((await modern("notifications/whatever", {}, { id: null })).status, 202, "2026-07-28: a notification → 202")
    const mbatch = await mjson(await post([{ jsonrpc: "2.0", id: "m", method: "ping", params: { _meta: { [VERSION_KEY]: MODERN } } }]))
    a.ok(mbatch.status === 400 && mbatch.body?.error?.code === -32600, "2026-07-28: a batch → 400, -32600", { r: mbatch })

    const shot = await tool("call", { link: link.url, path: "/shot" })
    a.ok(shot.images.length === 1 && shot.images[0].mimeType === "image/png" && shot.images[0].data === PNG && shot.text.includes("[image 1, attached]") && !shot.text.includes(PNG),
      "a data-URL screenshot comes back as image content, not base64 text", { text: shot.text, images: shot.images.length })
    const native = await tool("call", { link: link.url, path: "/native" })
    a.ok(native.text === 'HTTP 200\nline one\nline "two"' && native.images.length === 1 && native.images[0].data === PNG && !native.isError,
      "a reply in MCP's tool-result shape: its text as text (not JSON), its image as an image", { text: native.text, images: native.images.length })
    a.equal(native.structuredContent, { lines: 2 }, "…and its structuredContent is kept")
    const nativeErr = await tool("call", { link: link.url, path: "/native-error" })
    a.ok(nativeErr.isError === true && nativeErr.text === "HTTP 200\nit broke", "a native reply's isError: true is kept", { r: nativeErr })

    // Errors come back as tool errors.
    const missing = await tool("call", { link: link.url, path: "/nope", body: {} })
    a.ok(missing.isError && missing.text.startsWith("HTTP 404"), "unknown tool path → isError with the relay's 404", { text: missing.text })
    const bad = await tool("agents_md", { link: "https://example.com/hello" })
    a.ok(bad.isError && /isn't an Agent Socket link/.test(bad.text), "a non-link URL → isError")
    const foreign = await tool("agents_md", { link: link.url.replace(new URL(RELAY_HTTP).host, "relay.example.org") })
    a.ok(foreign.isError && /another relay \(relay\.example\.org\)/.test(foreign.text), "a link on another relay → isError naming it", { text: foreign.text })
    if (RELAY_IS_LOCAL) {   // against agentsocket.dev itself the link is its own
      const hosted = await tool("agents_md", { link: `https://agentsocket.dev/v1/t/${link.token}/agents.md` })
      a.ok(hosted.isError && /another relay \(agentsocket\.dev\)/.test(hosted.text), "a self-hosted relay refuses an agentsocket.dev link, naming it", { text: hosted.text })
    }
    const internal = await tool("call", { link: link.url, path: "/_as_tasks/x" })
    a.ok(internal.isError && /path must be/.test(internal.text), "internal paths can't be called")
    // A path must stay inside the link: ".." (also as %2e, or with "\\") would
    // leave /v1/t/<token> and reach other routes, /mcp itself included.
    for (const path of ["/x/../../../../mcp", "/x/%2e%2e/%2e%2e/%2e%2e/mcp", "/x\\..\\..\\..\\mcp", "/./add", "/x/../add"]) {
      const esc = await tool("call", { link: link.url, path, method: "POST", body: { jsonrpc: "2.0", id: 1, method: "tools/list" } })
      a.ok(esc.isError && /path must be/.test(esc.text) && !/HTTP /.test(esc.text), `a path that leaves the link is refused: ${path}`, { text: esc.text.slice(0, 200) })
    }
    // A method outside GET/POST/PUT/PATCH/DELETE is a tool error, and it
    // doesn't take the rest of a batch down with it.
    const trace = await tool("call", { link: link.url, path: "/add", method: "TRACE", body: {} })
    a.ok(trace.isError && /method must be one of/.test(trace.text), "method TRACE → isError naming the allowed methods", { text: trace.text })
    const mixed = await post([
      { jsonrpc: "2.0", id: "bad", method: "tools/call", params: { name: "call", arguments: { link: link.url, path: "/add", method: "GE T", body: {} } } },
      { jsonrpc: "2.0", id: "ok", method: "ping" },
    ])
    const mixedBody = mixed.status === 200 ? await mixed.json() : null
    a.ok(Array.isArray(mixedBody) && mixedBody.length === 2 && mixedBody[0].result?.isError && mixedBody[1].id === "ok" && mixedBody[1].result,
      "a batch with a bad method still answers every message", { status: mixed.status, body: mixedBody })
    await session.revokeAgentToken(link.token)
    const afterRevoke = await rpc("tasks/get", { taskId: t3.taskId })
    a.ok(afterRevoke.result?.status === "completed" && afterRevoke.result.result?.isError === true && /HTTP 401/.test(afterRevoke.result.result?.content?.[0]?.text ?? ""), "a task polled after its link is revoked → completed with the 401 as an error result", { r: afterRevoke.result ?? afterRevoke.error })
    const revoked = await tool("agents_md", { link: link.url })
    a.ok(revoked.isError && revoked.text.startsWith("HTTP 401"), "a revoked link → isError 401", { text: revoked.text })

    // Protocol edges.
    a.equal((await rpc("tools/call", { name: "nope", arguments: {} })).error?.code, -32602, "unknown tool → -32602")
    a.equal((await rpc("resources/list", {})).error?.code, -32601, "unknown method → -32601")
    const batch = await (await post([{ jsonrpc: "2.0", id: "x", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "y", method: "tools/list" }])).json()
    a.ok(Array.isArray(batch) && batch.length === 2 && batch[0].id === "x" && batch[1].result?.tools?.length === 8, "a batch answers its requests, not its notifications")
    const junk = await (await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", body: "{nope" })).json()
    a.equal(junk.error?.code, -32700, "a body that isn't JSON → -32700")
    a.equal((await fetch(`${RELAY_HTTP}/mcp`)).status, 405, "GET /mcp → 405")
    const huge = await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(1024 * 1024) } }) })
    a.ok(huge.status === 413 && (await huge.json()).error?.code === -32600, "a body over 1 MiB → 413, not parsed")
    const browser = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "sec-fetch-site": "cross-site" })
    a.equal(browser.status, 403, "a browser page (Sec-Fetch-Site: cross-site) → 403")
  } finally {
    await session.close()
  }

  // A task polled after its session ended: an error result, not a crash.
  let pending2 = null
  const s2 = await connect({ appId: "as_app_anon", agentsMd: "# ended", baseUrl: RELAY_HTTP, autoReconnect: false,
    tools: [{ path: "/slow", description: "Answers later.", handler: () => { pending2 = "e-" + Math.random().toString(36).slice(2, 10); return { status: 202, taskId: pending2 } } }] })
  const link2 = await s2.mintAgentToken({ label: "ended" })
  const taskMeta2 = { "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/tasks": {} } } }
  const r2 = await (await post({ jsonrpc: "2.0", id: 900, method: "tools/call", params: { name: "call", arguments: { link: link2.url, path: "/slow", body: {} }, _meta: taskMeta2 } })).json()
  await s2.close()
  await new Promise((r) => setTimeout(r, 300))
  const ended = await (await post({ jsonrpc: "2.0", id: 901, method: "tasks/get", params: { taskId: r2.result?.taskId } })).json()
  a.ok(ended.result?.status === "completed" && ended.result.result?.isError === true && /HTTP 503/.test(ended.result.result?.content?.[0]?.text ?? ""), "a task polled after its session ended → completed with the 503 as an error result", { r: ended.result ?? ended.error })
  return a
}
