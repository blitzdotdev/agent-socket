#!/usr/bin/env node
// App mode's usage events (src/usage.ts), from the Workers Analytics Engine
// dataset agent_socket_app_events through its SQL API. Read-only.
//
//   node relay/scripts/app-usage.mjs [hours]            per serving host and app: opens, cards, listens, wakes,
//                                                       page events by kind, fallbacks, Events, errors by code, clients
//   node relay/scripts/app-usage.mjs --errors [hours]   the error events, newest first
//
// hours: how far back (24 by default). Needs CLOUDFLARE_ACCOUNT_ID and a
// CLOUDFLARE_API_TOKEN with Account > Account Analytics > Read, from the
// environment or the repo's .env (ENV_FILE names another file).

import fs from "node:fs"

const DATASET = "agent_socket_app_events"
// Outcomes that aren't errors (usage.ts).
const OK = ["ok", "started", "stored", "sent", "timeout", "replaced",
  // A browser tab: handed in its link, closed; a call that became a task. All normal (apps.ts).
  "registered", "left", "task"]

const args = process.argv.slice(2)
const errors = args.includes("--errors")
const hours = Number(args.find((a) => /^\d+$/.test(a)) ?? 24)
if (args.some((a) => a !== "--errors" && !/^\d+$/.test(a)) || !(hours > 0)) {
  console.error("usage: node relay/scripts/app-usage.mjs [--errors] [hours]")
  process.exit(2)
}

const envFile = process.env.ENV_FILE ?? new URL("../../.env", import.meta.url).pathname
const fromFile = fs.existsSync(envFile)
  ? Object.fromEntries(fs.readFileSync(envFile, "utf8").split("\n").map((l) => l.match(/^\s*([A-Z_]+)=(.*)$/)).filter(Boolean).map((m) => [m[1], m[2].trim().replace(/^(["'])(.*)\1$/, "$2")]))
  : {}
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? fromFile.CLOUDFLARE_ACCOUNT_ID
const token = process.env.CLOUDFLARE_API_TOKEN ?? fromFile.CLOUDFLARE_API_TOKEN
if (!account || !token) {
  console.error(`needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (in the environment or ${envFile})`)
  process.exit(2)
}

async function query(sql) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
    method: "POST", headers: { authorization: `Bearer ${token}` }, body: `${sql} FORMAT JSON`,
  })
  const text = await res.text()
  if (res.status === 401 || res.status === 403 || /authenticat|authoriz|permission/i.test(text)) {
    console.error(`the token can't query Analytics Engine (HTTP ${res.status}): it needs Account > Account Analytics > Read.\n${text.slice(0, 300)}`)
    process.exit(1)
  }
  if (!res.ok) {
    console.error(`query failed (HTTP ${res.status}): ${text.slice(0, 500)}`)
    process.exit(1)
  }
  // Before the relay's first write the dataset doesn't exist, and a query of it returns no rows.
  return JSON.parse(text).data
}

const since = `timestamp > NOW() - INTERVAL '${hours}' HOUR`
const errorOnly = `blob7 NOT IN (${OK.map((o) => `'${o}'`).join(", ")})`
const table = (rows) => rows.length ? console.table(rows) : console.log("  (none)")

if (errors) {
  const rows = await query(`SELECT timestamp AS time, blob1 AS serving, blob3 AS app_host, blob4 AS app, blob5 AS step, blob6 AS detail, blob7 AS code, blob8 AS client
    FROM ${DATASET} WHERE ${since} AND ${errorOnly} ORDER BY time DESC LIMIT 200`)
  console.log(`Errors in the last ${hours} h (newest first, at most 200):`)
  table(rows)
} else {
  // SUM(_sample_interval): the count, with Analytics Engine's sampling taken into account.
  const rows = await query(`SELECT blob1 AS serving, blob3 AS app_host, blob4 AS app, blob5 AS step, blob6 AS detail, blob7 AS outcome, SUM(_sample_interval) AS n
    FROM ${DATASET} WHERE ${since} GROUP BY serving, app_host, app, step, detail, outcome ORDER BY serving, app_host, n DESC`)
  const clients = await query(`SELECT blob1 AS serving, blob3 AS app_host, blob8 AS client, blob9 AS era, SUM(_sample_interval) AS n
    FROM ${DATASET} WHERE ${since} GROUP BY serving, app_host, client, era ORDER BY serving, app_host, n DESC`)
  console.log(`App usage in the last ${hours} h:`)
  if (!rows.length) console.log("  (no events)")
  const apps = new Map()
  for (const r of rows) {
    const key = `${r.serving}  ${r.app || "?"} (${r.app_host})`
    const a = apps.get(key) ?? apps.set(key, { counts: {}, errors: {} }).get(key)
    const n = Number(r.n)
    const what = r.step === "page_event" || r.step === "events" ? `${r.step}:${r.detail || "?"}` : r.step === "listen_end" ? `listen_end:${r.outcome}` : r.step
    if (OK.includes(r.outcome)) a.counts[what] = (a.counts[what] ?? 0) + n
    else a.errors[`${r.step}${r.detail ? ` ${r.detail}` : ""}: ${r.outcome}`] = n
  }
  for (const [key, a] of apps) {
    console.log(`\n${key}`)
    for (const [k, n] of Object.entries(a.counts)) console.log(`  ${k.padEnd(28)} ${n}`)
    for (const [k, n] of Object.entries(a.errors)) console.log(`  error ${k.padEnd(22)} ${n}`)
    const cs = clients.filter((c) => key.startsWith(`${c.serving}  `) && key.endsWith(`(${c.app_host})`))
    if (cs.length) console.log(`  clients: ${cs.map((c) => `${c.client || "?"}${c.era ? ` [${c.era}]` : ""} ${c.n}`).join(", ")}`)
  }
}
