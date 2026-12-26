// What launchd starts: `node launch.mjs <relay>` (the desktop agent), or `node launch.mjs` with the relay in the
// `relay` file next to it (the system daemon, whose file root writes: the relay stays in the user's files). It runs the current version's `serve`, and goes
// back to the previous one when a new version doesn't connect. `install` copies it out of the
// package and updates leave it alone, so a bad release can't break the way back. All it asks of
// a version: `bin/agent-socket-shell.mjs serve --managed --relay URL`, which emits CONNECTED on
// `process` once its link works.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const DIR = path.dirname(fileURLToPath(import.meta.url))
const STATE = path.join(DIR, "state.json")
const RELAY = process.argv[2] || (() => { try { return fs.readFileSync(path.join(DIR, "relay"), "utf8").trim() } catch { return "" } })()
if (!RELAY) { process.stderr.write(`no relay: run npx @agent-socket/shell install again\n`); process.exit(1) }
const CONNECTED = "agent-socket-shell:connected"
const TRIES = 3
const TRIAL_MS = Number(process.env.AGENT_SOCKET_SHELL_TRIAL_MS) || 5 * 60_000
const SKIP_MS = 24 * 60 * 60_000

const read = () => { try { return JSON.parse(fs.readFileSync(STATE, "utf8")) } catch { return null } }
// Unreadable: any version is better than none, so the newest.
const kept = read()
const state = kept ?? { current: fs.readdirSync(path.join(DIR, "versions")).filter((v) => /^\d/.test(v)).sort((a, b) => a.localeCompare(b, "en", { numeric: true })).at(-1) }
// The disk may be full, and freeing it may be what this shell is needed for: go on without the write.
function save(value) {
  try { fs.writeFileSync(STATE + ".tmp", JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flush: true }); fs.renameSync(STATE + ".tmp", STATE) }
  catch (e) { console.error(`state.json: ${e.message}`) }
}

// launchd appends what this prints; a version that keeps crashing must not fill the disk.
try { const f = path.join(DIR, "launchd.log"); if (fs.statSync(f).size > 1024 * 1024) fs.truncateSync(f) } catch {}

const write = !kept || !!state.trial
if (state.trial) {
  if (state.trial.starts >= TRIES) {
    console.error(`${state.current} didn't connect in ${TRIES} starts: back to ${state.previous}`)
    state.skip = { version: state.current, until: Date.now() + SKIP_MS }
    state.current = state.previous
    delete state.trial
  } else state.trial.starts++
}
if (write) save(state)
if (state.trial) {
  // Alive but not connected: only the relay being reachable makes that the version's fault.
  let connected = false
  const timer = setInterval(async () => {
    try { await fetch(RELAY, { signal: AbortSignal.timeout(10_000) }) } catch { return }
    if (connected) return
    console.error(`${state.current} hasn't connected after ${TRIAL_MS / 1000} s`)
    process.exit(1)
  }, TRIAL_MS)
  process.once(CONNECTED, () => {
    connected = true
    clearInterval(timer)
    // Read again: an install or an update may have chosen another version since.
    const now = read()
    if (now?.current === state.current) { delete now.trial; save(now) }
  })
}

if (state.path) process.env.PATH = state.path
const bin = path.join(DIR, "versions", state.current, "bin", "agent-socket-shell.mjs")
process.argv = [process.argv[0], bin, "serve", "--managed", "--relay", RELAY]
await import(pathToFileURL(bin))
