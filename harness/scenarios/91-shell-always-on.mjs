// 91-shell-always-on — the shell that `install` sets up (shell/lib/launch.mjs, serve.mjs, update.mjs),
// against the relay, with a stand-in for launchd (starts it again whenever it exits) and one for npm.
// Covers: commands at once and with no terminal, the 202 path, the login shell; the same link after
// kill -9, SIGTERM and a restart asked for; a lost command → 410; a second instance refused; updates:
// a wrong checksum, a version that crashes, one that never connects (both go back), a good one (same
// link); the session ended → a new link; the relay down at start; a log that can't be written.
// Not covered here: launchd itself (install, status, uninstall), which needs a Mac.

import { execFileSync, spawn, spawnSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP } from "../lib/relay.mjs"
import { endSession } from "../../sdk/dist/index.js"

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../shell")
const VERSION = JSON.parse(fs.readFileSync(path.join(PKG, "package.json"), "utf8")).version
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(what, fn, ms = 20_000) {
  const end = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out: ${what}`)
    await sleep(100)
  }
}

// What `install` puts in the folder, and what launchd does with it.
function machine(relay, env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "as-on-"))
  const dir = path.join(home, ".agent-socket", "shell")
  fs.mkdirSync(path.join(dir, "versions"), { recursive: true })
  fs.cpSync(PKG, path.join(dir, "versions", VERSION), { recursive: true })
  fs.copyFileSync(path.join(PKG, "lib", "launch.mjs"), path.join(dir, "launch.mjs"))
  fs.writeFileSync(path.join(dir, "state.json"), JSON.stringify({ current: VERSION, path: process.env.PATH }))
  // As the system daemon starts it: the relay in the user's `relay` file, not in launchd's arguments.
  fs.writeFileSync(path.join(dir, "relay"), relay + "\n")
  fs.writeFileSync(path.join(home, ".profile"), "export FROM_PROFILE=yes\n")
  const m = { home, dir, starts: 0, child: null, stopped: false, errors: "" }
  m.env = { ...process.env, HOME: home, SHELL: "/bin/sh", AGENT_SOCKET_SHELL_HOLD_MS: "1500", ...env }
  m.start = () => {
    m.starts++
    m.child = spawn(process.execPath, [path.join(dir, "launch.mjs")], { env: m.env, stdio: ["ignore", "ignore", "pipe"] })
    m.child.stderr.on("data", (d) => { m.errors += d })
    m.child.on("exit", () => { if (!m.stopped) setTimeout(m.start, 200) })
  }
  m.stop = () => { m.stopped = true; m.child?.kill("SIGKILL") }
  m.read = (f) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), "utf8")) } catch { return null } }
  m.log = () => { try { return fs.readFileSync(path.join(dir, "shell.log"), "utf8") } catch { return "" } }
  m.cli = (...args) => spawnSync(process.execPath, [path.join(PKG, "bin", "agent-socket-shell.mjs"), ...args], { env: m.env, encoding: "utf8", timeout: 10_000 })
  m.status = () => new Promise((res) => { let t = ""; const c = net.connect(path.join(dir, "serve.sock"), () => c.write("status\n")); c.on("data", (d) => { t += d }); c.on("error", () => {}); c.on("close", () => { try { res(JSON.parse(t)) } catch { res(null) } }) })
  m.restart = () => new Promise((res, rej) => { const c = net.connect(path.join(dir, "serve.sock"), () => c.write("restart\n")); c.on("data", () => {}); c.on("close", res); c.on("error", rej) })
  return m
}

async function run(base, body, headers = {}) {
  let r = await fetch(`${base}/run`, { method: "POST", body, headers })
  let taskId = null
  while (r.status === 202) { taskId = (await r.json()).taskId; await sleep(200); r = await fetch(`${base}/_as_tasks/${taskId}`) }
  return { status: r.status, text: await r.text(), taskId }
}
const output = (r) => r.text.slice(r.text.indexOf("\n---\n") + 5).trim()
const info = async (base) => { const r = await fetch(`${base}/info`); return r.status === 200 ? r.json() : null }

export default async function () {
  const a = new Assert("91-shell-always-on")

  // npm's stand-in: `latest` is what the test sets it to.
  let latest = null
  const tarballs = new Map()
  const npm = http.createServer((req, res) => {
    if (req.url === "/@agent-socket%2fshell/latest" && latest) return res.end(JSON.stringify(latest))
    const t = tarballs.get(req.url)
    res.statusCode = t ? 200 : 404
    res.end(t)
  })
  await new Promise((r) => npm.listen(0, "127.0.0.1", r))
  const NPM = `http://127.0.0.1:${npm.address().port}`
  const publish = (version, { bin, sum } = {}) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "as-on-pkg-")), dir = path.join(tmp, "package")
    fs.cpSync(PKG, dir, { recursive: true })
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ ...pkg, version }))
    if (bin) fs.writeFileSync(path.join(dir, "bin", "agent-socket-shell.mjs"), bin)
    execFileSync("tar", ["-czf", "p.tgz", "package"], { cwd: tmp })
    const bytes = fs.readFileSync(path.join(tmp, "p.tgz"))
    fs.rmSync(tmp, { recursive: true, force: true })
    tarballs.set(`/${version}.tgz`, bytes)
    latest = { version, engines: pkg.engines, dist: { tarball: `${NPM}/${version}.tgz`, integrity: sum ?? `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}` } }
  }

  const m = machine(RELAY_HTTP, { AGENT_SOCKET_SHELL_NPM: NPM, AGENT_SOCKET_SHELL_UPDATE_MS: "300", AGENT_SOCKET_SHELL_TRIAL_MS: "400" })   // three trials fit in the 3 s this relay holds a session
  let late = null, proxy = null
  try {
    m.start()
    const link = (await until("the link", () => m.read("session.json")?.link && m.read("session.json"))).link
    const base = link.replace(/\/agents\.md$/, "")
    const i = await info(base)
    a.equal([i.mode, i.session_ends_at, i.client], ["always_on", null, `agent-socket shell ${VERSION}`], "GET /info: always on, no end")
    const notes = await (await fetch(link)).text()
    a.ok(/Nobody reads the commands first/.test(notes) && !/A person reads every command/.test(notes) && /## A helper for a shell sandbox/.test(notes), "agents.md says nobody reads the commands, and has the tools and the helper")
    a.equal(fs.statSync(path.join(m.dir, "session.json")).mode & 0o777, 0o600, "session.json is the owner's only")

    // At once: a quick command answers while a slow one runs.
    const slow = run(base, "sleep 3; echo slow", { "x-note": "a long build" })
    await until("the slow command running", async () => (await info(base)).running === 1)
    const t0 = Date.now()
    a.equal(output(await run(base, "echo quick")), "quick", "a second command runs at once")
    a.ok(Date.now() - t0 < 1500, "…without waiting for the first", { ms: Date.now() - t0 })
    const s = await slow
    a.ok(s.taskId && output(s) === "slow", "the slow one comes back through its task", s)
    a.equal(output(await run(base, "cat; echo end; echo $FROM_PROFILE; pwd")), `end\nyes\n${fs.realpathSync(m.home)}`, "no input to wait for, a login shell, in the home folder")
    a.ok(/a long build\n\$ sleep 3; echo slow/.test(m.log()) && /#1 done · exit 0/.test(m.log()), "the log has the command, its why and how it ended")

    const second = m.cli("serve", "--relay", RELAY_HTTP)
    a.ok(second.status === 1 && /Already running/.test(second.stderr), "a second one refuses to start", { out: second.stderr })
    a.ok(m.cli("status").stdout.includes(link), "status shows the link")

    const pair = fs.mkdtempSync(path.join(m.home, "p-"))
    const two = [1, 2].map(() => spawn(process.execPath, [path.join(PKG, "bin", "agent-socket-shell.mjs"), "serve", "--relay", RELAY_HTTP], { env: { ...m.env, HOME: pair }, stdio: "ignore" }))
    await until("one of two to refuse", () => two.some((c) => c.exitCode !== null))
    await sleep(500)
    a.equal(two.map((c) => c.exitCode).sort(), [1, null], "two started together: one stays")
    for (const c of two) c.kill("SIGKILL")
    // The same with an old socket file left behind (a killed one leaves it, then launchd and a hand-started one race):
    // both find nobody answering and remove it, and before, the later one stayed without its socket.
    for (let round = 0; round < 5; round++) {
      const stale = fs.mkdtempSync(path.join(m.home, "s-"))
      const dead = spawn(process.execPath, [path.join(PKG, "bin", "agent-socket-shell.mjs"), "serve", "--relay", RELAY_HTTP], { env: { ...m.env, HOME: stale }, stdio: "ignore" })
      const sock = path.join(stale, ".agent-socket", "shell", "serve.sock")
      await until("the first one's socket", () => fs.existsSync(sock))
      dead.kill("SIGKILL")
      await until("it to be gone", () => dead.exitCode !== null || dead.signalCode !== null)
      const racing = [1, 2].map(() => spawn(process.execPath, [path.join(PKG, "bin", "agent-socket-shell.mjs"), "serve", "--relay", RELAY_HTTP], { env: { ...m.env, HOME: stale }, stdio: "ignore" }))
      await until("one of two to refuse, with an old socket file", () => racing.some((c) => c.exitCode !== null))
      await sleep(500)
      a.equal(racing.map((c) => c.exitCode).sort(), [1, null], `two started together over an old socket file: one stays (round ${round + 1})`)
      for (const c of racing) c.kill("SIGKILL")
    }

    // The same link after every way of stopping. The command that was running is lost, and its agent hears so.
    const r = await fetch(`${base}/run`, { method: "POST", body: "sleep 30" })
    const { taskId } = await r.json()
    for (const [how, stop] of [["kill -9", () => m.child.kill("SIGKILL")], ["SIGTERM", () => m.child.kill("SIGTERM")], ["a restart asked for", () => m.restart()]]) {
      const { pid } = m.child
      await stop()
      await until(`back after ${how}`, async () => m.child.pid !== pid && await info(base))
      a.equal(output(await run(base, "echo back")), "back", `the same link works after ${how}`)
      if (how === "kill -9") a.equal((await fetch(`${base}/_as_tasks/${taskId}`)).status, 410, "the command that was lost → 410")
    }
    a.equal(m.read("session.json").link, link, "one link through all of it")

    // Updates.
    const client = async () => (await info(base))?.client
    publish("99.0.0", { sum: "sha512-wrong" })
    await m.restart()
    await until("the checksum refused", () => /99\.0\.0: the download doesn't match npm's checksum/.test(m.log()))
    a.ok(await client() === `agent-socket shell ${VERSION}` && !fs.existsSync(path.join(m.dir, "versions", "99.0.0")), "a wrong checksum: not used")

    for (const [version, what, bin] of [["99.0.1", "crashes", "throw new Error('broken release')"], ["99.0.2", "never connects", "setInterval(() => {}, 1000)"]]) {
      publish(version, { bin })
      await m.restart()
      await until(`back from ${version}`, async () => m.read("state.json")?.skip?.version === version && await client() === `agent-socket shell ${VERSION}`, 30_000)
      a.pass(`a version that ${what}: back to the one before, same link`)
      const { starts } = m
      await sleep(1500)
      a.equal(m.starts, starts, "…and it isn't tried again")
    }

    publish("99.0.3")
    const busy = run(base, "sleep 4; echo survived")
    await m.restart()
    await sleep(1500)
    a.equal(await client(), `agent-socket shell ${VERSION}`, "no switch while a command runs")
    a.equal(output(await busy), "survived", "…which ends normally")
    await until("the good version", async () => await client() === "agent-socket shell 99.0.3")
    a.pass("a good version: running, same link")
    await until("the trial over", () => !m.read("state.json").trial)
    a.equal(fs.readdirSync(path.join(m.dir, "versions")).sort(), [VERSION, "99.0.3"].sort(), "only it and the one before are kept")

    // The session ended for good: a new link, saved.
    const { sessionId, secret } = m.read("session.json")
    await endSession({ baseUrl: RELAY_HTTP, sessionId, secret })
    const fresh = await until("a new link", () => m.read("session.json").link !== link && m.read("session.json").link)
    a.equal(output(await run(fresh.replace(/\/agents\.md$/, ""), "echo new")), "new", "the session ended → a new link, saved")

    // Installing the version that is still on trial, twice even, keeps the last good one to go back to.
    const switched = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import fs from "node:fs"; import { at, readJson, writeJson } from "${PKG}/lib/files.mjs"; import { switchTo } from "${PKG}/lib/update.mjs"
      const place = (v) => fs.mkdirSync(at("versions", v), { recursive: true })
      place("1.0.0"); writeJson("state.json", { current: "1.0.0" })
      for (const v of ["2.0.0", "2.0.0"]) { place(v); switchTo(v) }
      const a = readJson("state.json"); place("3.0.0"); switchTo("3.0.0")
      console.log(JSON.stringify([a, readJson("state.json"), fs.readdirSync(at("versions")).sort()]))`], { env: { ...process.env, HOME: fs.mkdtempSync(path.join(m.home, "h-")) }, encoding: "utf8" })
    const trial = { previous: "1.0.0", trial: { starts: 0 } }
    a.equal(JSON.parse(switched.stdout || "null"), [{ current: "2.0.0", ...trial }, { current: "3.0.0", ...trial }, ["1.0.0", "3.0.0"]], "a switch during a trial goes back to the version that worked", { stderr: switched.stderr })

    // The network not up at login, a log that can't be written, and no readable state.json.
    const port = await new Promise((res) => { const x = net.createServer().listen(0, "127.0.0.1", () => { const p = x.address().port; x.close(() => res(p)) }) })
    late = machine(`http://127.0.0.1:${port}`, { AGENT_SOCKET_SHELL_NPM: NPM, AGENT_SOCKET_SHELL_UPDATE_MS: "300" })
    fs.mkdirSync(path.join(late.dir, "shell.log"))
    fs.writeFileSync(path.join(late.dir, "state.json"), "")
    late.start()
    await sleep(1500)
    a.ok(late.child.exitCode === null && late.starts === 1, "the relay unreachable at start: it stays and keeps trying")
    publish("99.0.4")
    late.child.kill("SIGKILL")
    await until("an update without the relay", () => late.read("state.json")?.current === "99.0.4")
    a.pass("it finds an update though it can't connect")
    const target = new URL(RELAY_HTTP)
    proxy = net.createServer((c) => { const u = net.connect(target.port, target.hostname); u.pipe(c); c.on("data", (d) => setTimeout(() => u.write(d), 300)); for (const x of [c, u]) x.on("error", () => { c.destroy(); u.destroy() }) }).listen(port, "127.0.0.1")
    const on = await until("the late one on", async () => { const s = await late.status(); return s?.connected && s }, 40_000)
    a.ok(on.link && late.read("session.json")?.link === on.link, "it says connected only once it has its link, on a slow line too", on)
    const l2 = on.link
    const b2 = `${RELAY_HTTP}/v1/t/${/\/v1\/t\/([^/]+)/.exec(l2)[1]}`
    a.equal(output(await run(b2, "echo late")), "late", "…and works once it is there, with a log it can't write")

    // No relay anywhere (a folder an install didn't finish): it says so and stops, not a session on some default.
    const bare = fs.mkdtempSync(path.join(m.home, "bare-"))
    fs.copyFileSync(path.join(PKG, "lib", "launch.mjs"), path.join(bare, "launch.mjs"))
    const norelay = spawnSync(process.execPath, [path.join(bare, "launch.mjs")], { encoding: "utf8", timeout: 10_000 })
    a.ok(norelay.status === 1 && /no relay/.test(norelay.stderr), "launch.mjs with no relay stops and says so", { norelay: norelay.stderr })

    // A Mac with nobody logged in: the system daemon's file (launchd itself needs a Mac and an admin).
    const { plist } = await import(path.join(PKG, "lib", "service.mjs"))
    const daemon = plist(RELAY_HTTP, true), agent = plist(RELAY_HTTP, false), me = os.userInfo().username
    a.ok(daemon.includes(`<key>UserName</key><string>${me}</string>`) && daemon.includes(`<key>HOME</key><string>${os.homedir()}</string>`)
      && daemon.includes(`<string>dev.agentsocket.shell.${me}</string>`) && /<key>RunAtLoad<\/key><true\/>/.test(daemon) && /<key>KeepAlive<\/key><true\/>/.test(daemon)
      && !daemon.includes(RELAY_HTTP) && daemon.includes("<string>/dev/null</string>"),
      "the no-login daemon runs as this user, with its home, from boot; no relay in it, no output files", { daemon })
    a.ok(!agent.includes("UserName") && agent.includes("<string>dev.agentsocket.shell</string>"), "the desktop agent's file is as before")

    // What root does with what the user controls (admin.mjs; launchd and sudo themselves need a Mac).
    const { clean, changeableBy } = await import(path.join(PKG, "lib", "admin.mjs"))
    a.equal(clean("\x1b[2J\x1b]0;title\x07On \u00b7 ok\r\nLink: x\n"), "[2J]0;titleOn \u00b7 ok\nLink: x\n", "the user's output reaches the admin's terminal without control characters")
    // Every path that could redirect Node.js: through a chain of links, each folder on the way; the system (as the
    // user) says which they can write, here a stand-in, since everything this harness makes is its own.
    const { pathsOf } = await import(path.join(PKG, "lib", "admin.mjs"))
    const tree = fs.mkdtempSync(path.join(os.tmpdir(), "as-tree-"))
    for (const d of ["real", "mid", "top"]) fs.mkdirSync(path.join(tree, d))
    fs.writeFileSync(path.join(tree, "real", "node"), "")
    fs.symlinkSync("../real/node", path.join(tree, "mid", "node"))
    fs.symlinkSync(path.join(tree, "mid", "node"), path.join(tree, "top", "node"))
    const top = path.join(tree, "top", "node"), seen = pathsOf(top)
    a.ok(["top", "top/node", "mid", "mid/node", "real", "real/node"].every((p) => seen.includes(path.join(tree, p))) && seen.includes("/"),
      "the paths that could redirect a Node.js reached through two links: every hop, every folder", { seen })
    const owned = changeableBy(top, process.getuid(), () => new Set())
    a.ok(owned && fs.lstatSync(owned).uid === process.getuid(), "one the user owns is changeable", { owned })
    a.equal(changeableBy(top, 99999, () => new Set([path.join(tree, "mid")])), path.join(tree, "mid"), "…as is a link's folder in the middle they can write (a group's, say)")
    a.equal(changeableBy(top, 99999, () => new Set([path.join(tree, "real", "node")])), path.join(tree, "real", "node"), "…or the file itself (sticky bit or not)")
    // A link before `..`: the system follows it first (entry → safe/bridge/.. is controlled/, not safe/).
    for (const d of ["safe", "controlled", "controlled/sub", "entry"]) fs.mkdirSync(path.join(tree, d))
    fs.writeFileSync(path.join(tree, "controlled", "node"), ""); fs.writeFileSync(path.join(tree, "safe", "node"), "")
    fs.symlinkSync("../controlled/sub", path.join(tree, "safe", "bridge"))
    fs.symlinkSync("../safe/bridge/../node", path.join(tree, "entry", "node"))
    const entry = path.join(tree, "entry", "node")
    a.ok(fs.realpathSync.native(entry) === fs.realpathSync.native(path.join(tree, "controlled", "node")) && pathsOf(entry).includes(path.join(tree, "controlled", "node")) && !pathsOf(entry).includes(path.join(tree, "safe", "node")),
      "a `..` after a link applies where the link leads, as the system opens it", { paths: pathsOf(entry) })
    a.equal(changeableBy(entry, 99999, () => new Set([path.join(tree, "controlled")])), path.join(tree, "controlled"), "…so a folder the user can write there counts")
    a.equal(changeableBy(top, 99999, (ps) => new Set(ps.filter((p) => fs.lstatSync(p).isSymbolicLink()))), null, "…but not a link they can only 'write' through (its mode means nothing), nor anything they can't")

    // uninstall off a Mac (no launchd: the service is the person's own). Kept sessions never expire, so an uninstall
    // that can't reach the relay keeps what ends the link, and a later one ends it.
    if (process.platform !== "darwin") {
      const away = fs.mkdtempSync(path.join(m.home, "u-"))
      const awayDir = path.join(away, ".agent-socket", "shell")
      fs.mkdirSync(awayDir, { recursive: true })
      fs.writeFileSync(path.join(awayDir, "session.json"), JSON.stringify({ relay: "http://127.0.0.1:9", sessionId: "s", secret: "x", link: "http://127.0.0.1:9/v1/t/as_x/agents.md" }))
      fs.writeFileSync(path.join(awayDir, "shell.log"), "old log\n")
      const offline = spawnSync(process.execPath, [path.join(PKG, "bin", "agent-socket-shell.mjs"), "uninstall"], { env: { ...m.env, HOME: away }, encoding: "utf8", timeout: 20_000 })
      a.ok(/Run uninstall again/.test(offline.stdout) && fs.existsSync(path.join(awayDir, "session.json")) && !fs.existsSync(path.join(awayDir, "shell.log")),
        "uninstall that can't reach the relay keeps only session.json, to end the link later", { out: offline.stdout + offline.stderr, left: fs.readdirSync(awayDir) })
      // One on the relay directly (late's line above is slowed on purpose), stopped (machine() would start it again).
      const gone = machine(RELAY_HTTP, {})
      gone.start()
      const up = await until("a shell to uninstall", async () => { const st = await gone.status(); return st?.connected && st }, 30_000)
      gone.stop()
      await sleep(500)
      const base = `${RELAY_HTTP}/v1/t/${/\/v1\/t\/([^/]+)/.exec(up.link)[1]}`
      const done = spawnSync(process.execPath, [path.join(PKG, "bin", "agent-socket-shell.mjs"), "uninstall"], { env: gone.env, encoding: "utf8", timeout: 30_000 })
      a.ok(/Removed\. The link no longer works/.test(done.stdout) && !fs.existsSync(gone.dir), "uninstall off a Mac ends the link and removes the folder", { out: done.stdout + done.stderr })
      a.ok((await fetch(`${base}/agents.md`)).status >= 400, "…and the link answers no more")
    }
  } catch (e) {
    e.message += `\n--- shell.log ---\n${m.log().slice(-2500)}\n--- stderr ---\n${m.errors.slice(-1500)}\n${late?.errors ?? ""}`
    throw e
  } finally {
    m.stop()
    late?.stop()
    npm.close()
    proxy?.close()
    for (const x of [m, late]) if (x) fs.rmSync(x.home, { recursive: true, force: true, maxRetries: 3 })
  }
  return a
}
