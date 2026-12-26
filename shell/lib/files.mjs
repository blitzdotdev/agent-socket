// The always-on shell's folder, ~/.agent-socket/shell, shared by the service and the commands.

import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"

export const DIR = path.join(os.homedir(), ".agent-socket", "shell")
export const at = (...names) => path.join(DIR, ...names)
export const SOCK = at("serve.sock")
export const LOG = at("shell.log")

export function readJson(name) {
  try { return JSON.parse(fs.readFileSync(at(name), "utf8")) } catch { return null }
}
// Written beside it and renamed, so a power cut leaves the old file or the new one, never half.
export function writeJson(name, value) {
  const tmp = at(`.${name}.${process.pid}`)
  const fd = fs.openSync(tmp, "w", 0o600)
  try { fs.writeSync(fd, JSON.stringify(value, null, 2) + "\n"); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, at(name))
}

// Asks the running service ("status" or "restart"). null: none is running.
export function ask(what) {
  return new Promise((resolve) => {
    let text = ""
    const c = net.connect(SOCK, () => c.write(what + "\n"))
    c.setTimeout(5000, () => c.destroy())
    c.on("data", (d) => { text += d })
    c.on("error", () => {})
    c.on("close", () => { try { resolve(JSON.parse(text)) } catch { resolve(null) } })
  })
}
