// 63-app-tab — an app opened in a browser tab, by a link (relay/src/apps.ts,
// the tab; sdk/src/mcp-app.ts, the tab door), on a connector hostname of a relay
// with LINK_ORIGIN. In Chromium, with the hostnames mapped to the local relay.
//   - the tab's page and its headers (CSP from the manifest, no caching), the
//     pinned script with integrity, no tab on the relay's own host;
//   - every client of the hostname gets open, listen and <name>_call; open
//     answers with the card and the tab link, its text by the client;
//   - the tab: the session and the open's options in the fragment; no card; the
//     AI strip; the link handed in; "opened" wakes a listen task, which
//     also gives the tab's own link;
//   - <name>_call: tools.json, a call, a 202 polled by task_id and as an MCP task
//     (tasks/get on the hostname), the app's sealed-secret key; the raw link
//     works from a shell; the person's action reaches the next listen;
//   - the /tab endpoint's checks (origin, body, a live token);
//   - a reload and a second tab take over (the first tab says so and stops; the
//     relay itself tells the agent, tab_replaced); a replaced tab can't take the
//     session back; a task of the replaced tab says where it went;
//   - the card (a fake chat): Open in new tab through ui/open-link (none
//     without openLinks; a refusal, {isError: true}, changes nothing; an open
//     with no tab behind it doesn't pause), the card pausing once a tab runs
//     (keeps the work, frees the app), its page tools pointing to <name>_call,
//     and un-pausing when the tab closes;
//   - a link without its session, a tab that died and a closed tab: each says so;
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
import { serveApp, mcpClient, sandboxOrigin, uiMeta, textOf, viaHost, sleep } from "../lib/apps.mjs"
import { openFakeHost, webContext, CHROME_ARGS, HOST_CAPS } from "../lib/fake-claude-host.mjs"

const CHROMIUM_PATH = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")
const SOCKET = "socket.example.test", PINNED = "pinned.example.test"
const names = (r) => (r?.json?.result?.tools ?? []).map((t) => t.name)
const sri = (bytes) => "sha384-" + createHash("sha384").update(bytes).digest("base64")
const b64url = (s) => Buffer.from(s).toString("base64url")

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relay" }
  if (!fs.existsSync(CHROMIUM_PATH)) return { skip: `${CHROMIUM_PATH} not present (set CHROMIUM_PATH)` }
  const a = new Assert("63-app-tab")
  const counter = await serveApp({ dir: EXAMPLE })
  const integrity = sri(fs.readFileSync(path.join(EXAMPLE, "app.js")))
  const port = await freePort()
  const link = `http://127.0.0.1:${port}`
  const R = await bootRelay({
    port, inspectorPort: await freePort(),
    vars: {
      DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1", HEARTBEAT_TIMEOUT_MS: "300000", APP_LISTEN_WAIT_MS: "1500",
      CONNECTOR_DOMAINS: "on", LINK_ORIGIN: link,
      CONNECTORS_JSON: JSON.stringify([
        { hostname: SOCKET, title: "Counter Co", apps: [{ name: "counter", host: counter.host }] },
        { hostname: PINNED, apps: [{ name: "counter", host: counter.host, integrity }] },
      ]),
    },
  })
  const send = viaHost(R.url)
  const origin = `http://${SOCKET}`
  const get = (host, p, init) => send(`http://${host}${p}`, init)
  const mcp = mcpClient(`${origin}/mcp`, send)
  // The tab hands in its link at the session's /tab, from its own origin (the hostname's).
  const register = (session, body, o = origin) => send(`${origin}/apps/${counter.host}/s/${session}/tab`, { method: "POST", headers: { "content-type": "text/plain", ...(o ? { origin: o } : {}) }, body })
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM_PATH, headless: true,
    args: [...CHROME_ARGS, `--host-resolver-rules=MAP ${SOCKET} 127.0.0.1:${port}, MAP ${PINNED} 127.0.0.1:${port}`,
      `--unsafely-treat-insecure-origin-as-secure=${origin},http://${PINNED}`],
  })
  const call = (args, opts) => mcp.call("counter_call", args, opts)

  try {
    // ── The tab's page ──
    const page0 = await get(SOCKET, `/apps/${counter.host}/tab`)
    const html = await page0.text()
    const csp = page0.headers.get("content-security-policy") ?? ""
    a.ok(page0.status === 200 && /text\/html/.test(page0.headers.get("content-type")), "the hostname serves the app's tab page", { status: page0.status })
    a.ok(page0.headers.get("cache-control") === "no-store" && page0.headers.get("x-content-type-options") === "nosniff", "…not cached", { headers: Object.fromEntries(page0.headers) })
    // Framed, the page would take the framing site for the chat (release review of 0.7.0): no site may frame it.
    a.ok(/frame-ancestors 'none'/.test(page0.headers.get("content-security-policy") ?? "") && page0.headers.get("x-frame-options") === "DENY", "…and no site may frame it", { headers: Object.fromEntries(page0.headers) })
    a.ok(csp.includes(`script-src 'self' 'unsafe-inline' 'unsafe-eval' blob: ${counter.origin}`) && csp.includes(`connect-src 'self' ${link} ws://127.0.0.1:${port} blob: data:`)
      && /^default-src 'none'/.test(csp) && /object-src 'none'/.test(csp) && /form-action 'none'/.test(csp),
    "…and a CSP from the manifest: its script's origin, the link origin for the tab's link session", { csp })
    a.ok(html.includes(`"link":"${link}"`) && html.includes(`src="${origin}/apps/runtime.js"`) && html.includes(`src="${counter.origin}/app.js"`) && /location\.hash/.test(html),
      "…which loads the runtime from the hostname and the app's script, and reads the fragment", { html: html.slice(0, 1500) })
    const pinned = await (await get(PINNED, `/apps/${counter.host}/tab`)).text()
    a.ok(pinned.includes(`src="http://${PINNED}/apps/${counter.host}/script.js"`), "with integrity, the tab loads the hostname's pinned script")
    a.equal((await fetch(`${R.url}/apps/${counter.host}/tab`)).status, 404, "no tab on the relay's own host")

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
    a.equal(tabUrl, `${origin}/apps/${counter.host}/tab#s=${session}&o=${b64url('{"start":7}')}`, "open: the tab link carries the session and the options in its fragment")
    a.ok(/can't show Counter's card/.test(textOf(opened)) && textOf(opened).includes(tabUrl) && /counter_call/.test(textOf(opened)), "…and tells a client that shows no MCP Apps to give the person the link", { text: textOf(opened) })
    const inChat = await mcp.call("open_counter", {}, { meta: uiMeta() })
    a.ok(/clicks Open on the card/.test(textOf(inChat)) && /Open in new tab/.test(textOf(inChat)) && textOf(inChat).includes(inChat.structuredContent.tab) && /If this chat shows no card/.test(textOf(inChat))
      && !inChat.structuredContent.tab.includes("&o="), "…a client that shows them: the card first, the tab as the other way (no options: no o=)", { text: textOf(inChat) })

    // The options limit is in UTF-8 bytes, as the link carries them: what the relay takes, a tab can read.
    const wide = await mcp.call("open_counter", { start: 1, note: "界".repeat(5000) })
    a.ok(wide.isError && /too large \(15\d{3} bytes/.test(textOf(wide)), "open: 8 KiB of options in UTF-8 bytes (5,000 CJK characters are 15 KB)", { text: textOf(wide) })
    const wideOk = (await mcp.call("open_counter", { start: 4, note: "界".repeat(2700) })).structuredContent.tab
    const early = await call({ session, path: "/count" })
    a.ok(early.isError && /isn't open in a browser tab/.test(textOf(early)), "counter_call before a tab: says how to open one", { early })
    a.ok((await call({ session, path: "/count", link: "x" })).isError, "counter_call refuses an argument it doesn't take")
    a.ok(/session must be/.test(textOf(await call({ session: "ass.nope", path: "/count" }))), "…and a session that isn't one")

    // ── /tab's checks ──
    const T0 = "0".repeat(32), DEAD = "as_00000000_0000000000000000000000"
    a.equal((await register(session, JSON.stringify({ token: DEAD, tab: T0 }), "https://evil.example.org")).status, 403, "/tab from another origin → 403, as the card's endpoints")
    a.equal((await register(session, JSON.stringify({ token: DEAD, tab: T0 }), null)).status, 403, "/tab without an origin → 403")
    for (const body of ["{}", '{"token": 5, "tab": "' + T0 + '"}', '{"token": "as_x", "tab": "' + T0 + '"}', `{"token": "${DEAD}"}`, `{"token": "${DEAD}", "tab": "x"}`, `{"token": "${DEAD}", "tab": "${T0}", "x": 1}`, "nope"]) {
      a.equal((await register(session, body)).status, 400, `/tab with ${body} → 400`)
    }
    const dead = await register(session, JSON.stringify({ token: DEAD, tab: T0 }))
    a.ok(dead.status === 400 && /isn't a live link/.test((await dead.json()).error?.message), "/tab with a token of no live link → 400")

    // ── The tab ──
    const listen = await mcp.call("counter_listen", { session }, { tasks: true })
    a.equal(listen.status, "working", "the agent listens (a task) before the person opens the link")
    const errors = []
    const tab = await browser.newPage()
    // The id this tab (after a reload, the reloaded one) hands its links in under.
    let firstTabId = ""
    tab.on("request", (r) => { if (r.method() === "POST" && r.url().endsWith(`/s/${session}/tab`)) firstTabId = JSON.parse(r.postData()).tab })
    tab.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
    tab.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
    await tab.goto(tabUrl, { waitUntil: "load" })
    await until(() => tab.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "the app booted in the tab with the open's options", 15_000)
    const look = await tab.evaluate(() => ({
      hash: location.hash, href: location.href, card: !!document.querySelector(".as-card"), title: document.querySelector(".as-strip-title")?.textContent,
      icon: !!document.querySelector(".as-strip-icon svg"), conn: document.querySelector(".as-conn")?.textContent, docTitle: document.title,
      linkShown: !!document.querySelector(".link"),
    }))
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
    a.equal((await send(`${origin}/apps/${counter.host}/s/${session}/state`, { headers: { origin: sandboxOrigin(`${origin}/mcp`) } }).then((r) => r.json())).tab, firstTabId, "the card's state names the tab by the tab's id")

    // ── A reload: a new link, the same session ──
    await tab.reload({ waitUntil: "load" })
    await until(() => tab.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "the reloaded tab boots again from the kept fragment", 15_000)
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

    // ── A newer tab takes over and leaves before the first tab checks: the first still learns it was replaced ──
    // The app may replace what is in its element: here it keeps only its counter (the tab's cover isn't in there).
    await tab.evaluate(() => { const el = document.querySelector(".counter").parentElement; el.replaceChildren(document.querySelector(".counter")) })
    // The first tab is frozen (no checks) while the newer one comes and goes, so it can't see it.
    const freeze = await tab.createCDPSession()
    await freeze.send("Page.setWebLifecycleState", { state: "frozen" })
    const quick = await browser.newPage()
    await quick.goto(tabUrl, { waitUntil: "load" })
    await until(() => quick.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "a newer tab booted", 15_000)
    await quick.close()
    await freeze.send("Page.setWebLifecycleState", { state: "active" })
    await until(() => tab.evaluate(() => document.documentElement.classList.contains("as-covered")), "the first tab learns it was replaced, though the newer tab left", 25_000)
    const second = await browser.newPage()
    await second.goto(tabUrl, { waitUntil: "load" })
    await until(() => second.evaluate(() => document.querySelector(".counter .count")?.textContent === "7"), "the second tab booted", 15_000)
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
    // Two tabs hand in at the same moment on a session not started yet: one replaces the other, not two owners.
    const race = (await mcp.call("open_counter", { start: 1 })).structuredContent.session
    const [ta, tb] = ["a".repeat(32), "b".repeat(32)]
    const raced = await Promise.all([ta, tb].map((t) => register(race, JSON.stringify({ token: raw3[2], tab: t }))))
    const holder = (await send(`${origin}/apps/${counter.host}/s/${race}/state`, { headers: { origin: sandboxOrigin(`${origin}/mcp`) } }).then((r) => r.json())).tab
    const lost = await register(race, JSON.stringify({ token: raw3[2], tab: holder === ta ? tb : ta }))
    a.ok(raced.every((r) => r.status === 200) && (holder === ta || holder === tb) && lost.status === 409,
      "two tabs handing in at once on a new session: the other one counts as replaced (409), not a second owner", { statuses: raced.map((r) => r.status), holder, lost: lost.status })
    const back = await register(session, JSON.stringify({ token: raw3[2], tab: firstTabId }))
    a.ok(/^[0-9a-f]{32}$/.test(firstTabId) && back.status === 409 && (await back.json()).error?.code === "tab_replaced", "a replaced tab handing in a link (under its own id) doesn't get the session back", { status: back.status, firstTabId })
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
    await sleep(2500)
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
    // The app running in a card (a fresh one: no checks pending from the button), then the person follows the open's
    // link (not the card's button): the card pauses all the same, and frees its copy.
    const card2 = await mcp.call("open_counter", { start: 3 }, { meta: uiMeta() })
    const chat2 = await openFakeHost(browser, { resource, toolResult: card2, context: webContext(), via })
    await until(async () => !!chat2.appFrame() && await chat2.appFrame().$(".as-card .as-open").then(Boolean), "a second card", 15_000)
    const f2 = chat2.appFrame()
    await f2.click(".as-open")
    await until(() => f2.evaluate(() => document.querySelector(".counter .count")?.textContent === "3"), "the app opened in the card", 15_000)
    const cardTab2 = await browser.newPage()
    await cardTab2.goto(card2.structuredContent.tab, { waitUntil: "load" })
    await until(() => cardTab2.evaluate(() => !!document.querySelector(".counter .count")), "the card's session's tab booted", 15_000)
    await chat2.page.bringToFront()  // the person comes back to the chat
    await until(() => f2.evaluate(() => document.querySelector(".as-state").textContent === "open in a browser tab"), "the card whose app is open pauses when the app opens in a tab by the link", 20_000)
    a.ok(!(await f2.evaluate(() => !!document.querySelector(".counter"))) && await f2.evaluate(() => getComputedStyle(document.querySelector(".as-open")).display === "none"), "the paused card freed the app and offers no Open")
    const redirected = await chat2.H(() => window.H.call("tools/call", { name: "count", arguments: {} }))
    a.ok(redirected.result?.isError && /open in a browser tab.*counter_call/.test(redirected.result.content[0].text), "the card's page tools point to counter_call", { redirected })
    const plainChat = await openFakeHost(browser, { resource, toolResult: card, context: webContext(), via, caps: { message: HOST_CAPS.message } })
    await until(async () => !!plainChat.appFrame() && await plainChat.appFrame().$(".as-card .as-open").then(Boolean), "a card in a chat without openLinks", 15_000)
    a.equal(await plainChat.appFrame().evaluate(() => getComputedStyle(document.querySelector(".as-newtab")).display), "none", "a chat that can't open links shows no Open in new tab")
    await Promise.all([plainChat.page.close(), chat.page.close(), chat2.page.close(), cardTab2.close()])

    const widePage = await browser.newPage()
    await widePage.goto(wideOk, { waitUntil: "load" })
    await until(() => widePage.evaluate(() => document.querySelector(".counter .count")?.textContent === "4"), "a tab of nearly 8 KiB of non-ASCII options boots", 15_000)
    await widePage.close()
    const broken = await browser.newPage()
    await broken.goto(`${origin}/apps/${counter.host}/tab`, { waitUntil: "load" })
    await until(() => broken.evaluate(() => document.documentElement.classList.contains("as-covered")), "a tab link without its fragment", 15_000)
    a.ok(/incomplete/.test(await broken.evaluate(() => document.querySelector(".as-cover").textContent)), "a tab without its session says the link is incomplete")
    await broken.close()
    // ── The tab's link session ends; the relay takes its renewed link's hand-in, but the answer is lost (503): the tab
    // tries again, with the same link, and that counts as done ──
    const secondLink = textOf(took).match(/\/v1\/t\/as_(\w{8})_/)[1]
    let lostOnce = false, firstStatus = 0
    const retried = []
    // A state check from before the renewal, its answer held until the renewal's hand-in is answered.
    let holdNext = false, held = null
    await second.setRequestInterception(true)
    second.on("request", async (r) => {
      if (holdNext && r.method() === "GET" && r.url().includes(`/s/${session}/state`)) {
        holdNext = false
        const res = await send(r.url(), { headers: { "sec-fetch-site": "same-origin" } })
        held = { r, status: res.status, body: await res.text() }
        return
      }
      if (!lostOnce && r.method() === "POST" && r.url().endsWith(`/s/${session}/tab`)) {
        lostOnce = true
        firstStatus = (await send(r.url(), { method: "POST", headers: { "content-type": "text/plain", origin }, body: r.postData() })).status
        // While the answer is still out, the tab checks the state: the relay names the renewed link already.
        const polled = stateChecks
        await second.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
        await until(() => stateChecks > polled, "the tab checked the state while its hand-in's answer was out", 5000)
        await sleep(200)
        return r.respond({ status: 503, contentType: "application/json", body: '{"error":{"code":"internal_error","message":"down"}}' })
      }
      return r.continue()
    })
    let stateChecks = 0
    second.on("response", (r) => {
      if (r.request().method() === "POST" && r.url().endsWith(`/s/${session}/tab`) && r.status() !== 503) {
        retried.push(r.status())
        if (held) { const h = held; held = null; void h.r.respond({ status: h.status, contentType: "application/json", body: h.body }) }
      }
      if (r.url().includes(`/s/${session}/state`)) stateChecks++
    })
    holdNext = true
    await second.evaluate(() => document.dispatchEvent(new Event("visibilitychange")))
    await until(() => !!held, "a state check from before the renewal, held", 5000)
    const heldBody = held.body
    await fetch(`${R.url}/_debug/kill-ws/${secondLink}?end=1`, { method: "POST" })
    let renewed = null
    await until(async () => { renewed = await call({ session, path: "/count" }); return !renewed.isError && retried.length > 0 }, "the renewed link reaches the tab after a lost answer", 20_000)
    await sleep(500)
    a.ok(lostOnce && firstStatus === 200 && retried[0] === 200 && /"count":12/.test(textOf(renewed)) && !(await second.evaluate(() => document.documentElement.classList.contains("as-covered"))),
      "a renewed link's hand-in whose answer was lost is tried again, and the retry (the same link, the same tab) is taken: 200 both times; a state check meanwhile doesn't take the tab's own renewed link for another tab", { lostOnce, firstStatus, retried, renewed: textOf(renewed) })
    a.ok(held === null && /"mine":true/.test(heldBody) && !(await second.evaluate(() => document.documentElement.classList.contains("as-covered"))), "a state answer from before the renewal, arriving after it, doesn't tear the tab down", { heldBody })
    await second.setRequestInterception(false)

    // A tab that dies without closing (its page crashed): its link answers no more.
    // Page.crash never answers (the page is gone): not awaited, or it waits for CDP's 180 s timeout.
    void (await second.createCDPSession()).send("Page.crash").catch(() => {})
    let crashed = null
    await until(async () => { crashed = await call({ session, path: "/count" }); return crashed.isError }, "a call after the tab crashed", 20_000)
    a.ok(/browser tab isn't connected: it was closed/.test(textOf(crashed)), "a tab that died: counter_call says so (not the relay's raw error)", { crashed: textOf(crashed) })
    await second.close().catch(() => {})
    const third = await browser.newPage()
    await third.goto(tabUrl, { waitUntil: "load" })
    await until(() => third.evaluate(() => !!document.querySelector(".counter .count")), "another tab", 15_000)
    // Away and Back (the back/forward cache may restore the page): the tab connects again, and the agent reaches it.
    await third.goto(`${origin}/`, { waitUntil: "load" })
    await third.goBack({ waitUntil: "load" })
    let afterBack = null
    await until(async () => { afterBack = await call({ session, path: "/count" }); return !afterBack.isError }, "the tab reached again after Back", 20_000)
    a.ok(!afterBack.isError && !(await third.evaluate(() => document.documentElement.classList.contains("as-covered"))), "after going away and Back, the tab runs and the agent reaches it", { afterBack: textOf(afterBack) })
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
  }
  return a
}
