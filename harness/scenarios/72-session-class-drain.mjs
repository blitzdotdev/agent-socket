// 72-session-class-drain — production's move from RelayServer (key-value
// backed) to SessionServer (SQLite), as a deploy does it: a relay booted with
// the production config from before migration v4 makes a session; it stops
// (the app's socket drops) and the current production config boots on the
// same storage. Then:
//   - an agent call reaches the old session, held for resume (503 + Retry-After),
//     and the worker's internal x-as-no-session header never reaches the agent;
//   - the app resumes on the same session; agent calls, tools.json and /mcp work;
//   - SessionServer stored nothing for the old session, which lives on in RelayServer;
//   - a new session goes to SessionServer;
//   - the old class keeps the path from before stored results: 504 after
//     MAX_SYNC_TOOL_MS, Prefer ignored, task results capped at 64 KiB, no
//     /_as_results; the new class keeps a 100 KiB task result;
//   - the address's live-session count is freed when the old session ends;
//   - once ended, the old link answers like any unknown session.

import { DatabaseSync } from "node:sqlite"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { Assert } from "../lib/assert.mjs"
import { openRawWs, RELAY_IS_LOCAL } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const RELAY_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "relay")
const VARS = {
  // Raw sockets send no heartbeat: a long timeout keeps them alive throughout.
  DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "300000", RESUME_GRACE_MS: "120000", MCP_TASK_SECRET: "harness-only-mcp-task-secret", MAX_SYNC_TOOL_MS: "2000",
  SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "2", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0",
}

// relay/wrangler.jsonc as it was before v4: production's RELAY is RelayServer.
function configBeforeV4(dir) {
  const text = readFileSync(join(RELAY_DIR, "wrangler.jsonc"), "utf8").replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*/g, (m, str) => str ?? "")
  const cfg = JSON.parse(text)
  const prod = cfg.env.production
  prod.migrations = prod.migrations.filter((m) => m.tag !== "v4")
  prod.durable_objects.bindings = prod.durable_objects.bindings
    .filter((b) => b.name !== "RELAY_OLD")
    .map((b) => (b.name === "RELAY" ? { ...b, class_name: "RelayServer" } : b))
  cfg.main = join(RELAY_DIR, cfg.main)
  cfg.assets.directory = join(RELAY_DIR, cfg.assets.directory)
  delete cfg.$schema
  const path = join(dir, "wrangler.jsonc")
  writeFileSync(path, JSON.stringify(cfg))
  return path
}

// Key-value rows in storage of a class's objects (only the one for session
// `name`, if given); null if none of them ever wrote anything. Miniflare keeps
// one SQLite file per object; key-value storage goes in its _cf_KV table, and
// any table (_cf_KV, the relay's own) is made at the first write. A
// SQLite-backed object's file also names it (__miniflare_do_name); a
// key-value-backed one's doesn't, so RelayServer is counted as a whole.
function storedRows(state, className, name) {
  const dir = join(state, "v3", "do", `agent-socket-relay-${className}`)
  let rows = null
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (!f.endsWith(".sqlite") || f === "metadata.sqlite") continue
    const db = new DatabaseSync(join(dir, f), { readOnly: true })
    try {
      const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t)
      if (name && (!has("__miniflare_do_name") || db.prepare("SELECT name FROM __miniflare_do_name").get()?.name !== name)) continue
      if (db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name != '__miniflare_do_name'").get().n === 0) continue
      rows = (rows ?? 0) + (has("_cf_KV") ? db.prepare("SELECT count(*) AS n FROM _cf_KV").get().n : 0)
    } finally {
      db.close()
    }
  }
  return rows
}

const TOOLS = ["/echo", "/slow", "/later"].map((path) => ({ path, description: path }))

// /slow never answers; /later starts the app's own task "later-1".
function answerTools(c, tag) {
  c.ws.on("message", (data) => {
    const m = JSON.parse(data.toString())
    if (m.type !== "tool_call" || m.path === "/slow") return
    c.send({ type: "tool_reply", id: m.id, ...(m.path === "/later" ? { status: 202, taskId: "later-1" } : { status: 200, body: { from: tag } }) })
  })
}

// Starts "later-1" on `base` and completes it with a 100 KiB result: the poll's answer.
async function bigTaskResult(base, token, c) {
  await (await fetch(`${base}/v1/t/${token}/later`, { method: "POST", body: "{}" })).text()
  c.send({ type: "task_complete", taskId: "later-1", status: 200, body: { blob: "x".repeat(100 * 1024) } })
  await new Promise((x) => setTimeout(x, 200))
  const r = await fetch(`${base}/v1/t/${token}/_as_tasks/later-1`)
  return { status: r.status, json: await r.json() }
}

async function register(base) {
  const c = openRawWs({ base })
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "# drain", tools: TOOLS })
  const outcome = await Promise.race([
    c.waitFor((m) => m.type === "register_reply", 5000).then((reply) => ({ reply })),
    c.closed.then((closed) => ({ closed })),
  ])
  return { c, ...outcome }
}

async function mint(c) {
  c.send({ type: "mint_agent_token", id: "m", label: "drain" })
  return (await c.waitFor((m) => m.type === "mint_agent_token_reply")).token
}

export default async function () {
  if (!RELAY_IS_LOCAL) return { skip: "boots its own local relays" }
  const a = new Assert("72-session-class-drain")
  const state = mkdtempSync(join(tmpdir(), "as-harness-state-"))
  const confDir = mkdtempSync(join(tmpdir(), "as-harness-conf-"))
  let relay = null
  try {
    relay = await bootRelay({ vars: VARS, env: "production", config: configBeforeV4(confDir), state })
    const old = await register(relay.url)
    a.ok(old.reply?.ok, "a session registers before the switch", { old: old.reply ?? old.closed })
    const { sessionId, resumeSecret } = old.reply
    const token = await mint(old.c)
    answerTools(old.c, "before")
    a.equal((await fetch(`${relay.url}/v1/t/${token}/echo`, { method: "POST", body: "{}" })).status, 200, "its link works before the switch")
    await relay.stop()
    await old.c.closed
    a.ok(storedRows(state, "RelayServer") > 0, "the session is stored in RelayServer")

    relay = await bootRelay({ vars: VARS, env: "production", state })
    const base = relay.url
    const call = () => fetch(`${base}/v1/t/${token}/echo`, { method: "POST", body: "{}" })

    const held = await call()
    const heldBody = await held.json()
    a.ok(held.status === 503 && held.headers.get("retry-after") === "2" && /reconnecting/.test(heldBody?.error?.message ?? ""),
      "after the switch, a call finds the old session held for resume", { status: held.status, heldBody })
    a.equal(held.headers.get("x-as-no-session"), null, "the internal x-as-no-session header isn't passed on")

    const r = openRawWs({ base, resumeSession: sessionId })
    await r.waitOpen()
    r.send({ type: "resume", sessionId, secret: resumeSecret, appId: "as_app_anon", agentsMd: "# drain", tools: TOOLS })
    const rr = await r.waitFor((m) => m.type === "register_reply")
    a.ok(rr.ok && rr.resumed && rr.sessionId === sessionId, "the app resumes the old session after the switch", { rr })
    answerTools(r, "resumed")

    const after = await call()
    a.equal(await after.json(), { from: "resumed" }, "the same link reaches the resumed app")
    a.equal((await fetch(`${base}/v1/t/${token}/tools.json`)).status, 200, "tools.json works")
    const mcp = await (await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call", arguments: { link: token, path: "/echo", method: "POST", body: {} } } }),
    })).json()
    a.ok(/^HTTP 200\n.*resumed/.test(mcp.result?.content?.[0]?.text ?? ""), "an /mcp call on the old link works", { mcp })

    // The old class: the path from before stored results.
    const t0 = Date.now()
    const slow = await fetch(`${base}/v1/t/${token}/slow`, { method: "POST", body: "{}", headers: { prefer: "respond-async" } })
    const slowBody = await slow.json()
    a.ok(slow.status === 504 && slowBody.error?.code === "tool_timeout" && Date.now() - t0 >= 1800, "old class: a slow call → 504 after MAX_SYNC_TOOL_MS, respond-async ignored", { status: slow.status, slowBody, ms: Date.now() - t0 })
    const inline = await fetch(`${base}/v1/t/${token}/echo`, { method: "POST", body: "{}", headers: { prefer: "return=link" } })
    a.ok(!inline.headers.get("x-as-result") && (await inline.json()).from === "resumed", "old class: return=link ignored, the result comes inline")
    const oldBig = await bigTaskResult(base, token, r)
    a.ok(oldBig.status === 413 && oldBig.json.error?.code === "result_too_large" && /64 KiB/.test(oldBig.json.error.message), "old class: a 100 KiB task result → 413 result_too_large (64 KiB cap)", { oldBig })
    a.equal((await fetch(`${base}/v1/t/${token}/_as_results/later-1`)).status, 404, "old class: no /_as_results")

    const fresh = await register(base)
    a.ok(fresh.reply?.ok, "a new session registers after the switch", { fresh: fresh.reply ?? fresh.closed })
    answerTools(fresh.c, "new")
    const freshToken = await mint(fresh.c)
    a.equal((await (await fetch(`${base}/v1/t/${freshToken}/echo`, { method: "POST", body: "{}" })).json()), { from: "new" }, "its link works")
    const newBig = await bigTaskResult(base, freshToken, fresh.c)
    a.ok(newBig.status === 200 && newBig.json.blob.length === 100 * 1024, "new class: a 100 KiB task result is kept", { status: newBig.status })

    // The running relay's files can be read meanwhile: SQLite in WAL mode.
    a.equal(storedRows(state, "SessionServer", sessionId), null, "SessionServer never wrote storage for the old session")
    a.ok(storedRows(state, "SessionServer", fresh.reply.sessionId) > 0, "the new session is stored in SessionServer")

    // LIVE_SESSIONS_PER_IP=2: the old session and the new one.
    const third = await register(base)
    a.equal(third.closed?.code, 4429, "a third live session is refused", { third: third.reply ?? third.closed })
    r.ws.close(1000)
    await r.closed
    await new Promise((x) => setTimeout(x, 300))
    const fourth = await register(base)
    a.ok(fourth.reply?.ok, "ending the old session frees its place", { fourth: fourth.reply ?? fourth.closed })

    const gone = await call()
    const goneBody = await gone.json()
    a.ok(gone.status === 503 && !gone.headers.get("retry-after") && /not connected/.test(goneBody?.error?.message ?? ""),
      "the ended old session's link answers like any unknown one", { status: gone.status, goneBody })
    a.equal(gone.headers.get("x-as-no-session"), null, "…without the internal header")
    a.ok(!storedRows(state, "RelayServer"), "the old session's storage is wiped, and RelayServer holds nothing else")

    fresh.c.close()
    fourth.c.close()
  } finally {
    await relay?.stop()
    rmSync(state, { recursive: true, force: true })
    rmSync(confDir, { recursive: true, force: true })
  }
}
