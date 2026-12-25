// `sudo npx @agent-socket/shell install --user <name>`: the always-on shell for a Mac with nobody logged in, in one
// command. Root does only what needs root (writing the system daemon's file, starting it); everything else runs as the
// user, so the files, updates and the link stay theirs, as with a plain `install`. Also `status` and `uninstall`.
//
// Running as root, this reads nothing the user wrote and trusts nothing they control: programs by absolute path (not
// the admin's PATH, where the user may own Homebrew), the daemon's file built here from fixed values (the relay is in
// the user's own files, which only their process reads), what the user's side prints cleaned of control characters
// before it reaches the admin's terminal, and no Node.js the user could change.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { adminCommand, plist, stableNode } from "./service.mjs"

const out = (s = "") => process.stdout.write(s + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (bin, args, opts = {}) => spawnSync(bin, args, { encoding: "utf8", ...opts })
const launchctl = (...a) => run("/bin/launchctl", a)
// The user's side prints it: no escape sequences (or any other control character) reach the admin's terminal.
export const clean = (s) => String(s ?? "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")

function homeOf(user) {
  const r = run("/usr/bin/dscl", [".", "-read", `/Users/${user}`, "NFSHomeDirectory"])
  // dscl puts a value with spaces on the next line.
  const home = /NFSHomeDirectory:\s*\n?\s*(\/.*?)\s*$/m.exec(r.stdout ?? "")?.[1]
  if (r.status !== 0 || !home) throw new Error(`no user ${user} on this Mac`)
  if (!fs.existsSync(home)) throw new Error(`${user} has no home folder yet (${home}): log in as ${user} once, or run sudo createhomedir -c -u ${user}`)
  return home
}

// Every path whose change would change what `file` runs: each folder from /, each link on the way and every hop it
// points to (relative or not, chains too), then the file it ends at. Walked one name at a time as the system does: a
// link is followed before a `..` after it applies, so nothing is collapsed in advance.
export function pathsOf(file) {
  const seen = new Set(["/"])
  let cur = "/", parts = (file.startsWith("/") ? file : `${process.cwd()}/${file}`).split("/").filter(Boolean), hops = 0
  while (parts.length) {
    const part = parts.shift()
    if (part === ".") continue
    if (part === "..") { cur = path.dirname(cur); continue }
    const next = cur === "/" ? `/${part}` : `${cur}/${part}`
    seen.add(next)
    if (!fs.lstatSync(next).isSymbolicLink()) { cur = next; continue }
    if (++hops > 40) throw new Error(`too many links on the way to ${file}`)
    const target = fs.readlinkSync(next)
    parts = [...target.split("/").filter(Boolean), ...parts]
    if (target.startsWith("/")) cur = "/"
  }
  return [...seen]
}

// The first of those the user could change: one they own, or one they can write. The system answers the second, as
// them (`writable(paths)`, run as the user: groups, ACLs and the rest are its rules, not ours). A link's own mode
// means nothing; its owner, its folder and its target count.
export function changeableBy(file, uid, writable) {
  const paths = pathsOf(file), canWrite = writable(paths)
  return paths.find((p) => fs.lstatSync(p).uid === uid || (!fs.lstatSync(p).isSymbolicLink() && canWrite.has(p))) ?? null
}

export async function asAdmin(cmd, { user, relayArgs, pkg }) {
  if (process.platform !== "darwin") throw new Error("sudo and --user set up macOS's launchd. On Linux, run `npx -y @agent-socket/shell@latest serve` as that user under your own service manager.")
  if (!user || user === "root") throw new Error(`name the user it runs as (not root): ${adminCommand("install", "<name>")}`)
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user)) throw new Error(`not a user name: ${user}`)
  const label = `dev.agentsocket.shell.${user}`, daemon = `/Library/LaunchDaemons/${label}.plist`
  const stopDaemon = async () => {
    launchctl("bootout", `system/${label}`)
    for (let i = 0; i < 40 && launchctl("print", `system/${label}`).status === 0; i++) await sleep(250)
  }
  // Stopping needs nothing of the user's (not their home, not even the account): it happens before anything that can
  // fail.
  const had = fs.existsSync(daemon)
  if (cmd === "uninstall") {
    await stopDaemon()
    fs.rmSync(daemon, { force: true })
  }
  let home
  try { home = homeOf(user) } catch (e) { throw cmd === "uninstall" && had ? new Error(`The daemon is stopped and removed. ${e.message}, so the link wasn't ended here.`) : e }
  const uid = Number(run("/usr/bin/id", ["-u", user]).stdout.trim())
  if (!Number.isInteger(uid)) throw new Error(`no user ${user} on this Mac`)
  if (uid === 0) throw new Error(`${user} is root: name a user that isn't`)
  const shellLog = path.join(home, ".agent-socket", "shell", "shell.log")

  if (cmd === "status" && !fs.existsSync(daemon)) {
    out(`Not set up for ${user}: ${adminCommand("install", user)}`)
    process.exitCode = 1
    return
  }
  // The user runs this same Node, now and from boot (the daemon's file names it): one they can run, and can't change
  // (root runs it too, the next time an admin runs this).
  const node = stableNode(process.execPath)
  // As the user: which of these can they write? (It also tells whether they can run this Node at all.)
  const asked = run("/usr/bin/sudo", ["-u", user, "-H", node, "-e", "const fs = require('fs'); for (const p of process.argv.slice(1)) { try { fs.accessSync(p, fs.constants.W_OK); console.log(p) } catch {} }", ...pathsOf(node)], { cwd: home })
  if (asked.status !== 0)
    throw new Error(`${user} can't run ${node} (it's in a folder only you can open). Install Node.js where every user can run it (nodejs.org's installer), then run this again with that npx.${cmd === "uninstall" ? ` The daemon is stopped; to end the link, run as ${user}: npx @agent-socket/shell@latest uninstall` : ""}`)
  const theirs = changeableBy(node, uid, () => new Set(asked.stdout.split("\n").filter(Boolean)))
  if (theirs) throw new Error(`${user} can change ${theirs}, so anything running as ${user} could change the Node.js that runs here as root. Run this with a Node.js only an admin can change (nodejs.org's installer puts one in /usr/local).${cmd === "uninstall" ? ` The daemon is stopped; to end the link, run as ${user}: npx @agent-socket/shell@latest uninstall` : ""}`)

  // npx put this package in root's cache, which the user can't read: they run a copy they can. In /private/tmp, not
  // os.tmpdir() (under `sudo -E` that is the admin's own folder, which the user can't enter).
  const copy = fs.mkdtempSync("/private/tmp/agent-socket-shell-")
  try {
    fs.cpSync(pkg, copy, { recursive: true })
    run("/bin/chmod", ["-R", "a+rX", copy])
    // sudo may reset PATH; the shell keeps the one it's installed with for the agents' commands.
    const PATH = [...new Set([path.dirname(node), ...(process.env.PATH ?? "").split(":")])].filter(Boolean).join(":")
    const asUser = (args) => run("/usr/bin/sudo", ["-u", user, "-H", "/usr/bin/env", `PATH=${PATH}`, node, path.join(copy, "bin", "agent-socket-shell.mjs"), ...args],
      { cwd: home, stdio: ["ignore", "pipe", "pipe"] })
    const show = (r) => {
      if (r.stdout) process.stdout.write(clean(r.stdout).replace(/\n?$/, "\n"))
      if (r.stderr) process.stderr.write(clean(r.stderr).replace(/\n?$/, "\n"))
      return r.status ?? 1
    }

    if (cmd === "status") { process.exitCode = show(asUser(["status"])); return }
    if (cmd === "uninstall") { process.exitCode = show(asUser(["uninstall"])); return }

    // install: the user's part (files, version; it also removes a desktop agent from an earlier plain install),
    // then root's (the daemon's file, written here, and starting it).
    if (/is a member/.test(run("/usr/bin/dsmemberutil", ["checkmembership", "-U", user, "-G", "admin"]).stdout ?? ""))
      out(`Note: ${user} is an admin of this Mac, so whoever has the link can likely do what an admin can. For agents, a standard account is safer.\n`)
    if (show(asUser(["install", "--for-admin", ...relayArgs])) !== 0) throw new Error(`setting it up as ${user} didn't finish (see above)`)
    // Root writes the daemon's file itself: one the user wrote could leave out UserName and run as root.
    const tmp = `${daemon}.new-${process.pid}`
    try {
      fs.writeFileSync(tmp, plist(null, true, { user, home }), { mode: 0o644, flag: "wx" })
      fs.renameSync(tmp, daemon)
    } finally { fs.rmSync(tmp, { force: true }) }
    // A desktop agent from an earlier plain install, still loaded in the user's login session, would hold the shell's
    // socket: the daemon would refuse to start and this would read the old one's status. Root can stop it there.
    launchctl("bootout", `gui/${uid}/dev.agentsocket.shell`)
    await stopDaemon()
    let started = { status: 1 }
    for (let i = 0; i < 5 && started.status !== 0; i++) { if (i) await sleep(1000); started = launchctl("bootstrap", "system", daemon) }
    if (started.status !== 0) throw new Error(`launchd wouldn't start it: ${(started.stderr || started.stdout).trim()}`)
    let link = null
    for (let i = 0; i < 40 && !link; i++) {
      await sleep(i ? 1000 : 2000)
      // Connected, not just running: a reinstall's status shows the saved link before it reconnects.
      const st = asUser(["status"]).stdout ?? ""
      const found = /^On · /m.test(st) ? /^Link: (\S+)/m.exec(st)?.[1] : undefined
      if (found && /^https?:\/\/[\x21-\x7e]+$/.test(found)) link = found
    }
    if (!link) throw new Error(`it runs, but hasn't connected yet. It keeps trying. See ${shellLog}`)
    out(`agent-socket shell is on for ${user}: it starts at boot with nobody logged in, comes back after a crash, and updates itself.`)
    out(`\nLink:\n  ${link}\n\nPaste it into your agents' chats. Whoever has it can run any command on this Mac as ${user}, without asking anyone.`)
    out(`Every command is in ${shellLog}. To stop it and end the link: ${adminCommand("uninstall", user)}`)
  } finally {
    fs.rmSync(copy, { recursive: true, force: true })
  }
}
