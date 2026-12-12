// 77-events-limits — the MCP Events extension's limits, on a second relay
// booted with streams off and small caps (EVENTS_SUBS_PER_SESSION=2,
// EVENTS_DELIVERIES_PER_MIN=3, GLOBAL_CALLS_PER_MIN=10: refused past 20 a minute):
//   - Events polls, subscriptions, challenges and webhook deliveries count
//     relay-wide: once the minute is spent a poll gets no events and
//     nextPollMs (not an error), and a delivery waits for the next minute;
//   - a subscription gets 3 deliveries a minute; the 4th waits, then comes;
//   - with EVENTS_STREAM unset events/list offers no push, events/stream is
//     Unsupported (deliveryMode push), and poll and webhook still work;
//   - a 3rd webhook subscription in a session → ResourceExhausted.

import { Assert } from "../lib/assert.mjs"
import { RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { serveApp, goodManifest } from "../lib/apps.mjs"
import { CODES, catcher, mcp, newSecret, sleep, wellSigned } from "../lib/events.mjs"

const VARS = {
  DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1",
  APP_SESSIONS_PER_ADDRESS_HOUR: "0", APP_EVENTS_PER_MIN: "0", APP_PAGE_ORIGINS: "https://pages.limits.example",
  EVENTS_SUBS_PER_SESSION: "2", EVENTS_DELIVERIES_PER_MIN: "3", GLOBAL_CALLS_PER_MIN: "10",
}

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("77-events-limits")
  const relay = await bootRelay({ vars: VARS })
  const app = await serveApp({ manifest: goodManifest() })
  const hooks = await catcher()
  const url = `${relay.url}/apps/${app.host}/mcp`
  const result = (r) => r.json?.result
  const errCode = (r) => r.json?.error?.code
  const open = async () => (await mcp(url, "tools/call", { name: "open_counter", arguments: {} })).json.result.structuredContent.session
  const ev = (session, method, extra = {}) => mcp(url, method, { name: "app.event", arguments: { session }, ...extra })
  const page = (session, text) => fetch(`${relay.url}/apps/${app.host}/s/${session}/event`, {
    method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", origin: "https://pages.limits.example" }, body: JSON.stringify({ kind: "message", text }),
  }).then((r) => r.status)
  const secret = newSecret()
  const subscribe = (session, path) => ev(session, "events/subscribe", { delivery: { mode: "webhook", url: hooks.url(path), secret } })
  try {
    // Everything up to the refused poll falls in one minute (the relay-wide count is per minute).
    if (new Date().getUTCSeconds() > 25) await sleep((61 - new Date().getUTCSeconds()) * 1000)

    // Counted: A's subscribe and challenge (2), its 4 events' deliveries (3: the 4th waits for the
    // subscription's minute), B's subscribe and challenge (2): 7. Polls then count 8 to 20.
    const sa = await open(), sb = await open()
    a.equal(await page(sa, "first"), 200, "the page posts (pages.limits.example is the page origin here)")
    a.ok(/^sub_/.test(result(await subscribe(sa, "/a"))?.id ?? ""), "session A subscribes")
    for (let i = 1; i <= 4; i++) await page(sa, `a${i}`)
    await hooks.waitFor(() => hooks.events("/a").length >= 3)
    await sleep(1500)
    const fast = hooks.events("/a")
    a.ok(fast.length === 3 && fast.every((r) => wellSigned(r, secret)), "3 deliveries a minute per subscription: the 4th waits", { got: fast.map((r) => r.body.data.text) })
    a.ok(/^sub_/.test(result(await subscribe(sb, "/b"))?.id ?? ""), "session B subscribes")
    let polls = 0, refused = null
    const cursor = result(await ev(sb, "events/poll", { cursor: null }))?.cursor
    polls++
    while (polls < 30) {
      const r = result(await ev(sb, "events/poll", { cursor }))
      polls++
      if (r?.nextPollMs > 2000) { refused = r; break }
    }
    a.ok(refused && polls === 14 && refused.events.length === 0 && refused.cursor === cursor && refused.truncated === false && refused.nextPollMs <= 60_000,
      "the 14th poll (the 21st counted request) is refused relay-wide: no events, the same cursor, nextPollMs until the minute ends", { polls, refused })
    a.equal(await page(sb, "while busy"), 200, "B's page posts while the relay is busy")
    await sleep(2000)
    a.equal(hooks.events("/b").length, 0, "…its delivery waits: deliveries count relay-wide")

    // The next minute: both waiting deliveries come.
    const b1 = await hooks.waitFor((r) => r.path === "/b" && r.body?.data?.text === "while busy", 75_000)
    a.ok(b1 && wellSigned(b1, secret) && new Date(b1.at).getUTCSeconds() < 20, "B's delivery comes when the minute ends", { at: b1 && new Date(b1.at).toISOString() })
    const a4 = await hooks.waitFor((r) => r.path === "/a" && r.body?.data?.text === "a4", 30_000)
    a.ok(a4 && a4.at - fast[0].at >= 59_000, "A's 4th comes once its first is a minute old", { after: a4 && a4.at - fast[0].at })

    // Streams are off here; poll and webhooks still work.
    const types = result(await mcp(url, "events/list"))?.events
    a.equal(types?.[0]?.delivery, ["poll", "webhook"], "events/list without EVENTS_STREAM: no push")
    const st = await ev(sa, "events/stream")
    a.ok(!st.stream && errCode(st) === CODES.Unsupported && st.json.error.data.feature === "deliveryMode" && st.json.error.data.value === "push", "events/stream → Unsupported, deliveryMode push", { r: st.json })
    a.ok(result(await ev(sa, "events/poll", { cursor: "0" }))?.events.length > 0, "…events/poll still works")

    // 2 webhook subscriptions per session.
    a.ok(/^sub_/.test(result(await subscribe(sa, "/a2"))?.id ?? ""), "A's second subscription")
    const third = await subscribe(sa, "/a3")
    a.ok(errCode(third) === CODES.ResourceExhausted && third.json.error.data.limit === "subscriptions" && third.json.error.data.max === 2, "a third in the session → ResourceExhausted, limit subscriptions", { r: third.json })
    a.ok(hooks.requests.every((r) => r.path !== "/a3"), "…refused before its challenge")
    a.ok(/^sub_/.test(result(await subscribe(sa, "/a"))?.id ?? ""), "…a refresh of one still works")
  } finally {
    await hooks.close()
    await app.close()
    await relay.stop()
  }
}
