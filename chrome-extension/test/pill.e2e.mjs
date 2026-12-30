// The in-page bar on iPhone and iPad, in Chromium: pill.js on a plain page, with the extension's messages and
// storage stubbed and Safari's visualViewport played by hand (a keyboard scrolls the visible part down and covers
// the bottom). Run: node chrome-extension/test/pill.e2e.mjs (CHROMIUM_PATH to pick the browser).

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"

const EXT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const CHROMIUM = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const PILL = fs.readFileSync(path.join(EXT_DIR, "pill.js"), "utf8")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let passed = 0, failed = 0
async function step(name, fn) {
  try { await fn(); passed++; console.log(`  PASS ${name}`) } catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`) }
}

const browser = await puppeteer.launch({ executablePath: CHROMIUM, headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] })
try {
  const page = await browser.newPage()
  await page.setViewport({ width: 1024, height: 768 })
  await page.evaluateOnNewDocument(() => {
    // The bar's shadow root is closed; open it here so the test can measure the bar.
    const attach = Element.prototype.attachShadow
    Element.prototype.attachShadow = function (o) { return attach.call(this, { ...o, mode: "open" }) }
    const vv = new EventTarget()
    Object.assign(vv, { scale: 1, offsetTop: 0, offsetLeft: 0, width: innerWidth, height: innerHeight })
    Object.defineProperty(window, "visualViewport", { get: () => vv, configurable: true })
    window.__vv = vv
    // Placed by the person at the top left, as in Palash's screenshot (2026-12-30).
    const store = { pill_pos: { x: 0.01, y: 0 } }
    const state = { bound: true, ios: true, safari: true, status: "connected", lastToolCallAt: Date.now(), lastTool: "say",
      note: { text: "I filled in the redirect URI. Check it, then press Create.", by: "Claude" } }
    window.__state = state
    window.chrome = {
      runtime: { sendMessage: async (m) => (m?.type === "pill_state" ? state : null), onMessage: { addListener() {}, removeListener() {} } },
      storage: { local: { get: async (k) => ({ [k]: store[k] }), set: async (o) => { Object.assign(store, o) } } },
    }
  })
  await page.goto(`data:text/html,${encodeURIComponent("<!doctype html><title>form</title><body style='margin:0;height:3000px'><input id=f></body>")}`)
  await page.addScriptTag({ content: PILL })
  const box = () => page.evaluate(() => {
    const root = document.querySelector("agent-socket-indicator")?.shadowRoot
    const pill = root?.querySelector(".pill"), say = root?.querySelector(".say")
    if (!pill) return null
    const r = pill.getBoundingClientRect(), s = say.getBoundingClientRect()
    return { top: r.top, bottom: r.bottom, sayTop: s.top, sayShown: !say.hidden && s.height > 0, said: say.textContent }
  })
  let b
  for (let i = 0; i < 40 && !(b = await box())?.sayShown; i++) await sleep(100)

  await step("the AI's message shows on the bar, placed at the top", async () => {
    if (!b?.sayShown || !/redirect URI/.test(b.said)) throw new Error(JSON.stringify(b))
  })

  await step("keyboard open (the visible part scrolled down, the bottom covered): the whole bar, message too, stays in sight", async () => {
    await page.evaluate(() => {
      Object.assign(window.__vv, { offsetTop: 300, height: innerHeight - 300 - 280 })
      window.__vv.dispatchEvent(new Event("resize"))
    })
    await sleep(900)
    const k = await box()
    const vis = await page.evaluate(() => ({ top: window.__vv.offsetTop, bottom: window.__vv.offsetTop + window.__vv.height }))
    if (k.top < vis.top || k.sayTop < vis.top || k.bottom > vis.bottom) throw new Error(`bar ${JSON.stringify(k)}, visible ${JSON.stringify(vis)}`)
  })

  await step("a question too tall for what can be seen: its message and Stop both stay in sight, the answers scroll", async () => {
    await page.evaluate(() => {
      const long = (n) => `Answer ${n}: ` + "a long option that wraps onto more than one line ".repeat(1).slice(0, 50)
      window.__state.ask = { id: "q1", text: "Which redirect URI should I use?", by: "Claude", options: [1, 2, 3, 4, 5, 6].map(long) }
      Object.assign(window.__vv, { offsetTop: 300, height: 190 })
      window.__vv.dispatchEvent(new Event("resize"))
    })
    let k, vis
    for (let i = 0; i < 30; i++) {
      await sleep(200)
      k = await page.evaluate(() => {
        const root = document.querySelector("agent-socket-indicator").shadowRoot
        const r = (s) => { const b = root.querySelector(s).getBoundingClientRect(); return { top: b.top, bottom: b.bottom } }
        const o = root.querySelector(".opts")
        return { pill: r(".pill"), say: r(".say"), stop: r('[data-action="stop"]'), optsShown: !o.hidden, scrolls: o.scrollHeight > o.clientHeight + 1 }
      })
      vis = await page.evaluate(() => ({ top: window.__vv.offsetTop, bottom: window.__vv.offsetTop + window.__vv.height }))
      if (k.optsShown && k.pill.top >= vis.top && k.pill.bottom <= vis.bottom) break
    }
    const inside = (b) => b.top >= vis.top - 0.5 && b.bottom <= vis.bottom + 0.5
    if (!k.optsShown || !inside(k.pill) || !inside(k.say) || !inside(k.stop) || !k.scrolls) throw new Error(`${JSON.stringify(k)} visible ${JSON.stringify(vis)}`)
    await page.evaluate(() => { delete window.__state.ask })
  })

  await step("keyboard closed: back to where the person put it", async () => {
    await page.evaluate(() => {
      Object.assign(window.__vv, { offsetTop: 0, height: innerHeight })
      window.__vv.dispatchEvent(new Event("resize"))
    })
    await sleep(900)
    const k = await box()
    if (k.top > 2) throw new Error(JSON.stringify(k))
  })
} finally {
  await browser.close()
}
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
