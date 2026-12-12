// 78-events-guards — the MCP Events extension's guards against abuse and
// overload, on a second relay booted with small caps (EVENTS_STREAM=1,
// EVENTS_STREAMS_PER_PRINCIPAL=2, EVENTS_STREAMS_PER_ADDRESS=3,
// EVENTS_STREAM_MAX_BYTES=20000, EVENTS_STREAMS_MAX_BYTES=30000,
// APP_SESSIONS_PER_ADDRESS_HOUR=2). Each section stands alone (its own
// sessions and client address), so each can be run by itself (`sections`):
//   - selfUrl: a webhook URL on the relay itself → InvalidParams;
//   - redirect: a delivery answered with a redirect isn't retried;
//   - openPosts: a replay to a slow endpoint holds at most 6 POSTs open, and
//     none times out waiting for a connection (each event arrives once);
//   - order: 20 events posted at once reach a stream all, in order;
//   - perPrincipal, perAddress: open streams per app session and per client
//     address → ResourceExhausted;
//   - appSessions: a stream or a subscription that starts an app session's
//     storage counts against the address's new sessions per hour;
//   - streamBytes, allBytes: a stream whose unread bytes would pass its cap,
//     or the object's, ends with terminated (ResourceExhausted).

import { Assert } from "../lib/assert.mjs"
import { RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { serveApp, goodManifest } from "../lib/apps.mjs"
import { CODES, catcher, mcp, newSecret, sleep } from "../lib/events.mjs"

export const VARS = {
  DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1",
  APP_PAGE_ORIGINS: "https://pages.guards.example", APP_EVENTS_PER_MIN: "0", APP_SESSIONS_PER_ADDRESS_HOUR: "2",
  EVENTS_STREAM: "1", EVENTS_STREAMS_PER_PRINCIPAL: "2", EVENTS_STREAMS_PER_ADDRESS: "3",
  EVENTS_STREAM_MAX_BYTES: "20000", EVENTS_STREAMS_MAX_BYTES: "30000",
}

/** What a section gets: the relay, an app on it, a webhook endpoint, and helpers that send a client address. */
export async function setup(relayUrl) {
  const app = await serveApp({ manifest: goodManifest() })
  const hooks = await catcher()
  const url = `${relayUrl}/apps/${app.host}/mcp`
  const as = (ip) => ({ headers: { "cf-connecting-ip": ip } })
  const open = async (ip) => (await mcp(url, "tools/call", { name: "open_counter", arguments: {} }, as(ip))).json.result.structuredContent.session
  const ev = (ip, session, method, extra = {}) => mcp(url, method, { name: "app.event", arguments: { session }, ...extra }, as(ip))
  const page = (ip, session, event) => fetch(`${relayUrl}/apps/${app.host}/s/${session}/event`, {
    method: "POST", body: JSON.stringify(event),
    headers: { "content-type": "text/plain;charset=UTF-8", origin: "https://pages.guards.example", "cf-connecting-ip": ip },
  }).then((r) => r.status)
  const close = async () => { await hooks.close(); await app.close() }
  return { relayUrl, url, hooks, open, ev, page, close }
}

const errOf = (r) => r.json?.error
const active = (st) => st.stream?.next((f) => f.method === "notifications/events/active")

export const sections = {
  async selfUrl(a, { relayUrl, open, ev }) {
    const ip = "10.0.1.1", s = await open(ip)
    const r = await ev(ip, s, "events/subscribe", { delivery: { mode: "webhook", url: `${relayUrl}/v1/t/x/hook`, secret: newSecret() } })
    a.ok(errOf(r)?.code === CODES.InvalidParams && /this relay/.test(errOf(r).message), "a webhook URL on the relay itself → InvalidParams", { r: r.json })
  },

  async redirect(a, { open, ev, page, hooks }) {
    const ip = "10.0.1.2", s = await open(ip)
    await page(ip, s, { kind: "opened" })
    a.ok(/^sub_/.test((await ev(ip, s, "events/subscribe", { delivery: { mode: "webhook", url: hooks.url("/moved"), secret: newSecret() } })).json?.result?.id ?? ""), "subscribed")
    hooks.plan((r) => r.path === "/moved" && r.body?.data?.text === "moved" ? { status: 302, location: "https://example.com/" } : undefined)
    await page(ip, s, { kind: "message", text: "moved" })
    a.ok(await hooks.waitFor((r) => r.body?.data?.text === "moved"), "the delivery is tried")
    await sleep(6500)
    a.equal(hooks.requests.filter((r) => r.body?.data?.text === "moved").length, 1, "a redirect is not retried")
    hooks.plan(() => undefined)
  },

  async openPosts(a, { open, ev, page, hooks }) {
    // 13 events replayed to an endpoint that takes 2 s each: with all sent at once, the 13th would wait
    // 4 s for a connection and time out (5 s) before its 2 s were up.
    const ip = "10.0.1.3", s = await open(ip)
    for (let i = 1; i <= 13; i++) await page(ip, s, { kind: "message", text: `slow${i}` })
    hooks.plan((r) => r.path === "/slow" && !r.body?.type ? { delayMs: 2000 } : undefined)
    const sub = await ev(ip, s, "events/subscribe", { cursor: "0", delivery: { mode: "webhook", url: hooks.url("/slow"), secret: newSecret() } })
    a.ok(/^sub_/.test(sub.json?.result?.id ?? ""), "a subscription from cursor 0 replays 13 events", { r: sub.json })
    await sleep(14_000)
    const got = hooks.events("/slow").map((r) => r.body.data.text)
    a.ok(got.length === 13 && new Set(got).size === 13, "each replayed event arrives once: none timed out waiting for a connection", { got })
    a.ok(hooks.maxOpen("/slow") <= 6, "at most 6 POSTs open at once", { maxOpen: hooks.maxOpen("/slow") })
    hooks.plan(() => undefined)
  },

  async order(a, { open, ev, page }) {
    const ip = "10.0.1.4", s = await open(ip)
    const st = await ev(ip, s, "events/stream")
    try {
      a.ok(await active(st), "a stream opens")
      await Promise.all(Array.from({ length: 20 }, (_, i) => page(ip, s, { kind: "message", text: `n${i}` })))
      for (const end = Date.now() + 5000; st.stream.frames.filter((f) => f.method === "notifications/events/event").length < 20 && Date.now() < end;) await sleep(50)
      const seqs = st.stream.frames.filter((f) => f.method === "notifications/events/event").map((f) => Number(f.params.cursor))
      a.ok(seqs.length === 20 && seqs.every((x, i) => i === 0 || x > seqs[i - 1]), "20 events posted at once all reach the stream, in order", { seqs })
    } finally { st.stream?.abort() }
  },

  async perPrincipal(a, { open, ev }) {
    const ip = "10.0.1.5", s = await open(ip)
    const st = [await ev(ip, s, "events/stream"), await ev(ip, s, "events/stream")]
    try {
      a.ok(await active(st[0]) && await active(st[1]), "two streams on one session")
      const third = await ev(ip, s, "events/stream")
      a.ok(!third.stream && errOf(third)?.code === CODES.ResourceExhausted && errOf(third).data.limit === "streams_per_session" && errOf(third).data.max === 2, "a third on it → ResourceExhausted, streams_per_session", { r: third.json ?? "a stream" })
    } finally { for (const x of st) x.stream?.abort() }
  },

  async perAddress(a, { open, ev }) {
    const ip = "10.0.1.6", s1 = await open(ip), s2 = await open(ip)
    const st = [await ev(ip, s1, "events/stream"), await ev(ip, s1, "events/stream"), await ev(ip, s2, "events/stream")]
    try {
      for (const x of st) a.ok(await active(x), "three streams from one address")
      const fourth = await ev(ip, s2, "events/stream")
      a.ok(!fourth.stream && errOf(fourth)?.code === CODES.ResourceExhausted && errOf(fourth).data.limit === "streams_per_address" && errOf(fourth).data.max === 3, "a fourth from the address → ResourceExhausted, streams_per_address", { r: fourth.json ?? "a stream" })
      const other = await ev("10.0.1.66", s2, "events/stream")
      st.push(other)
      a.ok(await active(other), "…another address may open one on the same session")
    } finally { for (const x of st) x.stream?.abort() }
  },

  async appSessions(a, { open, ev }) {
    // APP_SESSIONS_PER_ADDRESS_HOUR=2: two sessions start their storage by a stream, the third is refused.
    const ip = "10.0.1.7"
    const st = []
    try {
      for (let i = 0; i < 2; i++) { const x = await ev(ip, await open(ip), "events/stream"); st.push(x); a.ok(await active(x), `session ${i + 1} starts by a stream`) }
      const s3 = await open(ip)
      const third = await ev(ip, s3, "events/stream")
      a.ok(!third.stream && errOf(third)?.code === CODES.ResourceExhausted && errOf(third).data.limit === "app_sessions_per_address", "a third new session from the address, by a stream → ResourceExhausted", { r: third.json ?? "a stream" })
      const sub = await ev(ip, s3, "events/subscribe", { delivery: { mode: "webhook", url: "http://127.0.0.1:9/never", secret: newSecret() } })
      a.ok(errOf(sub)?.code === CODES.ResourceExhausted && errOf(sub).data.limit === "app_sessions_per_address", "…and by a subscription (refused before its challenge)", { r: sub.json })
    } finally { for (const x of st) x.stream?.abort() }
  },

  async streamBytes(a, { open, ev, page }) {
    const ip = "10.0.1.8", s = await open(ip)
    const st = await ev(ip, s, "events/stream")
    try {
      a.ok(await active(st), "a stream opens")
      await page(ip, s, { kind: "message", text: "big", data: "x".repeat(25_000) })
      const term = await st.stream.next((f) => f.method === "notifications/events/terminated")
      a.ok(term?.params.error.code === CODES.ResourceExhausted && term.params.error.data.limit === "stream_unread_bytes" && term.params.error.data.max === 20000, "an event past the stream's unread-bytes cap ends it: terminated, ResourceExhausted", { term })
      await st.stream.done
      a.ok(st.stream.closed && !st.stream.frames.some((f) => f.method === "notifications/events/event"), "…the stream closes without the event (the client reconnects from its cursor)")
    } finally { st.stream?.abort() }
  },

  async allBytes(a, { open, ev, page }) {
    // Two readers of one session; an 18 KB event fits each stream's cap, but not both in the object's 30000.
    const ip = "10.0.1.9", s = await open(ip)
    const st = [await ev(ip, s, "events/stream"), await ev(ip, s, "events/stream")]
    try {
      a.ok(await active(st[0]) && await active(st[1]), "two streams open")
      await sleep(300)
      await page(ip, s, { kind: "message", text: "wide", data: "y".repeat(18_000) })
      const outcome = await Promise.all(st.map(async (x) => (await x.stream.next((f) => f.method === "notifications/events/event" || f.method === "notifications/events/terminated"))))
      const got = outcome.filter((f) => f?.method === "notifications/events/event").length
      const ended = outcome.find((f) => f?.method === "notifications/events/terminated")
      a.ok(got === 1 && ended?.params.error.data.limit === "streams_unread_bytes" && ended.params.error.data.max === 30000, "one stream gets it; the other would pass the object's cap and ends", { outcome })
    } finally { for (const x of st) x.stream?.abort() }
  },
}

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("78-events-guards")
  const relay = await bootRelay({ vars: VARS })
  const ctx = await setup(relay.url)
  try {
    for (const run of Object.values(sections)) await run(a, ctx)
  } finally {
    await ctx.close()
    await relay.stop()
  }
}
