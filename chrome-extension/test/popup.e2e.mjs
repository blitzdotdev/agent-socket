// End-to-end test of the REAL toolbar popup: opened with
// chrome.action.openPopup() and driven through its own buttons, not
// popup.html loaded in a tab (which is what e2e.mjs does, and which hid the
// bugs below: in a tab the popup is never the stale half of an update).
//
//   1. Fresh install: the popup on a web page says "Not connected" and offers
//      Connect; no script errors.
//   2. Connect in the popup: the link shows, is copied, works, and is still
//      there (with Stop and the timer) when the popup is opened again.
//   3. A second tab: its popup offers Connect and lists the first tab;
//      connecting it gives it its own working link; each tab's popup shows
//      its own link.
//   4. Update from an older build with a live session (OLD_REF, default
//      v0.6.0, which shipped extension 0.8.0: the last release). The files on
//      disk change but Chrome keeps running the old background worker until
//      the extension is reloaded, while the popup always loads from disk. The
//      popup must still show the link or say to reload, never a half-drawn
//      page. Which one depends on the snapshot API (lib/messages.js):
//      - a different one (86bafd1, the single-tab build): the popup offers
//        Reload, which ends the old worker's sessions first (a reload clears
//        chrome.storage.session, so the new worker couldn't) and reloads;
//        Connect then works and the old link is dead.
//      - the same one (v0.5.0): the popup keeps showing the old worker's
//        link and Stop, with no Reload. When Chrome reloads the extension (a
//        store update does), chrome.storage.session is cleared, so the new
//        worker starts with no session: Connect gives a new link, and the old
//        link answers 503 app_offline until the relay's hold ends. Users with
//        a connected tab need a new link after updating (CHANGELOG says so).
//   5. Connect feels fast: the button says "Connecting…" with a spinner at
//      once and keeps saying it until the link shows (a relay slowed by a
//      proxy makes that state last); with reduced motion it doesn't spin. The
//      link shows while the registry is still answering (a stub that answers
//      after 2.5 s) and the site's tools land on the same link after; a late
//      answer is dropped after Stop, and when the tab moved to another site
//      meanwhile it doesn't replace that site's tools.
//
// SHOT_DIR=<dir> saves a screenshot of every popup state.
// Run: npm run ext:test:popup   (needs git history for OLD_REF)

import { execFileSync, spawn } from "node:child_process"
import http from "node:http"
import net from "node:net"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"
import { EXT_DIR, testExtensionDir } from "./ext-dir.mjs"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, "../..")
const CHROMIUM = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const RELAY_PORT = parseInt(process.env.RELAY_PORT ?? "8798", 10)
const RELAY_BASE = `http://127.0.0.1:${RELAY_PORT}`
const STATIC_PORT = parseInt(process.env.STATIC_PORT ?? "8799", 10)
// A proxy in front of the relay that holds WebSocket upgrades for a while.
const SLOW_RELAY_PORT = parseInt(process.env.SLOW_RELAY_PORT ?? String(STATIC_PORT + 2), 10)
const SLOW_RELAY_BASE = `http://127.0.0.1:${SLOW_RELAY_PORT}`
const REGISTRY_BASE = `http://127.0.0.1:${STATIC_PORT}/registry`
// Registry-looking names for the test pages (Chromium maps them to 127.0.0.1).
const SLOW_HOST = "slow-site.test"
const FAST_HOST = "fast-site.test"
const REGISTRY_SLOW_MS = 2500
const OLD_REF = process.env.OLD_REF ?? "v0.8.0"   // the last release (extension 0.10.0)
const SHOT_DIR = process.env.SHOT_DIR ?? ""
const LINK_RE = /^http:\/\/127\.0\.0\.1:\d+\/v1\/t\/as_[0-9A-Za-z]{8}_[\w-]+\/agents\.md$/

// ── runner ────────────────────────────────────────────────────────────
let passed = 0, failed = 0
const failures = []
async function step(name, fn) {
  const t0 = Date.now()
  try { const r = await fn(); passed++; console.log(`  PASS ${name.padEnd(64)} (${Date.now() - t0}ms)`); return r }
  catch (e) { failed++; failures.push({ name, error: e }); console.log(`  FAIL ${name.padEnd(64)} (${Date.now() - t0}ms)\n       ${e?.message ?? e}`) }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(fn, timeout = 8000, what = "condition") {
  const deadline = Date.now() + timeout
  let last
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last } catch (e) { last = e }
    await sleep(150)
  }
  throw new Error(`timed out waiting for ${what}${last instanceof Error ? `: ${last.message}` : ""}`)
}

// ── relay + test pages ────────────────────────────────────────────────
function startRelay() {
  const out = fs.openSync(`/tmp/as-ext-popup-wrangler-${RELAY_PORT}.log`, "w")
  const child = spawn("npx", ["wrangler", "dev", "--port", String(RELAY_PORT), "--ip", "127.0.0.1", "--var", "DEBUG:1"],
    { cwd: path.join(ROOT, "relay"), stdio: ["ignore", out, out], env: { ...process.env, FORCE_COLOR: "0" }, detached: true })
  return () => new Promise((resolve) => {
    child.on("exit", () => resolve())
    try { process.kill(-child.pid, "SIGTERM") } catch {}
    setTimeout(() => { try { process.kill(-child.pid, "SIGKILL") } catch {}; resolve() }, 3000)
  })
}
async function waitForRelay(deadline = Date.now() + 60000) {
  while (Date.now() < deadline) {
    try { if ((await fetch(`${RELAY_BASE}/_debug/health`)).ok) return } catch {}
    await sleep(250)
  }
  throw new Error("relay never became ready")
}
// ── mock registry (GET /v1/sites/:host, like registry/src/api.ts) ──────
// `delays[host]`: answer that host after so many ms. `log`: each request,
// with when it was answered.
const registry = {
  delays: {},
  log: [],
  sites: {
    [SLOW_HOST]: { host: SLOW_HOST, version: 1, updated: "2026-12-01 00:00:00", notes: "SLOW SITE NOTES", tools: [{ method: "POST", path: "/slow_tool", description: "Slow site's tool.", code: "return 'slow'" }] },
    [FAST_HOST]: { host: FAST_HOST, version: 1, updated: "2026-12-01 00:00:00", notes: "FAST SITE NOTES", tools: [{ method: "POST", path: "/fast_tool", description: "Fast site's tool.", code: "return 'fast'" }] },
    "*": { host: "*", version: 1, updated: "2026-12-01 00:00:00", notes: "GENERIC NOTES", tools: [] },
  },
}
function registryHandler(req, res, url) {
  const host = decodeURIComponent(url.pathname.match(/^\/registry\/v1\/sites\/([^/]+)$/)?.[1] ?? "")
  const entry = { host, at: Date.now(), answeredAt: null }
  registry.log.push(entry)
  setTimeout(() => {
    const profile = registry.sites[host]
    res.writeHead(profile ? 200 : 404, { "content-type": "application/json", "access-control-allow-origin": "*" })
    res.end(JSON.stringify(profile ? { ...profile, requested_host: host } : { error: { code: "not_found" } }))
    entry.answeredAt = Date.now()
  }, registry.delays[host] ?? 0)
}
const answered = (host) => registry.log.some((e) => e.host === host && e.answeredAt)

// The relay behind a proxy that holds each WebSocket upgrade `slowRelay.ms`
// before passing it on; plain HTTP goes straight through.
const slowRelay = { ms: 0 }
function startSlowRelay() {
  const server = http.createServer((req, res) => {
    const up = http.request({ host: "127.0.0.1", port: RELAY_PORT, method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    })
    up.on("error", () => res.destroy())
    req.pipe(up)
  })
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {})
    setTimeout(() => {
      const up = net.connect(RELAY_PORT, "127.0.0.1", () => {
        let raw = `${req.method} ${req.url} HTTP/1.1\r\n`
        for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`
        up.write(raw + "\r\n")
        if (head?.length) up.write(head)
        up.pipe(socket)
        socket.pipe(up)
      })
      up.on("error", () => socket.destroy())
      socket.on("close", () => up.destroy())
    }, slowRelay.ms)
  })
  return new Promise((r) => server.listen(SLOW_RELAY_PORT, "127.0.0.1", () => r(() => new Promise((c) => { server.close(c); server.closeAllConnections() }))))
}

function startStatic() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x")
    if (url.pathname.startsWith("/registry/")) return registryHandler(req, res, url)
    const name = url.searchParams.get("p") ?? "page"
    const send = () => { res.writeHead(200, { "content-type": "text/html" }); res.end(`<!DOCTYPE html><title>Page ${name}</title><h1>${name}</h1>`) }
    // ?delay=ms: a page on a slow network.
    const delay = Number(url.searchParams.get("delay") ?? 0)
    if (delay) return void setTimeout(send, delay)
    send()
  })
  return new Promise((r) => server.listen(STATIC_PORT, "127.0.0.1", () => r(() => new Promise((c) => server.close(c)))))
}
const pageUrl = (name, host = "127.0.0.1") => `http://${host}:${STATIC_PORT}/?p=${name}`

// The extension at OLD_REF, from git.
function oldBuild() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-ext-old-"))
  try {
    const tar = execFileSync("git", ["-C", ROOT, "archive", OLD_REF, "chrome-extension"], { maxBuffer: 64 << 20 })
    execFileSync("tar", ["-x", "-C", dir], { input: tar })
  } catch (e) {
    throw new Error(`can't read ${OLD_REF} from git (a shallow clone needs fetch-depth: 0): ${e.message}`)
  }
  return path.join(dir, "chrome-extension")
}

// SNAPSHOT_VERSION of the extension at OLD_REF, or null (a build before it).
function oldSnapshotVersion() {
  try {
    const src = execFileSync("git", ["-C", ROOT, "show", `${OLD_REF}:chrome-extension/lib/messages.js`], { stdio: ["ignore", "pipe", "ignore"] }).toString()
    return Number(src.match(/export const SNAPSHOT_VERSION = (\d+)/)?.[1] ?? NaN) || null
  } catch { return null }
}

// ── chromium with the extension, and its real popup ───────────────────
async function launch(extDir) {
  const browser = await puppeteer.launch({
    executablePath: CHROMIUM,
    headless: false,
    defaultViewport: null,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--no-first-run", "--no-default-browser-check",
      "--disable-features=Translate,InterestFeedContentSuggestions",
      `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
      `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), "as-ext-popup-prof-"))}`, "--window-size=1280,900",
      `--host-resolver-rules=MAP ${SLOW_HOST} 127.0.0.1, MAP ${FAST_HOST} 127.0.0.1`],
  })
  // Developer mode, as for anyone who loads the folder unpacked; without it
  // Chrome disables a reloaded command-line extension.
  const ext = await browser.newPage()
  await ext.goto("chrome://extensions")
  await ext.evaluate(() => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }))
  await ext.close()
  const t = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().endsWith("/background.js"), { timeout: 15000 })
  const extId = new URL(t.url()).host
  const env = { browser, extId, worker: null, pages: [] }
  await useWorker(env, t)
  await env.worker.evaluate((relay, reg) => chrome.storage.local.set({ relay_base: relay, registry_base: reg }), RELAY_BASE, REGISTRY_BASE)
  return env
}

async function useWorker(env, target) {
  env.worker = await target.worker()
  await waitFor(() => env.worker.evaluate(() => typeof chrome !== "undefined" && !!chrome.action), 5000, "worker APIs")
}

// The worker after a reload: a new target. An MV3 worker starts on demand, so
// wake it with an extension page that messages it.
async function newWorker(env, old) {
  const waker = await env.browser.newPage()
  await waker.goto(`chrome-extension://${env.extId}/activity.html`)
  await waker.evaluate(() => chrome.runtime.sendMessage({ type: "list_profiles" }))
  await useWorker(env, await env.browser.waitForTarget((t) => t !== old && t.type() === "service_worker" && t.url().endsWith("/background.js"), { timeout: 15000 }))
  await waker.close()
}

async function openTab(env, name, host) {
  const p = await env.browser.newPage()
  await p.goto(pageUrl(name, host), { waitUntil: "load" })
  await p.bringToFront()
  for (const o of await env.browser.pages()) if (o.url() === "about:blank") await o.close()
  return p
}

// Opens the toolbar popup over the tab in front and attaches to it. Script
// errors are collected from the start: the page is reloaded once attached.
async function openPopup(env, shot) {
  const got = env.browser.waitForTarget((t) => t.url() === `chrome-extension://${env.extId}/popup.html`, { timeout: 10000 })
  const r = await env.worker.evaluate(() => chrome.action.openPopup().then(() => "ok", (e) => String(e)))
  if (r !== "ok") throw new Error(`openPopup: ${r}`)
  const page = await (await got).asPage()
  const errors = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()) })
  await page.reload({ waitUntil: "load" })
  await sleep(1200)  // first render + one poll
  const popup = { page, errors, shot: (n) => screenshot(popup, n), close: () => page.close().catch(() => {}) }
  if (shot) await popup.shot(shot)
  return popup
}
async function screenshot(popup, name) {
  if (!SHOT_DIR) return
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  await popup.page.screenshot({ path: path.join(SHOT_DIR, `${name}.png`) })
}

// What the user sees: only visible elements count.
const view = (popup) => popup.page.evaluate(() => {
  const shown = (s) => { const n = document.querySelector(s); return !!n && !!n.getClientRects().length && getComputedStyle(n).visibility !== "hidden" }
  const text = (s) => (shown(s) ? document.querySelector(s).textContent.trim() : null)
  return {
    status: text("#status-text"),
    connect: shown("#connect-btn"),
    stop: shown("#disconnect-btn"),
    timer: text("#row-timer-value"),  // the Auto-stop row's time left
    othersRow: text("#row-others-value"),
    link: shown("#link-card") ? document.querySelector("#link-input").value : null,
    copyHint: text("#copy-hint"),
    others: text("#others-label"),
    otherTabs: [...document.querySelectorAll("#others-list li")].filter((li) => li.getClientRects().length).map((li) => li.textContent),
    reload: shown("#stale-card") && shown("#reload-ext"),
    error: text("#error-msg"),
    font: getComputedStyle(document.body).fontFamily.split(",")[0].trim(),
  }
})

// The Connect button and what goes with it.
const connectState = (popup) => popup.page.evaluate(() => {
  const shown = (n) => !!n && !!n.getClientRects().length
  const b = document.querySelector("#connect-btn")
  const spinner = b.querySelector(".spinner")
  const source = document.querySelector("#tools-source")
  return {
    shown: shown(b), text: b.textContent.trim(), busy: b.getAttribute("aria-busy"), disabled: b.disabled,
    spinner: shown(spinner), spin: spinner ? getComputedStyle(spinner).animationName : null,
    status: document.querySelector("#status-text").textContent.trim(),
    announced: document.querySelector("#connect-live")?.textContent.trim() ?? null,
    stop: shown(document.querySelector("#disconnect-btn")),
    stopLabel: document.querySelector("#disconnect-btn").textContent.trim(),
    rows: shown(document.querySelector("#row-timer")) || shown(document.querySelector("#row-sites")),
    detail: shown(document.querySelector("#status-detail")) ? document.querySelector("#status-detail").textContent.trim() : null,
    error: document.querySelector("#error-msg").textContent.trim(),
    errorShown: shown(document.querySelector("#error-msg")) && !!document.querySelector("#error-msg").textContent.trim(),
    // Disconnect inside the popup's window (Chrome stops a popup at 600 px) and the thing a click there hits.
    stopInSight: (() => {
      const d = document.querySelector("#disconnect-btn")
      if (!shown(d)) return false
      const r = d.getBoundingClientRect()
      return r.top >= 0 && r.bottom <= innerHeight && !!document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.closest("#disconnect-btn")
    })(),
    link: shown(document.querySelector("#link-card")) ? document.querySelector("#link-input").value : null,
    source: shown(source) ? source.textContent.trim() : null,
    height: innerHeight, stopTop: Math.round(document.querySelector("#disconnect-btn").getBoundingClientRect().top),
  }
})
const linkShown = (popup) => waitFor(async () => { const s = await connectState(popup); return s.link ? s : null }, 15000, "the link")
const toolPaths = async (link) => (await (await fetch(link.replace(/agents\.md$/, "tools.json"))).json()).tools.map((t) => t.path)
const agentsMd = async (link) => (await fetch(link)).text()

function noErrors(popup) {
  if (popup.errors.length) throw new Error(`popup script errors: ${popup.errors.join(" | ")}`)
}
async function linkWorks(link) {
  const r = await fetch(link)
  if (r.status !== 200) throw new Error(`${link} → ${r.status}`)
}
async function connectInPopup(popup) {
  await popup.page.click("#connect-btn")
  // Connect is done once it has tried to copy the link and said so.
  return waitFor(async () => { const v = await view(popup); return v.link && v.stop && /^(Link copied|Paste this)/.test(v.copyHint ?? "") ? v : null }, 10000, "the link after Connect")
}

// A sub-page, opened the way a person does: a real click on its row (or the gear), then Back.
const shownNow = (popup, s) => popup.page.evaluate((s) => { const n = document.querySelector(s); return !!n && !!n.getClientRects().length }, s)
async function openSub(popup, button, page) {
  await popup.page.click(button)
  await waitFor(async () => (await shownNow(popup, page)) && !(await shownNow(popup, "#view-main")), 3000, `${page} open`)
}
async function backToMain(popup) {
  await popup.page.click(".view.sub:not([hidden]) .back")
  await waitFor(async () => (await shownNow(popup, "#view-main")) && !(await popup.page.evaluate(() => [...document.querySelectorAll(".view.sub")].some((v) => !v.hidden))), 3000, "back on the main view")
}
// The Other tabs page: its label and tabs, then back.
async function othersPage(popup) {
  await openSub(popup, "#row-others", "#view-others")
  const v = await view(popup)
  await backToMain(popup)
  return v
}

// ── main ──────────────────────────────────────────────────────────────
const stopRelay = startRelay()
const stopStatic = await startStatic()
const stopSlowRelay = await startSlowRelay()
const envs = []
try {
  await waitForRelay()
  console.log("── real toolbar popup ──")

  // 1–3: the current build, installed fresh.
  const env = await launch(testExtensionDir())
  envs.push(env)
  const tabA = await openTab(env, "A")
  let linkA

  await step("fresh install: Not connected, Connect offered, no errors", async () => {
    const p = await openPopup(env, "1-fresh")
    const v = await view(p)
    await p.close()
    noErrors(p)
    if (v.status !== "Not connected" || !v.connect || v.stop || v.link) throw new Error(JSON.stringify(v))
    if (v.font !== "Inter") throw new Error(`font ${v.font}`)
  })

  await step("Connect: link shown, copied, works; Stop and timer shown", async () => {
    const p = await openPopup(env)
    const v = await connectInPopup(p)
    await p.shot("2-after-connect")
    await p.close()
    noErrors(p)
    if (!LINK_RE.test(v.link)) throw new Error(`link ${v.link}`)
    if (!/^Link copied/.test(v.copyHint ?? "")) throw new Error(`copy hint ${v.copyHint}`)
    if (!/^\d+:\d\d/.test(v.timer ?? "")) throw new Error(`timer ${v.timer}`)
    await linkWorks(v.link)
    linkA = v.link
  })

  await step("reopened on the connected tab: same link, Stop, no errors", async () => {
    const p = await openPopup(env, "3-reopened")
    const v = await view(p)
    await p.close()
    noErrors(p)
    if (v.link !== linkA || !v.stop || v.connect || v.status !== "Waiting for agent") throw new Error(JSON.stringify(v))
  })

  await step("Settings: the copy prompt field shows the default prompt", async () => {
    const p = await openPopup(env)
    await openSub(p, "#open-settings", "#view-settings")
    await p.shot("3b-settings")
    const field = await p.page.$eval("#copy-prefix", (i) => ({ value: i.value, visible: i.offsetWidth > 0 }))
    // An error from a sub-page shows there (the error line is outside the views).
    await p.page.click("#registry-input", { clickCount: 3 })
    await p.page.type("#registry-input", "not a url")
    await p.page.click("#save-registry")
    const err = await waitFor(async () => (await view(p)).error || null, 3000, "the error on the Settings page").catch(() => null)
    await p.page.evaluate(() => { document.querySelector("#error-msg").textContent = "" })
    await backToMain(p)
    await p.close()
    noErrors(p)
    if (field.value !== "Access my browser tab through this link (curl or agentsocket.dev MCP)" || !field.visible) throw new Error(JSON.stringify(field))
    if (!err) throw new Error("an invalid registry URL saved on the Settings page showed no error there")
  })

  await step("Appearance: Light and Dark override the device, System follows it, and the choice is kept", async () => {
    const look = (p) => p.page.evaluate(() => ({ theme: document.documentElement.dataset.theme, bg: getComputedStyle(document.body).backgroundColor, pressed: document.querySelector("[data-appearance][aria-pressed=true]")?.dataset.appearance }))
    let p = await openPopup(env)
    await p.page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "light" }])
    await openSub(p, "#open-settings", "#view-settings")
    const seen = {}
    for (const choice of ["dark", "light", "system"]) { await p.page.click(`[data-appearance="${choice}"]`); seen[choice] = await look(p) }
    await p.page.emulateMediaFeatures([{ name: "prefers-color-scheme", value: "dark" }])
    seen.systemDark = await waitFor(async () => { const l = await look(p); return l.theme === "dark" ? l : null }, 3000, "the device's dark").catch(() => look(p))
    await p.page.click('[data-appearance="dark"]')
    // The theme's rules must not outrank state rules: the last minute's red countdown wins in dark too.
    seen.soon = await p.page.evaluate(() => { const r = document.querySelector("#row-timer"); r.hidden = false; r.classList.add("soon"); const v = getComputedStyle(r.querySelector(".value")).color; r.classList.remove("soon"); return v })
    await p.close()
    p = await openPopup(env)
    seen.reopened = await look(p)
    await p.page.evaluate(() => globalThis.setAppearance("system"))
    await p.close()
    noErrors(p)
    const want = { dark: ["dark", "rgb(25, 25, 27)", "dark"], light: ["light", "rgb(250, 246, 243)", "light"], system: ["light", "rgb(250, 246, 243)", "system"], systemDark: ["dark", "rgb(25, 25, 27)", "system"], reopened: ["dark", "rgb(25, 25, 27)", "dark"] }
    if (seen.soon !== "rgb(255, 81, 86)") throw new Error(`dark: the last minute's countdown is ${seen.soon}, not red`)
    for (const [k, [theme, bg, pressed]] of Object.entries(want)) if (seen[k].theme !== theme || seen[k].bg !== bg || seen[k].pressed !== pressed) throw new Error(`${k}: ${JSON.stringify(seen[k])}`)
  })

  const tabB = await openTab(env, "B")
  await step("second tab: Connect offered, first tab listed", async () => {
    const p = await openPopup(env, "4-second-tab")
    const v = await view(p)
    const o = await othersPage(p)
    await p.close()
    noErrors(p)
    if (v.status !== "Not connected" || !v.connect || v.link) throw new Error(JSON.stringify(v))
    if (v.othersRow !== "1") throw new Error(JSON.stringify(v))
    if (o.others !== "AI is connected to another tab:" || !o.otherTabs[0]?.includes("Page A")) throw new Error(JSON.stringify(o))
  })

  let linkB
  await step("second tab: Connect gives it its own working link", async () => {
    const p = await openPopup(env)
    const v = await connectInPopup(p)
    await p.shot("5-second-tab-connected")
    const o = await othersPage(p)
    await p.close()
    noErrors(p)
    if (!LINK_RE.test(v.link) || v.link === linkA) throw new Error(`link ${v.link} (first tab: ${linkA})`)
    if (v.othersRow !== "1") throw new Error(JSON.stringify(v))
    if (o.others !== "Also connected:" || !o.otherTabs[0]?.includes("Page A")) throw new Error(JSON.stringify(o))
    await linkWorks(v.link)
    await linkWorks(linkA)
    linkB = v.link
  })

  await step("each tab's popup shows its own link", async () => {
    await tabA.bringToFront()
    const a = await openPopup(env, "6-first-tab-again")
    const va = await view(a)
    await a.close()
    await tabB.bringToFront()
    const b = await openPopup(env)
    const vb = await view(b)
    await b.close()
    noErrors(a); noErrors(b)
    if (va.link !== linkA || vb.link !== linkB) throw new Error(`A: ${va.link} B: ${vb.link}`)
  })

  await step("quick actions on the rows: No timer and All sites act at once, without opening their pages", async () => {
    await tabB.bringToFront()
    const p = await openPopup(env)
    const rows = () => p.page.evaluate(() => ({
      timer: document.querySelector("#row-timer-value").textContent, noTimer: !!document.querySelector("#quick-timer").getClientRects().length,
      sites: document.querySelector("#row-sites-value").textContent, all: document.querySelector("#quick-sites").getAttribute("aria-pressed"),
      main: !document.querySelector("#view-main").hidden, sub: [...document.querySelectorAll(".view.sub")].some((v) => !v.hidden),
    }))
    const before = await rows()
    if (!/^\d+:\d\d/.test(before.timer) || !before.noTimer || before.all !== "false" || before.sites !== `127.0.0.1:${STATIC_PORT}`) throw new Error(`before: ${JSON.stringify(before)}`)
    await p.page.click("#quick-sites")
    const any = await waitFor(async () => { const r = await rows(); return r.all === "true" && r.sites === "Any site" ? r : null }, 4000, "All sites on")
    await p.page.click("#quick-sites")
    const locked = await waitFor(async () => { const r = await rows(); return r.all === "false" && r.sites === `127.0.0.1:${STATIC_PORT}` ? r : null }, 4000, "All sites off")
    await p.page.click("#quick-timer")
    const off = await waitFor(async () => { const r = await rows(); return r.timer === "Off" && !r.noTimer ? r : null }, 4000, "No timer")
    await p.close()
    noErrors(p)
    for (const r of [any, locked, off]) if (!r.main || r.sub) throw new Error(`a quick action opened a page: ${JSON.stringify(r)}`)
  })

  await step("pop out: the popup moves the tab into its own window without reloading; Put back returns it", async () => {
    await tabA.bringToFront()
    await tabA.evaluate(() => { window.__notReloaded = true })
    const info = () => env.worker.evaluate(async (url) => { const t = (await chrome.tabs.query({})).find((x) => x.url === url); return { id: t.id, windowId: t.windowId, inWindow: (await chrome.tabs.query({ windowId: t.windowId })).length } }, tabA.url())
    const before = await info()
    let p = await openPopup(env)
    const row = () => p.page.evaluate(() => { const r = document.querySelector("#row-window"); return { shown: !!r?.getClientRects().length, label: document.querySelector("#row-window-label")?.textContent, value: document.querySelector("#row-window-value")?.textContent } })
    const r1 = await row()
    if (!r1.shown || r1.label !== "Pop out") throw new Error(JSON.stringify(r1))
    await p.page.click("#row-window").catch(() => {})  // the popup may close as the tab leaves its window
    const out = await waitFor(async () => { const i = await info(); return i.windowId !== before.windowId && i.inWindow === 1 && i }, 5000, "the tab in its own window")
    if (await tabA.evaluate(() => window.__notReloaded) !== true) throw new Error("the tab reloaded")
    await p.close()
    // The popup over the popped tab offers Put back.
    await env.worker.evaluate((id) => chrome.windows.update(id, { focused: true }), out.windowId)
    p = await openPopup(env)
    const r2 = await row()
    if (r2.label !== "Put back" || r2.value !== "In its own window") throw new Error(JSON.stringify(r2))
    await p.page.click("#row-window").catch(() => {})
    await waitFor(async () => (await info()).windowId === before.windowId, 5000, "back in its window")
    if (await tabA.evaluate(() => window.__notReloaded) !== true) throw new Error("the tab reloaded on the way back")
    await p.close()
  })

  await step("messages: what you send shows in full, then the whole conversation on the Messages page, with who said what and whether the AI has it", async () => {
    const call = (path, body) => fetch(linkA.replace(/agents\.md$/, path.slice(1)), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json())
    await call("/say", { text: "Found three trains. Which day?", by: "Claude" })
    await tabA.bringToFront()
    const p = await openPopup(env)
    await waitFor(async () => (await p.page.evaluate(() => document.querySelector("#talk-text")?.textContent)) === "Found three trains. Which day?", 4000, "the AI's message")
    const typed = "Friday, and please use my work email for the booking"
    await p.page.type("#talk-input", typed)
    await p.page.keyboard.press("Enter")
    const mine = await waitFor(async () => p.page.evaluate(() => { const s = document.querySelector("#talk-state"); return s && !s.hidden && s.getClientRects().length ? { text: document.querySelector("#talk-mine").textContent, state: document.querySelector("#talk-mine-state").textContent } : null }), 4000, "your message in the card")
    if (mine.text !== typed || !/Goes to the AI with its next step/.test(mine.state)) throw new Error(JSON.stringify(mine))
    await openSub(p, "#row-messages", "#view-messages")
    const thread = () => p.page.evaluate(() => [...document.querySelectorAll("#thread-list li")].filter((li) => li.getClientRects().length).map((li) => ({ cls: li.className, text: li.querySelector(".bubble")?.textContent, meta: [...li.querySelectorAll(".meta")].map((m) => m.textContent).join(" | ") })))
    const t1 = await thread()
    if (t1.length !== 2 || t1[0].cls !== "ai" || !/^Claude/.test(t1[0].meta) || t1[1].cls !== "you" || t1[1].text !== typed) throw new Error(JSON.stringify(t1))
    // The agent's next call carries the message: the thread says the AI has it.
    const r = await call("/page_info", {})
    if (r.person_says?.[0]?.text !== typed) throw new Error(`the call didn't carry it: ${JSON.stringify(r.person_says)}`)
    await waitFor(async () => /The AI has it/.test((await thread())[1]?.meta ?? ""), 4000, "the AI has it")
    // Writing on the Messages page adds to the thread.
    await p.page.type("#thread-input", "Thanks!")
    await p.page.keyboard.press("Enter")
    await waitFor(async () => { const t = await thread(); return t.length === 3 && t[2].text === "Thanks!" && t[2].cls === "you" }, 4000, "the third message")
    // Two agents ask at once: both wait for an answer, and either can be answered from the thread.
    void call("/say", { text: "Window or aisle?", options: ["Window", "Aisle"], by: "Claude" })
    void call("/say", { text: "Breakfast included?", options: ["Yes", "No"], by: "Codex" })
    await waitFor(async () => (await thread()).filter((x) => /Waiting for your answer/.test(x.meta)).length === 2, 6000, "two open questions")
    const [second] = await p.page.$$("xpath/.//ol[@id='thread-list']/li[contains(., 'Breakfast included?')]//button[contains(., 'Yes')]")
    await second.click()
    await waitFor(async () => { const t = await thread(); const q1 = t.find((x) => x.text === "Window or aisle?"), q2 = t.find((x) => x.text === "Breakfast included?"); return /Waiting for your answer/.test(q1?.meta ?? "") && /You answered: Yes/.test(q2?.meta ?? "") }, 4000, "the second answered, the first still waiting")
    await backToMain(p)
    await p.close()
    noErrors(p)
  })

  await step("notifications: off until the person turns them on in Settings (/notify says so); on: the click and button handlers work without a restart; off again", async () => {
    const r = await fetch(linkA.replace(/agents\.md$/, "notify"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Done", by: "Claude" }) })
    const body = await r.json()
    if (r.status !== 409 || body.error?.code !== "notifications_off" || !/Settings/.test(body.error.message)) throw new Error(`${r.status} ${JSON.stringify(body)}`)
    await tabA.bringToFront()
    const p = await openPopup(env)
    if (await p.page.evaluate(() => document.querySelector("#talk-text")?.textContent) === "Done") throw new Error("shown in the bar while notifications are off")
    await openSub(p, "#open-settings", "#view-settings")
    const sw = await p.page.evaluate(() => { const i = document.querySelector("#notify-on"); return { shown: !!i?.getClientRects().length, checked: i?.checked, label: i?.closest("label")?.textContent.trim() } })
    if (!sw.shown || sw.checked !== false || !/Let the AI send notifications/.test(sw.label)) throw new Error(JSON.stringify(sw))
    // Turning it on asks Chrome for the permission: accept its prompt from the keyboard (Tab to Allow, Enter).
    await p.page.click("#notify-on")
    await sleep(1500)
    execFileSync("xdotool", ["key", "Tab", "Return"])
    const granted = () => env.worker.evaluate(() => chrome.permissions.contains({ permissions: ["notifications"] }))
    await waitFor(granted, 5000, "the notifications permission")
    // Chrome gives the worker the notifications API only now: its click and button handlers must be on without a restart.
    const handlers = await env.worker.evaluate(() => !!chrome.notifications && chrome.notifications.onClicked.hasListeners() && chrome.notifications.onButtonClicked.hasListeners())
    if (!handlers) throw new Error("notification click/button handlers not registered after the grant")
    const on = await fetch(linkA.replace(/agents\.md$/, "notify"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Done", by: "Claude" }) })
    if (on.status !== 200) throw new Error(`notify once on: ${on.status} ${await on.text()}`)
    const ours = () => env.worker.evaluate(async () => Object.keys(await chrome.notifications.getAll()).filter((id) => id.startsWith("as|")))
    await waitFor(async () => (await ours()).length === 1, 3000, "the notification shown")
    await p.close()
    // The switch shows it on; off removes the permission and /notify says so again.
    const p2 = await openPopup(env)
    await openSub(p2, "#open-settings", "#view-settings")
    if (!(await p2.page.evaluate(() => document.querySelector("#notify-on").checked))) throw new Error("switch not on after the grant")
    await p2.page.click("#notify-on")
    await waitFor(async () => !(await granted()), 5000, "the permission removed")
    const off = await fetch(linkA.replace(/agents\.md$/, "notify"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Done" }) })
    if (off.status !== 409) throw new Error(`notify once off: ${off.status}`)
    // Turning it off took the shown notification away too (Chrome leaves it up, and once the permission is gone it
    // can't be cleared): turn it on again and look.
    await p2.page.click("#notify-on")
    await sleep(1500)
    execFileSync("xdotool", ["key", "Tab", "Return"])
    await waitFor(granted, 5000, "the notifications permission again")
    const left = await ours()
    if (left.length) throw new Error(`notifications left after turning it off: ${left.length}`)
    await p2.page.click("#notify-on")
    await waitFor(async () => !(await granted()), 5000, "the permission removed again")
    await p2.close()
  })

  // 5: Connect feels fast.
  slowRelay.ms = 2500
  await env.worker.evaluate((base) => chrome.storage.local.set({ relay_base: base }), SLOW_RELAY_BASE)
  await openTab(env, "C")
  await step("Connect: \"Connecting…\" and a spinner at once, kept until the link shows", async () => {
    const p = await openPopup(env)
    const t0 = Date.now()
    await p.page.click("#connect-btn")
    const first = await connectState(p)
    const firstMs = Date.now() - t0
    await p.shot("11-connecting")
    await sleep(1500)  // past the popup's once-a-second refresh
    const later = await connectState(p)
    await p.shot("12-connecting-after-a-refresh")
    // The link shows first; it is announced once it has been copied.
    const done = await waitFor(async () => { const s = await connectState(p); return s.link && s.announced !== "Connecting…" ? s : null }, 15000, "the link, announced")
    const linkMs = Date.now() - t0
    await p.shot("13-connected")
    await p.close()
    noErrors(p)
    console.log(`       busy ${firstMs} ms after the click; link after ${linkMs} ms (WebSocket held ${slowRelay.ms} ms)`)
    const busy = (s) => s.shown && s.text === "Connecting…" && s.busy === "true" && s.disabled && s.spinner && s.spin !== "none" && s.status === "Connecting…"
    if (!busy(first)) throw new Error(`right after the click: ${JSON.stringify(first)}`)
    if (first.announced !== "Connecting…") throw new Error(`not announced: ${JSON.stringify(first)}`)
    // While it connects, the Disconnect button is there as Cancel.
    if (!busy(later) || !later.stop || later.stopLabel !== "Cancel") throw new Error(`after a refresh: ${JSON.stringify(later)}`)
    if (done.shown || done.busy === "true" || done.text !== "Connect this tab" || !done.stop || done.stopLabel !== "Disconnect tab") throw new Error(`with the link: ${JSON.stringify(done)}`)
    if (!done.stopInSight) throw new Error(`Disconnect tab out of sight: ${JSON.stringify({ height: done.height, stopTop: done.stopTop })}`)
    if (!/^Connected/.test(done.announced ?? "")) throw new Error(`with the link, announced: ${done.announced}`)
  })

  // Connect pressed while the tab is still loading, as on a slow network: the session is locked to the page being
  // loaded (and the one shown), so no "AI paused … Allow" card when it arrives. Before, a tab going from A to B was
  // locked to A and paused on B, and a new tab still loading its first page was locked to nothing.
  // 10 s: Connect (and the tool swap right after it) finish while the page is still loading.
  const slowPage = (n) => `http://${SLOW_HOST}:${STATIC_PORT}/?p=${n}&delay=10000`
  for (const [label, start] of [
    ["a tab going to another site", async () => { const t = await openTab(env, "L1"); void t.goto(slowPage("L2")).catch(() => {}); return t }],
    ["a new tab loading its first page", async () => { const t = await env.browser.newPage(); await t.bringToFront(); void t.goto(slowPage("L3")).catch(() => {}); return t }],
  ]) {
    await step(`Connect while ${label} loads: no "AI paused" card, during the load or after, and the site's tools`, async () => {
      // The registry slower than its old 3 s too: the loading page's profile must still land.
      registry.delays[SLOW_HOST] = 6000
      const t = await start()
      await sleep(500)
      const loading = await env.worker.evaluate(async () => { const [x] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); return x?.status === "loading" && !!x.pendingUrl })
      if (!loading) throw new Error("the tab wasn't loading at Connect: the step tests nothing")
      const p = await openPopup(env)
      await p.page.click("#connect-btn")
      const paused = () => p.page.evaluate(() => document.querySelector("#paused-card").hidden ? null : document.querySelector("#paused-card").textContent.trim())
      await linkShown(p)
      const during = await paused()
      // The AI, during the load: told to wait, not to ask for an Allow.
      const early = await fetch((await connectState(p)).link.replace(/agents\.md$/, "page_info"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      const earlyBody = await early.json().catch(() => null)
      // (Going A → B, nothing runs in A's page either: the tools may already be B's.)
      if (early.status !== 409 || earlyBody?.error?.code !== "page_loading") throw new Error(`a call during the load: ${early.status} ${JSON.stringify(earlyBody)}`)
      const stillLoading = await env.worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.status === "loading")
      if (!stillLoading) throw new Error("the page arrived before Connect was done: the step doesn't test the load")
      await waitFor(() => p.page.evaluate(() => /^Page L[23]/.test(document.querySelector("#tab-title").textContent)), 15000, "the slow page, in the popup")
      await sleep(1200)  // past the popup's once-a-second refresh
      const after = await paused()
      await p.shot(`15-connect-while-loading-${label.split(" ")[1]}`)
      const link = (await connectState(p)).link
      await p.close()
      noErrors(p)
      if (during || after) throw new Error(`paused card: during the load ${JSON.stringify(during)}, after ${JSON.stringify(after)}`)
      // And the AI can use the page that arrived.
      const r = await fetch(link.replace(/agents\.md$/, "page_info"), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
      if (r.status !== 200) throw new Error(`page_info on the loaded page: ${r.status} ${await r.text()}`)
      // Before: the swap after Connect read the old page's address and dropped this answer; the next lookup gave up at 3 s.
      const tools = link.replace(/agents\.md$/, "tools.json")
      await waitFor(async () => (await (await fetch(tools)).json()).tools.some((x) => x.path === "/slow_tool"), 15000, "the loading site's registry tools")
      registry.delays[SLOW_HOST] = 0
      await t.close()  // ends its session
    })
  }

  // A connected tab slowly loading a site the session doesn't allow: no Allow for a page that isn't there yet (its
  // handler allows only the page shown, so the button failed); once it arrives, Allow works.
  await step("a connected tab loading a site it isn't allowed: Allow shows once the page is there, and works", async () => {
    slowRelay.ms = 0
    const t = await openTab(env, "G1")
    const p = await openPopup(env)
    await p.page.click("#connect-btn")
    await linkShown(p)
    void t.goto(`http://${FAST_HOST}:${STATIC_PORT}/?p=G2&delay=6000`).catch(() => {})
    await sleep(1500)
    const allowWorks = async (when) => {
      const shown = await p.page.evaluate(() => !document.querySelector("#paused-card").hidden && !document.querySelector("#allow-btn").hidden)
      if (!shown) return false
      await p.page.click("#allow-btn")
      await sleep(800)
      const after = await p.page.evaluate(() => ({ err: document.querySelector("#error-msg").textContent.trim(), paused: !document.querySelector("#paused-card").hidden }))
      if (after.err || after.paused) throw new Error(`Allow ${when}: ${JSON.stringify(after)}`)
      return true
    }
    const during = await allowWorks("during the load")
    await waitFor(() => p.page.evaluate(() => document.querySelector("#tab-title").textContent === "Page G2"), 10000, "the page, in the popup")
    await sleep(1200)
    const after = during || await allowWorks("after the load")
    await p.close()
    noErrors(p)
    if (!after) throw new Error("no Allow once the page arrived")
    await t.close()
  })
  slowRelay.ms = 2500

  // A slow network: Connect says it is still trying, and Cancel ends it at once.
  slowRelay.ms = 9000
  await openTab(env, "E")
  await step("a slow relay: \"slow to answer\" after a few seconds, and Cancel ends the Connect at once", async () => {
    const p = await openPopup(env)
    await p.page.click("#connect-btn")
    const slow = await waitFor(async () => { const s = await connectState(p); return s.detail ? s : null }, 7000, "the slow line")
    if (!/slow to answer/.test(slow.detail) || slow.stopLabel !== "Cancel" || !slow.stopInSight) throw new Error(JSON.stringify(slow))
    const t0 = Date.now()
    await p.page.click("#disconnect-btn")
    const back = await waitFor(async () => { const s = await connectState(p); return s.text === "Connect this tab" && !s.disabled && s.busy !== "true" && !s.rows && s.status === "Not connected" ? s : null }, 3000, "the popup back to Not connected after Cancel")
    const cancelMs = Date.now() - t0
    await p.shot("16-cancelled")
    const eId = await env.worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, pageUrl("E"))
    const snap = await p.page.evaluate((id) => chrome.runtime.sendMessage({ type: "snapshot", tabId: id }), eId)
    if (snap.boundTab) throw new Error("the tab is still bound after Cancel")
    // The relay's late answer doesn't bring the Connect back, or an error.
    await sleep(9000)
    const later = await connectState(p)
    await p.close()
    noErrors(p)
    console.log(`       Connect back ${cancelMs} ms after Cancel`)
    if (back.error || back.stop) throw new Error(`after Cancel: ${JSON.stringify(back)}`)
    if (later.error || later.link || later.rows || later.stop || later.text !== "Connect this tab") throw new Error(`after the relay answered: ${JSON.stringify(later)}`)
  })
  // No answer at all: a message a person can act on, not the socket's own error.
  slowRelay.ms = 20000
  await openTab(env, "F")
  await step("the relay doesn't answer: \"Couldn't reach the Agent Socket relay\"", async () => {
    const p = await openPopup(env)
    await p.page.click("#connect-btn")
    const failed = await waitFor(async () => { const s = await connectState(p); return s.error && !s.rows && s.text === "Connect this tab" ? s : null }, 25000, "the error, and the tab's rows gone")
    await p.shot("17-relay-unreachable")
    await p.close()
    noErrors(p)
    if (!/^Couldn't reach the Agent Socket relay/.test(failed.error) || /ws open/.test(failed.error + failed.detail)) throw new Error(JSON.stringify(failed))
    // Said once: under the heading, and the same text isn't repeated at the bottom.
    if (failed.detail !== failed.error || failed.errorShown) throw new Error(`said twice: ${JSON.stringify(failed)}`)
  })
  slowRelay.ms = 2500

  await openTab(env, "D")
  await step("reduced motion: \"Connecting…\" without a spinning indicator", async () => {
    const p = await openPopup(env)
    await p.page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }])
    await p.page.click("#connect-btn")
    const s = await connectState(p)
    await p.shot("14-connecting-reduced-motion")
    await linkShown(p)
    await p.close()
    noErrors(p)
    if (s.text !== "Connecting…" || s.busy !== "true" || !s.disabled || s.spinner) throw new Error(JSON.stringify(s))
  })
  slowRelay.ms = 0
  await env.worker.evaluate((base) => chrome.storage.local.set({ relay_base: base }), RELAY_BASE)

  // The worker's own warnings, to see a late registry answer go wrong.
  const workerLog = []
  env.worker.on("console", (m) => workerLog.push(`${m.type()}: ${m.text()}`))

  registry.delays[SLOW_HOST] = REGISTRY_SLOW_MS
  await openTab(env, "S", SLOW_HOST)
  await step("the link shows while the registry is still answering; the site's tools land after", async () => {
    registry.log.length = 0
    const p = await openPopup(env)
    const t0 = Date.now()
    await p.page.click("#connect-btn")
    const v = await linkShown(p)
    const linkMs = Date.now() - t0
    const before = !answered(SLOW_HOST)
    const early = { tools: await toolPaths(v.link), md: await agentsMd(v.link), source: v.source }
    await p.shot("15-connected-registry-loading")
    await waitFor(async () => (await toolPaths(v.link)).includes("/slow_tool"), 10000, "the site's tools in tools.json")
    const toolsAt = Date.now()
    const landed = await waitFor(async () => { const s = await connectState(p); return /from registry/.test(s.source ?? "") ? s : null }, 5000, "the Tools line to name the profile")
    const md = await agentsMd(v.link)
    await p.shot("16-registry-profile-landed")
    await p.close()
    noErrors(p)
    const answeredAt = registry.log.find((e) => e.host === SLOW_HOST)?.answeredAt
    console.log(`       link after ${linkMs} ms; registry answered after ${answeredAt - t0} ms; its tools in tools.json by ${toolsAt - t0} ms`)
    if (!before || linkMs > 1500) throw new Error(`link after ${linkMs} ms, registry answered by then: ${!before}`)
    if (early.tools.includes("/slow_tool") || !early.tools.includes("/page_info")) throw new Error(`tools at first: ${early.tools}`)
    if (!/still loading/.test(early.md) || /SLOW SITE NOTES/.test(early.md)) throw new Error("agents.md at first doesn't say the profile is loading")
    if (early.source !== "Tools: registry profile loading…") throw new Error(`Tools line at first: ${early.source}`)
    if (landed.source !== `Tools: ${SLOW_HOST} v1 from registry` || landed.link !== v.link) throw new Error(JSON.stringify(landed))
    if (!md.includes("SLOW SITE NOTES") || /still loading/.test(md)) throw new Error("agents.md wasn't updated")
  })

  await openTab(env, "T", SLOW_HOST)
  await step("Stop while the profile is loading: its answer is dropped", async () => {
    registry.log.length = 0
    workerLog.length = 0
    const p = await openPopup(env)
    await p.page.click("#connect-btn")
    const v = await linkShown(p)
    if (answered(SLOW_HOST)) throw new Error("the registry answered before Stop")
    await p.page.click("#disconnect-btn")
    await waitFor(async () => (await connectState(p)).shown, 5000, "Connect after Stop")
    await waitFor(() => answered(SLOW_HOST), 5000, "the registry's answer")
    await sleep(1000)
    const s = await connectState(p)
    await p.shot("17-stopped-before-the-profile")
    await p.close()
    noErrors(p)
    const tabId = await env.worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, pageUrl("T", SLOW_HOST))
    const badge = await env.worker.evaluate((id) => chrome.action.getBadgeText({ tabId: id }), tabId)
    const st = (await fetch(v.link)).status
    if (!s.shown || s.stop || s.link || s.status !== "Not connected" || s.source) throw new Error(JSON.stringify(s))
    if (badge || st === 200) throw new Error(`badge "${badge}", link → ${st}`)
    const warned = workerLog.filter((l) => l.includes("[as-ext]"))
    if (warned.length) throw new Error(`worker: ${warned.join(" | ")}`)
  })

  // The tab goes to another site before the first one's profile arrives.
  registry.delays[SLOW_HOST] = 4000
  await env.worker.evaluate(() => chrome.storage.local.set({ default_any_site: true }))
  const tabN = await openTab(env, "N", SLOW_HOST)
  await step("the tab moves to another site first: the late answer doesn't replace its tools", async () => {
    registry.log.length = 0
    workerLog.length = 0
    const p = await openPopup(env)
    await p.page.click("#connect-btn")
    const v = await linkShown(p)
    await p.close()
    if (answered(SLOW_HOST)) throw new Error("the registry answered before the tab moved")
    await tabN.goto(pageUrl("N2", FAST_HOST), { waitUntil: "load" })
    await waitFor(async () => (await toolPaths(v.link)).includes("/fast_tool"), 8000, "the new site's tools")
    if (answered(SLOW_HOST)) throw new Error("the first site's answer came before the swap, so this proves nothing")
    await waitFor(() => answered(SLOW_HOST), 6000, "the first site's answer")
    await sleep(1500)
    const tools = await toolPaths(v.link)
    const md = await agentsMd(v.link)
    const q = await openPopup(env)
    const s = await connectState(q)
    await q.shot("18-moved-site-late-answer-dropped")
    await q.close()
    noErrors(q)
    if (!tools.includes("/fast_tool") || tools.includes("/slow_tool")) throw new Error(`tools: ${tools}`)
    if (!md.includes("FAST SITE NOTES") || md.includes("SLOW SITE NOTES")) throw new Error("agents.md is the first site's")
    if (s.source !== `Tools: ${FAST_HOST} v1 from registry` || s.link !== v.link) throw new Error(JSON.stringify(s))
    const warned = workerLog.filter((l) => l.includes("[as-ext]"))
    if (warned.length) throw new Error(`worker: ${warned.join(" | ")}`)
  })
  await env.worker.evaluate(() => chrome.storage.local.set({ default_any_site: false }))

  await env.browser.close()
  envs.pop()

  // 4: an older build with a live session; the folder is then updated.
  const dir = testExtensionDir(oldBuild())
  const old = await launch(dir)
  envs.push(old)
  await openTab(old, "U")
  let oldLink
  await step(`update from ${OLD_REF}: the old build connects`, async () => {
    const p = await openPopup(old)
    await p.page.click("#connect-btn")
    oldLink = await waitFor(() => p.page.evaluate(() => document.querySelector("#link-input").value), 10000, "old link")
    await p.shot("7-old-build-connected")
    await p.close()
    await linkWorks(oldLink)
  })

  testExtensionDir(EXT_DIR, dir)  // the folder now holds this build; Chrome isn't told
  const { SNAPSHOT_VERSION } = await import("../lib/messages.js")
  const stale = oldSnapshotVersion() !== SNAPSHOT_VERSION
  console.log(`       ${OLD_REF}'s snapshot API: ${oldSnapshotVersion() ?? "none"}, this build's: ${SNAPSHOT_VERSION} → ${stale ? "Reload prompt" : "the old worker keeps serving"}`)
  await step("update, not reloaded yet: popup shows the link or says to reload", async () => {
    const p = await openPopup(old, "8-updated-not-reloaded")
    const v = await view(p)
    await p.close()
    noErrors(p)
    if (stale ? !v.reload : !(v.link === oldLink && v.stop && !v.reload)) throw new Error(`expected ${stale ? "a reload prompt" : "the old link and Stop, no reload"}: ${JSON.stringify(v)}`)
  })

  if (stale) {
    let savedBefore = []
    await step("update: Reload finishes it; the popup works and Connect gives a link", async () => {
      const p = await openPopup(old)
      if (!(await view(p)).reload) throw new Error("no reload button")
      savedBefore = Object.keys(await old.worker.evaluate(() => chrome.storage.session.get(null)))
      const oldTarget = old.browser.targets().find((t) => t.type() === "service_worker" && t.url().endsWith("/background.js"))
      await p.page.click("#reload-ext").catch(() => {})  // the popup closes as the extension reloads
      await sleep(1500)
      await newWorker(old, oldTarget)
      const savedAfter = Object.keys(await old.worker.evaluate(() => chrome.storage.session.get(null)))
      if (!savedBefore.length || savedAfter.length) throw new Error(`chrome.storage.session before the reload: ${savedBefore}; after: ${savedAfter}`)
      const q = await openPopup(old, "9-after-reload")
      const v = await view(q)
      if (v.status !== "Not connected" || !v.connect || v.reload || v.font !== "Inter") throw new Error(JSON.stringify(v))
      const c = await connectInPopup(q)
      await q.shot("10-after-reload-connected")
      await q.close()
      noErrors(q)
      await linkWorks(c.link)
    })

    await step("update: Reload ended the old build's session, its link is dead", async () => {
      const st = await waitFor(async () => { const r = await fetch(oldLink); return r.status !== 200 && r.status }, 5000, "the old link to stop answering")
      console.log(`       old link → ${st}`)
    })
  } else {
    await step("update: Chrome reloads the extension; the new worker starts clean and Connect gives a new link", async () => {
      const oldTarget = old.browser.targets().find((t) => t.type() === "service_worker" && t.url().endsWith("/background.js"))
      if (!Object.keys(await old.worker.evaluate(() => chrome.storage.session.get(null))).length) throw new Error("the old worker kept no session")
      await old.worker.evaluate(() => chrome.runtime.reload()).catch(() => {})  // what an installed update does
      await sleep(1500)
      await newWorker(old, oldTarget)
      const saved = Object.keys(await old.worker.evaluate(() => chrome.storage.session.get(null)))
      if (saved.length) throw new Error(`chrome.storage.session after the reload: ${saved}`)
      const q = await openPopup(old, "9-after-update")
      const v = await view(q)
      if (v.status !== "Not connected" || !v.connect || v.reload || v.font !== "Inter") throw new Error(JSON.stringify(v))
      const c = await connectInPopup(q)
      await q.shot("10-after-update-connected")
      await q.close()
      noErrors(q)
      await linkWorks(c.link)
      if (c.link === oldLink) throw new Error("the new session reused the old link")
    })

    await step("update: the old link answers 503 app_offline (held until the relay's hold ends): the tab needs a new link", async () => {
      const r = await fetch(oldLink.replace(/\/agents\.md$/, "/page_info"), { method: "POST", body: "{}" })
      const body = await r.json().catch(() => null)
      if (r.status !== 503 || body?.error?.code !== "app_offline") throw new Error(`old link → ${r.status} ${JSON.stringify(body)}`)
      console.log(`       old link → ${r.status} ${body.error.code}`)
    })
  }
} catch (e) {
  failed++
  failures.push({ name: "setup", error: e })
  console.log(`  FAIL setup\n       ${e?.stack ?? e}`)
} finally {
  for (const e of envs) await e.browser.close().catch(() => {})
  await stopSlowRelay()
  await stopStatic()
  await stopRelay()
}
console.log(`\n${passed} passed, ${failed} failed`)
if (failed) {
  for (const f of failures) console.log(`  ✗ ${f.name}: ${f.error?.message ?? f.error}`)
  process.exit(1)
}
