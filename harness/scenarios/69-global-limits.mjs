// 69-global-limits — relay-wide caps, on a second relay booted with tiny ones
// and ALERT_WEBHOOK_URL pointing at a local catcher:
//   - GLOBAL_SESSIONS_PER_MIN=2: alerts at 1 (half) and 2 (the cap), then a
//     "paused" alert at 4; the 5th new session that minute is refused with
//     close 4429 "the relay is busy";
//   - GLOBAL_CALLS_PER_MIN=4 (leases of 1): alerts at 2, 4 and 8; the 9th agent
//     request is 429 rate_limited with Retry-After;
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
    GLOBAL_SESSIONS_PER_MIN: "2", GLOBAL_CALLS_PER_MIN: "4", ALERT_WEBHOOK_URL: `http://127.0.0.1:${hookPort}/hook`,
  } })
  try {
    const base = relay.url
    const open = async () => {
      const c = openRawWs({ base })
      await c.waitOpen()
      c.send({ type: "register", appId: "as_app_anon", agentsMd: "# global", tools: [] })
      return { c, ...(await Promise.race([c.waitFor((m) => m.type === "register_reply", 5000).then((reply) => ({ reply })), c.closed.then((closed) => ({ closed }))])) }
    }
    // Everything below must fall in one minute.
    if (new Date().getUTCSeconds() > 30) await sleep((61 - new Date().getUTCSeconds()) * 1000)

    const ok = []
    for (let i = 0; i < 4; i++) ok.push(await open())
    a.ok(ok.every((s) => s.reply?.ok), "four new sessions in a minute pass (the pause is at twice the cap of 2)", { ok: ok.map((s) => s.reply ?? s.closed) })
    const fifth = await open()
    a.ok(fifth.closed?.code === 4429 && /relay is busy/.test(fifth.closed.reason), "the 5th new session that minute → close 4429, the relay is busy", { fifth: fifth.reply ?? fifth.closed })

    // A resume isn't a new session.
    const { sessionId, resumeSecret } = ok[0].reply
    ok[0].c.ws.terminate()
    await ok[0].c.closed
    await sleep(300)
    const r = openRawWs({ base, resumeSession: sessionId })
    await r.waitOpen()
    r.send({ type: "resume", sessionId, secret: resumeSecret, appId: "as_app_anon", agentsMd: "# global", tools: [] })
    const rr = await Promise.race([r.waitFor((m) => m.type === "register_reply", 5000), r.closed])
    a.ok(rr?.ok === true, "a resume still works while new sessions are paused", { rr })

    r.send({ type: "mint_agent_token", id: "m1", label: "g" })
    const token = (await r.waitFor((m) => m.id === "m1")).token
    const statuses = []
    let busy = null
    for (let i = 0; i < 9; i++) {
      const res = await fetch(`${base}/v1/t/${token}/agents.md`)
      statuses.push(res.status)
      if (res.status === 429) busy = { body: await res.json(), retry: res.headers.get("retry-after") }
      else await res.text()
    }
    a.equal(statuses.join(","), "200,200,200,200,200,200,200,200,429", "eight agent requests pass, the 9th is refused (twice the cap of 4)", { statuses })
    a.ok(busy?.body?.error?.code === "rate_limited" && /relay is busy/.test(busy.body.error.message) && Number(busy.retry) > 0, "…429 rate_limited, the relay is busy, with Retry-After", { busy })

    await sleep(500)
    const want = [
      [/new sessions reached 1 a minute \(half the cap of 2/, "sessions at half"],
      [/new sessions reached 2 a minute \(the cap of 2/, "sessions at the cap"],
      [/new sessions passed 4 a minute.*refusing more/, "sessions paused"],
      [/agent requests reached 2 a minute \(half the cap of 4/, "requests at half"],
      [/agent requests reached 4 a minute \(the cap of 4/, "requests at the cap"],
      [/agent requests passed 8 a minute.*refusing more/, "requests paused"],
    ]
    for (const [re, what] of want) a.ok(alerts.some((t) => re.test(t)), `alert: ${what}`, { alerts })
    a.equal(alerts.length, 6, "one alert per level (no repeats)", { alerts })

    // A new minute starts the count again.
    await sleep((61 - new Date().getUTCSeconds()) * 1000)
    const later = await open()
    a.ok(later.reply?.ok, "the next minute, a new session passes again", { later: later.reply ?? later.closed })
    later.c.close()
    r.close()
    for (const s of ok.slice(1)) s.c.close()
  } finally {
    relay.stop()
    hook.close()
  }
}
