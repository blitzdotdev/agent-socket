// 82-connector-domains — an app owner's hostname serving their apps' MCP
// connector from the relay (relay/src/connectors.ts). wrangler dev routes any
// Host to the Worker and builds the request's URL from it, so a request for
// http://socket.example.test reaches the Worker as it would through Cloudflare
// for SaaS (over http here, https there); viaHost sends it.
//   A  CONNECTOR_DOMAINS=on with a CONNECTORS_JSON of two hostnames for the
//      example app, one without integrity and one with, and the app also
//      approved on the relay's own /mcp:
//      - a listed hostname's /mcp is its apps' door only: their tools to a UI
//        client, no link tools, no feedback, no task.completed;
//      - the card's page domain derives from https?://<hostname>/mcp, and the loader,
//        the runtime, the events and the CSP name that host; the script is
//        pinned only with integrity;
//      - open → listen task → a page event from the hostname's page origin → tasks/get;
//      - sessions and listen tasks don't cross between the hostname, the other
//        hostname and the relay's own host, nor do page origins;
//      - everything else on the hostname is 404 (/, the site's files, /v1/*,
//        /apps/<host>/mcp), and so is an unlisted host; the relay's own host is
//        as before (the site, runtime.js with its headers, /mcp, 404s).
//   B  a CONNECTORS_JSON that isn't valid: the relay's own host works, every
//      foreign host answers 500 with why.
//   The main relay (CONNECTOR_DOMAINS unset, as a self-hosted relay): any host
//   is the relay itself, as before.

import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay, freePort } from "../lib/boot.mjs"
import { serveApp, mcpClient, postEvent, sessionState, sandboxOrigin, uiMeta, textOf, viaHost } from "../lib/apps.mjs"
import { mcp as evMcp } from "../lib/events.mjs"

const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")
const VARS = { DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1", HEARTBEAT_TIMEOUT_MS: "300000" }
const SOCKET = "socket.example.test", PINNED = "pinned.example.test", OTHER = "other.example.test"
const names = (r) => (r?.json?.result?.tools ?? []).map((t) => t.name)
const sri = (bytes) => "sha384-" + createHash("sha384").update(bytes).digest("base64")

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relays" }
  const a = new Assert("82-connector-domains")
  const counter = await serveApp({ dir: EXAMPLE })
  const integrity = sri(fs.readFileSync(path.join(EXAMPLE, "app.js")))
  const connectors = [
    { hostname: SOCKET, title: "Counter Co", apps: [{ name: "counter", host: counter.host }] },
    { hostname: PINNED, apps: [{ name: "counter", host: counter.host, integrity }] },
  ]
  const boot = async (vars) => bootRelay({ vars: { ...VARS, ...vars }, port: await freePort(), inspectorPort: await freePort() })
  const [A, B, C] = await Promise.all([
    boot({ CONNECTOR_DOMAINS: "on", CONNECTORS_JSON: JSON.stringify(connectors), APPS_JSON: JSON.stringify([{ name: "counter", host: counter.host, integrity }]) }),
    boot({ CONNECTOR_DOMAINS: "on", CONNECTORS_JSON: JSON.stringify([{ hostname: "agentsocket.dev", apps: [{ name: "counter", host: "counter.example.com" }] }]) }),
    // A hostname under the relay's domains: its route would take another Worker's Custom Domain (registry., mail.).
    boot({ CONNECTOR_DOMAINS: "on", CONNECTORS_JSON: JSON.stringify([{ hostname: "registry.agentsocket.dev", apps: [{ name: "counter", host: "counter.example.com" }] }]) }),
  ])
  const send = viaHost(A.url)
  const at = (host) => `http://${host}`
  const get = (host, p, init) => send(`${at(host)}${p}`, init)

  try {
    // ── A: the hostname's /mcp is its apps' door only ──
    const mcp = mcpClient(`${at(SOCKET)}/mcp`, send)
    a.equal(names(await mcp.modern("tools/list", {}, { meta: uiMeta() })), ["feedback", "open_counter", "counter_listen"], "a listed hostname's /mcp lists its app and a feedback tool to a UI client, and no link tools")
    // The name a chat shows for the connector: the entry's title, else the hostname (never "Agent Socket").
    const info = async (host) => (await mcpClient(`${at(host)}/mcp`, send).legacy("initialize", { protocolVersion: "2025-06-18", capabilities: {} }))?.result?.serverInfo
    const titled = await info(SOCKET), plain = await info(PINNED)
    a.ok(titled?.title === "Counter Co" && titled.name === SOCKET && plain?.title === PINNED, "its server name is the entry's title, else the hostname", { titled, plain })
    a.equal(names(await mcp.modern("tools/list")), ["feedback"], "…and to a client that doesn't show MCP Apps only the feedback tool (so it can say so)")
    a.equal((await mcp.modern("tools/call", { name: "agents_md", arguments: { link: "x" } }, { meta: uiMeta() })).json?.error?.code, -32602, "…agents_md is an unknown tool there")
    // Feedback on a connector domain: kept about its apps (it serves no /v1/feedback of its own).
    const fb = (await mcp.modern("tools/call", { name: "feedback", arguments: { text: "the counter's reset didn't work" } }, { meta: uiMeta() })).json?.result
    const row = (await (await fetch(`${A.url}/_debug/feedback`)).json())[0]
    a.ok(fb && !fb.isError && /HTTP 201/.test(fb.content?.[0]?.text ?? "") && row?.text === "the counter's reset didn't work" && row.app === `${SOCKET}: counter`,
      "…feedback there is kept, about the hostname's apps", { fb, row })
    a.equal((await mcp.modern("events/list", {}, { meta: uiMeta() })).json?.result?.events?.map((e) => e.name), ["app.event"], "…its events are app.event only (no task.completed)")

    // ── A: the card names the hostname ──
    const read = async (client) => (await client.modern("resources/read", { uri: "ui://counter/app" }, { meta: uiMeta() })).json?.result?.contents?.[0]
    const card = await read(mcp)
    const origin = at(SOCKET)
    a.ok(card?._meta?.ui?.domain === sandboxOrigin(`${origin}/mcp`).slice(8), "the card's page domain derives from the hostname's /mcp URL", { domain: card?._meta?.ui?.domain })
    a.equal(card._meta.ui.csp, { connectDomains: [origin], resourceDomains: [counter.origin, origin] }, "its CSP names the hostname as the relay")
    a.ok(card.text.includes(`relay: "${origin}"`) && card.text.includes(`src="${origin}/apps/runtime.js"`) && card.text.includes(`src="${counter.origin}/app.js"`),
      "the loader's relay and runtime are on the hostname; without integrity it loads the app's script as is", { text: card.text.slice(0, 900) })
    const pinnedCard = await read(mcpClient(`${at(PINNED)}/mcp`, send))
    a.ok(pinnedCard?.text.includes(`src="${at(PINNED)}/apps/${counter.host}/script.js"`), "with integrity, the loader loads the hostname's pinned script")
    const pin = await get(PINNED, `/apps/${counter.host}/script.js`)
    a.ok(pin.status === 200 && (await pin.text()).includes(`s.integrity = "${integrity}"`), "…which pins the listed hash")
    a.equal((await get(SOCKET, `/apps/${counter.host}/script.js`)).status, 404, "no pinned script for an app listed without integrity")

    // ── A: open → listen → a page event from the hostname's page origin ──
    const opened = await mcp.call("open_counter", { start: 1 }, { meta: uiMeta() })
    const session = opened.structuredContent?.session
    a.ok(/^ass\./.test(session) && opened.structuredContent.events === `${origin}/apps/${counter.host}/s/${session}`, "open_counter: a session whose page endpoints are on the hostname", { sc: opened.structuredContent })
    const task = await mcp.call("counter_listen", { session }, { meta: uiMeta({ tasks: true }) })
    a.ok(task.resultType === "task" && task.status === "working", "counter_listen: a working task", { task })
    const pageOrigin = sandboxOrigin(`${origin}/mcp`)
    const ownOrigin = sandboxOrigin(`${A.url}/mcp`)
    const ev = (s, o, host = SOCKET, base = at(host)) => postEvent(counter.host, s, { kind: "opened", text: "The person opened Counter." }, { base, origin: o, send: base === A.url ? fetch : send })
    a.equal((await ev(session, ownOrigin)).status, 403, "a page event from the relay's own /mcp page origin is refused on the hostname")
    const ok = await ev(session, pageOrigin)
    a.ok(ok.status === 200 && ok.json?.listening === true, "a page event from the hostname's page origin is taken, and the agent was listening", { ok })
    const done = (await mcp.modern("tasks/get", { taskId: task.taskId }, { meta: uiMeta({ tasks: true }) })).json?.result
    a.ok(done?.status === "completed" && /opened: The person opened Counter\./.test(textOf(done.result)), "tasks/get completes with the event", { done })
    a.equal((await sessionState(counter.host, session, { base: origin, origin: pageOrigin, send })).json, { listening: false, tab: null }, "state from the hostname's page origin: not listening, no tab")

    // ── A: nothing crosses hosts ──
    const own = mcpClient(`${A.url}/mcp`)
    const ownSession = (await own.call("open_counter", {}, { meta: uiMeta() })).structuredContent.session
    const ownTask = await own.call("counter_listen", { session: ownSession }, { meta: uiMeta({ tasks: true }) })
    a.equal((await ev(ownSession, pageOrigin)).status, 404, "a session opened on the relay's own /mcp is no session on the hostname")
    a.equal((await ev(session, ownOrigin, null, A.url)).status, 404, "the hostname's session is no session on the relay's own host")
    a.equal((await ev(session, sandboxOrigin(`${at(PINNED)}/mcp`), PINNED)).status, 404, "…nor on another listed hostname")
    a.ok((await own.call("counter_listen", { session }, { meta: uiMeta() })).isError, "the relay's own /mcp won't listen to the hostname's session")
    a.ok((await mcp.call("counter_listen", { session: ownSession }, { meta: uiMeta() })).isError, "…nor the hostname's /mcp to the relay's")
    a.equal((await own.modern("tasks/get", { taskId: task.taskId }, { meta: uiMeta() })).json?.error?.code, -32602, "the hostname's listen task is unknown on the relay's own /mcp")
    a.equal((await mcp.modern("tasks/get", { taskId: ownTask.taskId }, { meta: uiMeta() })).json?.error?.code, -32602, "…and the relay's on the hostname")
    a.equal((await mcp.modern("events/poll", { name: "app.event", arguments: { session: ownSession }, cursor: null }, { meta: uiMeta() })).json?.error?.code, -32024, "app.event on the hostname refuses the relay's session")

    // ── A: nothing else on the hostname, nor on an unlisted host ──
    for (const p of ["/", "/privacy", "/llms.txt", "/index.html", "/assets/hero.js", "/fonts/Inter.woff2", "/download", "/v1/_ws", "/v1/t/as_00000000_0000000000000000000000/agents.md", `/apps/${counter.host}/mcp`, "/apps/127.0.0.1:1/script.js"]) {
      const r = await get(SOCKET, p)
      a.ok(r.status === 404 && !/<html/i.test(await r.text()), `on the hostname, ${p} → 404 (not the site)`, { status: r.status })
    }
    a.equal((await get(SOCKET, "/v1/feedback", { method: "POST", body: "hi" })).status, 404, "on the hostname, POST /v1/feedback → 404")
    const rt = await get(SOCKET, "/apps/runtime.js")
    a.ok(rt.status === 200 && /javascript/.test(rt.headers.get("content-type")) && rt.headers.get("cache-control") === "no-cache", "the hostname serves /apps/runtime.js, revalidated on each open", { status: rt.status, cc: rt.headers.get("cache-control") })
    for (const p of ["/", "/mcp", "/apps/runtime.js"]) a.equal((await get(OTHER, p, p === "/mcp" ? { method: "POST", body: "{}" } : {})).status, 404, `an unlisted host: ${p} → 404`)

    // ── A: the relay's own host is as before ──
    const home = await fetch(`${A.url}/`)
    a.ok(home.status === 200 && /<html/i.test(await home.text()) && home.headers.get("x-frame-options") === "DENY", "the relay's own host serves the site, with its _headers")
    a.equal((await fetch(`${A.url}/privacy`)).status, 200, "…and /privacy")
    const ownRt = await fetch(`${A.url}/apps/runtime.js`)
    a.ok(ownRt.status === 200 && ownRt.headers.get("cache-control") === "no-cache" && ownRt.headers.get("access-control-allow-origin") === "*", "…and /apps/runtime.js with its headers")
    const miss = await fetch(`${A.url}/no-such-route`)
    a.ok(miss.status === 404 && (await miss.json().catch(() => null))?.error?.message === "no route", "…and 404 no route for anything else")
    a.equal(names(await own.modern("tools/list", {}, { meta: uiMeta() })), ["link", "say", "read", "agents_md", "tools_json", "call", "task_result", "feedback", "open_counter", "counter_listen"], "…and its /mcp has the link tools and the approved app")

    // ── B: an invalid CONNECTORS_JSON turns off connector domains only ──
    const bad = await viaHost(B.url)(`${at(SOCKET)}/mcp`, { method: "POST", body: "{}" })
    a.ok(bad.status === 500 && /connector list is invalid.*agentsocket\.dev is one of the relay's own hosts/.test((await bad.json()).error?.message), "an invalid CONNECTORS_JSON: a foreign host gets 500 with why")
    a.equal((await fetch(`${B.url}/`)).status, 200, "…while the relay's own host serves the site")
    a.equal(names(await mcpClient(`${B.url}/mcp`).modern("tools/list")), ["link", "say", "read", "agents_md", "tools_json", "call", "task_result", "feedback"], "…and its /mcp")

    const underOwn = await viaHost(C.url)(`${at(SOCKET)}/mcp`, { method: "POST", body: "{}" })
    a.ok(underOwn.status === 500 && /registry\.agentsocket\.dev is under the relay's own domains/.test((await underOwn.json()).error?.message), "a hostname under agentsocket.dev (another Worker's subdomain) is refused")

    // ── A webhook can't point at a connector hostname (it's this relay too) ──
    const sess = (await own.modern("tools/call", { name: "open_counter", arguments: {} }, { meta: uiMeta() })).json?.result?.structuredContent?.session
    const hook = await evMcp(`${A.url}/mcp`, "events/subscribe", { name: "app.event", arguments: { session: sess }, delivery: { mode: "webhook", url: `https://${SOCKET}/hook`, secret: "whsec_" + Buffer.alloc(32, 7).toString("base64") } }, { meta: uiMeta() })
    a.ok(hook.json?.error?.code === -32602 && /can't be this relay/.test(hook.json.error.message), "a webhook to a connector hostname → InvalidParams", { hook: hook.json })

    // ── The main relay: no CONNECTOR_DOMAINS, so any host is the relay ──
    const self = await viaHost(RELAY_HTTP)(`${at(SOCKET)}/`)
    a.ok(self.status === 200 && /<html/i.test(await self.text()), "without CONNECTOR_DOMAINS (a self-hosted relay), another host still gets the relay")
  } finally {
    await Promise.all([A, B, C].map((r) => r.stop()))
    await counter.close()
  }
}
