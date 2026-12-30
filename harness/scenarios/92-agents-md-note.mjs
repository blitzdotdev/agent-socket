// 92-agents-md-note — AGENTS_MD_NOTE (production: "a free public service, don't abuse it") is the last thing in
// every agents.md the relay serves, after the app's own text; without it, agents.md ends with the app's text.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL, withoutRelayNote } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const NOTE = "Agent Socket is a free public service. Use it freely, but please don't abuse it."

async function agentsMd(base, md) {
  const c = openRawWs({ base })
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: md, tools: [{ path: "/x", description: "x" }] })
  await c.waitFor((m) => m.type === "register_reply" && m.ok)
  c.send({ type: "mint_agent_token", id: "m", label: "note" })
  const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
  const body = await (await fetch(`${base}/v1/t/${token}/agents.md`)).text()
  c.close()
  return body
}

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relay" }
  const a = new Assert("92-agents-md-note")
  const vars = { DEBUG: "1", SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "0", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0" }
  let relay = await bootRelay({ vars: { ...vars, AGENTS_MD_NOTE: NOTE } })
  try {
    const md = "# My app\n\nApp text.\n"
    const body = await agentsMd(relay.url, md)
    a.ok(body.endsWith(`\n\n---\n\n_${NOTE}_\n`) && withoutRelayNote(body).endsWith("App text."), "the note is last, after the app's own text", { tail: body.slice(-200) })
    a.ok(body.includes("Tool-calling reference"), "the calling contract is still first")
  } finally { await relay.stop() }
  relay = await bootRelay({ vars })
  try {
    const body = await agentsMd(relay.url, "# My app\n\nApp text.\n")
    a.ok(withoutRelayNote(body).endsWith("App text.") && !body.includes("free public service"), "without AGENTS_MD_NOTE (a self-hosted relay), no note")
  } finally { await relay.stop() }
}
