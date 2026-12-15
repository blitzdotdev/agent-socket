// 80-approved-apps — the approved apps (relay/src/app-list.ts) on the generic
// /mcp, app mode under the relay-wide caps, and the self-host settings, on
// relays this scenario boots with an APPS_JSON list:
//   A  the example app (examples/mcp-app) approved with its script's hash, a
//      second app approved with a hash its script doesn't have, and a third
//      whose manifest no longer matches its approval:
//      - /mcp lists the app tools, the cards and app.event, and declares the UI
//        extension and resources, only to clients that show MCP Apps: on
//        2026-07-28 from each request's _meta; on the initialize era initialize
//        hands such a client a session id; its listings are cached a minute,
//        privately; no page may call a link tool or an open tool (visibility);
//      - each card has its own CSP; the loader loads the relay's pinned script,
//        which adds the app's script with the approved hash;
//      - open → listen (an MCP task) → a page event from /mcp's page origin →
//        tasks/get completes; app.event by poll; the link tools still work;
//      - /apps/<host>/mcp is as before (the script not pinned, default
//        visibility), and a method that isn't a string is -32600;
//      - in Chromium (a fake chat, as 71): Open, then "opened" completes the
//        listen task through /mcp; the second app's script is refused by its hash.
//   B  small relay-wide caps: app requests on /apps/<host>/mcp and /mcp, page
//      events and state requests count toward GLOBAL_CALLS_PER_MIN (leases of 1,
//      so exactly), link-only /mcp requests don't; new app sessions toward
//      GLOBAL_SESSIONS_PER_MIN, the address keeping its place when refused,
//      two first events at once getting one answer; each message of a batch
//      counts; alerts, and refused past twice each cap.
//   A, again: 320 requests to made-up hosts (fresh objects, a lease of 1 each) don't
//      pause the relay; a burst from one address meets the per-address rate.
//   C  APPS=only and DIRECT_APPS=off.
//   D  a list whose tool names clash: /mcp keeps its link tools, its app requests
//      say why, and /apps/* answers 500 with the reason.
//   The main relay (relay/apps.json, empty): /mcp is as before.

import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, RELAY_IS_LOCAL, openRawWs, until } from "../lib/relay.mjs"
import { bootRelay, freePort } from "../lib/boot.mjs"
import { serveApp, goodManifest, appClient, mcpClient, postEvent, sessionState, sandboxOrigin, uiMeta, textOf, sleep } from "../lib/apps.mjs"
import { openFakeHost, webContext, CHROME_ARGS } from "../lib/fake-claude-host.mjs"

const CHROMIUM_PATH = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")
const LINK_TOOLS = ["agents_md", "tools_json", "call", "task_result", "feedback"]
const UI = "io.modelcontextprotocol/ui"
const sri = (bytes) => "sha384-" + createHash("sha384").update(bytes).digest("base64")
const names = (r) => (r?.json?.result?.tools ?? r?.result?.tools ?? []).map((t) => t.name)
const VARS = { DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1", HEARTBEAT_TIMEOUT_MS: "300000" }

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relays" }
  const a = new Assert("80-approved-apps")
  const counter = await serveApp({ dir: EXAMPLE })
  const second = await serveApp({ dir: EXAMPLE, manifest: goodManifest({ name: "second", title: "Second" }) })
  const renamed = await serveApp({ manifest: goodManifest({ name: "renamed" }) })
  const integrity = sri(fs.readFileSync(path.join(EXAMPLE, "app.js")))
  const approve = (name, host, hash = integrity) => ({ name, host, integrity: hash })
  const list = [approve("counter", counter.host), approve("second", second.host, sri("not the script")), approve("third", renamed.host)]
  const alerts = []
  const hookPort = await freePort()
  const hook = http.createServer((req, res) => {
    let body = ""
    req.on("data", (d) => { body += d })
    req.on("end", () => { try { alerts.push(JSON.parse(body).content) } catch {} res.end("ok") })
  }).listen(hookPort, "127.0.0.1")
  // Booted together, each with its own ports (wrangler's default inspector port would clash).
  const boot = async (vars) => bootRelay({ vars: { ...VARS, ...vars }, port: await freePort(), inspectorPort: await freePort() })
  const [A, B, C, D] = await Promise.all([
    boot({ APPS_JSON: JSON.stringify(list), GLOBAL_CALLS_PER_MIN: "3000" }),
    boot({ APPS_JSON: JSON.stringify([list[0]]), GLOBAL_CALLS_PER_MIN: "20", GLOBAL_SESSIONS_PER_MIN: "2", APP_SESSIONS_PER_ADDRESS_HOUR: "5", ALERT_WEBHOOK_URL: `http://127.0.0.1:${hookPort}/hook` }),
    boot({ APPS_JSON: JSON.stringify([list[0]]), APPS: "only", DIRECT_APPS: "off" }),
    boot({ APPS_JSON: JSON.stringify([approve("x_listen", "a.example.com"), approve("open_x", "b.example.com")]) }),
  ])

  try {
    // ── The main relay: no approved apps, /mcp as before ──
    const main = mcpClient(`${RELAY_HTTP}/mcp`)
    const mInit = await main.post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: { extensions: { [UI]: { mimeTypes: ["text/html;profile=mcp-app"] } } }, clientInfo: { name: "t", version: "1" } } })
    a.ok(!mInit.headers.get("mcp-session-id") && JSON.stringify(mInit.json?.result?.capabilities) === '{"tools":{},"extensions":{"io.modelcontextprotocol/tasks":{}}}',
      "no list: initialize from a UI client gives no session id, and the capabilities are tools and tasks only", { caps: mInit.json?.result?.capabilities })
    a.equal(names(await main.modern("tools/list", {}, { meta: uiMeta() })), LINK_TOOLS, "no list: tools/list for a UI client is the link tools")
    a.equal((await main.modern("resources/list", {}, { meta: uiMeta() })).status, 404, "no list: no resources/list")
    const mDisc = (await main.modern("server/discover", {}, { meta: uiMeta() })).json?.result
    a.ok(mDisc && !mDisc.capabilities.resources && !mDisc.capabilities.extensions[UI], "no list: server/discover declares no UI", { caps: mDisc?.capabilities })
    const mList = (await main.modern("tools/list")).json?.result
    a.ok(mList?.ttlMs === 3_600_000 && mList.cacheScope === "public", "no list: tools/list keeps its hour-long public cache hint", { mList })

    // ── A: which clients see the apps ──
    const mcp = mcpClient(`${A.url}/mcp`)
    const disc = (await mcp.modern("server/discover", {}, { meta: uiMeta() })).json?.result
    a.ok(disc?.capabilities?.resources && disc.capabilities.extensions?.[UI]?.mimeTypes?.[0] === "text/html;profile=mcp-app" && /open_<name>/.test(disc.instructions) && /agents_md/.test(disc.instructions),
      "server/discover for a UI client declares resources and the UI extension; the instructions cover links and apps", { disc })
    const plainDisc = (await mcp.modern("server/discover")).json?.result
    a.ok(plainDisc && !plainDisc.capabilities.resources && !plainDisc.capabilities.extensions?.[UI] && !/open_<name>/.test(plainDisc.instructions) && /agents_md/.test(plainDisc.instructions),
      "…for another client: no resources, no UI extension, the link instructions only", { plainDisc })
    const plainList = await mcp.modern("tools/list")
    a.equal(names(plainList), LINK_TOOLS, "2026-07-28, no UI declared: the link tools only")
    a.ok(plainList.json.result.cacheScope === "private" && plainList.json.result.ttlMs === 60_000, "with apps, a listing's cache hint is private and a minute (it depends on the client)", { r: plainList.json.result })
    const uiList = await mcp.modern("tools/list", {}, { meta: uiMeta() })
    a.equal(names(uiList), [...LINK_TOOLS, "open_counter", "counter_listen", "open_second", "second_listen"],
      "2026-07-28 with UI: the link tools, then each approved app's open and listen (the app whose manifest no longer matches is left out)")
    const openT = uiList.json.result.tools.find((t) => t.name === "open_counter")
    a.ok(openT._meta?.ui?.resourceUri === "ui://counter/app" && /Open a counter/.test(openT.description), "open_counter names its card and has the manifest's description", { openT })
    const byName = Object.fromEntries(uiList.json.result.tools.map((t) => [t.name, t]))
    a.ok(LINK_TOOLS.every((n) => JSON.stringify(byName[n]._meta?.ui?.visibility) === '["model"]') && JSON.stringify(openT._meta.ui.visibility) === '["model"]' && !byName.counter_listen._meta,
      "no page may call the link tools or an open tool (visibility model); the listen tool has no _meta.ui (it needs MCP tasks)", { tools: uiList.json.result.tools.map((t) => [t.name, t._meta]) })
    a.equal((await mcp.modern("resources/list")).json?.result?.resources, [], "resources/list without UI: none")
    a.equal((await mcp.modern("resources/list", {}, { meta: uiMeta() })).json?.result?.resources?.map((r) => r.uri), ["ui://counter/app", "ui://second/app"], "resources/list with UI: each app's card")

    const init = (caps) => mcp.post({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: caps, clientInfo: { name: "t", version: "1" } } })
    const uiInit = await init({ extensions: { [UI]: { mimeTypes: ["text/html;profile=mcp-app"] } } })
    const sid = uiInit.headers.get("mcp-session-id")
    a.ok(/^ui\.[A-Za-z0-9_-]{22}$/.test(sid ?? "") && uiInit.json?.result?.capabilities?.extensions?.[UI] && /open_<name>/.test(uiInit.json.result.instructions), "initialize era: a client that declares UI gets a session id saying so, the UI extension and the app instructions", { sid })
    const plainInit = (await init({})).json?.result
    a.ok(plainInit && !plainInit.capabilities.extensions?.[UI] && !plainInit.capabilities.resources && !/open_<name>/.test(plainInit.instructions), "…another client gets neither", { plainInit })
    a.ok(!(await init({})).headers.get("mcp-session-id") && !(await init({ extensions: { [UI]: { mimeTypes: ["text/html"] } } })).headers.get("mcp-session-id"),
      "…a client that doesn't (or declares other MIME types) gets none")
    const legacyList = (headers) => mcp.post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, { "mcp-protocol-version": "2025-11-25", ...headers })
    a.equal(names(await legacyList({ "mcp-session-id": sid })), names(uiList), "initialize era, with that session id: the app tools too")
    a.equal(names(await legacyList({})), LINK_TOOLS, "initialize era, without: the link tools only")

    // ── A: the cards ──
    const read = async (uri) => (await mcp.modern("resources/read", { uri }, { meta: uiMeta() })).json?.result?.contents?.[0]
    const card = await read("ui://counter/app")
    const relay = new URL(A.url).origin
    a.ok(card?._meta?.ui?.domain === sandboxOrigin(`${A.url}/mcp`).slice(8), "the card's page domain comes from /mcp's URL", { domain: card?._meta?.ui?.domain })
    a.equal(card._meta.ui.csp, { connectDomains: [relay], resourceDomains: [counter.origin, relay] }, "counter's CSP: its script's origin and the relay")
    a.ok(card.text.includes(`src="${relay}/apps/${counter.host}/script.js"`) && !card.text.includes(`${counter.origin}/app.js`), "the loader loads the relay's pinned script, not the app's directly")
    const card2 = await read("ui://second/app")
    a.equal(card2._meta.ui.csp, { connectDomains: ["https://api.example.com", relay], resourceDomains: ["https://cdn.example.com", second.origin, relay] }, "second's CSP: its own manifest's domains")
    const pin = await fetch(`${A.url}/apps/${counter.host}/script.js`)
    const pinText = await pin.text()
    a.ok(pin.status === 200 && /javascript/.test(pin.headers.get("content-type")) && pin.headers.get("cache-control") === "no-cache" &&
      pinText.includes(`s.src = "${counter.origin}/app.js"`) && pinText.includes(`s.integrity = "${integrity}"`) && pinText.includes(`s.crossOrigin = "anonymous"`),
    "script.js adds the app's script with the approved integrity, no-cache", { status: pin.status, pinText })
    a.equal((await fetch(`${A.url}/apps/127.0.0.1:1/script.js`)).status, 404, "script.js only for approved hosts")
    const third = await mcp.modern("tools/call", { name: "open_third", arguments: {} }, { meta: uiMeta() })
    a.ok(third.json?.error?.code === -32603 && /no longer matches its approval: its name must be third/.test(third.json.error.message), "an app whose manifest changed name is refused, with why", { r: third.json })

    // ── A: open, listen, a page event from /mcp's page origin ──
    const opened = (await mcp.call("open_counter", { start: 2 }, { meta: uiMeta() }))
    const session = opened.structuredContent?.session
    a.ok(/^ass\./.test(session) && opened.structuredContent.events === `${relay}/apps/${counter.host}/s/${session}`, "open_counter through /mcp: a session, its page endpoints under /apps/<host>", { sc: opened.structuredContent })
    const task = await mcp.call("counter_listen", { session }, { meta: uiMeta({ tasks: true }) })
    a.ok(task.resultType === "task" && task.status === "working" && /^asl\./.test(task.taskId), "counter_listen through /mcp: a working task", { task })
    const mcpOrigin = sandboxOrigin(`${A.url}/mcp`)
    a.equal((await postEvent(counter.host, session, { kind: "opened", text: "hi" }, { base: A.url, origin: "https://evil.example" })).status, 403, "the page endpoints refuse another origin")
    const ev = await postEvent(counter.host, session, { kind: "opened", text: "The person opened Counter." }, { base: A.url, origin: mcpOrigin })
    a.ok(ev.status === 200 && ev.json?.listening === true, "the page posts from /mcp's page origin, and the agent was listening", { ev })
    const got = (await mcp.modern("tasks/get", { taskId: task.taskId }, { meta: uiMeta({ tasks: true }) })).json?.result
    a.ok(got?.status === "completed" && /opened: The person opened Counter\./.test(textOf(got.result)), "tasks/get on /mcp completes with the event", { got })
    const st = (await sessionState(counter.host, session, { base: A.url, origin: mcpOrigin })).json
    a.ok(st?.listening === false && typeof st?.heard === "number" && st.heard >= ev.json.seq, "state from /mcp's page origin: not listening, the event heard", { st })
    const forged = await mcp.modern("tasks/get", { taskId: "asl.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" }, { meta: uiMeta() })
    a.equal(forged.json?.error?.code, -32602, "a made-up listen task → unknown task")

    const poll = (cursor) => mcp.modern("events/poll", { name: "app.event", arguments: { session }, cursor }, { meta: uiMeta() })
    const eventTypes = (r) => r.json?.result?.events?.map((t) => t.name)
    a.equal(eventTypes(await mcp.modern("events/list", {}, { meta: uiMeta() })), ["task.completed", "app.event"], "events/list with UI: task.completed and app.event")
    a.equal(eventTypes(await mcp.modern("events/list")), ["task.completed"], "events/list without UI: task.completed only")
    const p0 = (await poll(null)).json?.result
    await postEvent(counter.host, session, { kind: "action", text: "pressed +" }, { base: A.url, origin: mcpOrigin })
    const p1 = (await poll(p0?.cursor)).json?.result
    a.ok(p1?.events?.length === 1 && p1.events[0].name === "app.event" && p1.events[0].data.kind === "action" && p1.events[0].data.text === "pressed +", "app.event by poll on /mcp", { p0, p1 })
    const bad = await mcp.modern("events/poll", { name: "app.event", arguments: { session: "ass.nope" }, cursor: null }, { meta: uiMeta() })
    a.equal(bad.json?.error?.code, -32024, "app.event with a session that isn't one → Forbidden")

    // The link door on the same /mcp.
    const app = openRawWs({ base: A.url })
    await app.waitOpen()
    app.send({ type: "register", appId: "as_app_anon", agentsMd: "# linked", tools: [] })
    await app.waitFor((m) => m.type === "register_reply")
    app.send({ type: "mint_agent_token", id: "m1", label: "t" })
    const token = (await app.waitFor((m) => m.id === "m1")).token
    const md = textOf(await mcp.call("agents_md", { link: token }, { meta: uiMeta() }))
    a.ok(/^HTTP 200\n[^]*# linked/.test(md), "the link tools work as before next to the apps", { md })
    app.close()

    // The per-app address is as it was: any host, the app's script loaded directly.
    const direct = await appClient(counter.host, A.url).modern("resources/read", { uri: "ui://counter/app" })
    a.ok(direct.json?.result?.contents?.[0]?.text.includes(`src="${counter.origin}/app.js"`), "/apps/<host>/mcp still serves the app, its script not pinned")
    const directOpen = (await appClient(counter.host, A.url).modern("tools/list")).json?.result?.tools?.[0]
    a.ok(directOpen?._meta?.ui?.resourceUri && !directOpen._meta.ui.visibility, "…and its tools keep the default visibility there (one app per server)", { directOpen })
    const badMethod = await appClient(counter.host, A.url).post({ jsonrpc: "2.0", id: 1, method: 5 })
    a.ok(badMethod.status === 200 && badMethod.json?.error?.code === -32600, "a request whose method isn't a string → -32600, not a crash", { r: badMethod.text.slice(0, 200) })

    // ── A in Chromium: one round trip through /mcp, and a script refused by its hash ──
    if (!fs.existsSync(CHROMIUM_PATH)) a.pass(`Chromium part skipped: ${CHROMIUM_PATH} not present`)
    else {
      const browser = await puppeteer.launch({ executablePath: CHROMIUM_PATH, headless: true, args: CHROME_ARGS })
      try {
        const o = await mcp.call("open_counter", { start: 3 }, { meta: uiMeta() })
        const s = o.structuredContent.session
        const chat = await openFakeHost(browser, { resource: card, toolResult: o, context: webContext() })
        // As 71 waits: the page's initialize, then its card. On a timeout, what the page logged.
        const shown = await until(() => chat.H(() => window.H.initialized), "ui/notifications/initialized from the page", 15_000)
          .then(() => until(async () => !!chat.appFrame() && await chat.appFrame().$(".as-card .as-open").then(Boolean), "the card", 15_000))
          .then(() => null, (e) => e.message)
        const frame = shown && await chat.appFrame()?.evaluate(() => ({ boot: document.getElementById("as-boot")?.textContent, loaded: performance.getEntriesByType("resource").map((e) => `${e.responseStatus} ${e.name}`) })).catch((e) => e.message)
        a.ok(!shown, "the card shows through /mcp", { shown, errors: chat.errors, frame })
        const t = await mcp.call("counter_listen", { session: s }, { meta: uiMeta({ tasks: true }) })
        await chat.appFrame().click(".as-open")
        await until(() => chat.appFrame().evaluate(() => !!document.querySelector(".counter .count")), "the app booted", 10_000)
        let done = null
        await until(async () => { done = (await mcp.modern("tasks/get", { taskId: t.taskId }, { meta: uiMeta({ tasks: true }) })).json?.result; return done?.status === "completed" }, "the listen task completes", 10_000)
        a.ok(/opened: The person opened Counter\./.test(textOf(done.result)), "in a chat: Open → the page's opened → the listen task on /mcp completes", { text: textOf(done.result) })
        a.ok(!chat.errors.some((e) => /Content Security Policy|Refused to|integrity/i.test(e)), "nothing blocked: the pinned script ran under the card's CSP", { errors: chat.errors })
        await chat.page.close()

        const o2 = await mcp.call("open_second", {}, { meta: uiMeta() })
        const chat2 = await openFakeHost(browser, { resource: card2, toolResult: o2, context: webContext() })
        let boot = ""
        await until(async () => { boot = await chat2.appFrame()?.evaluate(() => document.getElementById("as-boot")?.textContent ?? "").catch(() => ""); return /could not run its script/.test(boot) }, "the refused script's message", 15_000)
        const ran = await chat2.appFrame().evaluate(() => !!document.querySelector(".as-card"))
        a.ok(!ran && /isn't the version this relay approved/.test(boot), "a script whose hash isn't the approved one doesn't run, and the page says so", { boot, errors: chat2.errors })
        await chat2.page.close()
      } finally {
        await browser.close()
      }
    }

    // ── B: the relay-wide caps (everything below in one minute) ──
    if (new Date().getUTCSeconds() > 20) await sleep((61 - new Date().getUTCSeconds()) * 1000)
    const bm = mcpClient(`${B.url}/mcp`)
    const bOrigin = sandboxOrigin(`${B.url}/mcp`)
    const sessions = []
    for (let i = 0; i < 7; i++) sessions.push((await bm.call("open_counter", {}, { meta: uiMeta() })).structuredContent.session)  // 7 calls
    // Every page event is a request (counted first), new session or not.
    const first = []
    for (const s of sessions.slice(0, 5)) first.push(await postEvent(counter.host, s, { kind: "host" }, { base: B.url, origin: bOrigin }))  // 5 calls (12)
    // Two first events of one session at once get one answer (the session's object admits it once).
    first.push(...await Promise.all([0, 1].map(() => postEvent(counter.host, sessions[5], { kind: "host" }, { base: B.url, origin: bOrigin }))))  // 2 calls (14)
    first.push(await postEvent(counter.host, sessions[6], { kind: "host" }, { base: B.url, origin: bOrigin }))  // 1 call (15)
    a.equal(first.slice(0, 4).map((r) => r.status), [200, 200, 200, 200], "four new app sessions pass (twice the cap of 2)")
    a.ok(first.slice(4).every((r) => r.status === 429 && /relay is busy: too many new sessions/.test(r.json?.error?.message) && Number(r.headers.get("retry-after")) > 0),
      "the 5th, both of the 6th's at once, and the 7th: 429, the relay is busy, with Retry-After; not the address limit of 5, so the refused ones gave their place back", { first: first.slice(4).map((r) => r.json) })
    for (let i = 0; i < 20; i++) await bm.modern("tools/list")  // link only: not counted
    const bApp = appClient(counter.host, B.url)
    const batch = await bApp.post(Array.from({ length: 5 }, (_, i) => ({ jsonrpc: "2.0", id: i + 1, method: "tools/list" })), { "mcp-protocol-version": "2025-11-25" })  // 5 calls (20)
    a.ok(batch.json?.length === 5 && batch.json.every((r) => r.result?.tools), "a batch of 5 on /apps/<host>/mcp (it counts 5)", { r: batch.text.slice(0, 200) })
    for (let i = 0; i < 5; i++) await bm.modern("tools/list", {}, { meta: uiMeta() })  // 5 calls (25)
    for (let i = 0; i < 5; i++) await postEvent(counter.host, sessions[0], { kind: "action" }, { base: B.url, origin: bOrigin })  // 5 calls (30)
    for (let i = 0; i < 5; i++) await sessionState(counter.host, sessions[0], { base: B.url, origin: bOrigin })  // 5 calls (35)
    let refusedAt = 0
    for (let i = 1; i <= 20 && !refusedAt; i++) if ((await bApp.modern("tools/list")).json?.error) refusedAt = i
    a.equal(refusedAt, 6, "the 41st counted request is refused (the pause at twice the cap of 20): app MCP requests on both doors (each message of a batch), page events and state requests counted once each, link-only requests not at all")
    const busyMcp = await bm.modern("tools/call", { name: "open_counter", arguments: {} }, { meta: uiMeta() })
    a.ok(busyMcp.json?.error?.code === -32603 && /relay is busy/.test(busyMcp.json.error.message), "paused: an app request on /mcp → the relay is busy", { r: busyMcp.json })
    const busyEv = await postEvent(counter.host, sessions[0], { kind: "action" }, { base: B.url, origin: bOrigin })
    a.ok(busyEv.status === 429 && /relay is busy/.test(busyEv.json?.error?.message) && Number(busyEv.headers.get("retry-after")) > 0, "paused: a page event → 429 with Retry-After", { r: busyEv.json })
    a.equal((await sessionState(counter.host, sessions[0], { base: B.url, origin: bOrigin })).status, 429, "paused: a state request → 429")
    a.equal(names(await bm.modern("tools/list")), LINK_TOOLS, "paused: the link tools are still listed (nothing app-side was asked)")
    await sleep(500)
    const want = [
      [/new sessions reached 1 a minute \(half the cap of 2/, "sessions at half"],
      [/new sessions reached 2 a minute \(the cap of 2/, "sessions at the cap"],
      [/new sessions passed 4 a minute.*refusing more/, "sessions paused"],
      [/agent requests reached 10 a minute \(half the cap of 20/, "requests at half"],
      [/agent requests reached 20 a minute \(the cap of 20/, "requests at the cap"],
      [/agent requests passed 40 a minute.*refusing more/, "requests paused"],
    ]
    for (const [re, what] of want) a.ok(alerts.some((t) => re.test(t)), `alert: ${what}`, { alerts })

    // ── A: fresh objects take a lease of 1, and the per-address rate on /apps/* ──
    // 320 made-up app hosts, each its own object, from as many addresses (under the per-address rate). With a lease of
    // 20 each they would pass twice A's cap of 3,000 and pause the relay; a lease of 1 counts them as 320.
    if (new Date().getUTCSeconds() > 45) await sleep((61 - new Date().getUTCSeconds()) * 1000)
    const ip = (i) => ({ "cf-connecting-ip": `10.9.${i >> 8}.${i & 255}` })
    for (let i = 0; i < 320; i += 32) {
      await Promise.all(Array.from({ length: 32 }, (_, j) => appClient(`127.0.0.1:${20_001 + i + j}`, A.url).modern("tools/list", {}, { headers: ip(i + j) })))
    }
    const after = await appClient(counter.host, A.url).modern("tools/list", {}, { headers: ip(999) })
    a.ok(after.json?.result?.tools?.length === 2, "after 320 requests to made-up hosts, a real app's request still answers (the relay isn't paused)", { r: after.json })
    // 320 at once from one address, early in a 10 s window (miniflare's limiter counts in fixed windows; 90 says why).
    if (Date.now() % 10_000 > 6_000) await sleep(10_000 - (Date.now() % 10_000) + 50)
    const burst = await Promise.all(Array.from({ length: 320 }, () => fetch(`${A.url}/apps/example.com/s/x/state`, { headers: { "cf-connecting-ip": "10.8.0.1" } })
      .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }))))
    const limited = burst.filter((r) => r.status === 429)
    a.ok(limited.length > 0 && limited.every((r) => r.body?.error?.code === "rate_limited" && /300 in 10 s/.test(r.body.error.message)), "320 /apps/* requests at once from one address: the ones over 300 in 10 s get 429 rate_limited", { statuses: burst.map((r) => r.status).join("") })

    // ── C: APPS=only, DIRECT_APPS=off ──
    for (const [p, init] of [["/v1/_ws", {}], ["/v1/t/as_00000000_0000000000000000000000/agents.md", {}], ["/v1/feedback", { method: "POST", body: "hi" }]]) {
      const r = await fetch(`${C.url}${p}`, init)
      a.ok(r.status === 404 && /serves only apps inside an AI chat/.test((await r.json()).error?.message), `APPS=only: ${p} → 404, saying why`)
    }
    const cm = mcpClient(`${C.url}/mcp`)
    a.equal(names(await cm.modern("tools/list")), [], "APPS=only: no link tools (and no app tools without UI)")
    a.equal(names(await cm.modern("tools/list", {}, { meta: uiMeta() })), ["open_counter", "counter_listen"], "APPS=only with UI: the approved app only")
    const cDisc = (await cm.modern("server/discover", {}, { meta: uiMeta() })).json?.result
    a.ok(!/agents_md/.test(cDisc.instructions) && /open_<name>/.test(cDisc.instructions), "APPS=only: the instructions are about apps only", { cDisc })
    a.ok(/nothing here for it/.test((await cm.modern("server/discover")).json?.result?.instructions), "…and to a client without UI, that there is nothing for it")
    a.equal((await cm.modern("tools/call", { name: "agents_md", arguments: { link: "x" } }, { meta: uiMeta() })).json?.error?.code, -32602, "APPS=only: agents_md is an unknown tool")
    a.equal(eventTypes(await cm.modern("events/list", {}, { meta: uiMeta() })), ["app.event"], "APPS=only: no task.completed")
    for (const host of [counter.host, "example.com"]) {
      const r = await appClient(host, C.url).modern("tools/list")
      a.ok(r.status === 404 && /serves apps only through/.test(r.json?.error?.message), `DIRECT_APPS=off: /apps/${host}/mcp → 404`, { r: r.json })
    }
    const cs = (await cm.call("open_counter", {}, { meta: uiMeta() })).structuredContent.session
    a.equal((await postEvent(counter.host, cs, { kind: "opened" }, { base: C.url, origin: sandboxOrigin(`${C.url}/mcp`) })).status, 200, "DIRECT_APPS=off: an approved app's page endpoints still work")
    a.equal((await fetch(`${C.url}/apps/${counter.host}/script.js`)).status, 200, "…and its pinned script")

    // ── D: a list whose tool names clash ──
    const dm = mcpClient(`${D.url}/mcp`)
    a.equal(names(await dm.modern("tools/list", {}, { meta: uiMeta() })), LINK_TOOLS, "a clash in the list: /mcp still serves the link tools")
    for (const [method, params] of [["tools/call", { name: "open_x", arguments: {} }], ["resources/list", {}]]) {
      const r = await dm.modern(method, params, { meta: uiMeta() })
      a.ok(r.json?.error?.code === -32603 && /app list is invalid, so it serves no apps: .*app 2 \(open_x\): its tool open_x_listen is also x_listen's/.test(r.json.error.message), `…and ${method} for an app says why`, { r: r.json })
    }
    a.equal((await appClient("a.example.com", D.url).modern("tools/list")).status, 500, "…and /apps/* answers 500 with it")
  } finally {
    await Promise.all([A, B, C, D].map((r) => r.stop()))
    await Promise.all([counter, second, renamed].map((s) => s.close()))
    hook.close()
  }
}
