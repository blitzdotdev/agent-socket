// 71-mcp-app-door — examples/mcp-app through both doors, in Chromium.
//
// Inside a chat: a fake chat (lib/fake-claude-host.mjs) does what claude.ai
// does: the app's frame on its claudemcpcontent.com origin with the
// resource's CSP, srcdoc = the relay's loader, ui/initialize answered with a
// web host context. The SDK's MCP App transport (the relay's /apps/runtime.js)
// must show the card with no app code running, list its tools at once, say
// "not open" / "still loading" to early calls, open fullscreen on Open and
// boot, post "opened" to a listening agent's task, run tool calls, finish a
// 202 with a result event, keep the person's action for the agent's next
// listen when nobody listens (no ui/message), report one height inline and
// none in fullscreen, show the card again back in the chat, and answer
// teardown. A second chat refuses fullscreen: the app opens inline at 600 px
// and, with no listen ever, "opened" goes by ui/message at once and no later
// listen returns it. (Holding for the next listen and the fallback after the
// wait are 83.)
//
// The link door: the same app.js in a plain page gets a link that runs it.
//
// Needs Chromium (CHROMIUM_PATH, default /usr/bin/chromium); SKIP without it.

import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, needsDebug, until } from "../lib/relay.mjs"
import { serveApp, appClient, goodManifest, textOf, sleep } from "../lib/apps.mjs"
import { openFakeHost, webContext, CHROME_ARGS } from "../lib/fake-claude-host.mjs"

const CHROMIUM_PATH = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  if (!fs.existsSync(CHROMIUM_PATH)) return { skip: `${CHROMIUM_PATH} not present (set CHROMIUM_PATH)` }
  const a = new Assert("71-mcp-app-door")
  const site = await serveApp({ dir: EXAMPLE })
  const c = appClient(site.host)
  const browser = await puppeteer.launch({ executablePath: CHROMIUM_PATH, headless: true, args: CHROME_ARGS })
  const read = async () => (await c.modern("resources/read", { uri: "ui://counter/app" })).json.result.contents[0]

  try {
    const resource = await read()
    a.ok(resource?._meta?.ui?.domain && /apps\/runtime\.js/.test(resource.text), "the example's manifest loads: the loader and its page domain", { resource })

    // ── Inside a chat, fullscreen granted, AI listening ──
    const opened = await c.call("open_counter", { start: 3 })
    const session = opened.structuredContent.session
    const chat = await openFakeHost(browser, { resource, toolResult: opened, context: webContext() })
    const { H } = chat
    await until(() => H(() => window.H.initialized), "ui/notifications/initialized from the page", 10_000)
    await until(async () => !!chat.appFrame() && await chat.appFrame().$(".as-card .as-open").then(Boolean), "the card", 10_000)
    const f = chat.appFrame()
    const card = await f.evaluate(() => ({
      title: document.querySelector(".as-title").textContent, sub: document.querySelector(".as-sub").textContent,
      icon: !!document.querySelector(".as-icon svg"), cardMode: document.documentElement.classList.contains("as-mode-card"),
      booted: !!document.querySelector(".counter"), cardH: document.querySelector(".as-card").offsetHeight, boot: !!document.getElementById("as-boot"),
    }))
    a.ok(card.title === "Counter" && card.sub === "Starts at 3" && card.icon && card.cardMode && !card.boot, "the card: the manifest's title and icon, the app's subtitle for the options", { card })
    a.ok(!card.booted, "no app code ran before Open: boot() wasn't called")
    await until(() => H(() => window.H.sizes.length > 0), "a size-changed for the card")
    let sizes = await H(() => window.H.sizes)
    a.ok(sizes.at(-1).height === card.cardH + 24 && sizes.every((s) => s.mode === "inline"), "inline: one computed height, the card's plus the 12 px safe areas above and below", { sizes, cardH: card.cardH })

    const list = await H(() => window.H.call("tools/list", {}))
    a.equal(list.result?.tools?.map((t) => t.name), ["increment", "count", "increment_later"], "tools/list before Open: the app's tools, named from their paths")
    a.ok(list.result.tools[0].inputSchema?.properties?.by && /Add `by`/.test(list.result.tools[0].description), "a listed tool carries its description and schema")
    const early = await H(() => window.H.call("tools/call", { name: "increment", arguments: {} }))
    a.ok(early.result?.isError && /isn't open yet/.test(early.result.content[0].text), "tools/call before Open → not open yet", { early })

    const task = await c.call("counter_listen", { session }, { tasks: true })
    a.equal(task.status, "working", "the agent listens (a working task) before the person clicks Open")
    await until(async () => /AI listening/.test(await f.evaluate(() => document.querySelector(".as-listen").textContent)), "the card's chip shows AI listening", 40_000)
    a.pass("the card's chip shows AI listening")

    await H(() => { window.H.grantDelay = 800 })
    await f.click(".as-open")
    await sleep(200)
    const loading = await H(() => window.H.call("tools/call", { name: "increment", arguments: {} }))
    a.ok(loading.result?.isError && /still loading/.test(loading.result.content[0].text), "tools/call while opening → still loading", { loading })
    await until(() => f.evaluate(() => !!document.querySelector(".counter .count")), "the app booted", 10_000)
    a.equal(await H(() => window.H.modeRequests), ["fullscreen"], "Open asked for fullscreen")
    a.equal(await f.evaluate(() => [document.documentElement.classList.contains("as-mode-full"), document.querySelector(".count").textContent]), [true, "3"], "fullscreen, booted with the open tool's options")

    let got = null
    await until(async () => { got = (await c.modern("tasks/get", { taskId: task.taskId })).json?.result; return got?.status === "completed" }, "the listen task completes", 10_000)
    a.ok(/opened: The person opened Counter\..*increment, count, increment_later/.test(textOf(got.result)), "the opened event completed the listen task, naming the page's tools", { text: textOf(got.result) })
    const sizesBefore = (await H(() => window.H.sizes)).length

    const inc = await H(() => window.H.call("tools/call", { name: "increment", arguments: { by: 2 } }))
    a.ok(!inc.result?.isError && inc.result?.content?.[0]?.text === '{"count":5}', "tools/call increment → its result", { inc })
    a.equal(await f.evaluate(() => document.querySelector(".count").textContent), "5", "the app shows it")
    const cnt = await H(() => window.H.call("tools/call", { name: "count", arguments: {} }))
    a.equal(cnt.result?.content?.[0]?.text, '{"count":5}', "a GET tool works the same")
    await until(() => H(() => /counter shows 5/.test(window.H.modelContext?.content?.[0]?.text ?? "")), "ui/update-model-context")
    a.pass("the app's updateModelContext reaches the host")

    // A 202: answered at once, finished by a result event that wakes the next listen.
    const t2 = await c.call("counter_listen", { session }, { tasks: true })
    const later = await H(() => window.H.call("tools/call", { name: "increment_later", arguments: { by: 1, seconds: 1 } }))
    a.ok(!later.result?.isError && /^Started: task later-\w+ is running/.test(later.result.content[0].text) && /counter_listen/.test(later.result.content[0].text), "a 202 handler is answered at once", { later })
    await until(async () => { got = (await c.modern("tasks/get", { taskId: t2.taskId })).json?.result; return got?.status === "completed" }, "the result event", 10_000)
    a.ok(/result: Task later-\w+ finished \{"taskId":"later-\w+","status":200,"body":\{"count":6\}\}/.test(textOf(got.result)), "completeTask() posted a result event that completed the listen", { text: textOf(got.result) })

    // Nobody listens now: the person's action waits for the agent's next listen, which returns it at once.
    await f.click(".plus")
    await sleep(500)
    a.equal(await H(() => window.H.messages.length), 0, "with nobody listening, the person's action doesn't go as ui/message at once")
    const next = await c.call("counter_listen", { session }, { tasks: true })
    a.ok(next.resultType !== "task" && textOf(next).includes("action: The person pressed + (the counter is at 7)."), "the agent's next listen returns it at once", { next })

    sizes = await H(() => window.H.sizes)
    a.ok(sizes.length === sizesBefore && sizes.every((s) => s.mode === "inline"), "no size-changed in fullscreen", { sizes })

    // Back to the chat: the card again, the app alive off screen.
    await H(() => window.H.setMode("inline"))
    await until(() => f.evaluate(() => document.documentElement.classList.contains("as-mode-card")), "the card again")
    const back = await f.evaluate(() => ({ count: document.querySelector(".count")?.textContent, state: document.querySelector(".as-state").textContent }))
    a.ok(back.count === "7" && back.state === "open", "back in the chat: the card, the app still alive", { back })
    await until(() => H(() => window.H.sizes.length > 0 && window.H.sizes.at(-1).mode === "inline" && window.H.sizes.length > 0), "a size for the card")
    const td = await H(() => window.H.call("ui/resource-teardown", {}))
    a.ok(td.result && !td.error, "ui/resource-teardown is answered")
    a.ok(!chat.errors.some((e) => /Content Security Policy|Refused to/.test(e)), "nothing was blocked by the resource's CSP", { errors: chat.errors })
    await chat.page.close()

    // ── Inside a chat, fullscreen refused, nobody listening ──
    const opened2 = await c.call("open_counter", {})
    const chat2 = await openFakeHost(browser, { resource: await read(), toolResult: opened2, context: webContext() })
    await chat2.H(() => { window.H.grant = false })
    await until(async () => !!chat2.appFrame() && await chat2.appFrame().$(".as-open").then(Boolean), "the second card", 10_000)
    const f2 = chat2.appFrame()
    a.equal(await f2.evaluate(() => document.querySelector(".as-sub").textContent), "A counter you and your AI share", "no start option: the app's default subtitle")
    await f2.click(".as-open")
    await until(() => f2.evaluate(() => !!document.querySelector(".counter .count")), "the inline app", 10_000)
    a.equal(await f2.evaluate(() => [document.documentElement.classList.contains("as-mode-full"), document.documentElement.classList.contains("as-mode-card")]), [false, false], "fullscreen refused: the app inline")
    await until(() => chat2.H(() => window.H.sizes.at(-1)?.height === 600), "the inline height")
    a.pass("the inline app reports 600 px (min of the host's 5000 px maxHeight and 600)")
    await until(() => chat2.H(() => window.H.messages.some((m) => /The person opened Counter/.test(m.content?.text))), "opened by ui/message", 10_000)
    a.pass("with no listen ever, opened goes as ui/message at once")
    const late = await c.call("counter_listen", { session: opened2.structuredContent.session }, { tasks: true })
    a.equal(late.resultType, "task", "and the agent's later listen doesn't return it again")
    await chat2.page.close()

    // ── A boot that fails in fullscreen, then works; a handler whose result is the string "late" ──
    const faultyDir = fs.mkdtempSync(path.join(os.tmpdir(), "as-faulty-"))
    fs.writeFileSync(path.join(faultyDir, "app.js"), `(async () => {
  let tries = 0
  await AgentSocket.connect({ baseUrl: "https://agentsocket.dev", appId: "faulty", agentsMd: "# Faulty",
    tools: [{ path: "/word", description: "Answers the word late.", handler: () => "late" }],
    boot: (el) => { tries++; if (tries === 1) throw new Error("the model failed to load"); el.textContent = "booted" } })
})()`)
    const faulty = await serveApp({ dir: faultyDir, manifest: goodManifest({ name: "faulty", title: "Faulty", card: { title: "Faulty" }, csp: { connectDomains: [], resourceDomains: [] }, open: { description: "Open it.", inputSchema: { type: "object" } } }) })
    try {
      const fc = appClient(faulty.host)
      const fRes = (await fc.modern("resources/read", { uri: "ui://faulty/app" })).json.result.contents[0]
      const chat3 = await openFakeHost(browser, { resource: fRes, toolResult: await fc.call("open_faulty", {}), context: webContext() })
      await until(async () => !!chat3.appFrame() && await chat3.appFrame().$(".as-open").then(Boolean), "the faulty app's card", 10_000)
      const f3 = chat3.appFrame()
      await f3.click(".as-open")
      await until(() => f3.evaluate(() => document.documentElement.classList.contains("as-failed") && /Could not start/.test(document.querySelector(".as-sub").textContent)), "the failed boot's card", 10_000)
      a.ok(await f3.evaluate(() => document.querySelector(".as-card").offsetHeight > 0), "the card with the reason shows at once, even before the host answers the inline request")
      // Back inline once the host answers the page's request (it is async).
      await until(() => f3.evaluate(() => !document.documentElement.classList.contains("as-mode-full")), "back inline after the failure", 10_000)
      const failed = await f3.evaluate(() => ({ cardShown: document.querySelector(".as-card").offsetHeight > 0, sub: document.querySelector(".as-sub").textContent,
        openShown: document.querySelector(".as-open").offsetHeight > 0, full: document.documentElement.classList.contains("as-mode-full") }))
      a.ok(failed.cardShown && failed.openShown && /Could not start: the model failed to load/.test(failed.sub) && !failed.full, "a boot that fails in fullscreen: back inline, the card says why, Open is there", { failed })
      a.equal(await chat3.H(() => window.H.modeRequests), ["fullscreen", "inline"], "the page asked for fullscreen, then inline after the failure")
      await f3.click(".as-open")
      await until(() => f3.evaluate(() => document.querySelector(".as-app").textContent === "booted"), "the second boot", 10_000)
      a.equal(await f3.evaluate(() => document.documentElement.classList.contains("as-failed")), false, "Open again: it boots, the failure is cleared")
      const word = await chat3.H(() => window.H.call("tools/call", { name: "word", arguments: {} }))
      a.ok(!word.result?.isError && /late/.test(word.result?.content?.[0]?.text ?? "") && !/Still running/.test(word.result?.content?.[0]?.text ?? ""), "a handler returning the string \"late\" is its result, not the timeout", { word })
      await chat3.page.close()
    } finally {
      await faulty.close()
      fs.rmSync(faultyDir, { recursive: true, force: true })
    }

    // ── The link door: the same app.js in a plain page ──
    const page = await browser.newPage()
    await page.goto(`${site.origin}/index.html?relay=${encodeURIComponent(RELAY_HTTP)}`, { waitUntil: "load" })
    await page.waitForSelector(".link", { timeout: 10_000 })
    const url = (await page.$eval(".link", (e) => e.textContent)).replace(/^.*?(http\S+)$/, "$1")
    a.ok(/\/v1\/t\/as_\w+_[\w-]+\/agents\.md$/.test(url), "the link door: the page booted and got a link", { url })
    const r = await fetch(url.replace(/\/agents\.md$/, "/increment"), { method: "POST", body: JSON.stringify({ by: 4 }) })
    a.ok(r.status === 200 && (await r.json()).count === 4, "a tool call through the link runs the same handler")
    a.equal(await page.$eval(".count", (e) => e.textContent), "4", "the page shows it")
    await page.close()
  } finally {
    await browser.close()
    await site.close()
  }
  return a
}
