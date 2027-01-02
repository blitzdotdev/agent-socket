// What both ways of running the shell share: reading a call, running its command, and the
// result text the agent gets.

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"

export const SHELL = process.env.SHELL || os.userInfo().shell || "/bin/sh"
// How long /run holds the agent's call before answering 202 with a task: under
// the relay's 30 s sync limit. Tests set it lower to match their relay.
export const HOLD_MS = Number(process.env.AGENT_SOCKET_SHELL_HOLD_MS) || 25_000
// The result goes back as one async task result, which the relay caps at
// 64 KiB of JSON; keep the output's head and tail inside that.
const HEAD = 24 * 1024, TAIL = 24 * 1024, MAX_JSON = 60 * 1024

// Output going back to the agent: no terminal escapes or control characters.
const ANSI = /\x1b(\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(\x07|\x1b\\)|[@-Z\\-_])/g
const plain = (s) => s.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")

// Header values reach us as the bytes the agent sent, one char per byte;
// turn UTF-8 back into text when it is UTF-8.
function headerText(v) {
  if (typeof v !== "string" || !/[\u0080-ÿ]/.test(v) || /[^\u0000-ÿ]/.test(v)) return v
  const s = Buffer.from(v, "latin1").toString("utf8")
  return s.includes("�") ? v : s
}

export function parseRun(body, headers, startDir) {
  let req
  if (/^application\/json/i.test(headers["content-type"] || "")) {
    try { req = JSON.parse(body || "{}") } catch { return { error: "the body is not valid JSON" } }
    if (!req || typeof req !== "object") return { error: "the JSON body must be an object" }
    req.note ??= headerText(headers["x-note"])
  } else {
    req = { cmd: body, note: headerText(headers["x-note"]), cwd: headerText(headers["x-cwd"]), timeout_s: headers["x-timeout"] }
  }
  const cmd = typeof req.cmd === "string" ? req.cmd.replace(/\s+$/, "") : ""
  if (!cmd.trim()) return { error: "no command: send it as the body (or {\"cmd\": \"...\"})" }
  if (cmd.length > 100_000) return { error: "the command is over 100,000 characters" }
  const timeout = req.timeout_s === undefined || req.timeout_s === "" ? 300 : Number(req.timeout_s)
  if (!Number.isFinite(timeout) || timeout < 1) return { error: "timeout must be a number of seconds, at least 1" }
  let cwd = startDir
  if (typeof req.cwd === "string" && req.cwd.length > 4096) return { error: "cwd is over 4,096 characters" }
  if (typeof req.cwd === "string" && req.cwd) {
    cwd = req.cwd === "~" ? os.homedir() : req.cwd.startsWith("~/") ? path.join(os.homedir(), req.cwd.slice(2)) : path.resolve(startDir, req.cwd)
  }
  try { if (!fs.statSync(cwd).isDirectory()) throw 0 } catch { return { error: `no such folder: ${clip(cwd, 300)}` } }
  return { cmd, note: oneLine(req.note).slice(0, 500), cwd, timeout: Math.min(timeout, 86_400) }
}

// The note is shown above the command: on one line, so it can't draw a command or a prompt of its own.
const oneLine = (v) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "")
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}[… ${s.length - n} more characters]` : s)

/** What the agent gets for a command: its result as text, or the person's no as an error. */
export function replyTo(r) {
  if (r.status !== "refused") return { status: 200, body: resultText(r), headers: { "content-type": "text/plain; charset=utf-8" } }
  const error = { code: "denied_by_user", message: r.ended ? "The user ended the session. The command didn't run." : "The user refused this command, so it didn't run. Don't send it again" + (r.note ? "; `note` has their words." : ".") }
  return { status: 403, body: { error: r.note ? { ...error, note: r.note } : error } }
}

export function resultText(r) {
  const lines = [`status: ${r.status}`]
  if (r.exit !== undefined) lines.push(`exit: ${r.exit}`)
  if (r.seconds !== undefined) lines.push(`seconds: ${r.seconds}`)
  if (r.ran) lines.push(`ran: ${clip(r.ran, 8000).replace(/\n/g, "\n     ")}`)
  if (r.error) lines.push(`error: ${clip(r.error, 2000)}`)
  let output = r.output ?? ""
  let truncated = r.truncated
  const build = () => [...lines, ...(truncated ? [`truncated: ${truncated}`] : []), "---", output].join("\n")
  // Cut the middle further until the whole result fits the relay's cap.
  let text = build()
  while (Buffer.byteLength(JSON.stringify(text)) > MAX_JSON && output.length > 200) {
    const keep = Math.floor(output.length * 0.8 / 2)
    const cut = output.length - 2 * keep
    output = output.slice(0, keep) + `\n[… ${cut} more characters cut …]\n` + output.slice(-keep)
    truncated = truncated || "output cut in the middle to fit"
    text = build()
  }
  return text
}

// Every process started by `pid`, found through `ps` (macOS and Linux).
function processTree(pid) {
  const r = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
  const kids = new Map()
  for (const line of (r.stdout || "").split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number)
    if (p && pp) kids.set(pp, [...(kids.get(pp) || []), p])
  }
  const all = [pid]
  for (let i = 0; i < all.length; i++) all.push(...(kids.get(all[i]) || []))
  return all
}
export function killTree(pid) {
  const pids = processTree(pid)
  for (const p of pids) { try { process.kill(p, "SIGTERM") } catch {} }
  setTimeout(() => { for (const p of pids) { try { process.kill(p, "SIGKILL") } catch {} } }, 2000).unref()
}

/**
 * Runs one command and resolves with its result (see resultText). `onStart(run)` gets
 * `{child, interrupts, timedOut}`; `onOut` / `onErr` get the output as it comes.
 */
export function exec(cmd, cwd, timeoutS, { shellArgs = ["-c"], stdin = "inherit", onStart, onOut, onErr, onTimeout } = {}) {
  return new Promise((resolve) => {
    try { if (!fs.statSync(cwd).isDirectory()) throw 0 } catch { return resolve({ status: "error", error: `no such folder: ${cwd}` }) }
    const t0 = Date.now()
    const head = [], tail = []
    let headBytes = 0, tailBytes = 0, total = 0
    const keep = (buf) => {
      total += buf.length
      if (headBytes < HEAD) { const part = buf.subarray(0, HEAD - headBytes); head.push(part); headBytes += part.length; buf = buf.subarray(part.length) }
      if (!buf.length) return
      tail.push(buf); tailBytes += buf.length
      while (tailBytes - tail[0].length >= TAIL) tailBytes -= tail.shift().length
    }
    let child
    try { child = spawn(SHELL, [...shellArgs, cmd], { cwd, stdio: [stdin, "pipe", "pipe"] }) }
    catch (e) { return resolve({ status: "error", error: e.message }) }
    // Out of files or processes: no pipes, only an "error" event.
    if (!child.stdout) { child.on("error", (e) => resolve({ status: "error", error: e.message })); return }
    const running = { child, interrupts: 0, timedOut: false }
    onStart?.(running)
    const timer = setTimeout(() => { running.timedOut = true; onTimeout?.(); killTree(child.pid) }, timeoutS * 1000)
    child.stdout.on("data", (d) => { onOut?.(d); keep(d) })
    child.stderr.on("data", (d) => { onErr?.(d); keep(d) })
    child.on("error", (e) => { running.error = e.message })
    // A background job (`server &`) keeps the output pipes open after the
    // command itself has exited; give it a moment, then stop reading.
    child.on("exit", () => setTimeout(() => { child.stdout.destroy(); child.stderr.destroy() }, 1000).unref())
    child.on("close", (code, signal) => {
      clearTimeout(timer)
      const { timedOut, interrupts, error } = running
      let output = plain(Buffer.concat(head).toString("utf8"))
      let truncated
      if (total > headBytes) {
        const tailBuf = Buffer.concat(tail)
        const tailStart = Math.max(0, tailBuf.length - (total - headBytes))
        const dropped = total - headBytes - (tailBuf.length - tailStart)
        if (dropped > 0) { output += `\n[… ${dropped} bytes cut …]\n`; truncated = `kept the first ${headBytes} and last ${tailBuf.length - tailStart} of ${total} bytes` }
        output += plain(tailBuf.subarray(tailStart).toString("utf8"))
      }
      const seconds = Math.round((Date.now() - t0) / 100) / 10
      const status = error ? "error" : timedOut ? "timed_out" : interrupts || signal ? "killed" : "done"
      resolve({ status, exit: code ?? (signal ? `signal ${signal}` : undefined), seconds, output, truncated, error })
    })
  })
}
