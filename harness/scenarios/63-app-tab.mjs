// 63-app-tab — an app opened in a browser tab, by a link (relay/src/apps.ts,
// the tab; sdk/src/mcp-app.ts, the tab door), on a connector hostname of a relay
// with LINK_ORIGIN. In Chromium, with the hostnames mapped to the local relay.
//   - the tab's page and its headers (CSP from the manifest, no framing, no
//     referrer, no caching, COOP, Permissions-Policy), the pinned script with
//     integrity, no tab on the relay's own host nor on a hostname of two apps;
//   - the tab link carries a tab key, never the session id: the key opens the
//     tab's endpoints only (no listen, no call, no raw link), the session id
//     opens no tab endpoint, and a card's endpoints refuse the tab's origin;
//   - every client of the hostname gets open, listen and <name>_call; open
//     answers with the card and the tab link, its text by the client;
//   - the tab: the open's options in the fragment, out of the address bar; no
//     card; the AI strip; the link handed in; "opened" wakes a listen task, which
//     also gives the tab's own link;
//   - <name>_call: tools.json, a call, a 202 polled by task_id and as an MCP task
//     (tasks/get on the hostname), the app's sealed-secret key; the raw link
//     works from a shell; the person's action reaches the next listen;
//   - the /tab endpoint's checks (origin, body, a live token) and the hour a
//     link nobody opened works;
//   - a reload and a second tab take over (the first tab says so and stops; the
//     relay itself tells the agent, tab_replaced); a replaced tab can't take the
//     session back; a task of the replaced tab says where it went; a framing
//     page gets nothing; a forged "opened" doesn't lift the hour;
//   - the card (a fake chat): Open in new tab through ui/open-link (none
//     without openLinks; a refusal, {isError: true}, changes nothing; an open
//     with no tab behind it doesn't pause), the card pausing once a tab runs
//     (keeps the work, frees the app), its page tools pointing to <name>_call,
//     and un-pausing when the tab closes;
//   - a closed tab: counter_call says so;
//   - usage events for the tab carry no session id or token.
//
// Needs Chromium (CHROMIUM_PATH, default /usr/bin/chromium); SKIP without it.

import fs from "node:fs"
import path from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"
import { Assert } from "../lib/assert.mjs"
import { RELAY_IS_LOCAL, until } from "../lib/relay.mjs"
import { bootRelay, freePort } from "../lib/boot.mjs"
import { serveApp, mcpClient, goodManifest, postEvent, sandboxOrigin, uiMeta, textOf, viaHost, sleep } from "../lib/apps.mjs"
import { openFakeHost, webContext, CHROME_ARGS, HOST_CAPS } from "../lib/fake-claude-host.mjs"

const CHROMIUM_PATH = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")
const SOCKET = "socket.example.test", PINNED = "pinned.example.test", MULTI = "multi.example.test"
const UNOPENED_MS = 20_000
const names = (r) => (r?.json?.result?.tools ?? []).map((t) => t.name)
const sri = (bytes) => "sha384-" + createHash("sha384").update(bytes).digest("base64")
const b64url = (s) => Buffer.from(s).toString("base64url")

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relay" }
  if (!fs.existsSync(CHROMIUM_PATH)) return { skip: `${CHROMIUM_PATH} not present (set CHROMIUM_PATH)` }
  const a = new Assert("63-app-tab")
  const counter = await serveApp({ dir: EXAMPLE })
  const other = await serveApp({ manifest: goodManifest({ name: "other", title: "Other" }) })
  const integrity = sri(fs.readFileSync(path.join(EXAMPLE, "app.js")))
  const port = await freePort()
  const link = `http://127.0.0.1:${port}`
  const R = await bootRelay({
    port, inspectorPort: await freePort(),
    vars: {
      DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1", HEARTBEAT_TIMEOUT_MS: "300000", APP_LISTEN_WAIT_MS: "1500",
      APP_UNOPENED_TTL_MS: String(UNOPENED_MS), CONNECTOR_DOMAINS: "on", LINK_ORIGIN: link,
      CONNECTORS_JSON: JSON.stringify([
        { hostname: SOCKET, title: "Counter Co", apps: [{ name: "counter", host: counter.host }] },
        { hostname: PINNED, apps: [{ name: "counter", host: counter.host, integrity }] },
        { hostname: MULTI, apps: [{ name: "counter", host: counter.host }, { name: "other", host: other.host }] },
      ]),
    },
  })
  const send = viaHost(R.url)
  const origin = `http://${SOCKET}`
  const get = (host, p, init) => send(`http://${host}${p}`, init)
  const mcp = mcpClient(`${origin}/mcp`, send)
  // The tab's endpoints, as its page calls them: its origin, and its key in a header.
  const tabApi = (op, k, init = {}, o = origin) => send(`${origin}/apps/${counter.host}/tab/${op}`, { ...init, headers: { "content-type": "text/plain", ...(o ? { origin: o } : {}), ...(k ? { "x-as-tab-key": k } : {}), ...init.headers } })
  const register = (k, body, o = origin) => tabApi("link", k, { method: "POST", body }, o)
  const keyOf = (url) => new URL(url).hash.match(/^#k=(atk\.[\w-]+)/)?.[1]
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM_PATH, headless: true,
    args: [...CHROME_ARGS, `--host-resolver-rules=MAP ${SOCKET} 127.0.0.1:${port}, MAP ${PINNED} 127.0.0.1:${port}`,
      `--unsafely-treat-insecure-origin-as-secure=${origin},http://${PINNED}`],
  })
  const call = (args, opts) => mcp.call("counter_call", args, opts)

  try {
    // A session nobody opens: its link stops working after APP_UNOPENED_TTL_MS (checked at the end).
    const staleOpen = (await mcp.call("open_counter", {})).structuredContent
    const stale = keyOf(staleOpen.tab)
    const staleAt = Date.now()

    // ── The tab's page ──
    const page0 = await get(SOCKET, `/apps/${counter.host}/tab`)
    const html = await page0.text()
    const csp = page0.headers.get("content-security-policy") ?? ""
    a.ok(page0.status === 200 && /text\/html/.test(page0.headers.get("content-type")), "the hostname serves the app's tab page", { status: page0.status })
    a.ok(/frame-ancestors 'none'/.test(csp) && page0.headers.get("x-frame-options") === "DENY" && page0.headers.get("referrer-policy") === "no-referrer"
      && page0.headers.get("cache-control") === "no-store" && page0.headers.get("x-content-type-options") === "nosniff"
      && page0.headers.get("cross-origin-opener-policy") === "same-origin-allow-popups" && /(^|, )camera=\(\)/.test(page0.headers.get("permissions-policy") ?? "") && /geolocation=\(\)/.test(page0.headers.get("permissions-policy")),
    "…with no framing, no referrer, no caching, no opener, no device features", { headers: Object.fromEntries(page0.headers) })
    a.ok(csp.includes(`script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: ${counter.origin}`) && csp.includes(`connect-src 'self' ${link} ws://127.0.0.1:${port} blob: data:`)
      && /^default-src 'none'/.test(csp) && /object-src 'none'/.test(csp) && /form-action 'none'/.test(csp),
    "…and a CSP from the manifest: its script's origin, the link origin for the tab's link session", { csp })
    a.ok(html.includes(`"link":"${link}"`) && html.includes(`src="${origin}/apps/runtime.js"`) && html.includes(`src="${counter.origin}/app.js"`) && /location\.hash/.test(html) && /history\.replaceState/.test(html),
      "…which loads the runtime from the hostname and the app's script, and takes the fragment out of the address bar", { html: html.slice(0, 1500) })
    const pinned = await (await get(PINNED, `/apps/${counter.host}/tab`)).text()
    a.ok(pinned.includes(`src="http://${PINNED}/apps/${counter.host}/script.js"`), "with integrity, the tab loads the hostname's pinned script")
    a.equal((await fetch(`${R.url}/apps/${counter.host}/tab`)).status, 404, "no tab on the relay's own host")
    a.equal((await get(MULTI, `/apps/${counter.host}/tab`)).status, 404, "no tab on a hostname that lists two apps (their tabs would share its origin)")
    a.equal(names(await mcpClient(`http://${MULTI}/mcp`, send).modern("tools/list", {}, { meta: uiMeta() })), ["feedback", "open_counter", "counter_listen", "open_other", "other_listen"], "…and no _call tools there")

    // ── Every client gets the apps, and <name>_call ──
    a.equal(names(await mcp.modern("tools/list")), ["feedback", "open_counter", "counter_listen", "counter_call"], "a client that shows no MCP Apps gets open, listen and call (the apps open in a tab for it)")
    a.equal(names(await mcp.modern("tools/list", {}, { meta: uiMeta() })), ["feedback", "open_counter", "counter_listen", "counter_call"], "…and so does one that shows them")
    const plainInit = (await mcp.legacy("initialize", { protocolVersion: "2025-06-18", capabilities: {} }))?.result
    a.ok(/open in a browser tab for this chat/.test(plainInit?.instructions ?? "") && /counter_call|<name>_call/.test(plainInit.instructions), "its instructions describe the tab", { instructions: plainInit?.instructions })
    const callDef = (await mcp.modern("tools/list")).json.result.tools.find((t) => t.name === "counter_call")
    a.ok(callDef && !callDef._meta && callDef.inputSchema.required.join() === "session", "counter_call: no _meta.ui (a chat offers MCP tasks on it), the session required", { callDef })

    // ── open: the card and the tab link ──
    const opened = await mcp.call("open_counter", { start: 7 })
    const session = opened.structuredContent.session
    const tabUrl = opened.structuredContent.tab
    const tabKey = keyOf(tabUrl)
    a.ok(tabKey && tabUrl === `${origin}/apps/${counter.host}/tab#k=${tabKey}&o=${b64url('{"start":7}')}`, "open: the tab link carries a tab key and the options in its fragment", { tabUrl })
    a.ok(!tabUrl.includes(session) && !tabUrl.includes(session.slice(4, 40)), "…and never the session id", { tabUrl, session })
    a.ok(/can't show Counter's card/.test(textOf(opened)) && textOf(opened).includes(tabUrl) && /counter_call/.test(textOf(opened)), "…and tells a client that shows no MCP Apps to give the person the link", { text: textOf(opened) })
    const inChat = await mcp.call("open_counter", {}, { meta: uiMeta() })
    a.ok(/clicks Open on the card/.test(textOf(inChat)) && /Open in new tab/.test(textOf(inChat)) && textOf(inChat).includes(inChat.structuredContent.tab) && /If this chat shows no card/.test(textOf(inChat))
      && !inChat.structuredContent.tab.includes("&o="), "…a client that shows them: the card first, the tab as the other way (no options: no o=)", { text: textOf(inChat) })

    // The tab key opens the tab's endpoints only.
    a.ok(/session must be/.test(textOf(await call({ session: tabKey, path: "/count" }))), "the tab key is no session for counter_call")
    a.ok((await mcp.call("counter_listen", { session: tabKey })).isError, "…nor for counter_listen (no events, no raw link)")
    a.equal((await mcp.modern("events/poll", { name: "app.event", arguments: { session: tabKey }, cursor: null }, { meta: uiMeta() })).json?.error?.code, -32024, "…nor for app.event")
    a.equal((await register(session, JSON.stringify({ token: "as_00000000_0000000000000000000000" }))).status, 404, "the session id opens no tab endpoint")
    a.equal((await postEvent(counter.host, session, { kind: "opened" }, { base: origin, origin, send, hold: 0 })).status, 403, "a card's endpoints refuse the tab's origin")
    const early = await call({ session, path: "/count" })
    a.ok(early.isError && /isn't open in a browser tab/.test(textOf(early)), "counter_call before a tab: says how to open one", { early })
    a.ok((await call({ session, path: "/count", link: "x" })).isError, "counter_call refuses an argument it doesn't take")
    a.ok(/session must be/.test(textOf(await call({ session: "ass.nope", path: "/count" }))), "…and a session that isn't one")

    // ── /tab's checks ──
    a.equal((await register(tabKey, JSON.stringify({ token: "as_00000000_0000000000000000000000" }), sandboxOrigin(`${origin}/mcp`))).status, 403, "/tab/link from the card's origin → 403 (only the tab hands in a link)")
    a.equal((await register(tabKey, JSON.stringify({ token: "as_00000000_0000000000000000000000" }), null)).status, 403, "/tab/link without an origin → 403")
    a.equal((await tabApi("state", tabKey, {}, null)).status, 403, "/tab/state without an origin and not same-origin → 403")
    for (const body of ["{}", '{"token": 5}', '{"token": "as_x"}', '{"token": "as_00000000_0000000000000000000000", "x": 1}', '{"token": "as_00000000_0000000000000000000000", "was": "x"}', "nope"]) {
      a.equal((await register(tabKey, body)).status, 400, `/tab/link with ${body} → 400`)
    }
    const dead = await register(tabKey, JSON.stringify({ token: "as_00000000_0000000000000000000000" }))
    a.ok(dead.status === 400 && /isn't a live link/.test((await dead.json()).error?.message), "/tab with a token of no live link → 400")

    // ── The tab ──
    const listen = await mcp.call("counter_listen", { session }, { tasks: true })
    a.equal(listen.status, "working", "the agent listens (a task) before the person opens the link")
    const errors = []
    const tab = await browser.newPage()
    tab.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
    tab.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
    await tab.goto(tabUrl, { waitUntil: "load" })
    await until(() => tab.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "the app booted in the tab with the open's options", 15_000)
    const look = await tab.evaluate(() => ({
      hash: location.hash, href: location.href, card: !!document.querySelector(".as-card"), title: document.querySelector(".as-strip-title")?.textContent,
      icon: !!document.querySelector(".as-strip-icon svg"), conn: document.querySelector(".as-conn")?.textContent, docTitle: document.title,
      linkShown: !!document.querySelector(".link"),
    }))
    a.ok(look.hash === "" && !look.href.includes("#") && !look.href.includes(session), "the session left the address bar", { look })
    a.ok(!look.card && look.title === "Counter" && look.icon && look.conn === "AI connected" && !look.linkShown, "no card; the strip: the app's name and icon, AI connected; the app shows no link of its own", { look })

    let done = null
    await until(async () => { done = (await mcp.modern("tasks/get", { taskId: listen.taskId })).json?.result; return done?.status === "completed" }, "the listen task completes", 15_000)
    const woke = textOf(done.result)
    a.ok(/opened: The person opened Counter in a browser tab\. Use it with counter_call/.test(woke), "\"opened\" (in a browser tab) completed the listen task", { woke })
    const raw = woke.match(/The tab's own agent-socket link, for curl or client\.sh .*?closes\): (http:\/\/127\.0\.0\.1:\d+\/v1\/t\/as_\w+_[\w-]+\/agents\.md)/)?.[1]
    a.ok(raw?.startsWith(`${link}/v1/t/`), "…and gave the agent the tab's own link, on LINK_ORIGIN", { woke })

    // ── <name>_call and the raw link ──
    const list = await call({ session, path: "/tools.json" })
    a.ok(!list.isError && /HTTP 200/.test(textOf(list)) && textOf(list).includes('"/increment"') && textOf(list).includes('"/increment_later"'), "counter_call GET /tools.json: the tab's tools", { list })
    const inc = await call({ session, path: "/increment", body: { by: 2 } })
    a.ok(!inc.isError && /HTTP 200\n\{"count":9\}/.test(textOf(inc)), "counter_call /increment: the tab's handler answers", { inc })
    a.equal(await tab.evaluate(() => document.querySelector(".count").textContent), "9", "the tab shows it")
    const viaShell = await fetch(raw.replace(/\/agents\.md$/, "/count"))
    a.ok(viaShell.status === 200 && (await viaShell.json()).count === 9, "the raw link works from a shell (curl)")
    const later = await call({ session, path: "/increment_later", body: { by: 1, seconds: 1 } })
    const laterId = textOf(later).match(/"taskId":"([\w-]+)"/)?.[1]
    a.ok(/^HTTP 202/.test(textOf(later)) && laterId, "a 202 without MCP tasks: the task id", { later })
    let polled = null
    await until(async () => { polled = await call({ session, task_id: laterId }); return /^HTTP 200/.test(textOf(polled)) }, "the task's result by task_id", 15_000)
    a.ok(/"count":10/.test(textOf(polled)), "counter_call {task_id} gets the result", { polled })
    a.ok((await call({ session, task_id: laterId, path: "/count" })).isError, "task_id with a path is refused")
    const asTask = await call({ session, path: "/increment_later", body: { by: 1, seconds: 1 } }, { tasks: true })
    a.ok(asTask.resultType === "task" && /^as2\./.test(asTask.taskId), "with MCP tasks, a 202 becomes a task", { asTask })
    let tdone = null
    await until(async () => { tdone = (await mcp.modern("tasks/get", { taskId: asTask.taskId }, { meta: uiMeta({ tasks: true }) })).json?.result; return tdone?.status === "completed" }, "tasks/get on the hostname completes the tab's task", 15_000)
    a.ok(/"count":11/.test(textOf(tdone.result)), "…with the tab's result (its polls go to LINK_ORIGIN)", { tdone })
    const key = await call({ session, path: "/_as_seal_key" })
    a.ok(!key.isError && /^HTTP 200\n[A-Za-z0-9+/=]{300,}$/.test(textOf(key)), "the tab answers /_as_seal_key: sealed secrets work in a tab (not in a card)", { key: textOf(key).slice(0, 80) })

    // ── The person's action reaches the next listen (nothing went to a chat) ──
    await tab.click(".plus")
    await until(() => tab.evaluate(() => document.querySelector(".count").textContent === "12"), "the person pressed +")
    await sleep(300)
    const heard = await mcp.call("counter_listen", { session })
    a.ok(/action: The person pressed \+ \(the counter is at 12\)/.test(textOf(heard)), "the person's action comes back at the next listen, at once", { heard: textOf(heard) })
    a.ok(!/The tab's own agent-socket link/.test(textOf(heard)), "…without the link again (only with \"opened\")")
    a.equal((await send(`${origin}/apps/${counter.host}/s/${session}/state`, { headers: { origin: sandboxOrigin(`${origin}/mcp`) } }).then((r) => r.json())).tab, raw.match(/as_(\w{8})_/)[1], "the card's state names the tab by its link's session id")

    // ── A framing page gets nothing ──
    const evil = await browser.newPage()
    const framed = []
    evil.on("console", (m) => framed.push(m.text()))
    await evil.setRequestInterception(true)
    evil.on("request", (r) => r.url() === "http://evil.test/" ? r.respond({ status: 200, contentType: "text/html", body: `<iframe src="${tabUrl}"></iframe>` }) : r.continue())
    await evil.goto("http://evil.test/", { waitUntil: "load" })
    await sleep(1500)
    const inFrame = await Promise.all(evil.frames().slice(1).map((f) => f.evaluate(() => !!window.AgentSocketLoader).catch(() => false)))
    a.ok(inFrame.every((x) => !x) && framed.some((t) => /frame-ancestors|X-Frame-Options/.test(t)), "a page that frames the tab gets nothing: the browser refuses it", { framed, inFrame })
    await evil.close()
    a.equal(await tab.evaluate(() => document.documentElement.classList.contains("as-covered")), false, "…and the tab still runs the app")

    // ── A reload: a new link, the same session ──
    await tab.reload({ waitUntil: "load" })
    await until(() => tab.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "the reloaded tab boots again from the kept fragment", 15_000)
    a.ok(await tab.evaluate(() => location.hash === ""), "…with the fragment still out of the address bar")
    const afterReload = await mcp.call("counter_listen", { session })
    a.ok(/opened: The person opened Counter in a browser tab/.test(textOf(afterReload)) && !/tab_replaced/.test(textOf(afterReload)) && /The tab's own agent-socket link/.test(textOf(afterReload)),
      "the listen hears it opened again, with its new link (a reload left first: no takeover)", { text: textOf(afterReload) })
    const raw2 = textOf(afterReload).match(/(http:\/\/127\.0\.0\.1:\d+\/v1\/t\/as_\w+_[\w-]+\/agents\.md)/)?.[1]
    a.ok(raw2 && raw2 !== raw && (await fetch(raw.replace(/\/agents\.md$/, "/count"))).status >= 400, "the old tab's link ended with it (pagehide)", { raw, raw2 })
    a.ok(/"count":7/.test(textOf(await call({ session, path: "/count" }))), "counter_call reaches the reloaded tab")

    // A slow task in this tab, to ask for after the takeover.
    const slow = await call({ session, path: "/increment_later", body: { by: 1, seconds: 50 } })
    const slowId = textOf(slow).match(/"taskId":"([\w-]+)"/)?.[1]
    a.ok(slowId, "a slow task in the tab", { slow })

    // ── A second tab takes over; the first says so and stops ──
    const second = await browser.newPage()
    await second.goto(tabUrl, { waitUntil: "load" })
    await until(() => second.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "the second tab booted", 15_000)
    await until(() => tab.evaluate(() => document.documentElement.classList.contains("as-covered")), "the first tab learns it was replaced", 25_000)
    const firstSays = await tab.evaluate(() => ({ cover: document.querySelector(".as-cover").textContent, conn: document.querySelector(".as-conn").textContent }))
    a.ok(/open in another tab now/.test(firstSays.cover) && firstSays.conn === "moved to another tab", "the first tab says the app moved, and stops", { firstSays })
    await call({ session, path: "/increment", body: { by: 5 } })
    a.equal([await second.evaluate(() => document.querySelector(".count").textContent), await tab.evaluate(() => document.querySelector(".count").textContent)], ["12", "7"], "counter_call goes to the second tab only")
    const took = await mcp.call("counter_listen", { session })
    a.ok(/tab_replaced: The app moved to a newer browser tab/.test(textOf(took)) && /opened: The person opened Counter in a browser tab/.test(textOf(took)), "the relay itself tells the agent of the takeover (tab_replaced), then the new tab's opened", { text: textOf(took) })
    a.ok((await fetch(raw2.replace(/\/agents\.md$/, "/count"))).status >= 400, "the replaced tab's link no longer works")
    const gone = await call({ session, task_id: slowId })
    a.ok(gone.isError && /has no task .*moved to a newer tab.*call the tool again/.test(textOf(gone)), "a task of the replaced tab: says it went with that tab", { gone: textOf(gone) })
    const raw3 = textOf(took).match(/(http:\/\/127\.0\.0\.1:\d+\/v1\/t\/(as_\w+_[\w-]+)\/agents\.md)/)
    const back = await register(tabKey, JSON.stringify({ token: raw3[2], was: raw2.match(/as_(\w{8})_/)[1] }))
    a.ok(back.status === 409 && (await back.json()).error?.code === "tab_replaced", "a replaced tab handing in a renewed link (was: its old one) doesn't get the session back", { status: back.status })
    a.equal(await second.evaluate(() => document.documentElement.classList.contains("as-covered")), false, "…and the newer tab keeps it")
    await tab.close()

    // ── The card: Open in new tab, and the card pausing ──
    const card = await mcp.call("open_counter", { start: 3 }, { meta: uiMeta() })
    const resource = (await mcp.modern("resources/read", { uri: "ui://counter/app" }, { meta: uiMeta() })).json.result.contents[0]
    const via = { hosts: [SOCKET], send }
    const chat = await openFakeHost(browser, { resource, toolResult: card, context: webContext(), via })
    await until(async () => !!chat.appFrame() && await chat.appFrame().$(".as-card .as-open").then(Boolean), "the card", 15_000)
    const f = chat.appFrame()
    const shown = (sel) => f.evaluate((s) => getComputedStyle(document.querySelector(s)).display !== "none", sel)
    a.ok(await shown(".as-newtab"), "the card offers Open in new tab (the host can open links)")
    await chat.H(() => { window.H.refuseLinks = true })
    await f.click(".as-newtab")
    await until(() => f.evaluate(() => /didn't open the tab/.test(document.querySelector(".as-sub").textContent)), "a refused link says so", 5000)
    a.ok(await shown(".as-open"), "…and changes nothing: Open is still there")
    a.ok(await f.evaluate(() => document.querySelector(".as-state").textContent !== "open in a browser tab"), "…and doesn't pause the card")
    await chat.H(() => { window.H.refuseLinks = false })
    // The host opened it, but no tab started (a popup blocker, say): the card doesn't pause.
    await f.click(".as-newtab")
    await until(() => f.evaluate(() => /pauses once it runs there/.test(document.querySelector(".as-sub").textContent)), "an opened link: the card waits for the tab", 5000)
    await sleep(5000)
    a.ok(await shown(".as-open") && await f.evaluate(() => document.querySelector(".as-state").textContent !== "open in a browser tab"), "with no tab behind the open, the card stays as it was (Open is there)")
    const links = await chat.H(() => window.H.links)
    a.equal(links.at(-1), { url: card.structuredContent.tab }, "Open in new tab asked the host to open the tab link (ui/open-link)")
    // The tab starts: the card pauses. It closes: the card offers Open again.
    const cardTab = await browser.newPage()
    await cardTab.goto(card.structuredContent.tab, { waitUntil: "load" })
    await until(() => cardTab.evaluate(() => document.querySelector(".counter .count")?.textContent === "3"), "the card's tab booted", 15_000)
    await until(() => f.evaluate(() => document.querySelector(".as-state").textContent === "open in a browser tab"), "the card pauses once its tab runs", 20_000)
    a.ok(!(await shown(".as-open")), "the paused card offers no Open")
    await cardTab.close()
    await until(() => shown(".as-open"), "the tab closed: the card offers Open again", 20_000)
    // The app running in the card, then a tab: the card pauses and frees its copy.
    await f.click(".as-open")
    await until(() => f.evaluate(() => document.querySelector(".counter .count")?.textContent === "3"), "the app opened in the card", 15_000)
    await chat.H(() => window.H.setMode("inline"))
    await until(() => shown(".as-newtab"), "back in the chat, the card shows Open in new tab", 5000)
    await f.click(".as-newtab")
    const cardTab2 = await browser.newPage()
    await cardTab2.goto(card.structuredContent.tab, { waitUntil: "load" })
    await until(() => f.evaluate(() => document.querySelector(".as-state").textContent === "open in a browser tab"), "the card pauses", 20_000)
    a.ok(!(await f.evaluate(() => !!document.querySelector(".counter"))) && !(await shown(".as-open")), "the paused card freed the app and offers no Open")
    const redirected = await chat.H(() => window.H.call("tools/call", { name: "count", arguments: {} }))
    a.ok(redirected.result?.isError && /open in a browser tab.*counter_call/.test(redirected.result.content[0].text), "the card's page tools point to counter_call", { redirected })
    const plainChat = await openFakeHost(browser, { resource, toolResult: card, context: webContext(), via, caps: { message: HOST_CAPS.message } })
    await until(async () => !!plainChat.appFrame() && await plainChat.appFrame().$(".as-card .as-open").then(Boolean), "a card in a chat without openLinks", 15_000)
    a.equal(await plainChat.appFrame().evaluate(() => getComputedStyle(document.querySelector(".as-newtab")).display), "none", "a chat that can't open links shows no Open in new tab")
    await Promise.all([plainChat.page.close(), chat.page.close(), cardTab2.close()])

    // ── The hour a link nobody opened works ──
    await sleep(Math.max(0, staleAt + UNOPENED_MS + 1000 - Date.now()))
    const liveToken = raw3[2]
    // A page event (an "opened", say) with the stale link's key doesn't count as its first open.
    a.equal((await tabApi("event?hold=0", stale, { method: "POST", body: JSON.stringify({ kind: "opened", text: "forged" }) })).status, 200, "the stale link's key may post a page event")
    const expired = await register(stale, JSON.stringify({ token: liveToken }))
    a.ok(expired.status === 404 && /link expired/.test((await expired.json()).error?.message), "a link nobody opened within APP_UNOPENED_TTL_MS: /tab/link → 404, expired (an opened event doesn't lift it)", { status: expired.status })
    const late = await browser.newPage()
    await late.goto(staleOpen.tab, { waitUntil: "load" })
    await until(() => late.evaluate(() => document.documentElement.classList.contains("as-covered")), "the late tab", 15_000)
    a.ok(/can't open from this link.*expired/.test(await late.evaluate(() => document.querySelector(".as-cover").textContent)) && !(await late.evaluate(() => !!document.querySelector(".counter"))),
      "…and the page says so, without starting the app")
    const broken = await browser.newPage()
    await broken.goto(`${origin}/apps/${counter.host}/tab`, { waitUntil: "load" })
    await until(() => broken.evaluate(() => document.documentElement.classList.contains("as-covered")), "a tab link without its fragment", 15_000)
    a.ok(/incomplete/.test(await broken.evaluate(() => document.querySelector(".as-cover").textContent)), "a tab without its key says the link is incomplete")
    await Promise.all([late.close(), broken.close()])
    // A tab that dies without closing (its page crashed): its link answers no more.
    await (await second.createCDPSession()).send("Page.crash").catch(() => {})
    let crashed = null
    await until(async () => { crashed = await call({ session, path: "/count" }); return crashed.isError }, "a call after the tab crashed", 20_000)
    a.ok(/browser tab isn't connected: it was closed/.test(textOf(crashed)), "a tab that died: counter_call says so (not the relay's raw error)", { crashed: textOf(crashed) })
    await second.close().catch(() => {})
    const third = await browser.newPage()
    await third.goto(tabUrl, { waitUntil: "load" })
    await until(() => third.evaluate(() => !!document.querySelector(".counter .count")), "another tab", 15_000)
    await third.close()
    let closed = null
    await until(async () => { closed = await call({ session, path: "/count" }); return closed.isError }, "a call after the tab closed", 10_000)
    a.ok(/isn't open in a browser tab/.test(textOf(closed)), "a tab the person closed left the session: counter_call says it isn't open in a tab", { closed: textOf(closed) })

    // ── Usage: the tab's steps, with no ids ──
    const usage = await (await fetch(`${R.url}/_debug/usage`)).json()
    const steps = new Set(usage.map((p) => p.blobs[4]))
    a.ok(["tab_page", "tab", "call"].every((s) => steps.has(s)) && usage.some((p) => p.blobs[4] === "page_event" && p.blobs[7] === "tab"), "usage events: tab_page, tab, call, and the tab's page events", { steps: [...steps] })
    a.ok(!/ass\.|as_[0-9A-Z]{8}_/.test(JSON.stringify(usage)), "…with no session id or token in them")
    a.ok(!errors.some((e) => /Content Security Policy|Refused to/.test(e)), "the tab ran under its CSP with nothing refused", { errors })
  } finally {
    await browser.close()
    await R.stop()
    await counter.close()
    await other.close()
  }
  return a
}
