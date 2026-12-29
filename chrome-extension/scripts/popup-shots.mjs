// Screenshots of every popup state, light and dark, plus the iPhone layout and a recording of the motion
// (the first tool call, a sub-page in and out). Real Chromium with the extension, through the live relay;
// two local sites stand in for the tabs. For UI work: look at every picture before calling it done.
//
//   xvfb-run -a -s "-screen 0 1400x1000x24" node chrome-extension/scripts/popup-shots.mjs   (from the repo root)
//
// OUT (default /tmp/popup-shots) gets <state>-<light|dark>.png, ios-*.png and motion.webm.
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http"
import puppeteer from "puppeteer-core"
const OUT = process.env.OUT ?? "/tmp/popup-shots"; fs.mkdirSync(OUT, { recursive: true })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ext = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "as-shots-")), "ext")
fs.cpSync(path.resolve("chrome-extension"), ext, { recursive: true, filter: (p) => !p.includes(`${path.sep}test`) })
{ const p = path.join(ext, "manifest.json"), m = JSON.parse(fs.readFileSync(p, "utf8")); m.host_permissions = m.optional_host_permissions; delete m.optional_host_permissions; fs.writeFileSync(p, JSON.stringify(m)) }
const site = http.createServer((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end(`<title>${q.headers.host.startsWith("trips") ? "Plan a trip" : "Hotels"}</title><h1>Hi</h1>`) }); await new Promise((r) => site.listen(8946, "127.0.0.1", r))
const b = await puppeteer.launch({ executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: false, defaultViewport: null, args: ["--no-sandbox", "--no-first-run", `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, "--host-resolver-rules=MAP *.example:80 127.0.0.1:8946"] })
const t = await b.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("/background.js")); const id = new URL(t.url()).host
const tab = (await b.pages())[0]; await tab.goto("http://trips.example/")
const tab2 = await b.newPage(); await tab2.goto("http://hotels.example/")
const popup = await b.newPage(); await popup.setViewport({ width: 360, height: 600, deviceScaleFactor: 2 })
const open = async (front) => { await front.bringToFront(); await popup.goto(`chrome-extension://${id}/popup.html`); await popup.bringToFront(); await popup.waitForFunction(() => document.querySelector("#tab-title").textContent !== "—"); await sleep(600) }
const shot = async (name) => { for (const scheme of ["light", "dark"]) { await popup.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]); await sleep(500); const h = await popup.evaluate(() => document.querySelector("#views").offsetHeight); await popup.screenshot({ path: `${OUT}/${name}-${scheme}.png`, clip: { x: 0, y: 0, width: 360, height: Math.min(h, 600) } }); console.log(name, scheme, h) } }
const sub = async (btn, name) => { await popup.click(btn); await sleep(700); await shot(name); await popup.click(".view.sub:not([hidden]) .back"); await sleep(600) }
// tab2 connected first, so "Other tabs" shows
await open(tab2); await popup.click("#connect-btn"); await popup.waitForFunction(() => document.querySelector("#link-input").value, { timeout: 20000 })
await open(tab); await shot("1-idle")
await popup.click("#connect-btn"); await popup.waitForFunction(() => document.querySelector("#link-input").value, { timeout: 20000 }); await sleep(1800)
const link = await popup.$eval("#link-input", (i) => i.value), base = link.replace(/\/agents\.md$/, "")
await shot("2-waiting")
const call = (p, body = {}) => fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ by: "Claude", ...body }) }).then((r) => r.json()).catch(() => null)
// iPhone layout (the Safari build sets html.ios), phone width
const ios = async (name) => { await popup.setViewport({ width: 390, height: 800, deviceScaleFactor: 2 }); await popup.evaluate(() => { document.documentElement.classList.add("ios") }); await sleep(400); for (const scheme of ["light", "dark"]) { await popup.emulateMediaFeatures([{ name: "prefers-color-scheme", value: scheme }]); await sleep(400); const h = await popup.evaluate(() => document.querySelector("#views").offsetHeight); await popup.screenshot({ path: `${OUT}/${name}-${scheme}.png`, clip: { x: 0, y: 0, width: 390, height: Math.min(h, 800) } }) } await popup.evaluate(() => document.documentElement.classList.remove("ios")); await popup.setViewport({ width: 360, height: 600, deviceScaleFactor: 2 }) }
await ios("ios-waiting")
// The plug going in, recorded: the first tool call, in light then (after a reconnect of the art) in dark
await popup.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }]); await sleep(400)
const rec = await popup.screencast({ path: `${OUT}/motion.webm` })
await sleep(500)
await call("/page_info"); await sleep(1800)
await popup.click("#row-timer"); await sleep(900); await popup.click(".view.sub:not([hidden]) .back"); await sleep(900)
await rec.stop()
await shot("3-active"); await ios("ios-active")
const asked = call("/say", { text: "The 14:00 is the cheapest, €44 each. Book that one?", options: ["Yes, book it", "Not yet"] }); await sleep(1500); await shot("4-question")
{ const [b] = await popup.$$("xpath/.//div[@id='talk-options']//button[contains(., 'Not yet')]"); if (b) await b.click() } await asked; await sleep(1200)
// A short conversation: the AI's message, yours, and the Messages page.
// The extension holds an agent's call on a hidden tab until it is visible: the page in front while it calls.
const asAgent = async (p, body) => { await tab.bringToFront(); const r = await call(p, body); await sleep(400); await popup.bringToFront(); return r }
await asAgent("/say", { text: "Booked the 14:00. Want a hotel near the station too?" }); await sleep(900)
await popup.type("#talk-input", "Yes, under €100, and walking distance please"); await popup.keyboard.press("Enter"); await sleep(900)
await shot("4b-sent")
await asAgent("/page_info"); await sleep(1300)
await sub("#row-messages", "11-messages")
await sub("#row-timer", "6-timer"); await sub("#row-sites", "7-sites"); await sub("#row-others", "8-others"); await sub("#row-activity", "9-activity"); await sub("#open-settings", "10-settings")
void call("/navigate", { url: "http://hotels.example/porto" }); await sleep(2500); await open(tab); await shot("5-nav-ask")
await b.close(); site.close()
