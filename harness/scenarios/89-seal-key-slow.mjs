// 89-seal-key-slow — the SDK makes the app's seal key on first use, not at
// connect (Workers CPU). A first generation slower than the relay's 5 s makes
// GET $BASE/_as_seal_key a 202 task; the preamble's fetch loop retries and the
// next request gets the key from the same promise. Slowness is simulated by
// delaying crypto.subtle.generateKey (11 s) in this process, where the app
// runs: the direct request and the loop's first try both get 202.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connect } from "@agent-socket/sdk"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP } from "../lib/relay.mjs"

const run = promisify(execFile)

export default async function () {
  const a = new Assert("89-seal-key-slow")
  const subtle = globalThis.crypto.subtle
  const generateKey = subtle.generateKey
  let made = 0
  subtle.generateKey = async (...args) => {
    made++
    await new Promise((r) => setTimeout(r, 11_000))
    return generateKey.apply(subtle, args)
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-seal-slow-"))
  const session = await connect({ appId: "as_app_anon", agentsMd: "# slow key", baseUrl: RELAY_HTTP, autoReconnect: false, tools: [] })
  try {
    a.equal(made, 0, "connect() doesn't make the key")
    const { url } = await session.mintAgentToken({ label: "slow" })
    const base = url.replace(/\/agents\.md$/, "")

    const first = await fetch(`${base}/_as_seal_key`, { headers: { prefer: "return=representation" } })
    const firstBody = await first.json()
    a.ok(first.status === 202 && typeof firstBody.taskId === "string", "a first generation over 5 s: the request answers 202", { status: first.status, firstBody })
    a.equal(made, 1, "the first request started the key")

    // The preamble's own fetch command, as agents.md gives it.
    const md = await (await fetch(url)).text()
    const fetchKey = [...md.matchAll(/`([^`]+)`/g)].map((m) => m[1]).find((c) => /^for i in .*\$BASE\/_as_seal_key/.test(c))
    a.ok(!!fetchKey, "the preamble has the retrying key fetch")
    await run("bash", ["-c", fetchKey], { cwd: dir, env: { ...process.env, BASE: base }, timeout: 60_000 })
    const pem = fs.readFileSync(path.join(dir, "app.pem"), "utf8")
    a.ok(pem.includes("BEGIN PUBLIC KEY"), "the recipe's retry gets the key (app.pem written)")
    a.equal(made, 1, "one key: the retry used the same generation")
    const again = await fetch(`${base}/_as_seal_key`)
    a.ok(again.status === 200 && (await again.text()).length > 500, "later requests answer at once with the key")
  } finally {
    subtle.generateKey = generateKey
    session.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
