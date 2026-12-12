// 79-app-early-listen — a listen without MCP tasks made before the page's
// first event still counts after the session's object hibernates. Such a
// listen waits on a hibernating socket, so nothing keeps the object in memory.
// On a second relay with production's 25 s wait (the harness relay's is
// 1.5 s), the page's first event comes 15 s after the listen: the agent must
// still count as listening (else the card says "AI not listening" and posts a
// chat message too), and the listen returns that event.

import { Assert } from "../lib/assert.mjs"
import { RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"
import { serveApp, goodManifest, sleep } from "../lib/apps.mjs"
import { mcp } from "../lib/events.mjs"

const PAGE = "https://pages.early.example"
const VARS = { DEBUG: "1", MCP_TASK_SECRET: "harness-only-mcp-task-secret", APP_DEV_LOCALHOST: "1", APP_LISTEN_WAIT_MS: "25000", APP_PAGE_ORIGINS: PAGE }

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots a second local relay" }
  const a = new Assert("79-app-early-listen")
  const relay = await bootRelay({ vars: VARS })
  const app = await serveApp({ manifest: goodManifest() })
  try {
    const url = `${relay.url}/apps/${app.host}/mcp`
    const session = (await mcp(url, "tools/call", { name: "open_counter", arguments: {} })).json.result.structuredContent.session
    // No tasks offered: the relay holds the call until a wake event or 25 s.
    const listen = mcp(url, "tools/call", { name: "counter_listen", arguments: { session } })
    await sleep(15_000)
    const res = await fetch(`${relay.url}/apps/${app.host}/s/${session}/event`, {
      method: "POST", headers: { "content-type": "text/plain;charset=UTF-8", origin: PAGE }, body: JSON.stringify({ kind: "opened", text: "The person opened Counter." }),
    })
    const ev = await res.json()
    a.ok(res.status === 200 && ev.listening === true, "the page's first event, 15 s after the listen: listening", { status: res.status, ev })
    const heard = (await listen).json?.result
    a.ok(/opened: The person opened Counter\./.test(JSON.stringify(heard)), "the listen returns the opened event", { heard })
  } finally {
    await app.close()
    await relay.stop()
  }
}
