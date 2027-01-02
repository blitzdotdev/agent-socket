#!/usr/bin/env node
// npx @agent-socket/shell — let an agent anywhere run shell commands on this
// machine through an agent-socket link, one at a time, each shown here first.
//
//   npx @agent-socket/shell [--for 60m|2h|none] [--relay URL]
//   npx @agent-socket/shell install | status | uninstall | serve   (always on: lib/service.mjs, lib/serve.mjs)
//
// Without a command, nothing runs until you press Enter on it (or switch to auto with `a`).
// The agent's side of the contract is ../agents.md.

import { spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import readline from "node:readline"
import { fileURLToPath } from "node:url"
import { HOLD_MS, SHELL, exec, killTree, parseRun, resultText } from "../lib/command.mjs"

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")).version
const AGENTS_MD = fs.readFileSync(path.join(PKG, "agents.md"), "utf8")
const START_DIR = process.cwd()

const c = (code) => (s) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s)
const dim = c(2), bold = c(1), green = c(32), yellow = c(33), red = c(31), cyan = c(36)
const out = (s = "") => process.stdout.write(s + "\n")
const die = (s) => { process.stderr.write(red("✗ ") + s + "\n"); process.exit(1) }

// ── arguments ──────────────────────────────────────────────────────────
const args = process.argv.slice(2)
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
if (args.includes("-h") || args.includes("--help") || args[0] === "help") {
  out(`agent-socket shell ${VERSION}: let an agent run commands on this machine, each one shown here first.

  npx @agent-socket/shell [--for 60m|2h|none] [--relay URL]
  npx @agent-socket/shell install     always on, on a Mac: commands run without asking you
  npx @agent-socket/shell status      its link, version and log
  npx @agent-socket/shell uninstall   stops it and ends its link
  npx @agent-socket/shell serve       the same without installing, for your own service manager
  cd ~ && sudo npx -y @agent-socket/shell@latest install --user <name>
                                      always on, on a Mac nobody logs in to (a Mac VM): from boot, as <name>

Without a command it prints a link to paste into the agent's chat. Each command the agent sends waits
here: Enter runs it, n refuses it (with an optional note to the agent), e edits
it, a switches to auto (commands run as they arrive), s back to step, + adds
30 minutes to the session. Ctrl-C stops a running command; Ctrl-C or q at the
prompt ends the session.`)
  process.exit(0)
}
if (args.includes("-v") || args.includes("--version")) { out(VERSION); process.exit(0) }
const RELAY = (opt("--relay") || process.env.AGENT_SOCKET_URL || "https://agentsocket.dev").replace(/\/+$/, "")
if (typeof WebSocket !== "function") die(`needs Node.js 22 or newer (this is ${process.version}).`)

// ── always on ──────────────────────────────────────────────────────────
if (args[0] && !args[0].startsWith("-") && !["install", "status", "uninstall", "serve", "help"].includes(args[0])) die(`unknown command: ${args[0]} (see --help)`)
if (["install", "status", "uninstall"].includes(args[0]) && process.getuid?.() === 0 && process.platform === "darwin") {
  // sudo on a Mac: set it up for a user, as a system daemon (a Mac nobody logs in to), in one command. Elsewhere root
  // keeps the plain paths (a root-run `serve` on Linux still has status and uninstall). The user is always named:
  // falling back to the admin's own account would put commands-without-asking on the admin's computer.
  const user = opt("--user")
  const { adminCommand } = await import("../lib/service.mjs")
  if (!user || user.startsWith("-")) die(`with sudo, name the user it runs as: ${adminCommand(args[0], "<name>")}`)
  const { asAdmin } = await import("../lib/admin.mjs")
  // A relay named here (--relay, or AGENT_SOCKET_URL kept by sudo -E) goes to the user's step as an argument.
  const relayArgs = opt("--relay") || process.env.AGENT_SOCKET_URL ? ["--relay", RELAY] : []
  try { await asAdmin(args[0], { user, relayArgs, pkg: PKG }) } catch (e) { die(e.message) }
  process.exit(process.exitCode ?? 0)
}
if (args.includes("--user")) die(process.platform !== "darwin"
  ? "--user sets up macOS's launchd. On Linux, run `npx -y @agent-socket/shell@latest serve` as that user under your own service manager."
  : `--user needs sudo: cd ~ && sudo npx -y @agent-socket/shell@latest ${args[0] ?? "install"} --user ${opt("--user") ?? "<name>"}`)
if (["install", "status", "uninstall"].includes(args[0])) {
  const service = await import("../lib/service.mjs")
  try { await service[args[0]]({ relay: RELAY, relayGiven: !!(opt("--relay") || process.env.AGENT_SOCKET_URL), version: VERSION, forAdmin: args.includes("--for-admin") }) } catch (e) { die(e.message) }
  process.exit(process.exitCode ?? 0)
}
if (args[0] === "serve") {
  // The same tools and helper; only who reads the commands differs.
  const intro = fs.readFileSync(path.join(PKG, "agents-always-on.md"), "utf8")
  const { serve } = await import("../lib/serve.mjs")
  await serve({ relay: RELAY, version: VERSION, agentsMd: intro + AGENTS_MD.slice(AGENTS_MD.indexOf("## Tools")), managed: args.includes("--managed") })
  await new Promise(() => {})
}

const FOR = opt("--for") ?? "60m"
const forMs = (() => {
  if (FOR === "none") return null
  const m = /^(\d+)(m|h)$/.exec(FOR)
  if (!m || +m[1] === 0) die(`--for takes minutes or hours (30m, 2h) or none, not "${FOR}"`)
  return +m[1] * (m[2] === "h" ? 3_600_000 : 60_000)
})()

if (!process.stdin.isTTY || !process.stdout.isTTY) die("run this in a terminal window on this machine (Terminal, iTerm, a Linux terminal): every command waits there for you to approve it, so it can't start from a script or an agent's shell. For a machine nobody watches: npx @agent-socket/shell install")

// The SDK is vendored next to this file (scripts/vendor-sdk.sh).
const { connect, exponentialBackoff } = await import(new URL("../lib/sdk/index.js", import.meta.url))

// ── showing agent text safely ──────────────────────────────────────────
// The command and its `why` come from the agent. Control, bidi and
// zero-width characters could make what you read differ from what runs, so
// they are shown as visible escapes, never passed to the terminal.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g
const hasHidden = (s) => new RegExp(HIDDEN.source).test(s)
const escapeHidden = (s) => s.replace(HIDDEN, (ch) => red(`\\u{${ch.codePointAt(0).toString(16)}}`))
const showCmd = (cmd) => escapeHidden(cmd).split("\n").map((l, i) => (i ? "  " : bold("$ ")) + l).join("\n")

// ── state ─────────────────────────────────────────────────────────────
let session = null
let link = null
let mode = "step"
let count = 0
let ending = false
let running = null      // { child, interrupts, timedOut } while a command runs
let waiter = null       // resolves the key the current prompt waits for
let lineMode = false    // a readline prompt (note, edit) owns the keyboard
const queue = []        // calls waiting their turn
let busy = false
let current = null      // the call on screen, from shown until answered
let cancelPrompt = null // ends the prompt the current call is waiting on
let endsAt = forMs ? Date.now() + forMs : null
// A result sent as an async task answer. The SDK keeps it while the relay link
// is down and sends it after the resume (and again until the relay confirms it).
function complete(taskId, text) {
  if (!session.connected && !ending) out(dim("  (the relay link is down; the result goes to the agent when it reconnects)"))
  try { session.completeTask(taskId, { status: 200, body: text, headers: { "content-type": "text/plain; charset=utf-8" } }) }
  catch { /* only after close(): the session is ending */ }
}

const tools = [
  { method: "GET", path: "/info", description: "OS, user, home folder, starting folder, shell, mode (step or auto) and when the session ends.",
    handler: () => ({
      os: `${os.type()} ${os.release()} (${process.platform} ${process.arch})`,
      user: os.userInfo().username, home: os.homedir(), cwd: START_DIR, shell: SHELL, mode,
      session_ends_at: endsAt ? new Date(endsAt).toISOString() : null,
      queued: queue.length, client: `agent-socket shell ${VERSION}`,
    }) },
  { path: "/run", description: "Run one shell command on the user's machine after the user approves it. Body: the command as plain text, with the reason in an `x-why` header (optional `x-cwd`, `x-timeout` in seconds, default 300); or JSON {cmd, why, cwd, timeout_s}. Answers within ~25 s, or 202 with a taskId to poll at /_as_tasks/<taskId>. The result is plain text: status/exit/seconds/ran/note lines, `---`, then the output.",
    handler: async ({ body, headers }) => {
      const req = parseRun(body, headers, START_DIR)
      if (req.error) return { status: 400, body: { error: { code: "bad_request", message: req.error } } }
      if (ending) return { status: 503, body: { error: { code: "ending", message: "The user is ending this session." } } }
      const call = { n: ++count, id: "run_" + crypto.randomBytes(9).toString("base64url"), ...req, async: false, started: false }
      const done = new Promise((resolve) => { call.finish = resolve })
      queue.push(call)
      pump()
      const r = await Promise.race([done, new Promise((res) => setTimeout(res, HOLD_MS, null))])
      if (r) return { status: 200, body: resultText(r), headers: { "content-type": "text/plain; charset=utf-8" } }
      // Still waiting for the user or still running: answer with a task. The
      // SDK sends this reply before any later I/O callback can complete it.
      call.async = true
      done.then((res) => setImmediate(() => complete(call.id, resultText(res))))
      return { status: 202, taskId: call.id, body: { taskId: call.id } }
    } },
]

// ── the keyboard ──────────────────────────────────────────────────────
readline.emitKeypressEvents(process.stdin)
const keyboard = (on) => {
  if (on) { process.stdin.setRawMode(true); process.stdin.resume() }
  else { process.stdin.setRawMode(false); process.stdin.pause() }
}
process.stdin.on("keypress", (s, key) => {
  if (lineMode) return
  const k = key?.ctrl && key.name === "c" ? "ctrl-c" : key?.name === "return" || key?.name === "enter" ? "enter" : (s || "").toLowerCase()
  if (k === "+") return extend()
  if (waiter) return waiter(k)
  // Idle: switch modes or end.
  if (k === "ctrl-c" || k === "q") return end("ended")
  if (k === "a" && mode !== "auto") { mode = "auto"; out(yellow("auto: commands run as they arrive. s goes back to step.")) }
  else if (k === "s" && mode !== "step") { mode = "step"; out(green("step: every command waits for you.")) }
})
const waitKey = (valid) => new Promise((resolve) => {
  waiter = (k) => { if (valid.includes(k)) { waiter = null; cancelPrompt = null; resolve(k) } }
  cancelPrompt = () => waiter("dropped")
  valid.push("dropped")
})
// A line of input (a note, an edited command), with `prefill` already typed.
function askLine(prompt, prefill = "") {
  return new Promise((resolve) => {
    lineMode = true
    process.stdin.setRawMode(false)
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 0 })
    let cancelled = false
    rl.on("SIGINT", () => { cancelled = true; out(); rl.close() })
    cancelPrompt = () => { cancelled = true; out(); rl.close() }
    rl.question(prompt, (answer) => { rl.close(); resolve(answer) })
    rl.on("close", () => { lineMode = false; cancelPrompt = null; keyboard(true); if (cancelled) resolve(null) })
    if (prefill) rl.write(prefill)
  })
}
// A multi-line command is edited in $VISUAL / $EDITOR.
function editInEditor(text) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agent-socket-shell-")), "command.sh")
  fs.writeFileSync(file, text + "\n", { mode: 0o600 })
  keyboard(false)
  const editor = process.env.VISUAL || process.env.EDITOR || "vi"
  spawnSync(SHELL, ["-c", `${editor} "$1"`, "sh", file], { stdio: "inherit" })
  keyboard(true)
  const edited = fs.readFileSync(file, "utf8").replace(/\s+$/, "")
  fs.rmSync(path.dirname(file), { recursive: true, force: true })
  return edited
}

// ── one call at a time ────────────────────────────────────────────────
async function pump() {
  if (busy || ending) return
  const call = queue.shift()
  if (!call) return idleLine()
  busy = true
  current = call
  try { call.finish(await handle(call)) }
  finally { busy = false; current = null; if (!ending) pump() }
}
function idleLine() {
  out(dim(`Waiting for the agent… (${mode}${mode === "auto" ? ": s for step" : ": a for auto"}${endsAt ? " · + 30 min" : ""} · q ends)`))
}
const hhmm = (t) => new Date(t).toTimeString().slice(0, 5)
// + adds 30 minutes to a session that has an end time; the link stays the same.
function extend() {
  if (!endsAt || ending) return
  endsAt += 30 * 60_000
  armEnd()
  out(green(`+30 min: the session now ends at ${hhmm(endsAt)}.`))
}

async function handle(call) {
  call.started = true
  const time = new Date().toTimeString().slice(0, 8)
  out()
  out(cyan(`── ${call.n} · ${time} `) + dim("─".repeat(30)))
  if (call.why) out(`why: ${escapeHidden(call.why)}`)
  if (call.cwd !== START_DIR) out(dim("in ") + escapeHidden(call.cwd))
  out(showCmd(call.cmd))
  if (hasHidden(call.cmd) || hasHidden(call.cwd) || hasHidden(call.why)) { out(red("⚠ this command, its folder or its reason contains hidden characters, shown as \\u{…}. Look carefully.")) }
  let cmd = call.cmd
  let edited = false
  while (mode !== "auto") {
    const more = queue.length ? dim(`   (${queue.length} more waiting)`) : ""
    out(dim("Enter run · n refuse · e edit and run · a auto · q end") + more)
    const k = await waitKey(["enter", "n", "e", "a", "q", "ctrl-c"])
    if (k === "enter") break
    if (k === "a") { mode = "auto"; out(yellow("auto: commands run as they arrive. s goes back to step (between commands).")); break }
    if (k === "dropped" || call.dropped) return dropped()
    if (k === "q" || k === "ctrl-c") { end("ended"); return { status: "refused", note: "The user ended the session." } }
    if (k === "n") {
      const note = await askLine(dim("Tell the agent why (optional, Enter to skip): "))
      if (call.dropped) return dropped()
      if (note === null) continue
      out(red("✗ refused"))
      return { status: "refused", note: note.trim().slice(0, 2000) || undefined }
    }
    if (k === "e") {
      const next = cmd.includes("\n") ? editInEditor(cmd) : await askLine(bold("$ "), cmd)
      if (call.dropped) return dropped()
      if (next === null || !next.trim()) continue
      // What you typed and submitted runs; no second confirmation.
      cmd = next
      edited = cmd !== call.cmd
      break
    }
  }
  if (ending) return { status: "refused", note: "The user ended the session." }
  call.running = true
  keyboard(false)
  const r = await exec(cmd, call.cwd, call.timeout, {
    onStart: (run) => { running = run },
    onOut: echoer(process.stdout), onErr: echoer(process.stderr),
    onTimeout: () => out(yellow(`\n(timed out after ${call.timeout} s; stopping it)`)),
  })
  running = null
  keyboard(true)
  if (edited) r.ran = cmd
  if (call.dropped) out(yellow("  (the relay link dropped while this ran: the agent didn't get this result and may send the command again)"))
  if (r.status === "done") out((r.exit === 0 ? green("✓") : yellow("!")) + dim(` exit ${r.exit} · ${r.seconds} s · sent`))
  else out(red(`✗ ${r.status}`) + dim(` · ${r.seconds ?? 0} s · sent`) + (r.error ? " " + r.error : ""))
  return r
}

// The relay link dropped while the call waited for you: the agent already got
// a 503 and was told to send it again, so it doesn't run from this prompt.
function dropped() {
  out(dim("  (relay link dropped: this command was withdrawn; the agent was told to send it again)"))
  return { status: "error", error: "connection dropped" }
}

// ── running a command ─────────────────────────────────────────────────
// While a command runs it owns the terminal: stdin is yours to type into
// (sudo's password, a y/n), and Ctrl-C reaches it the way it does in any
// shell, because it stays in the terminal's foreground process group. This
// process ignores that Ctrl-C; a second one kills the command's whole tree.
// As in a terminal, Ctrl-C doesn't reach the command's own background jobs
// (`cmd &`); a timeout does stop them, since the shell is still there.
process.on("SIGINT", () => {
  if (!running) return end("ended")
  running.interrupts++
  if (running.interrupts >= 2) killTree(running.child.pid)
})

// What a command prints is shown here as it comes, but a single line longer
// than LINE_MAX (a base64 image, minified JSON) is cut on screen so it can't
// bury the session. The agent still gets the output's head and tail.
const LINE_MAX = 2000
function echoer(stream) {
  let col = 0, marked = false   // bytes shown on this line; its cut marker was written
  // Where to cut `seg` so it ends on a whole UTF-8 character and not inside a
  // terminal escape (an unfinished one would swallow the marker).
  const safeEnd = (seg, end) => {
    while (end > 0 && (seg[end] & 0xc0) === 0x80) end--
    if (end <= 0) return 0  // lastIndexOf(-1) would search from the end
    const esc = seg.lastIndexOf(0x1b, end - 1)
    if (esc >= 0 && !/[@-~]/.test(seg.subarray(esc + 1, end).toString("latin1").replace(/^\[[0-?]*[ -/]*/, ""))) return esc
    return end
  }
  return (buf) => {
    let start = 0
    for (let i = 0; i <= buf.length; i++) {
      if (i < buf.length && buf[i] !== 10) continue
      const seg = buf.subarray(start, i)
      if (col < LINE_MAX) stream.write(seg.length > LINE_MAX - col ? seg.subarray(0, safeEnd(seg, LINE_MAX - col)) : seg)
      // The reset closes a colour the cut line left open, so it doesn't tint the marker and what follows.
      if (!marked && col + seg.length > LINE_MAX) { stream.write((stream.isTTY ? "\x1b[0m" : "") + dim(" [… long line cut here; the agent gets it]")); marked = true }
      col += seg.length
      if (i < buf.length) { stream.write("\n"); col = 0; marked = false }
      start = i + 1
    }
  }
}

// ── session ───────────────────────────────────────────────────────────
function copy(text) {
  const tries = process.platform === "darwin" ? [["pbcopy"]] : [["wl-copy"], ["xclip", "-selection", "clipboard"], ["xsel", "--clipboard", "--input"]]
  for (const [bin, ...a] of tries) {
    const r = spawnSync(bin, a, { input: text, stdio: ["pipe", "ignore", "ignore"] })
    if (r.status === 0) return true
  }
  return false
}
// What is copied: a short prompt, then the link, as in the Chrome extension, the iPhone app and the Blender add-on.
// A chat that can't open the link still learns what it is and how to reach it.
const copyText = (url) => `Access my terminal through this link (curl or agentsocket.dev MCP) ${url}`
function showLink(url, changed) {
  link = url
  const copied = copy(copyText(url))
  out()
  out(changed ? yellow(bold("The link changed. Paste this new one into the agent's chat:")) : bold(`Link${copied ? " (copied)" : ""}:`))
  out("  " + cyan(url))
  if (changed && copied) out(dim("  (copied)"))
}

let endTimer = null
// Node runs a timer longer than 2^31-1 ms (~24.8 days) at once, so a long
// --for re-arms in steps.
function armEnd() {
  clearTimeout(endTimer)
  const left = endsAt - Date.now()
  endTimer = left <= 0 ? setTimeout(() => end("timer"), 0) : setTimeout(() => (Date.now() >= endsAt ? end("timer") : armEnd()), Math.min(left, 2 ** 31 - 1))
}
async function end(why) {
  if (ending) return
  ending = true
  if (running) killTree(running.child.pid)
  for (const call of queue.splice(0)) call.finish({ status: "refused", note: "The user ended the session." })
  clearTimeout(endTimer)
  out()
  out(why === "timer" ? yellow("Time's up: the session ended and the link no longer works.") : "Session ended. The link no longer works.")
  // Wait for the close to reach the relay: a socket that just vanishes is
  // held for a resume, and its link would keep answering.
  const ws = session?.ws
  const closed = ws && ws.readyState === 1 ? new Promise((res) => { ws.addListener("close", res); setTimeout(res, 2000) }) : Promise.resolve()
  session?.close()
  await closed
  process.exit(0)
}

// Why the relay can't be reached. The WebSocket error says nothing useful, so
// ask over plain HTTPS, whose error carries the cause (TLS, DNS, refused).
async function relayProblem() {
  let res
  try { res = await fetch(RELAY + "/", { signal: AbortSignal.timeout(8000) }) }
  catch (e) {
    const code = e.cause?.code || e.cause?.name || e.name || ""
    const why = e.cause?.message || e.message
    let hint = ""
    if (code === "CERT_NOT_YET_VALID" || code === "CERT_HAS_EXPIRED") {
      hint = `This computer's clock says ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC. If that's wrong, set the right time and try again${process.platform === "darwin" ? " (System Settings → General → Date & Time, or: sudo sntp -sS time.apple.com)" : ""}.`
    } else if (/^CERT_|_CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ALTNAME/.test(code)) {
      hint = "Something between you and the relay presents another certificate (a proxy or filter that inspects HTTPS)."
    } else if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
      hint = "The relay's name doesn't resolve: check the network connection or DNS."
    } else if (/ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|CONNECT_TIMEOUT|TimeoutError/.test(code)) {
      hint = "No connection to the relay: check the network, a firewall, or a VPN."
    }
    if (process.env.HTTPS_PROXY || process.env.https_proxy) hint += `${hint ? " " : ""}A proxy is set (HTTPS_PROXY), and Node's WebSocket doesn't use it.`
    return `\n  reason: ${why}${code && !why.includes(code) ? ` (${code})` : ""}${hint ? `\n  ${hint}` : ""}`
  }
  return `\n  The relay answers over HTTPS (${res.status}) but the WebSocket didn't open: a proxy or firewall may block WebSockets.`
}

out(bold(`agent-socket shell ${VERSION}`) + dim(` · ${os.userInfo().username}@${os.hostname()} · ${SHELL}`))
const backoff = exponentialBackoff()
try {
  session = await connect({
    baseUrl: RELAY,
    appId: "agent-socket-shell",
    appDescription: "Shell commands on the user's machine, each approved by them.",
    agentsMd: AGENTS_MD,
    tools,
    onSessionChanged: ({ tokensRemapped }) => { const next = [...tokensRemapped.values()][0]; if (next) showLink(next, true) },
    onDisconnect: (info) => {
      // Calls still held open by the relay just failed with 503 on the agent's
      // side; drop the ones you haven't seen, the agent will send them again.
      const lost = queue.filter((c) => !c.async)
      for (const c of lost) { queue.splice(queue.indexOf(c), 1); c.finish({ status: "error", error: "connection dropped" }) }
      if (lost.length) out(dim(`  (relay link dropped: ${lost.length} waiting command(s) dropped; the agent was told to retry)`))
      // The one on screen too: withdrawn if you haven't run it yet.
      if (current && !current.async) {
        current.dropped = true
        if (!current.running) cancelPrompt?.()
      }
      return backoff(info)
    },
  })
} catch (e) {
  die(`couldn't reach the relay at ${RELAY}: ${e.message}${await relayProblem()}`)
}
const minted = await session.mintAgentToken({ label: `shell ${os.hostname()}` })
showLink(minted.url, false)
out(dim(`Paste it into your agent's chat. ${endsAt ? `Ends at ${hhmm(endsAt)} (--for ${FOR}; + adds 30 min)` : "No time limit"} · q or Ctrl-C ends it now.`))
out(dim("Every command waits for you here."))
if (endsAt) armEnd()
keyboard(true)
idleLine()
