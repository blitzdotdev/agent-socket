// 83-app-listen-gap — the page and the gap between two listens, in Chromium.
//
// What the page tells the agent while it isn't listening but is answering (its
// last listen ended lately) waits on the relay for the agent's next listen,
// which returns it at once. Only when no listen takes it within
// waitForListenMs (1.5 s here) does the page send it to the chat
// (ui/message), one message of at most 32,000 characters for all that waited
// (what doesn't fit stays for the next listen), and then no listen returns it.
// A failed fallback request is tried again. A page going away while it waits
// sends nothing: the event stays for the next listen. A card nobody listened
// to sends its events as ui/message at once.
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
const WAIT_MS = 1500

const APP = `(async () => {
  const app = await AgentSocket.connect({ baseUrl: "https://agentsocket.dev", appId: "gap", agentsMd: "# Gap", waitForListenMs: ${WAIT_MS},
    tools: [{ path: "/ping", description: "Answers pong.", handler: () => "pong" }],
    boot: (el) => { el.textContent = "booted" },
  })
  window.gapTell = (t) => app.tell("action", t)
})()`

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  if (!fs.existsSync(CHROMIUM_PATH)) return { skip: `${CHROMIUM_PATH} not present (set CHROMIUM_PATH)` }
  const a = new Assert("83-app-listen-gap")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-gap-"))
  fs.writeFileSync(path.join(dir, "app.js"), APP)
  const site = await serveApp({ dir, manifest: goodManifest({ name: "gap", title: "Gap", card: { title: "Gap" }, csp: { connectDomains: [], resourceDomains: [] }, open: { description: "Open it.", inputSchema: { type: "object" } } }) })
  const c = appClient(site.host)
  const browser = await puppeteer.launch({ executablePath: CHROMIUM_PATH, headless: true, args: CHROME_ARGS })
  try {
    const resource = (await c.modern("resources/read", { uri: "ui://gap/app" })).json.result.contents[0]
    const opened = await c.call("open_gap", {})
    const session = opened.structuredContent.session
    const chat = await openFakeHost(browser, { resource, toolResult: opened, context: webContext() })
    const messages = () => chat.H(() => window.H.messages.map((m) => m.content?.text ?? ""))
    await until(async () => !!chat.appFrame() && await chat.appFrame().$(".as-open").then(Boolean), "the card", 10_000)
    const f = chat.appFrame()
    await until(() => f.evaluate(() => !document.querySelector(".as-open").disabled), "Open enabled (the session arrived)", 10_000)
    const t0 = await c.call("gap_listen", { session }, { tasks: true })
    await f.click(".as-open")
    await until(async () => (await c.modern("tasks/get", { taskId: t0.taskId })).json?.result?.status === "completed", "the opened event", 10_000)

    // ── A listen within the wait takes the event: no message ──
    await f.evaluate(() => window.gapTell("first in the gap"))
    await sleep(300)
    a.equal(await messages(), [], "an event while nobody listens: no ui/message at once")
    const l1 = await c.call("gap_listen", { session }, { tasks: true })
    a.ok(l1.resultType !== "task" && /action: first in the gap/.test(textOf(l1)), "the agent's next listen, within the wait, returns it at once", { l1 })
    await sleep(WAIT_MS + 1000)
    a.equal(await messages(), [], "after the wait: no ui/message for the event the listen took")

    // ── Nobody listens: after the wait, one message for both events; no listen returns them ──
    // A listen (a wait that ends with nothing) just ended: the agent is answering, so the page holds what comes now.
    await c.call("gap_listen", { session })
    // Its first fallback request fails: the page tries again, so the relay still learns what went by message.
    chat.failNext(/\/fallback$/)
    await f.evaluate(async () => { await window.gapTell("second"); await window.gapTell("third") })
    await until(async () => (await messages()).length > 0, "the ui/message", 10_000)
    await sleep(1000)
    const msgs = await messages()
    a.ok(msgs.length === 1 && msgs[0] === `[Gap ${session}]\n- second\n- third`, "after the wait with no listen: one ui/message covering both events", { msgs })
    const l2 = await c.call("gap_listen", { session })
    a.ok(/didn't offer MCP tasks/.test(textOf(l2)) && !/second|third/.test(textOf(l2)), "a later listen doesn't return the events sent by message, though the first fallback request failed (it was tried again)", { text: textOf(l2) })

    // ── One message holds at most 32,000 characters: what doesn't fit stays for the next listen ──
    await f.evaluate(async () => { for (let i = 0; i < 9; i++) await window.gapTell(String(i) + "x".repeat(3999)) })
    await until(async () => (await messages()).length > 1, "the capped ui/message", 10_000)
    const capped = (await messages())[1]
    const lines = capped.split("\n").slice(1)
    a.ok(capped.length <= 32_000 && lines.length === 7 && lines.every((l, i) => l.startsWith(`- ${i}x`)), "one ui/message of at most 32,000 characters: the first 7 of 9 events", { length: capped.length, lines: lines.length })
    const rest = await c.call("gap_listen", { session }, { tasks: true })
    a.equal(rest.structuredContent?.events?.map((e) => e.text[0]), ["7", "8"], "the next listen returns the 2 that didn't fit")

    // ── The page goes away while an event waits: no message; the next listen returns it ──
    await f.evaluate(() => window.gapTell("before teardown"))
    const td = await chat.H(() => window.H.call("ui/resource-teardown", {}))
    a.ok(td.result && !td.error, "the teardown is answered")
    await sleep(WAIT_MS + 1000)
    a.equal((await messages()).length, 2, "a page that went away during the wait sends no message")
    const l3 = await c.call("gap_listen", { session }, { tasks: true })
    a.ok(l3.resultType !== "task" && /action: before teardown/.test(textOf(l3)), "the next listen returns the event the page held when it went away", { l3 })
    await chat.page.close()

    // ── A card nobody listened to: its events go as ui/message at once ──
    const opened2 = await c.call("open_gap", {})
    const chat2 = await openFakeHost(browser, { resource, toolResult: opened2, context: webContext() })
    await until(async () => !!chat2.appFrame() && await chat2.appFrame().$(".as-open").then(Boolean), "the second card", 10_000)
    const f2 = chat2.appFrame()
    await until(() => f2.evaluate(() => !document.querySelector(".as-open").disabled), "Open enabled", 10_000)
    const t = Date.now()
    await f2.click(".as-open")
    await until(() => chat2.H(() => window.H.messages.some((m) => /The person opened Gap/.test(m.content?.text))), "opened by ui/message", 10_000)
    a.ok(Date.now() - t < WAIT_MS, "no listen ever: opened goes as ui/message without waiting", { ms: Date.now() - t })
    a.equal((await c.call("gap_listen", { session: opened2.structuredContent.session }, { tasks: true })).resultType, "task", "and a later listen doesn't return it")
    await chat2.page.close()
  } finally {
    await browser.close()
    await site.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  return a
}
