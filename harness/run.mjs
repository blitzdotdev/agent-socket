// Harness entry point. Runs scenarios in numbered order.
//
// Usage:
//   node harness/run.mjs <scenarioId>     # one scenario
//   node harness/run.mjs <range>          # e.g. 10-19
//   node harness/run.mjs all              # all, stop on first failure
//   node harness/run.mjs all --continue   # all, keep going on failures
//
// scenarioId can be the leading number ("01"), the full filename
// ("01-relay-boots"), or a range "10-29".
//
// Without RELAY_URL, boots its own `wrangler dev` (with the vars below) on
// HARNESS_PORT, or a free port, with Durable Object storage in a fresh temp
// dir, and tears it down at the end. HARNESS_INSPECTOR_PORT pins wrangler's
// inspector port; HARNESS_ENV picks a wrangler env (e.g. production). With
// RELAY_URL, uses that relay.
// A scenario can return { skip: "reason" } to report SKIP.

import { readdirSync } from "node:fs"
import { join, dirname } from "node:path"
import { fileURLToPath } from "node:url"
import { HarnessFailure } from "./lib/assert.mjs"
import { bootRelay } from "./lib/boot.mjs"
import { sliceSince } from "./lib/logs.mjs"

const __dirname = dirname(fileURLToPath(import.meta.url))
const SCENARIOS_DIR = join(__dirname, "scenarios")
// Short timeouts so 51-app-liveness and the resume-expiry scenarios run fast. HEARTBEAT_TIMEOUT_MS stays above workerd's ~10 s idle
// time before it hibernates an object, so 61 can see a liveness alarm wake a
// hibernated session.
// The hosted-relay limits are off here, also under HARNESS_ENV=production
// (scenarios hammer one link and open many sessions from one address);
// 68-hosted-limits boots its own relay with small ones.
// App mode (70, 71): app hosts on 127.0.0.1:<port>, a manifest cached 3 s,
// a 1.5 s listen wait, sessions that expire in seconds, and limits low enough
// to reach.
// MCP Events (76): streams on, at most 3 open (77 boots a relay with them off
// and the webhook caps small).
const BOOT_VARS = {
  DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "15000", RESUME_GRACE_MS: "3000",
  MCP_TASK_SECRET: "harness-only-mcp-task-secret",
  SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "0", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0", GLOBAL_DELIVERIES_PER_MIN: "0",
  APP_DEV_LOCALHOST: "1", APP_MANIFEST_TTL_MS: "3000", APP_LISTEN_WAIT_MS: "1500", APP_UNOPENED_TTL_MS: "8000", APP_SESSION_TTL_MS: "15000",
  APP_SESSIONS_PER_ADDRESS_HOUR: "40", APP_EVENTS_PER_MIN: "30", APP_EVENTS_MAX: "10", APP_SESSION_MAX_BYTES: "40000",
  APP_PAGE_ORIGINS: "https://pages.other-host.example",
  EVENTS_STREAM: "1", EVENTS_MAX_STREAMS: "3",
  // Messages (93): waits and deletion in seconds, limits low enough to reach.
  MESSAGE_WAIT_MS: "3000", MESSAGE_READ_KEEP_MS: "2500", MESSAGE_KEEP_MS: "9000", MESSAGES_PER_MIN: "12", MESSAGE_BYTES_HELD: "400000",
  LINK_UNUSED_MS: "4000", LINK_IDLE_MS: "7000", LINKS_PER_ADDRESS_HOUR: "0",
}

async function bootMainRelay() {
  const port = process.env.HARNESS_PORT ? parseInt(process.env.HARNESS_PORT, 10) : undefined
  // HARNESS_ENV=production runs the production config.
  const { url, log } = await bootRelay({
    vars: BOOT_VARS,
    port,
    log: process.env.WRANGLER_LOG,
    env: process.env.HARNESS_ENV,
    inspectorPort: process.env.HARNESS_INSPECTOR_PORT,
  })
  process.on("SIGINT", () => process.exit(130))
  Object.assign(process.env, { RELAY_URL: url, WRANGLER_LOG: log }, BOOT_VARS)
  console.log(`relay: wrangler dev on ${url} (log: ${log})`)
}

function loadScenarios() {
  const files = readdirSync(SCENARIOS_DIR)
    .filter((f) => f.endsWith(".mjs"))
    .filter((f) => /^\d{2}-/.test(f))
    .sort()
  return files.map((f) => ({
    file: f,
    id: f.match(/^(\d{2})/)[1],
    fullId: f.replace(/\.mjs$/, ""),
    path: join(SCENARIOS_DIR, f),
  }))
}

function selectScenarios(arg, all) {
  if (arg === "all") return all
  // Range: "10-29"
  const range = arg.match(/^(\d{2})-(\d{2})$/)
  if (range) {
    const lo = range[1], hi = range[2]
    return all.filter((s) => s.id >= lo && s.id <= hi)
  }
  // Exact id ("01") or fullId ("01-relay-boots")
  return all.filter((s) => s.id === arg || s.fullId === arg)
}

async function run(scenario) {
  const startedAt = Date.now()
  const startedAtIso = new Date(startedAt).toISOString()
  let mod
  try {
    mod = await import(scenario.path)
  } catch (e) {
    return { ok: false, scenario, error: e, durationMs: Date.now() - startedAt, startedAtIso }
  }
  if (typeof mod.default !== "function") {
    return {
      ok: false,
      scenario,
      error: new Error("scenario must export a default async function"),
      durationMs: Date.now() - startedAt,
      startedAtIso,
    }
  }
  try {
    const result = await mod.default()
    return { ok: true, scenario, result, durationMs: Date.now() - startedAt, startedAtIso }
  } catch (e) {
    return { ok: false, scenario, error: e, durationMs: Date.now() - startedAt, startedAtIso }
  }
}

function formatPass(s, ms) {
  console.log(`PASS  ${s.fullId.padEnd(28)}  (${(ms / 1000).toFixed(1)}s)`)
}

function formatSkip(s, reason) {
  console.log(`SKIP  ${s.fullId.padEnd(28)}  (${reason})`)
}

function formatFail(r) {
  const ms = r.durationMs
  console.log(`FAIL  ${r.scenario.fullId.padEnd(28)}  (${(ms / 1000).toFixed(1)}s)`)
  const e = r.error
  if (e instanceof HarnessFailure) {
    console.log(`  step: ${e.stepName}`)
    if (e.extra && Object.keys(e.extra).length) {
      for (const [k, v] of Object.entries(e.extra)) {
        const formatted = typeof v === "string" ? v : JSON.stringify(v, null, 2)
        console.log(`  ${k}: ${formatted}`)
      }
    }
  } else {
    console.log(`  error: ${e?.message ?? e}`)
    if (e?.stack) {
      const lines = e.stack.split("\n").slice(1, 6)
      for (const l of lines) console.log(`    ${l}`)
    }
  }
  // Wrangler log slice
  const slice = sliceSince(r.startedAtIso)
  if (slice.length) {
    console.log(`  wrangler.log (since scenario start):`)
    for (const l of slice.slice(-12)) console.log(`    ${l}`)
  }
}

async function main() {
  const arg = process.argv[2] ?? "all"
  const continueFlag = process.argv.includes("--continue")
  const all = loadScenarios()
  const selected = selectScenarios(arg, all)

  if (selected.length === 0) {
    console.error(`No scenarios match: ${arg}`)
    console.error(`Available: ${all.map((s) => s.fullId).join(", ")}`)
    process.exit(2)
  }

  if (!process.env.RELAY_URL) await bootMainRelay()

  let passed = 0, failed = 0, skipped = 0
  let firstFailureIdx = -1
  const totalStart = Date.now()

  for (let i = 0; i < selected.length; i++) {
    const s = selected[i]
    if (firstFailureIdx >= 0 && !continueFlag) {
      console.log(`SKIP  ${s.fullId.padEnd(28)}  (dependency)`)
      skipped++
      continue
    }
    const r = await run(s)
    if (r.ok && r.result?.skip) {
      formatSkip(s, r.result.skip)
      skipped++
    } else if (r.ok) {
      formatPass(s, r.durationMs)
      passed++
    } else {
      formatFail(r)
      failed++
      if (firstFailureIdx < 0) firstFailureIdx = i
    }
  }

  const totalMs = Date.now() - totalStart
  console.log(`${passed} passed, ${failed} failed, ${skipped} skipped in ${(totalMs / 1000).toFixed(1)}s`)
  process.exit(failed > 0 ? 1 : 0)
}

main().catch((e) => {
  console.error(e)
  process.exit(2)
})
