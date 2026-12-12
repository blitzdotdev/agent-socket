// Boots `wrangler dev` for the relay with the given vars, Durable Object
// storage in a fresh temp dir. run.mjs boots the main one; a scenario that
// needs other settings (68-hosted-limits) boots its own next to it.

import { openSync, mkdtempSync, rmSync } from "node:fs"
import { join, dirname } from "node:path"
import { tmpdir } from "node:os"
import { fileURLToPath } from "node:url"
import { spawn } from "node:child_process"
import net from "node:net"

const __dirname = dirname(fileURLToPath(import.meta.url))
const RELAY_DIR = join(__dirname, "..", "..", "relay")
const WRANGLER_BIN = join(__dirname, "..", "..", "node_modules", ".bin", "wrangler")

export function freePort() {
  return new Promise((resolve) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}

/**
 * Returns { url, log, stop }; stop() resolves once wrangler has exited. `port`
 * defaults to a free one; `env` picks a wrangler env; `inspectorPort` pins the
 * inspector (else wrangler picks); `config` is another wrangler config file;
 * `state` is a storage dir the caller keeps (else a fresh one, removed at stop).
 */
export async function bootRelay({ vars, port, log, env, inspectorPort, config, state } = {}) {
  port ??= await freePort()
  log ??= `/tmp/as-harness-wrangler-${port}.log`
  const out = openSync(log, "w")
  const varArgs = Object.entries(vars ?? {}).flatMap(([k, v]) => ["--var", `${k}:${v}`])
  // Sessions persist in DO storage; a fresh dir keeps runs independent.
  const ownState = !state
  state ??= mkdtempSync(join(tmpdir(), "as-harness-state-"))
  const inspector = inspectorPort ? ["--inspector-port", String(inspectorPort)] : []
  const wenv = env ? ["--env", env] : []
  const cfg = config ? ["--config", config] : []
  const child = spawn(WRANGLER_BIN, ["dev", "--port", String(port), "--ip", "127.0.0.1", "--persist-to", state, ...cfg, ...inspector, ...wenv, ...varArgs], {
    cwd: RELAY_DIR,
    stdio: ["ignore", out, out],
    detached: true,  // own process group, so teardown also kills workerd
    env: { ...process.env, FORCE_COLOR: "0" },
  })
  const url = `http://127.0.0.1:${port}`
  const exited = new Promise((resolve) => child.once("exit", resolve))
  let stopped = false
  const stop = () => {
    if (!stopped) {
      stopped = true
      try { process.kill(-child.pid, "SIGTERM") } catch {}
      if (ownState) try { rmSync(state, { recursive: true, force: true }) } catch {}
    }
    return exited
  }
  process.on("exit", stop)
  const deadline = Date.now() + 60_000
  for (;;) {
    if (child.exitCode !== null) throw new Error(`wrangler dev exited early; see ${log}`)
    try { if ((await fetch(`${url}/_debug/health`)).ok) break } catch {}
    if (Date.now() > deadline) { stop(); throw new Error(`wrangler dev not ready after 60 s; see ${log}`) }
    await new Promise((r) => setTimeout(r, 250))
  }
  return { url, log, stop }
}
