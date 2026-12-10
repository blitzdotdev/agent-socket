// 69-global-limits — relay-wide caps, on a second relay booted with small ones
// and ALERT_WEBHOOK_URL pointing at a local catcher:
//   - GLOBAL_SESSIONS_PER_MIN=2 with LIVE_SESSIONS_PER_IP=2: attempts the
//     address limit refuses don't count relay-wide; alerts at 1 (half) and 2
//     (the cap), "paused" at 4; then a new session is refused with close 4429
//     "the relay is busy", and the address keeps its place;
//   - GLOBAL_CALLS_PER_MIN=300 (leases of 2): 80 requests at once count about
//     80 (one shared lease at a time per session, so no alert at 150 yet);
//     alerts at 150, 300 and 600, and the request after 600 is 429 rate_limited
//     with Retry-After;
//   - a resume isn't a new session; a new minute starts the count again.

import http from "node:http"
import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay, freePort } from "../lib/boot.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("69-global-limits")
  const alerts = []
  const hookPort = await freePort()
  const hook = http.createServer((req, res) => {
    let body = ""
    req.on("data", (d) => { body += d })
    req.on("end", () => { try { alerts.push(JSON.parse(body).content) } catch {} res.end("ok") })
  }).listen(hookPort, "127.0.0.1")
  const relay = await bootRelay({ vars: {
    DEBUG: "1", MAX_SYNC_TOOL_MS: "3000", HEARTBEAT_TIMEOUT_MS: "300000", RESUME_GRACE_MS: "5000",
    LIVE_SESSIONS_PER_IP: "2", GLOBAL_SESSIONS_PER_MIN: "2", GLOBAL_CALLS_PER_MIN: "300", ALERT_WEBHOOK_URL: `http://127.0.0.1:${hookPort}/hook`,
  } })
  try {
    const base = relay.url
    const open = async () => {
      const c = openRawWs({ base })
      await c.waitOpen()
      c.send({ type: "register", appId: "as_app_anon", agentsMd: "# global", tools: [] })
      return { c, ...(await Promise.race([c.waitFor((m) => m.type === "register_reply", 5000).then((reply) => ({ reply })), c.closed.then((closed) => ({ closed }))])) }
    }
    // 1000, as the SDK closes: the session ends at once. Steps stay seconds apart, so the
    // global object (its minute is in memory) isn't evicted as idle mid-test.
    const end = async (s) => { s.c.ws.close(1000); await Promise.race([s.c.closed, sleep(1000)]); await sleep(300) }
    // Everything below must fall in one minute.
    if (new Date().getUTCSeconds() > 25) await sleep((61 - new Date().getUTCSeconds()) * 1000)

    // Sessions: the address limit refuses first, and those attempts don't count relay-wide.
    const s1 = await open(), s2 = await open()
    a.ok(s1.reply?.ok && s2.reply?.ok, "two sessions open (relay-wide 2: the cap)", { s1: s1.reply, s2: s2.reply })
    for (let i = 0; i < 3; i++) {
      const x = await open()
      a.ok(x.closed?.code === 4429 && /2 open at once/.test(x.closed.reason), "a 3rd open session from the address → its own limit (4429)", { x: x.reply ?? x.closed })
    }
    await end(s1)
    const s3 = await open()
    a.ok(s3.reply?.ok, "after one ends, a new one opens: the refused attempts didn't count relay-wide (3 of the pause at 4)", { s3: s3.reply ?? s3.closed })
    await end(s2)
    const s4 = await open()
    a.ok(s4.reply?.ok, "the 4th new session relay-wide opens (it reaches the pause)", { s4: s4.reply ?? s4.closed })
    await end(s3)
    const s5 = await open()
    a.ok(s5.closed?.code === 4429 && /relay is busy/.test(s5.closed.reason), "past twice the cap → close 4429, the relay is busy", { s5: s5.reply ?? s5.closed })
    const s6 = await open()
    a.ok(s6.closed?.code === 4429 && /relay is busy/.test(s6.closed.reason), "…still busy, not the address limit: the refused session gave its place back", { s6: s6.reply ?? s6.closed })

    // A resume isn't a new session.
    const { sessionId, resumeSecret } = s4.reply
    s4.c.ws.terminate()
    await s4.c.closed
    await sleep(300)
    const r = openRawWs({ base, resumeSession: sessionId })
    await r.waitOpen()
    r.send({ type: "resume", sessionId, secret: resumeSecret, appId: "as_app_anon", agentsMd: "# global", tools: [] })
    const rr = await Promise.race([r.waitFor((m) => m.type === "register_reply", 5000), r.closed])
    a.ok(rr?.ok === true, "a resume still works while new sessions are paused", { rr })

    // Requests: 80 at once share leases, so the count is about 80 (no alert at 150).
    r.send({ type: "mint_agent_token", id: "m1", label: "g" })
    const token = (await r.waitFor((m) => m.id === "m1")).token
    const get = () => fetch(`${base}/v1/t/${token}/agents.md`).then(async (res) => { const out = { status: res.status, retry: res.headers.get("retry-after"), body: res.status === 429 ? await res.json() : null }; if (res.status !== 429) await res.text(); return out })
    const burst = await Promise.all(Array.from({ length: 80 }, get))
    await sleep(300)
    a.ok(burst.every((x) => x.status === 200), "80 requests at once pass", { statuses: burst.map((x) => x.status) })
    a.ok(!alerts.some((t) => /agent requests reached 150/.test(t)), "…and count about 80, not 160 (no half-cap alert yet)", { alerts })
    let n = 80, first429 = null
    while (n < 700) { const x = await get(); n++; if (x.status === 429) { first429 = { n, ...x }; break } }
    a.ok(first429 && first429.n > 590 && first429.n <= 602, "the request after about 600 (twice the cap of 300) is refused", { first429 })
    a.ok(first429?.body?.error?.code === "rate_limited" && /relay is busy/.test(first429.body.error.message) && Number(first429.retry) > 0, "…429 rate_limited, the relay is busy, with Retry-After", { first429 })

    await sleep(500)
    const want = [
      [/new sessions reached 1 a minute \(half the cap of 2/, "sessions at half"],
      [/new sessions reached 2 a minute \(the cap of 2/, "sessions at the cap"],
      [/new sessions passed 4 a minute.*refusing more/, "sessions paused"],
      [/agent requests reached 150 a minute \(half the cap of 300/, "requests at half"],
      [/agent requests reached 300 a minute \(the cap of 300/, "requests at the cap"],
      [/agent requests passed 600 a minute.*refusing more/, "requests paused"],
    ]
    for (const [re, what] of want) a.ok(alerts.some((t) => re.test(t)), `alert: ${what}`, { alerts })
    a.equal(alerts.length, 6, "one alert per level (no repeats)", { alerts })

    // A new minute starts the count again.
    await sleep((61 - new Date().getUTCSeconds()) * 1000)
    const later = await open()
    a.ok(later.reply?.ok, "the next minute, a new session opens again", { later: later.reply ?? later.closed })
    later.c.close()
    r.close()
  } finally {
    relay.stop()
    hook.close()
  }
}
