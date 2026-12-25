// `install`, `status` and `uninstall`: the always-on shell on a Mac. With someone logged in to the desktop it is a
// launchd agent in that session. With nobody logged in (a Mac VM run for agents) launchd only starts it as a system
// daemon that runs as this user, from boot: that needs an admin once (one sudo command), and nothing else changes
// (the files, updates and the link stay in this user's home).

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DIR, LOG, ask, at, readJson } from "./files.mjs"
import { endSession } from "./sdk/index.js"
import { placeVersion, switchTo } from "./update.mjs"

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const LABEL = "dev.agentsocket.shell"
const PLIST = path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`)
const DOMAIN = `gui/${process.getuid?.()}`
const USER = os.userInfo().username
const DAEMON_LABEL = `${LABEL}.${USER}`
const DAEMON_PLIST = `/Library/LaunchDaemons/${DAEMON_LABEL}.plist`
const DAEMON_FILE = at(`${DAEMON_LABEL}.plist`)   // the daemon's file, ready for an admin to put in place
// The admin's command names a relay other than the default, so a private relay isn't lost on the way.
// The admin pastes it into a shell, so anything beyond plain URL characters is single-quoted.
const shellArg = (s) => /^[A-Za-z0-9._~:\/@%+=,-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`
const relayFlag = (relay) => relay && relay !== "https://agentsocket.dev" ? ` --relay ${shellArg(relay)}` : ""
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const out = (s = "") => process.stdout.write(s + "\n")
const cmd = (bin, ...args) => { const r = spawnSync(bin, args, { encoding: "utf8" }); return { ok: r.status === 0, text: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() } }
const launchctl = (...args) => cmd("launchctl", ...args)
// An agent may run these through the very link they restart, which closes their output.
const surviveClosedOutput = () => { for (const s of [process.stdout, process.stderr]) s.on("error", () => {}) }
const macOnly = () => {
  if (process.platform !== "darwin") throw new Error("this sets up macOS's launchd. On Linux, run `npx -y @agent-socket/shell@latest serve` under your own service manager (a systemd user service, for example).")
}

// Homebrew's node lives in a folder named after its version, which an upgrade deletes; `opt` follows it.
export function stableNode(execPath) {
  const m = /^(.*)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/.exec(execPath)
  return m && fs.existsSync(`${m[1]}/opt/${m[2]}/bin/node`) ? `${m[1]}/opt/${m[2]}/bin/node` : execPath
}
// PATH as it is now, without what npx and npm add for their own run.
const cleanPath = () => [...new Set((process.env.PATH ?? "").split(":"))].filter((p) => p && !/\/node_modules\/\.bin$|\/node-gyp-bin$/.test(p)).join(":")
const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")

// daemon: a system daemon running as `user` (nobody logged in), with the home a login would give it. Root builds
// the daemon's file with this itself (admin.mjs): it never copies one the user wrote. Its output goes to /dev/null:
// launchd may open those files as root, and a path in the user's home could be a link to anywhere. The shell keeps
// its own log (shell.log), written as the user.
export function plist(relay, daemon = false, { user = USER, home = os.homedir() } = {}) {
  const dir = path.join(home, ".agent-socket", "shell")
  const args = [stableNode(process.execPath), path.join(dir, "launch.mjs"), relay]
  const asUser = daemon ? `
  <key>UserName</key><string>${xml(user)}</string>
  <key>EnvironmentVariables</key><dict><key>HOME</key><string>${xml(home)}</string><key>USER</key><string>${xml(user)}</string></dict>` : ""
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${daemon ? `${LABEL}.${user}` : LABEL}</string>${asUser}
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <!-- What an agent left running (a dev server) outlives a restart of the shell. -->
  <key>AbandonProcessGroup</key><true/>
  <!-- Without it launchd slows down everything the agents run. -->
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(daemon ? "/dev/null" : path.join(dir, "launchd.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(daemon ? "/dev/null" : path.join(dir, "launchd.log"))}</string>
</dict></plist>
`
}

async function stop() {
  launchctl("bootout", `${DOMAIN}/${LABEL}`)
  for (let i = 0; i < 40 && launchctl("print", `${DOMAIN}/${LABEL}`).ok; i++) await sleep(250)
}

// What would keep an unattended Mac offline after a restart.
function notes() {
  const list = []
  if (cmd("defaults", "read", "/Library/Preferences/com.apple.loginwindow", "autoLoginUser").text !== os.userInfo().username) {
    list.push(`After a restart it starts once ${os.userInfo().username} logs in. If nobody will be there, turn on automatic login: System Settings → Users & Groups.`
      + (/is On/.test(cmd("fdesetup", "status").text) ? " FileVault is on, and automatic login needs it off." : ""))
  }
  if (/^\s*sleep\s+[1-9]/m.test(cmd("pmset", "-g").text)) list.push("This Mac goes to sleep when idle, and the link doesn't answer while it sleeps: System Settings → Energy.")
  list.push(`For screenshots, controlling apps, or files macOS protects, allow this program under Privacy & Security: ${stableNode(process.execPath)}`)
  return list
}

// forAdmin: run by `sudo … install --user` (admin.mjs), which puts the daemon in place itself.
export async function install({ relay, relayGiven, version, forAdmin = false }) {
  macOnly()
  surviveClosedOutput()
  const saved = readJson("session.json"), up = await ask("status")
  if (!relayGiven) relay = up?.relay ?? saved?.relay ?? relay
  if (up && up.relay !== relay) throw new Error(`it is installed with the relay ${up.relay}: run uninstall first, which ends its link.`)

  fs.mkdirSync(at("versions"), { recursive: true, mode: 0o700 })
  const tmp = at("versions", `.new-${process.pid}`)
  fs.cpSync(PKG, tmp, { recursive: true })
  placeVersion(tmp, version)
  fs.copyFileSync(path.join(PKG, "lib", "launch.mjs"), at("launch.new"))
  fs.renameSync(at("launch.new"), at("launch.mjs"))
  switchTo(version, { path: cleanPath() })

  // Nobody logged in to the desktop (or it was installed that way before): a system daemon, put in place by an admin.
  if (forAdmin || fs.existsSync(DAEMON_PLIST) || !launchctl("print", DOMAIN).ok) {
    fs.writeFileSync(DAEMON_FILE, plist(relay, true))
    if (forAdmin) {
      // A desktop agent from an earlier plain install would start a second copy at each login.
      if (fs.existsSync(PLIST)) { fs.rmSync(PLIST, { force: true }); await stop() }
      return out(`Set up as ${USER} (version ${version}); starting it as a system daemon.`)
    }
    const placed = fs.existsSync(DAEMON_PLIST) && fs.readFileSync(DAEMON_PLIST, "utf8")
    if (up && placed === plist(relay, true)) {
      await ask("restart")
      out(`agent-socket shell ${version} is in place. The running one (${up.version}) switches to it when no command runs.`)
      out(`The link stays the same:\n  ${up.link ?? saved?.link}`)
      return
    }
    out(`agent-socket shell ${version} is ready. Nobody is logged in to this Mac's desktop, so it runs as a system daemon`)
    out(`as ${USER}, from boot, with no login. That needs an admin once. Ask one to run:\n`)
    out(`  sudo npx -y @agent-socket/shell@latest install --user ${USER}${relayFlag(relay)}\n`)
    out("Then the link: npx @agent-socket/shell@latest status")
    out(`Whoever has the link can run any command on this Mac as ${USER}, without asking anyone. Updates need no admin.`)
    return
  }
  const before = fs.existsSync(PLIST) && fs.readFileSync(PLIST, "utf8")
  fs.mkdirSync(path.dirname(PLIST), { recursive: true })
  fs.writeFileSync(PLIST, plist(relay))

  // launchd reads a changed file (another Node.js) only when the job is loaded again. Otherwise the job isn't
  // stopped here: this may be running through its own link, next to other agents' commands.
  if (up && before === plist(relay)) {
    await ask("restart")
    out(`agent-socket shell ${version} is in place. The running one (${up.version}) switches to it when no command runs.`)
    out(`The link stays the same:\n  ${up.link ?? saved?.link}`)
    return
  }
  await stop()
  launchctl("enable", `${DOMAIN}/${LABEL}`)
  let started = { ok: false }
  for (let i = 0; i < 5 && !started.ok; i++) { if (i) await sleep(1000); started = launchctl("bootstrap", DOMAIN, PLIST) }
  if (!started.ok) {
    out(`Installed, and it starts the next time ${os.userInfo().username} logs in to this Mac's desktop. macOS wouldn't start it now (nobody logged in there?): ${started.text}`)
    out("Then see the link with: npx @agent-socket/shell status")
    return
  }
  let now = null
  for (let i = 0; i < 60 && !now?.connected; i++) { await sleep(500); now = await ask("status") }
  if (!now?.connected) throw new Error(`installed, but it hasn't connected to ${relay} yet. It keeps trying. See ${LOG} and ${at("launchd.log")}`)
  out(`agent-socket shell ${version} is on, and stays on: it starts when you log in, comes back after a crash, and updates itself.`)
  out(`\nLink:\n  ${now.link}\n\nPaste it into your agents' chats. Whoever has it can run any command on this Mac as ${os.userInfo().username}, without asking you.`)
  out(`Every command is in ${LOG}\n`)
  for (const n of notes()) out(`· ${n}`)
}

export async function status() {
  const s = await ask("status"), kept = readJson("session.json")
  if (s) {
    out(`${s.connected ? "On" : "On, but not connected: it keeps trying"} · version ${s.version} · ${s.running} running${s.restarting ? " · restarts when they end" : ""}`)
    if (s.link) out(`Link: ${s.link}`)
  } else if (fs.existsSync(DAEMON_FILE) && !fs.existsSync(DAEMON_PLIST)) {
    out("Ready, but not running: an admin still has to start it (nobody logged in to this Mac's desktop). The command:")
    // Read back from the plist: undo xml()'s escaping.
    const prepared = /<string>(https?:\/\/[^<]+)<\/string><\/array>/.exec(fs.readFileSync(DAEMON_FILE, "utf8"))?.[1]?.replace(/&lt;/g, "<").replace(/&amp;/g, "&")
    out(`  sudo npx -y @agent-socket/shell@latest install --user ${USER}${relayFlag(prepared)}`)
  } else if (fs.existsSync(at("state.json"))) {
    out("Installed, but not running.")
    const node = /<array><string>([^<]*)/.exec(fs.existsSync(PLIST) ? fs.readFileSync(PLIST, "utf8") : "")?.[1]
    if (node && !fs.existsSync(node)) out(`Its Node.js is gone (${node}): run install again.`)
    else out(`See ${at("launchd.log")}, or run install again: the link stays the same.`)
    if (kept?.link) out(`Its last link: ${kept.link}`)
  } else return out("Not installed: npx @agent-socket/shell install")
  out(`Log: ${LOG}`)
}

export async function uninstall() {
  surviveClosedOutput()
  const mac = process.platform === "darwin"
  const saved = readJson("session.json")
  // A system daemon would start it again at once: an admin removes it first, then this ends the link.
  if (mac && fs.existsSync(DAEMON_PLIST)) {
    out(`A system daemon runs it, and only an admin can stop that. Ask one to run:\n\n  sudo npx -y @agent-socket/shell@latest uninstall --user ${USER}\n`)
    out("That stops it, ends the link and removes the rest.")
    process.exitCode = 1
    return
  }
  if (mac) {
    fs.rmSync(PLIST, { force: true })
    await stop()
  }
  const ended = saved?.secret ? await endSession({ baseUrl: saved.relay, sessionId: saved.sessionId, secret: saved.secret }) : true
  if (ended) fs.rmSync(DIR, { recursive: true, force: true })
  // The relay couldn't be told: keep only what ends the link (kept sessions never expire), so a later uninstall can.
  else for (const f of fs.readdirSync(DIR)) if (f !== "session.json") fs.rmSync(path.join(DIR, f), { recursive: true, force: true })
  const service = mac ? "" : " Stop the service that runs `serve` too (systemd, for example)."
  out(ended ? `Removed. The link no longer works.${service}` : `Removed, but the relay couldn't be told, so the link stays (it says "offline"). Run uninstall again when this machine is online to end it.${service}`)
}
