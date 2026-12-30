// 72-old-session-class-deleted — production's v6, as a deploy does it: a relay
// booted with the production config from before v4 (sessions on RelayServer,
// the key-value-backed class) makes a session; it stops, and the current
// production config (v6 deletes RelayServer; no RELAY_OLD) boots on the same
// storage. Then:
//   - the old session's link answers like any unknown session (503, not
//     connected), without the worker's internal x-as-no-session header;
//   - its app's resume is refused (resume_failed), so it registers anew;
//   - a new session works.
// Miniflare doesn't apply deleted_classes, so that the old data is gone is
// checked on production after the deploy (Cloudflare's object list), not here.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "relay")
const VARS = {
  DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "300000", RESUME_GRACE_MS: "120000", MCP_TASK_SECRET: "harness-only-mcp-task-secret",
  SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "0", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0",
}

// relay/wrangler.jsonc as it was before v4: production's RELAY is RelayServer, the same code under its old name (an
// entry file here exports it again).
function configBeforeV4(dir) {
  const text = readFileSync(join(RELAY_DIR, "wrangler.jsonc"), "utf8").replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (m, str) => str ?? "")
  const cfg = JSON.parse(text)
  const prod = cfg.env.production
  prod.migrations = prod.migrations.filter((m) => m.tag !== "v4" && m.tag !== "v6")
  prod.durable_objects.bindings = prod.durable_objects.bindings.map((b) => (b.name === "RELAY" ? { ...b, class_name: "RelayServer" } : b))
  const entry = join(dir, "before-v4.ts")
  writeFileSync(entry, `export * from ${JSON.stringify(join(RELAY_DIR, cfg.main))}\nexport { default } from ${JSON.stringify(join(RELAY_DIR, cfg.main))}\nimport { SessionServer } from ${JSON.stringify(join(RELAY_DIR, "src", "relay-do"))}\nexport class RelayServer extends SessionServer {}\n`)
  cfg.main = entry
  cfg.assets.directory = join(RELAY_DIR, cfg.assets.directory)
  delete cfg.$schema
  const path = join(dir, "wrangler.jsonc")
  writeFileSync(path, JSON.stringify(cfg))
  return path
}

const TOOLS = [{ path: "/echo", description: "/echo" }]

function answer(c, tag) {
  c.ws.on("message", (data) => {
    const m = JSON.parse(data.toString())
    if (m.type === "tool_call") c.send({ type: "tool_reply", id: m.id, status: 200, body: { from: tag } })
  })
}

async function register(base) {
  const c = openRawWs({ base })
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "# v6", tools: TOOLS })
  return { c, reply: await c.waitFor((m) => m.type === "register_reply", 5000) }
}

async function mint(c) {
  c.send({ type: "mint_agent_token", id: "m", label: "v6" })
  return (await c.waitFor((m) => m.type === "mint_agent_token_reply")).token
}

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relays" }
  const a = new Assert("72-old-session-class-deleted")
  const state = mkdtempSync(join(tmpdir(), "as-harness-state-"))
  const confDir = mkdtempSync(join(tmpdir(), "as-harness-conf-"))
  let relay = null
  try {
    relay = await bootRelay({ vars: VARS, env: "production", config: configBeforeV4(confDir), state })
    const old = await register(relay.url)
    a.ok(old.reply?.ok, "a session registers on the old class", { reply: old.reply })
    const { sessionId, resumeSecret } = old.reply
    const token = await mint(old.c)
    answer(old.c, "before")
    a.equal((await fetch(`${relay.url}/v1/t/${token}/echo`, { method: "POST", body: "{}" })).status, 200, "its link works before v6")
    await relay.stop()
    await old.c.closed

    relay = await bootRelay({ vars: VARS, env: "production", state })
    const base = relay.url
    const gone = await fetch(`${base}/v1/t/${token}/echo`, { method: "POST", body: "{}" })
    const goneBody = await gone.json()
    const unknown = await fetch(`${base}/v1/t/as_00000000_${"A".repeat(22)}/echo`, { method: "POST", body: "{}" })
    const unknownBody = await unknown.json()
    a.ok(gone.status === 503 && unknown.status === 503 && !gone.headers.get("retry-after") && goneBody?.error?.code === "app_offline" && JSON.stringify(goneBody) === JSON.stringify(unknownBody),
      "after v6, the old session's link answers exactly like one that never existed", { status: gone.status, goneBody, unknownBody })
    a.equal(gone.headers.get("x-as-no-session"), null, "…without the internal header")

    const r = openRawWs({ base, resumeSession: sessionId })
    await r.waitOpen()
    r.send({ type: "resume", sessionId, secret: resumeSecret, appId: "as_app_anon", agentsMd: "# v6", tools: TOOLS })
    const rr = await r.waitFor((m) => m.type === "register_reply")
    a.ok(rr.ok === false && rr.error?.code === "resume_failed", "its app's resume is refused, so it registers anew", { rr })

    const fresh = await register(base)
    a.ok(fresh.reply?.ok, "a new session registers", { reply: fresh.reply })
    answer(fresh.c, "new")
    const freshToken = await mint(fresh.c)
    a.equal(await (await fetch(`${base}/v1/t/${freshToken}/echo`, { method: "POST", body: "{}" })).json(), { from: "new" }, "its link works")
    fresh.c.close()
  } finally {
    await relay?.stop()
    rmSync(state, { recursive: true, force: true })
    rmSync(confDir, { recursive: true, force: true })
  }
}
