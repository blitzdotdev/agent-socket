// `sudo npx @agent-socket/shell install --user <name>`: the always-on shell for a Mac with nobody logged in, in one
// command. Root does only what needs root (writing the system daemon's file, starting it); everything else runs as the
// user, so the files, updates and the link stay theirs, as with a plain `install`. Also `status` and `uninstall`.
//
// Running as root, this trusts nothing the user controls: programs by absolute path (not the admin's PATH, where the
// user may own Homebrew), the daemon's file built here (not the user's copy), and the user's session.json read without
// following links, as a small plain file.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { plist, stableNode } from "./service.mjs"

const out = (s = "") => process.stdout.write(s + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (bin, args, opts = {}) => spawnSync(bin, args, { encoding: "utf8", ...opts })
const launchctl = (...a) => run("/bin/launchctl", a)

function homeOf(user) {
  const r = run("/usr/bin/dscl", [".", "-read", `/Users/${user}`, "NFSHomeDirectory"])
  // dscl puts a value with spaces on the next line.
  const home = /NFSHomeDirectory:\s*\n?\s*(\/.*?)\s*$/m.exec(r.stdout ?? "")?.[1]
  if (r.status !== 0 || !home) throw new Error(`no user ${user} on this Mac`)
  return home
}

// The relay the user's shell already uses: their file, so read as a plain small file, links not followed.
function keptRelay(home) {
  let fd
  try {
    fd = fs.openSync(path.join(home, ".agent-socket", "shell", "session.json"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    const st = fs.fstatSync(fd)
    if (!st.isFile() || st.size > 65536) return null
    const relay = JSON.parse(fs.readFileSync(fd, "utf8")).relay
    if (typeof relay !== "string") return null
    // A URL and nothing more: http(s), no credentials, query or fragment (IPv6 hosts like http://[::1]:8787 too).
    // Returned as saved, not re-serialized: serve resumes the kept session only for the exact same string.
    const u = new URL(relay)
    if (!/^https?:$/.test(u.protocol) || u.username || u.password || u.search || u.hash || /[\s<>"'`]/.test(relay)) return null
    return relay
  } catch { return null } finally { if (fd !== undefined) fs.closeSync(fd) }
}

export async function asAdmin(cmd, { user, relay, relayArgs, pkg }) {
  if (process.platform !== "darwin") throw new Error("sudo and --user set up macOS's launchd. On Linux, run `npx -y @agent-socket/shell@latest serve` as that user under your own service manager.")
  if (!user || user === "root") throw new Error("name the user it runs as: sudo npx @agent-socket/shell install --user <name> (not root)")
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user)) throw new Error(`not a user name: ${user}`)
  const home = homeOf(user)
  const label = `dev.agentsocket.shell.${user}`, daemon = `/Library/LaunchDaemons/${label}.plist`
  const shellLog = path.join(home, ".agent-socket", "shell", "shell.log")

  // npx put this package in root's cache, which the user can't read: they run a copy they can. In /private/tmp, not
  // os.tmpdir() (under `sudo -E` that is the admin's own folder, which the user can't enter).
  const copy = fs.mkdtempSync("/private/tmp/agent-socket-shell-")
  try {
    fs.cpSync(pkg, copy, { recursive: true })
    run("/bin/chmod", ["-R", "a+rX", copy])
    // sudo may reset PATH; the shell keeps the one it's installed with for the agents' commands.
    const PATH = [...new Set([path.dirname(process.execPath), ...(process.env.PATH ?? "").split(":")])].filter(Boolean).join(":")
    // The user runs this same Node, now and from boot: it has to be one they can run (not in the admin's private
    // home, as nvm puts it).
    const node = stableNode(process.execPath)
    if (run("/usr/bin/sudo", ["-u", user, "-H", node, "-e", ""]).status !== 0)
      throw new Error(`${user} can't run ${node} (it's in a folder only you can open). Install Node where every user can run it (nodejs.org's installer or Homebrew), then run this again with that npx.`)
    const asUser = (args, capture = false) => run("/usr/bin/sudo", ["-u", user, "-H", "/usr/bin/env", `PATH=${PATH}`, process.execPath, path.join(copy, "bin", "agent-socket-shell.mjs"), ...args],
      { cwd: home, stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" })
    const stopDaemon = async () => {
      launchctl("bootout", `system/${label}`)
      for (let i = 0; i < 40 && launchctl("print", `system/${label}`).status === 0; i++) await sleep(250)
    }

    if (cmd === "status") { process.exitCode = asUser(["status"]).status ?? 1; return }

    if (cmd === "uninstall") {
      await stopDaemon()
      fs.rmSync(daemon, { force: true })
      process.exitCode = asUser(["uninstall"]).status ?? 1
      return
    }

    // install: the user's part (files, version; it also removes a desktop agent from an earlier plain install),
    // then root's (the daemon's file, written here, and starting it).
    const r = asUser(["install", "--for-admin", ...relayArgs])
    if (r.status !== 0) throw new Error(`setting it up as ${user} didn't finish (see above)`)
    if (!relayArgs.length) relay = keptRelay(home) ?? relay
    // Root writes the daemon's file itself: one the user wrote could leave out UserName and run as root.
    const tmp = `${daemon}.new-${process.pid}`
    try {
      fs.writeFileSync(tmp, plist(relay, true, { user, home }), { mode: 0o644, flag: "wx" })
      fs.renameSync(tmp, daemon)
    } finally { fs.rmSync(tmp, { force: true }) }
    // A desktop agent from an earlier plain install, still loaded in the user's login session, would hold the shell's
    // socket: the daemon would refuse to start and this would read the old one's status. Root can stop it there.
    const uid = run("/usr/bin/id", ["-u", user]).stdout.trim()
    if (/^\d+$/.test(uid)) launchctl("bootout", `gui/${uid}/dev.agentsocket.shell`)
    await stopDaemon()
    let started = { status: 1 }
    for (let i = 0; i < 5 && started.status !== 0; i++) { if (i) await sleep(1000); started = launchctl("bootstrap", "system", daemon) }
    if (started.status !== 0) throw new Error(`launchd wouldn't start it: ${(started.stderr || started.stdout).trim()}`)
    let link = null
    for (let i = 0; i < 40 && !link; i++) {
      await sleep(i ? 1000 : 2000)
      // Connected, not just running: a reinstall's status shows the saved link before it reconnects.
      const st = asUser(["status"], true).stdout ?? ""
      const found = /^On · /m.test(st) ? /^Link: (\S+)/m.exec(st)?.[1] : undefined
      // The user's process printed it: keep it to a plain URL, nothing that could move the admin's terminal.
      if (found && /^https?:\/\/[\x21-\x7e]+$/.test(found)) link = found
    }
    if (!link) throw new Error(`it runs, but hasn't connected yet. It keeps trying. See ${shellLog}`)
    out(`agent-socket shell is on for ${user}: it starts at boot with nobody logged in, comes back after a crash, and updates itself.`)
    out(`\nLink:\n  ${link}\n\nPaste it into your agents' chats. Whoever has it can run any command on this Mac as ${user}, without asking anyone.`)
    out(`Every command is in ${shellLog}. To stop it and end the link: sudo npx @agent-socket/shell uninstall --user ${user}`)
  } finally {
    fs.rmSync(copy, { recursive: true, force: true })
  }
}
