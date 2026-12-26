// Records /media/product.mp4: the extension in real Chromium, a tab connected through the live relay, and a script
// in the agent's seat calling the tab's link, the way Claude Code or Codex would. Nothing in the page is staged: the
// bar shows what the calls say. A person's taps (the answer, Allow, Stop) are real mouse clicks on the bar.
//
//   xvfb-run -a -s "-screen 0 1400x1000x24" node relay/landing/record-product.mjs
//
// Needs ffmpeg and Chromium (CHROMIUM_PATH, default /usr/bin/chromium), and Inter for the captions (FONT, default
// the fonts-inter package's Inter-SemiBold.otf).

import { execFileSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.join(HERE, "..", "..")
const MEDIA = path.join(HERE, "..", "public", "media")
const FONT = process.env.FONT ?? "/usr/share/fonts/opentype/inter/Inter-SemiBold.otf"
const PORT = 8943
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (what, fn, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() > end) throw new Error(`timed out: ${what}`); await sleep(200) } }

// trips.example and hotels.example, served here (the browser maps *.example to this machine).
const site = http.createServer((req, res) => {
  const host = (req.headers.host ?? "").split(":")[0]
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" })
  res.end(fs.readFileSync(path.join(HERE, "product-demo", host.startsWith("hotels") ? "hotels.html" : "trips.html")))
})
await new Promise((r) => site.listen(PORT, "127.0.0.1", r))

// The extension as released on GitHub, with site access already granted (Chrome's own prompt can't be clicked here).
const ext = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "as-video-ext-")), "ext")
fs.cpSync(path.join(REPO, "chrome-extension"), ext, { recursive: true, filter: (p) => !p.includes(`${path.sep}test`) })
{ const p = path.join(ext, "manifest.json"), m = JSON.parse(fs.readFileSync(p, "utf8")); m.host_permissions = m.optional_host_permissions; delete m.optional_host_permissions; fs.writeFileSync(p, JSON.stringify(m)) }

const browser = await puppeteer.launch({
  executablePath: process.env.CHROMIUM_PATH ?? "/usr/bin/chromium", headless: false, defaultViewport: null,
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--window-size=1300,980", `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, `--host-resolver-rules=MAP *.example:80 127.0.0.1:${PORT}`],
})
const target = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("/background.js"), { timeout: 15000 })
const worker = await target.worker()
await until("storage", () => worker.evaluate(() => !!chrome.storage?.local))
const page = await browser.newPage()
await page.setViewport({ width: 1024, height: 720, deviceScaleFactor: 2 })  // small, so the bar reads at video size
await page.goto("http://trips.example/")

// Connect, as the person does: the popup's Connect this tab.
await page.bringToFront()
const pt = browser.waitForTarget((t) => t.url().endsWith("/popup.html"), { timeout: 8000 })
await worker.evaluate(() => chrome.action.openPopup())
const popup = await (await pt).asPage()
await popup.waitForFunction(() => document.querySelector("#tab-title").textContent !== "—")
await popup.click("#connect-btn")
const link = await until("link", () => popup.evaluate(() => !document.querySelector("#link-card").hidden && document.querySelector("#link-input").value))
await popup.close()
await page.bringToFront()
const base = link.replace(/\/agents\.md$/, "")
const call = (tool, body = {}) => fetch(base + tool, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ by: "Claude", ...body }) }).then((r) => r.json().catch(() => null))

// The bar's shadow root is closed: DevTools sees into it, and the click is the mouse's, like a person's tap.
const cdp = await page.createCDPSession()
async function tap(match) {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true })
  const found = []
  const walk = (n) => { if (n.nodeName === "BUTTON") found.push(n); for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c) }
  walk(root)
  const text = (n) => (n.children ?? []).map((c) => c.nodeValue ?? text(c)).join("")
  const b = found.find((n) => match(n.attributes ?? [], text(n)))
  if (!b) throw new Error("no such button on the bar")
  const { model } = await cdp.send("DOM.getBoxModel", { backendNodeId: b.backendNodeId })
  const [x1, y1, , , x3, y3] = model.content
  await page.mouse.move((x1 + x3) / 2, (y1 + y3) / 2, { steps: 12 })
  await sleep(350)
  await page.mouse.click((x1 + x3) / 2, (y1 + y3) / 2)
}
const attr = (a, k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : null }

const webm = path.join(MEDIA, "product.webm")
fs.mkdirSync(MEDIA, { recursive: true })
await sleep(800)
const recorder = await page.screencast({ path: webm })
const t0 = Date.now(), captions = []
const caption = (text) => captions.push({ at: (Date.now() - t0) / 1000, text })

caption("Your AI gets a link to this tab")
await sleep(1600)
await call("/page_info", { note: "Looking at the trip planner" })
await sleep(1400)
caption("It works in the page while you watch")
for (const [name, value, note] of [["from", "Lisbon", "Filling in where you leave from"], ["to", "Porto", "…and where you're going"], ["date", "2027-03-12", "The date you gave me"], ["people", "2", "Two people"]]) {
  await call("/fill", { selector: `[name=${name}]`, value, note })
  await sleep(1100)
}
await call("/click", { selector: "button", note: "Searching for trains" })
await sleep(1300)
await call("/get_text", { selector: "#list", note: "Reading the results" })
await sleep(1200)
caption("It asks you before it decides")
const asked = call("/say", { text: "The 14:00 is the cheapest, €44 each. Book that one?", options: ["Yes, book it", "Not yet"] })
await sleep(2600)
await tap((a, t) => /Yes, book it/.test(t))
await asked
await sleep(1200)
caption("Another site? Only if you allow it")
await call("/navigate", { url: "http://hotels.example/porto", note: "Looking for a hotel near the station" })
await sleep(2400)
await tap((a) => attr(a, "data-action") === "allow")
await sleep(2200)
await call("/get_text", { selector: "ul", note: "Three hotels near the station" })
await sleep(1800)
caption("Stop ends it at once")
await sleep(1200)
await tap((a) => attr(a, "data-action") === "stop")
await sleep(1500)
// Stopped for real: the link answers that the tab isn't connected any more.
const after = await fetch(base + "/page_info", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
if (after.status !== 503) throw new Error(`Stop didn't end the session (${after.status})`)
// Chrome's screencast sends a frame only when the page repaints, and the recorder keeps a frame only once the next one
// comes. So for a second the page repaints with no visible change, and the video ends on the stopped page (no bar).
await page.evaluate(async () => { for (let i = 0; i < 12; i++) { document.body.style.outline = `1px solid rgba(0,0,0,${i % 2 ? 0.001 : 0})`; await new Promise((r) => setTimeout(r, 90)) } document.body.style.outline = "" })
await sleep(800)
await recorder.stop()
await browser.close()
site.close()

// Captions: one at a time, low on the frame, until the next one.
const esc = (s) => s.replace(/\\/g, "\\\\").replace(/'/g, "\u2019").replace(/:/g, "\\:").replace(/,/g, "\\,")
const end = (Date.now() - t0) / 1000
const draw = captions.map((c, i) => `drawtext=fontfile=${FONT}:text='${esc(c.text)}':fontsize=44:fontcolor=white:box=1:boxcolor=0x1d1d20@0.88:boxborderw=24:x=w-text_w-64:y=h-text_h-72:enable='between(t,${c.at.toFixed(2)},${(captions[i + 1]?.at ?? end).toFixed(2)})'`).join(",")
const mp4 = path.join(MEDIA, "product.mp4")
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-i", webm, "-vf", `scale=1600:-2:flags=lanczos,fps=30,${draw}`, "-c:v", "libx264", "-preset", "slow", "-crf", "24", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", mp4])
const seconds = Number(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", mp4]).toString())
// For the page's video tags (build.mjs): how long, and when.
fs.writeFileSync(path.join(MEDIA, "product.json"), JSON.stringify({ seconds: Math.round(seconds), recorded: new Date().toISOString().slice(0, 10) }) + "\n")
execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-ss", "8", "-i", mp4, "-frames:v", "1", "-q:v", "3", path.join(MEDIA, "product.jpg")])
fs.rmSync(webm)
console.log("wrote", mp4, "captions:", captions.map((c) => `${c.at.toFixed(1)}s ${c.text}`).join(" | "))
