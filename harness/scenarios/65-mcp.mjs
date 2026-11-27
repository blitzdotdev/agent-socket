// 65-mcp — POST /mcp, the MCP way into the same sessions (relay/src/mcp.ts).
// An SDK app offers a POST tool, a GET tool, a tool that reads a header, an
// async tool and one that returns a screenshot-like data URL; an MCP client
// (plain JSON-RPC over fetch) initializes, lists the four tools, reads
// agents.md and tools.json through the link, calls each tool, polls the async
// one with task_result, and gets images back as image content. Also: bad and
// foreign links, a revoked link, browser pages refused, GET 405, batches,
// notifications, unknown methods.

import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP } from "../lib/relay.mjs"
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
      { path: "/echo", description: "Echoes the text body and the x-why header.", handler: ({ body, headers }) => { seenWhy = headers["x-why"] ?? null; return { text: body, why: seenWhy } } },
      { path: "/slow", description: "Answers later.", handler: () => { pending = "t-" + Math.random().toString(36).slice(2, 10); return { status: 202, taskId: pending } } },
      { path: "/shot", description: "A screenshot.", handler: () => ({ data_url: `data:image/png;base64,${PNG}`, format: "png" }) },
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
    const old = await rpc("initialize", { protocolVersion: "2024-11-05" })
    a.equal(old.result?.protocolVersion, "2024-11-05", "initialize: an older supported version is kept")
    const note = await post({ jsonrpc: "2.0", method: "notifications/initialized" })
    a.equal(note.status, 202, "a notification → 202, no body")
    const list = await rpc("tools/list", {})
    a.equal(list.result?.tools?.map((t) => t.name), ["agents_md", "tools_json", "call", "task_result"], "tools/list: the four tools")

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
    const echo = await tool("call", { link: link.url, path: "/echo", body: "plain words", headers: { "x-why": "testing", cookie: "dropped" } })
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

    const shot = await tool("call", { link: link.url, path: "/shot" })
    a.ok(shot.images.length === 1 && shot.images[0].mimeType === "image/png" && shot.images[0].data === PNG && shot.text.includes("[image 1, attached]") && !shot.text.includes(PNG),
      "a data-URL screenshot comes back as image content, not base64 text", { text: shot.text, images: shot.images.length })

    // Errors come back as tool errors.
    const missing = await tool("call", { link: link.url, path: "/nope", body: {} })
    a.ok(missing.isError && missing.text.startsWith("HTTP 404"), "unknown tool path → isError with the relay's 404", { text: missing.text })
    const bad = await tool("agents_md", { link: "https://example.com/hello" })
    a.ok(bad.isError && /isn't an Agent Socket link/.test(bad.text), "a non-link URL → isError")
    const foreign = await tool("agents_md", { link: link.url.replace(new URL(RELAY_HTTP).host, "relay.example.org") })
    a.ok(foreign.isError && /another relay \(relay\.example\.org\)/.test(foreign.text), "a link on another relay → isError naming it", { text: foreign.text })
    const hosted = await tool("agents_md", { link: `https://agentsocket.dev/v1/t/${link.token}/agents.md` })
    a.ok(hosted.isError && /another relay \(agentsocket\.dev\)/.test(hosted.text), "a self-hosted relay refuses an agentsocket.dev link, naming it", { text: hosted.text })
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
    const revoked = await tool("agents_md", { link: link.url })
    a.ok(revoked.isError && revoked.text.startsWith("HTTP 401"), "a revoked link → isError 401", { text: revoked.text })

    // Protocol edges.
    a.equal((await rpc("tools/call", { name: "nope", arguments: {} })).error?.code, -32602, "unknown tool → -32602")
    a.equal((await rpc("resources/list", {})).error?.code, -32601, "unknown method → -32601")
    const batch = await (await post([{ jsonrpc: "2.0", id: "x", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: "y", method: "tools/list" }])).json()
    a.ok(Array.isArray(batch) && batch.length === 2 && batch[0].id === "x" && batch[1].result?.tools?.length === 4, "a batch answers its requests, not its notifications")
    const junk = await (await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", body: "{nope" })).json()
    a.equal(junk.error?.code, -32700, "a body that isn't JSON → -32700")
    a.equal((await fetch(`${RELAY_HTTP}/mcp`)).status, 405, "GET /mcp → 405")
    const browser = await post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "sec-fetch-site": "cross-site" })
    a.equal(browser.status, 403, "a browser page (Sec-Fetch-Site: cross-site) → 403")
  } finally {
    await session.close()
  }
  return a
}
