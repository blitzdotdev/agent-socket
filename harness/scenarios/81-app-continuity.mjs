// 81-app-continuity — an app's work across cards, in Chromium.
//
// The relay asks claude.ai to open the app in the side panel
// (_meta.ui.preferredDisplayMode) and tells the agent how to show a fresh
// card. A page opened straight into fullscreen shows its card until Open. A
// page tool's reply in MCP's tool-result shape reaches the agent as it is,
// also when it comes later as a result event. An app with save() and
// restore(): after a tool call the SDK keeps what save() returns in the page's
// Cache Storage; a second card (the same page origin) offers Continue, which
// boots the app and hands it back; the opened event says so. Open new starts
// fresh. Images in a ui/message fallback become a placeholder, not base64.
//
// Needs Chromium (CHROMIUM_PATH, default /usr/bin/chromium); SKIP without it.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import puppeteer from "puppeteer-core"
import { Assert } from "../lib/assert.mjs"
import { needsDebug, until } from "../lib/relay.mjs"
import { serveApp, appClient, goodManifest, textOf, sleep } from "../lib/apps.mjs"
import { openFakeHost, webContext, CHROME_ARGS } from "../lib/fake-claude-host.mjs"

const CHROMIUM_PATH = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

const APP = `(async () => {
  let total = 0
  let el = null
  const delays = []
  const show = () => { if (el) el.textContent = "total " + total }
  const native = (text) => ({ content: [{ type: "text", text }, { type: "image", data: "${PNG}", mimeType: "image/png" }] })
  const app = await AgentSocket.connect({ baseUrl: "https://agentsocket.dev", appId: "keeper", agentsMd: "# Keeper",
    tools: [
      { path: "/add", description: "Adds n.", handler: ({ body }) => { total += JSON.parse(body).n; show(); return native("total " + total + "\\nadded " + JSON.parse(body).n) } },
      { path: "/shot_later", description: "An image, later.", handler: () => { setTimeout(() => app.completeTask("k2", { body: native("shot done") }), 200); return { status: 202, taskId: "k2" } } },
      { path: "/later", description: "Adds 1, later.", handler: () => { setTimeout(() => { total += 1; show(); app.completeTask("k1", { body: native("later done") }) }, 300); return { status: 202, taskId: "k1" } } },
    ],
    boot: (e) => { el = e; show() },
    save: async () => { const v = total; const d = delays.shift() ?? 0; if (d) await new Promise((r) => setTimeout(r, d)); return { total: v } },
    restore: (s) => { total = s.total; show() },
  })
  window.keeperTell = (t) => app.tell("action", t, { shot: "data:image/png;base64,${PNG}" })
  // Two saves whose save() resolve in reverse order: the later one's state must be what is kept.
  window.keeperSaveRace = async () => { delays.push(400, 0); total = 100; const a = app.save(); total = 200; const b = app.save(); await Promise.all([a, b]) }
})()`

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  if (!fs.existsSync(CHROMIUM_PATH)) return { skip: `${CHROMIUM_PATH} not present (set CHROMIUM_PATH)` }
  const a = new Assert("81-app-continuity")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-keeper-"))
  fs.writeFileSync(path.join(dir, "app.js"), APP)
  const site = await serveApp({ dir, manifest: goodManifest({ name: "keeper", title: "Keeper", card: { title: "Keeper" }, csp: { connectDomains: [], resourceDomains: [] }, open: { description: "Open it.", inputSchema: { type: "object" } }, display: "fullscreen" }) })
  const c = appClient(site.host)
  const browser = await puppeteer.launch({ executablePath: CHROMIUM_PATH, headless: true, args: CHROME_ARGS })
  try {
    const instructions = (await c.legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {} }))?.result?.instructions ?? ""
    a.ok(/calling open_keeper again shows a fresh card at the end/.test(instructions), "the instructions say how to show the card again", { instructions })
    const resource = (await c.modern("resources/read", { uri: "ui://keeper/app" })).json.result.contents[0]
    a.equal(resource._meta.ui.preferredDisplayMode, "fullscreen", "display: \"fullscreen\" in the manifest: the resource asks to open in the side panel")

    // ── The first card: the host opened it in the side panel ──
    const opened = await c.call("open_keeper", {})
    a.ok(/calling open_keeper again shows a fresh card at the end/.test(textOf(opened)), "the open result says how to show the card again", { text: textOf(opened) })
    const chat = await openFakeHost(browser, { resource, toolResult: opened, context: webContext({ displayMode: "fullscreen" }) })
    await until(async () => !!chat.appFrame() && await chat.appFrame().$(".as-open").then(Boolean), "the card", 10_000)
    const f = chat.appFrame()
    await until(() => f.evaluate(() => !document.querySelector(".as-open").disabled), "Open enabled (the session arrived)", 10_000)
    const card = await f.evaluate(() => ({ full: document.documentElement.classList.contains("as-mode-full"), card: document.documentElement.classList.contains("as-mode-card"),
      shown: document.querySelector(".as-card").offsetHeight > 0, cont: document.querySelector(".as-continue").offsetHeight > 0, label: document.querySelector(".as-open").textContent }))
    a.ok(card.full && card.card && card.shown && !card.cont && card.label === "Open", "in the side panel before Open: the card shows, no Continue (nothing kept yet)", { card })
    await f.click(".as-open")
    await until(() => f.evaluate(() => document.querySelector(".as-app").textContent === "total 0"), "the app booted", 10_000)
    a.equal(await f.evaluate(() => document.documentElement.classList.contains("as-mode-card")), false, "booted in the side panel: the app, not the card")

    const add = await chat.H(() => window.H.call("tools/call", { name: "add", arguments: { n: 5 } }))
    a.ok(!add.result?.isError && add.result?.content?.[0]?.text === "total 5\nadded 5" && add.result.content[1]?.type === "image" && add.result.content[1].data === PNG,
      "a reply in MCP's tool-result shape reaches the agent as it is: text as text, the image as an image", { add: add.result })

    const session = opened.structuredContent.session
    // Nobody listened when the card opened: the first listen hears "opened" (it was kept for it).
    const t0 = await c.call("keeper_listen", { session }, { tasks: true })
    const g0 = (await c.modern("tasks/get", { taskId: t0.taskId })).json?.result
    a.ok(g0?.status === "completed" && /opened: The person opened Keeper/.test(textOf(g0.result)), "opened before any listen: the first listen hears it", { text: textOf(g0?.result) })
    const t = await c.call("keeper_listen", { session }, { tasks: true })
    await sleep(1600) // add's own save is done: only the 202's completion can keep what it changes
    await chat.H(() => window.H.call("tools/call", { name: "later", arguments: {} }))
    let got = null
    await until(async () => { got = (await c.modern("tasks/get", { taskId: t.taskId })).json?.result; return got?.status === "completed" }, "the result event", 10_000)
    const text = textOf(got.result)
    a.ok(/result: Task k1 finished \(status 200\)\nlater done/.test(text) && !text.includes(PNG) && got.result.content.some((x) => x.type === "image" && x.data === PNG),
      "a later result in MCP's shape: its text as text and its image as an image in the wake", { text })

    // Kept a second after the 202 finished too; nobody listens now, so the action goes by ui/message, without the base64.
    await sleep(1600)
    const kept = () => f.evaluate(async () => (await (await caches.open("agent-socket-apps")).match("https://agent-socket.invalid/apps/keeper/state"))?.json())
    a.equal(await kept(), { total: 6 }, "kept after the 202 call finished: total 6")
    await f.evaluate(() => window.keeperSaveRace())
    a.equal(await kept(), { total: 200 }, "two saves resolving in reverse order: the later one's state is kept")
    await f.evaluate(() => window.keeperTell("pressed the button"))
    await until(() => chat.H(() => window.H.messages.some((m) => /pressed the button/.test(m.content?.text))), "the action's ui/message", 25_000)
    const msg = (await chat.H(() => window.H.messages)).find((m) => /pressed the button/.test(m.content?.text))?.content?.text ?? ""
    a.ok(/pressed the button/.test(msg) && msg.includes('"shot":"[image]"') && !msg.includes(PNG), "a ui/message fallback carries a placeholder, not the image's base64", { msg })
    await chat.H(() => window.H.call("tools/call", { name: "shot_later", arguments: {} }))
    await until(() => chat.H(() => window.H.messages.some((m) => /Task k2 finished/.test(m.content?.text))), "the 202 result's ui/message", 25_000)
    const msg2 = (await chat.H(() => window.H.messages)).find((m) => /Task k2 finished/.test(m.content?.text))?.content?.text ?? ""
    a.ok(msg2.includes("shot done") && msg2.includes('"[image]"') && !msg2.includes(PNG), "a native image in a ui/message fallback is a placeholder too", { msg2 })
    // The first card stays open: a second card continues, and the first one going away later must not overwrite that.

    // ── A second card: Continue ──
    const opened2 = await c.call("open_keeper", {})
    const chat2 = await openFakeHost(browser, { resource, toolResult: opened2, context: webContext() })
    await until(async () => !!chat2.appFrame() && await chat2.appFrame().$(".as-continue").then(Boolean), "the second card", 10_000)
    const f2 = chat2.appFrame()
    await until(() => f2.evaluate(() => document.querySelector(".as-continue").offsetHeight > 0), "Continue shows", 10_000)
    const c2 = await f2.evaluate(() => ({ label: document.querySelector(".as-open").textContent, title: document.querySelector(".as-continue").title }))
    a.ok(c2.label === "Open new" && /Continue the work kept/.test(c2.title), "the second card offers Continue next to Open new", { c2 })
    const t2 = await c.call("keeper_listen", { session: opened2.structuredContent.session }, { tasks: true })
    await f2.click(".as-continue")
    await until(() => f2.evaluate(() => document.querySelector(".as-app").textContent === "total 200"), "the kept work restored", 10_000)
    a.pass("Continue booted the app and restored the kept work (total 200)")
    await until(async () => { got = (await c.modern("tasks/get", { taskId: t2.taskId })).json?.result; return got?.status === "completed" }, "the opened event", 10_000)
    a.ok(/opened: The person opened Keeper\. It continues the work kept/.test(textOf(got.result)), "the opened event tells the agent the work continued", { text: textOf(got.result) })
    await chat2.H(() => window.H.call("tools/call", { name: "add", arguments: { n: 1 } }))
    await sleep(1600)
    const kept2 = () => f2.evaluate(async () => (await (await caches.open("agent-socket-apps")).match("https://agent-socket.invalid/apps/keeper/state"))?.json())
    a.equal(await kept2(), { total: 201 }, "the second card kept its own change (total 201)")
    const td = await chat.H(() => window.H.call("ui/resource-teardown", {}))
    a.ok(td.result && !td.error, "the first card's teardown is answered")
    a.equal(await kept2(), { total: 201 }, "the first card going away kept nothing over the second card's newer work")
    await chat.page.close()
    await chat2.page.close()

    // ── A third card: Open new starts fresh ──
    const opened3 = await c.call("open_keeper", {})
    const chat3 = await openFakeHost(browser, { resource, toolResult: opened3, context: webContext({ theme: "dark" }) })
    await until(async () => !!chat3.appFrame() && await chat3.appFrame().$(".as-continue").then(Boolean), "the third card", 10_000)
    const f3 = chat3.appFrame()
    await until(() => f3.evaluate(() => document.querySelector(".as-continue").offsetHeight > 0 && !document.querySelector(".as-open").disabled), "the third card ready", 10_000)
    await f3.click(".as-open")
    await until(() => f3.evaluate(() => document.querySelector(".as-app").textContent === "total 0"), "a fresh app", 10_000)
    a.pass("Open new boots the app fresh")
    const theme = await f3.evaluate(() => ({ own: document.documentElement.getAttribute("data-as-theme"), generic: document.documentElement.getAttribute("data-theme"), scheme: getComputedStyle(document.documentElement).colorScheme }))
    a.ok(theme.own === "dark" && theme.generic === null && theme.scheme === "dark", "a dark chat: data-as-theme and color-scheme dark, no data-theme for the app's UI library to pick up", { theme })
    await chat3.H(() => window.H.call("tools/call", { name: "add", arguments: { n: 7 } }))
    const td3 = await chat3.H(() => window.H.call("ui/resource-teardown", {}))  // before the save a second after the call
    a.ok(td3.result && !td3.error, "the third card's teardown is answered")
    const kept3 = await f3.evaluate(async () => (await (await caches.open("agent-socket-apps")).match("https://agent-socket.invalid/apps/keeper/state"))?.json())
    a.equal(kept3, { total: 7 }, "Open new over earlier kept work: its teardown keeps its own change (nobody wrote since it opened)")
    a.ok(!chat3.errors.some((e) => /Content Security Policy|Refused to/.test(e)), "nothing was blocked by the resource's CSP", { errors: chat3.errors })
    await chat3.page.close()
  } finally {
    await browser.close()
    await site.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return a
}
