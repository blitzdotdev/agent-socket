// 77-events-limits — the MCP Events extension's limits, on a second relay
// booted with streams off and small caps (EVENTS_SUBS_PER_PRINCIPAL=2,
// EVENTS_DELIVERIES_PER_MIN=3, EVENTS_SESSION_DELIVERIES_PER_MIN=4,
// GLOBAL_CALLS_PER_MIN=10 and GLOBAL_DELIVERIES_PER_MIN=5: each refused past
// twice the number in a minute):
//   - Events polls and subscriptions count as agent requests (so do app mode's
//     MCP requests and page events, 80): once the minute's are spent a poll
//     gets no events and nextPollMs (not an error), and a page event is refused;
//   - webhook POSTs (challenges, deliveries, retries) have their own relay-wide
//     count: a retry still goes while agent requests are refused, and once the
//     deliveries' minute is spent one waits for the next minute;
//   - a subscription gets 3 deliveries a minute; the 4th waits, then comes;
//   - a session's subscriptions get 4 deliveries a minute together;
//   - with EVENTS_STREAM unset events/list offers no push, events/stream is
//     Unsupported (deliveryMode push), and poll and webhook still work;
//   - a 3rd webhook subscription of an app session → ResourceExhausted.

import { Assert } from "../lib/assert.mjs"
import { RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { serveApp, goodManifest } from "../lib/apps.mjs"
import { CODES, catcher, mcp, newSecret, sleep, wellSigned } from "../lib/events.mjs"

const VARS = {
  DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1",
  APP_SESSIONS_PER_ADDRESS_HOUR: "0", APP_EVENTS_PER_MIN: "0", APP_PAGE_ORIGINS: "https://pages.limits.example",
  EVENTS_SUBS_PER_PRINCIPAL: "2", EVENTS_DELIVERIES_PER_MIN: "3", EVENTS_SESSION_DELIVERIES_PER_MIN: "4",
  GLOBAL_CALLS_PER_MIN: "10", GLOBAL_DELIVERIES_PER_MIN: "5",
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
    // Everything up to the retry check after the refused poll (about 35 s) falls in one minute: the
    // relay-wide counts are per minute, so start in the minute's first seconds.
    if (new Date().getUTCSeconds() > 5) await sleep((61 - new Date().getUTCSeconds()) * 1000)

    // Agent requests: the 3 opens (1-3), A's first page event (4), A's subscribe (5), its 4 page events (6-9), B's and
    // C's subscribes (10, 11), b1, c1 and c2 (12-14), then polls (15-20). Webhook POSTs: A's challenge (1), its events
    // (2-4: a4 waits for the subscription's minute), B's and C's challenges (5, 6), b1 and c1 (7, 8: both answered
    // 500, so each is retried 5 s later), c2 (9); then the two retries, while agent requests are refused: one goes
    // (10), and the deliveries' minute is spent, so the other waits for the next one.
    const sa = await open(), sb = await open(), sc = await open()
    a.equal(await page(sa, "first"), 200, "the page posts (pages.limits.example is the page origin here)")
    a.ok(/^sub_/.test(result(await subscribe(sa, "/a"))?.id ?? ""), "session A subscribes")
    for (let i = 1; i <= 4; i++) await page(sa, `a${i}`)
    await hooks.waitFor(() => hooks.events("/a").length >= 3)
    await sleep(1500)
    const fast = hooks.events("/a")
    a.ok(fast.length === 3 && fast.every((r) => wellSigned(r, secret)), "3 deliveries a minute per subscription: the 4th waits", { got: fast.map((r) => r.body.data.text) })
    a.ok(/^sub_/.test(result(await subscribe(sb, "/b"))?.id ?? ""), "session B subscribes")
    a.ok(/^sub_/.test(result(await subscribe(sc, "/c"))?.id ?? ""), "session C subscribes")
    const failOnce = new Set(["b1", "c1"])
    hooks.plan((r) => failOnce.delete(r.body?.data?.text) ? { status: 500 } : undefined)
    const sent = (text) => hooks.events().filter((r) => r.body.data.text === text)
    for (const [session, text] of [[sb, "b1"], [sc, "c1"], [sc, "c2"]]) await page(session, text)
    await hooks.waitFor(() => sent("b1").length && sent("c1").length && sent("c2").length)
    let polls = 0, refused = null
    const cursor = result(await ev(sb, "events/poll", { cursor: null }))?.cursor
    polls++
    while (polls < 30) {
      const r = result(await ev(sb, "events/poll", { cursor }))
      polls++
      if (r?.nextPollMs > 2000) { refused = r; break }
    }
    a.ok(refused && polls === 7 && refused.events.length === 0 && refused.cursor === cursor && refused.truncated === false && refused.nextPollMs <= 60_000,
      "the 7th poll (the 21st agent request) is refused relay-wide: no events, the same cursor, nextPollMs until the minute ends", { polls, refused })
    a.equal(await page(sb, "b2"), 429, "…and so is a page event")
    // The retries of b1 and c1 come due together: whichever goes first takes the deliveries' last place this minute.
    const retried = await hooks.waitFor(() => sent("b1").length + sent("c1").length === 3, 10_000)
    const raw = await ev(sb, "events/poll", { cursor })
    const polled = result(raw)
    a.ok(retried && polled?.nextPollMs > 2000, "while agent requests are refused a retry still goes: deliveries have their own count", { b1: sent("b1").length, c1: sent("c1").length, polled,
      // It failed twice on CI (12-20, 12-24) with no result: what came back instead, and when in the minute.
      status: raw.status, raw: raw.json, second: new Date().getUTCSeconds() })
    const waiting = sent("b1").length === 1 ? "b1" : "c1"
    await sleep(2000)
    a.equal(sent(waiting).length, 1, "…the other waits: the relay's deliveries for this minute are spent")

    // The next minute: both waiting deliveries come.
    const late = await hooks.waitFor((r) => r.body?.data?.text === waiting && sent(waiting).length === 2, 75_000)
    const again = sent(waiting)[1]
    a.ok(late && wellSigned(again, secret) && new Date(again.at).getUTCSeconds() < 20, "the waiting retry comes when the minute ends", { at: again && new Date(again.at).toISOString() })
    const a4 = await hooks.waitFor((r) => r.path === "/a" && r.body?.data?.text === "a4", 30_000)
    a.ok(a4 && a4.at - fast[0].at >= 59_000, "A's 4th comes once its first is a minute old", { after: a4 && a4.at - fast[0].at })

    // Streams are off here; poll and webhooks still work.
    const types = result(await mcp(url, "events/list"))?.events
    a.equal(types?.[0]?.delivery, ["poll", "webhook"], "events/list without EVENTS_STREAM: no push")
    const st = await ev(sa, "events/stream")
    a.ok(!st.stream && errCode(st) === CODES.Unsupported && st.json.error.data.feature === "deliveryMode" && st.json.error.data.value === "push", "events/stream → Unsupported, deliveryMode push", { r: st.json })
    a.ok(result(await ev(sa, "events/poll", { cursor: "0" }))?.events.length > 0, "…events/poll still works")

    // 2 webhook subscriptions per app session (its principal).
    a.ok(/^sub_/.test(result(await subscribe(sa, "/a2"))?.id ?? ""), "A's second subscription")
    const third = await subscribe(sa, "/a3")
    a.ok(errCode(third) === CODES.ResourceExhausted && third.json.error.data.limit === "subscriptions" && third.json.error.data.max === 2, "a third of the session → ResourceExhausted, limit subscriptions", { r: third.json })
    a.ok(hooks.requests.every((r) => r.path !== "/a3"), "…refused before its challenge")
    a.ok(/^sub_/.test(result(await subscribe(sa, "/a"))?.id ?? ""), "…a refresh of one still works")

    // A session's subscriptions together: 4 deliveries a minute (D has two, each could take 3).
    const sd = await open()
    await page(sd, "d0")
    a.ok(/^sub_/.test(result(await subscribe(sd, "/d1"))?.id ?? "") && /^sub_/.test(result(await subscribe(sd, "/d2"))?.id ?? ""), "session D subscribes twice")
    for (const t of ["d1", "d2", "d3"]) await page(sd, t)
    await hooks.waitFor(() => hooks.requests.filter((r) => /^\/d/.test(r.path) && r.body?.data).length >= 4)
    await sleep(1500)
    const dGot = hooks.requests.filter((r) => /^\/d/.test(r.path) && r.body?.data).map((r) => `${r.path}:${r.body.data.text}`).sort()
    a.equal(dGot, ["/d1:d1", "/d1:d2", "/d2:d1", "/d2:d2"], "4 deliveries a minute per session: d3 waits on both")
  } finally {
    await hooks.close()
    await app.close()
    await relay.stop()
  }
}
