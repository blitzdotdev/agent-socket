// 83-listen-gap — events that come while the agent isn't listening.
//
// A listen ends with the first wake event (that's what wakes the agent); until
// the agent listens again, nobody listens. An event in that gap is kept for the
// next listen, which hears it at once. The page waits a little for that listen
// (10 s), and only then tells the agent with ui/message and says so to the relay
// (told), which then leaves it out of later listens: no event is lost, and none
// is told twice. The relay settles told and listen in order: a told for an
// event a listen already heard answers heard, and the page sends nothing.
//
// Relay part with plain HTTP; page part in Chromium with examples/mcp-app in
// the fake claude.ai chat (SKIP without Chromium, as 71).

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import puppeteer from "puppeteer-core"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, RELAY_IS_LOCAL, needsDebug, until } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { serveApp, appClient, goodManifest, postEvent, sessionState, sandboxOrigin, textOf, sleep } from "../lib/apps.mjs"
import { openFakeHost, webContext, CHROME_ARGS } from "../lib/fake-claude-host.mjs"

const CHROMIUM_PATH = process.env.CHROMIUM_PATH ?? "/usr/bin/chromium"
const EXAMPLE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../examples/mcp-app")

async function told(host, session, seq) {
  const res = await fetch(`${RELAY_HTTP}/apps/${host}/s/${session}/told`, {
    method: "POST", headers: { "content-type": "text/plain", origin: sandboxOrigin(`${RELAY_HTTP}/apps/${host}/mcp`) }, body: JSON.stringify({ seq }),
  })
  return { status: res.status, json: await res.json().catch(() => null) }
}

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("83-listen-gap")

  // ── The relay ──
  const site = await serveApp({ manifest: goodManifest() })
  try {
    const c = appClient(site.host)
    const opened = await c.call("open_counter", {})
    const session = opened.structuredContent.session
    const get = async (taskId) => (await c.modern("tasks/get", { taskId })).json?.result

    const e1 = await postEvent(site.host, session, { kind: "opened", text: "opened before any listen" })
    a.ok(e1.status === 200 && e1.json.listening === false && e1.json.seq > 0, "an event nobody listens for: listening false, with its seq", { e1: e1.json })
    const t1 = await c.call("counter_listen", { session }, { tasks: true })
    const r1 = await get(t1.taskId)
    a.ok(r1?.status === "completed" && /opened before any listen/.test(textOf(r1.result)), "the next listen hears it at once", { r1 })
    let st = await sessionState(site.host, session)
    a.ok(st.json.listening === false && st.json.unheard === 0, "state: that listen is used up (not listening), and nothing is left unheard", { st: st.json })

    // An event in the gap that the page tells another way: later listens leave it out.
    const e2 = await postEvent(site.host, session, { kind: "action", text: "told by ui/message" })
    a.equal(e2.json.listening, false, "an event in the gap between listens: listening false")
    const t2r = await told(site.host, session, e2.json.seq)
    a.ok(t2r.status === 200 && t2r.json.heard === false, "told: nobody heard it, so the page sends it as ui/message", { t2r })
    const t2r2 = await told(site.host, session, e2.json.seq)
    a.ok(t2r2.status === 200 && t2r2.json.heard === false, "told again (a retry after a lost answer): the same answer", { t2r2 })
    const t2 = await c.call("counter_listen", { session }, { tasks: true })
    await sleep(500)
    a.equal((await get(t2.taskId))?.status, "working", "a listen after told doesn't hear that event again")
    const e3 = await postEvent(site.host, session, { kind: "action", text: "heard while listening" })
    a.equal(e3.json.listening, true, "while listening: heard")
    const r2 = await get(t2.taskId)
    a.ok(r2?.status === "completed" && /heard while listening/.test(textOf(r2.result)) && !/told by ui\/message/.test(textOf(r2.result)), "that listen hears the new event only", { text: textOf(r2?.result) })

    // A listen that comes before the page's told: told answers heard, and the page sends nothing.
    const e4 = await postEvent(site.host, session, { kind: "action", text: "heard by the next listen" })
    a.equal(e4.json.listening, false, "another event in the gap")
    const t3 = await c.call("counter_listen", { session }, { tasks: true })
    const t4r = await told(site.host, session, e4.json.seq)
    a.ok(t4r.json?.heard === true, "told after a listen heard it: heard, so the page sends no ui/message", { t4r })
    const r3 = await get(t3.taskId)
    a.ok(r3?.status === "completed" && /heard by the next listen/.test(textOf(r3.result)), "and that listen has it", { text: textOf(r3?.result) })

    // Two listens before anything happens (a client retrying the call): the first ends at once, saying the newer one took
    // its place; the event goes to the newer one.
    const la = await c.call("counter_listen", { session }, { tasks: true })
    const lb = await c.call("counter_listen", { session }, { tasks: true })
    const ra = await get(la.taskId)
    a.ok(ra?.status === "completed" && /newer listen took this one's place/.test(textOf(ra.result)), "a listen replaced by a newer one completes at once", { ra })
    await postEvent(site.host, session, { kind: "action", text: "after two listens" })
    const rb = await get(lb.taskId)
    a.ok(rb?.status === "completed" && /after two listens/.test(textOf(rb.result)), "and the newer one hears the next event", { rb })
    a.ok(!/after two listens/.test(textOf((await get(la.taskId))?.result)), "the replaced one doesn't")

    const bad = await told(site.host, session, "x")
    a.equal(bad.status, 400, "told needs a seq")
    st = await sessionState(site.host, session)
    a.equal(st.json.unheard, 0, "state: nothing unheard")

    // Two events before the agent reads its listen: the listen hears the first (the one that ended it), the next listen
    // the second; reading the first task again doesn't repeat it.
    const tl = await c.call("counter_listen", { session }, { tasks: true })
    await postEvent(site.host, session, { kind: "action", text: "burst one" })
    await postEvent(site.host, session, { kind: "action", text: "burst two" })
    const bl = (await get(tl.taskId))?.result?.structuredContent?.events?.map((e) => e.text)
    a.equal(bl, ["burst one"], "a burst before the listen is read: that listen hears the first event only")
    const tl2 = await c.call("counter_listen", { session }, { tasks: true })
    a.equal((await get(tl2.taskId))?.result?.structuredContent?.events?.map((e) => e.text), ["burst two"], "the next listen hears the second, once")
    a.equal((await get(tl.taskId))?.result?.structuredContent?.events?.map((e) => e.text), ["burst one"], "the first task read again: still the first event only")

    // Told out of order: B told before A; A is still kept, and the next listen hears A (and C), not B.
    const ea = await postEvent(site.host, session, { kind: "action", text: "A" })
    const eb = await postEvent(site.host, session, { kind: "action", text: "B" })
    a.equal((await told(site.host, session, eb.json.seq)).json?.heard, false, "told B first: not heard")
    a.equal((await sessionState(site.host, session)).json.unheard, ea.json.seq, "A is still the first unheard event")
    await postEvent(site.host, session, { kind: "action", text: "C" })
    const to = await c.call("counter_listen", { session }, { tasks: true })
    a.equal((await get(to.taskId))?.result?.structuredContent?.events?.map((e) => e.text), ["A", "C"], "the next listen hears A and C, not the told B")
    a.equal((await told(site.host, session, ea.json.seq)).json?.heard, true, "told A after that listen: heard, so A's page sends nothing")
  } finally {
    await site.close()
  }

  // ── A backlog over a listen's 20 events (a relay with a window that keeps them): the first listen hears 20, the next
  // the rest; none is lost ──
  if (RELAY_IS_LOCAL) {
    const relay = await bootRelay({ vars: { DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1", APP_EVENTS_MAX: "100", APP_EVENTS_PER_MIN: "100" } })
    const big = await serveApp({ manifest: goodManifest() })
    try {
      const c = appClient(big.host, relay.url)
      const session = (await c.call("open_counter", {})).structuredContent.session
      const get = async (taskId) => (await c.modern("tasks/get", { taskId })).json?.result
      const seqs = []
      for (let i = 1; i <= 21; i++) seqs.push((await postEvent(big.host, session, { kind: "action", text: `backlog ${i}` }, { base: relay.url })).json.seq)
      const t1 = await c.call("counter_listen", { session }, { tasks: true })
      const b1 = ((await get(t1.taskId))?.result?.structuredContent?.events ?? []).map((e) => e.text)
      a.ok(b1.length === 20 && b1[0] === "backlog 1" && b1[19] === "backlog 20", "a backlog of 21: the first listen hears 20", { b1 })
      const st = await sessionState(big.host, session, { base: relay.url })
      a.ok(st.json.unheard === seqs[20], "the 21st is still unheard (its page still waits for a listen)", { st: st.json, seqs })
      const t2 = await c.call("counter_listen", { session }, { tasks: true })
      const b2 = ((await get(t2.taskId))?.result?.structuredContent?.events ?? []).map((e) => e.text)
      a.ok(b2.length === 1 && b2[0] === "backlog 21", "and the next listen hears the 21st", { b2 })
    } finally {
      await big.close()
      await relay.stop()
    }
  }

  // ── The page: the agent listens again a few seconds after an action, so no ui/message ──
  if (!fs.existsSync(CHROMIUM_PATH)) { a.pass(`page part skipped: ${CHROMIUM_PATH} not present`); return a }
  const app = await serveApp({ dir: EXAMPLE })
  const browser = await puppeteer.launch({ executablePath: CHROMIUM_PATH, headless: true, args: CHROME_ARGS })
  try {
    const c = appClient(app.host)
    const resource = (await c.modern("resources/read", { uri: "ui://counter/app" })).json.result.contents[0]
    const opened = await c.call("open_counter", {})
    const session = opened.structuredContent.session
    const chat = await openFakeHost(browser, { resource, toolResult: opened, context: webContext() })
    await until(async () => !!chat.appFrame() && await chat.appFrame().$(".as-open").then(Boolean), "the card", 10_000)
    const f = chat.appFrame()
    const t0 = await c.call("counter_listen", { session }, { tasks: true })
    await until(() => f.evaluate(() => !document.querySelector(".as-open").disabled), "Open enabled", 10_000)
    await f.click(".as-open")
    await until(async () => (await c.modern("tasks/get", { taskId: t0.taskId })).json?.result?.status === "completed", "opened heard", 15_000)
    // The agent's listen is used up; the person acts; the agent listens again 3 s later.
    await until(() => f.evaluate(() => !!document.querySelector(".plus")), "the app", 10_000)
    await f.click(".plus")
    await sleep(3000)
    const t1 = await c.call("counter_listen", { session }, { tasks: true })
    let got = null
    await until(async () => { got = (await c.modern("tasks/get", { taskId: t1.taskId })).json?.result; return got?.status === "completed" }, "the action heard by the late listen", 10_000)
    a.ok(/The person pressed \+/.test(textOf(got.result)), "a listen 3 s after the action hears it", { text: textOf(got.result) })
    await sleep(9000) // past the page's 10 s wait
    const msgs = await chat.H(() => window.H.messages.map((m) => m.content?.text ?? ""))
    a.ok(!msgs.some((t) => /pressed \+/.test(t)), "and no ui/message for it (the person isn't asked to allow one)", { msgs })
    await chat.page.close()
  } finally {
    await browser.close()
    await app.close()
  }
  return a
}
