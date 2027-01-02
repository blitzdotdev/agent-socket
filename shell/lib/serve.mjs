// `serve`: the shell with nobody at the terminal. Commands run as they arrive, several at once; each
// is logged. The session is saved, so the link stays the same when this process starts again.

import crypto from "node:crypto"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import { HOLD_MS, SHELL, exec, parseRun, resultText } from "./command.mjs"
import { DIR, LOG, SOCK, ask, readJson, writeJson } from "./files.mjs"
import { connect } from "./sdk/index.js"
import { fetchUpdate } from "./update.mjs"

// The relay takes 100 running tasks a session and answers 503 past that, when the command has
// already started and a retry would start it again. Refuse before starting it.
const MAX_RUNNING = 90
const LOG_MAX = 10 * 1024 * 1024
const HOUR = 60 * 60_000
const UPDATE_FIRST_MS = Number(process.env.AGENT_SOCKET_SHELL_UPDATE_MS) || 5_000

export async function serve({ relay, version, agentsMd, managed }) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 })
  process.chdir(os.homedir())

  // Best effort: a full disk must not stop the shell that may be needed to free it.
  function log(line) {
    const text = `${new Date().toISOString()} ${line}\n`
    try {
      if (fs.statSync(LOG, { throwIfNoEntry: false })?.size > LOG_MAX) fs.renameSync(LOG, LOG + ".1")
      fs.appendFileSync(LOG, text, { mode: 0o600 })
    } catch {}
    if (!managed) process.stdout.write(text)
  }

  const running = new Map()
  let count = 0, session = null, link = null, restartAt = null
  let ready = false   // the session's link is known and saved

  // ── one at a time: two processes with one saved session would keep taking it from each other
  const status = () => ({ version, relay, connected: ready && session.connected, link, running: running.size, restarting: restartAt !== null, pid: process.pid })
  const door = net.createServer((c) => {
    c.on("error", () => {})
    c.once("data", (d) => { if (String(d).trim() === "restart") restartWhenIdle("asked to"); c.end(JSON.stringify(status())) })
  })
  const listen = () => new Promise((resolve, reject) => { door.once("error", reject); door.listen(SOCK, () => { door.off("error", reject); resolve() }) })
  const refuse = () => { console.error("Already running on this machine: see `agent-socket-shell status`."); process.exit(1) }
  // Without the socket (a full disk) go on: only `status` misses it.
  try {
    // Of two that start together one gets the socket. A process that was killed leaves its file behind: nobody answers there.
    try { await listen() } catch (e) {
      if (e.code !== "EADDRINUSE") throw e
      if (await ask("status")) refuse()
      fs.rmSync(SOCK, { force: true })
      // Two can find the same old file and both remove it: the one whose second try finds the address taken stops.
      try { await listen() } catch (e2) { if (e2.code === "EADDRINUSE") refuse(); throw e2 }
    }
    // Two can find such a file together, and the later one's socket replaces the other's: that one stays.
    await new Promise((res) => setTimeout(res, 300))
    const owner = await ask("status")
    if (owner && owner.pid !== process.pid) refuse()
  } catch (e) { log(`serve.sock: ${e.message}`) }

  // ── restarts: launchd starts this again. No session.close(): that would end the link for good.
  function restartWhenIdle(why) {
    if (restartAt !== null) return
    log(`restarting when no command runs: ${why}`)
    restartAt = Date.now()
    let idle = 0
    setInterval(() => {
      idle = running.size ? 0 : idle + 1   // two seconds in a row, for the last result to go out
      if (idle > 2 || Date.now() - restartAt > 24 * HOUR) { log("restarting"); process.exit(0) }
    }, 1000)
  }

  // ── the agent's calls
  const tools = [
    { method: "GET", path: "/info", description: "Runs without asking. OS, user, home folder, starting folder, shell, mode (always_on: commands run as they arrive) and how many are running.",
      handler: () => ({
        os: `${os.type()} ${os.release()} (${process.platform} ${process.arch})`, user: os.userInfo().username, home: os.homedir(), cwd: os.homedir(),
        shell: SHELL, mode: "always_on", session_ends_at: null, running: running.size, client: `agent-socket shell ${version}`,
      }) },
    { path: "/run", description: "Runs without asking. Runs one shell command on the machine, at once. Body: the command as plain text, with the reason in an `x-note` header (optional `x-cwd`, `x-timeout` in seconds, default 300); or JSON {cmd, note, cwd, timeout_s}. Answers within ~25 s, or 202 with a taskId to poll at /_as_tasks/<taskId>. The result is plain text: status/exit/seconds lines, `---`, then the output.",
      handler: async ({ body, headers }) => {
        const req = parseRun(body, headers, os.homedir())
        if (req.error) return { status: 400, body: { error: { code: "bad_input", message: req.error } } }
        if (running.size >= MAX_RUNNING) return { status: 429, body: { error: { code: "too_many_commands", message: `${MAX_RUNNING} commands are running. This one was not started: send it again when some have ended.` } } }
        const n = ++count, id = "run_" + crypto.randomBytes(9).toString("base64url")
        running.set(n, req.cmd)
        log(`#${n} in ${req.cwd}${req.note ? ` · ${req.note}` : ""}\n$ ${req.cmd}`)
        // A login shell, for the PATH the person's profile sets; no stdin, since nobody is there to type.
        const done = exec(req.cmd, req.cwd, req.timeout, { shellArgs: ["-l", "-c"], stdin: "ignore" }).then((r) => {
          running.delete(n)
          log(`#${n} ${r.status}${r.exit !== undefined ? ` · exit ${r.exit}` : ""} · ${r.seconds ?? 0} s${r.error ? ` · ${r.error}` : ""}`)
          return resultText(r)
        })
        const result = (text) => ({ status: 200, body: text, headers: { "content-type": "text/plain; charset=utf-8" } })
        const quick = await Promise.race([done, new Promise((res) => setTimeout(res, HOLD_MS, null))])
        if (quick !== null) return result(quick)
        done.then((text) => setImmediate(() => session.completeTask(id, result(text))))
        return { status: 202, taskId: id, body: { taskId: id } }
      } },
  ]

  // ── the session. Saved after every connect, with its link; a session without one gets one.
  async function save() {
    try {
      const [token] = await session.listAgentTokens()
      const { url } = token ?? await session.mintAgentToken({ label: `shell ${os.hostname()}` })
      if (url !== link) log(`${link ? "the link changed" : "link"}: ${url}`)
      link = url
      try { writeJson("session.json", { relay, sessionId: session.sessionId, secret: session.resumeSecret, link }) } catch (e) { log(`session.json: ${e.message}`) }
      ready = true
      process.emit("agent-socket-shell:connected")   // launch.mjs: this version works
    } catch (e) {
      if (session.connected) { log(`couldn't read the link, trying again: ${e.message}`); setTimeout(save, 5000) }   // else: after the reconnect
    }
  }
  const saved = readJson("session.json")
  // `tasks: []`: commands of the process before this one are gone, so their agents hear that at once.
  const resume = saved?.relay === relay && saved.secret ? { sessionId: saved.sessionId, secret: saved.secret, tasks: [] } : undefined
  if (resume) link = saved.link
  log(`agent-socket shell ${version} started, pid ${process.pid}`)

  // Before connecting, and soon: a version that can't connect, or crashes early, gets its fix this way.
  if (managed) {
    const check = async () => {
      if (restartAt !== null) return
      try { const v = await fetchUpdate(version); if (v) restartWhenIdle(`update to ${v}`) } catch (e) { log(`update: ${e.message}`) }
    }
    setTimeout(() => { check(); setInterval(check, HOUR) }, UPDATE_FIRST_MS)
  }

  // At login the network may not be up yet.
  for (let wait = 1000; !session; wait = Math.min(wait * 2, 30_000)) {
    try {
      session = await connect({
        baseUrl: relay, appId: "agent-socket-shell", appDescription: "Shell commands on the user's machine, run as they arrive.",
        agentsMd, tools, resume, keep: true, onReconnect: save,
      })
    } catch (e) {
      log(`no connection to ${relay}, trying again: ${e.message}`)
      await new Promise((res) => setTimeout(res, wait))
    }
  }
  await save()
}
