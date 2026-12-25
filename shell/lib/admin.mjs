// `sudo npx @agent-socket/shell install --user <name>`: the always-on shell for a Mac with nobody logged in, in one
// command. Root does only what needs root (the system daemon's file, starting it); everything else runs as the user,
// so the files, updates and the link stay theirs, as with a plain `install`. Also `status` and `uninstall`.

import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { plist } from "./service.mjs"

const out = (s = "") => process.stdout.write(s + "\n")
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function homeOf(user) {
  const r = spawnSync("dscl", [".", "-read", `/Users/${user}`, "NFSHomeDirectory"], { encoding: "utf8" })
  const home = /NFSHomeDirectory:\s*(\S+)/.exec(r.stdout ?? "")?.[1]
  if (r.status !== 0 || !home) throw new Error(`no user ${user} on this Mac`)
  return home
}

export async function asAdmin(cmd, { user, relay, relayArgs, pkg }) {
  if (process.platform !== "darwin") throw new Error("sudo and --user set up macOS's launchd. On Linux, run `npx -y @agent-socket/shell@latest serve` as that user under your own service manager.")
  if (!user || user === "root") throw new Error("name the user it runs as: sudo npx @agent-socket/shell install --user <name> (not root)")
  if (!/^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/.test(user)) throw new Error(`not a user name: ${user}`)
  const home = homeOf(user)
  const label = `dev.agentsocket.shell.${user}`, daemon = `/Library/LaunchDaemons/${label}.plist`

  // npx put this package in root's cache, which the user can't read: they run a copy they can.
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), "agent-socket-shell-"))
  try {
    fs.cpSync(pkg, copy, { recursive: true })
    spawnSync("chmod", ["-R", "a+rX", copy])
    // sudo may reset PATH; the shell keeps the one it's installed with for the agents' commands.
    const PATH = [...new Set([path.dirname(process.execPath), ...(process.env.PATH ?? "").split(":")])].filter(Boolean).join(":")
    const asUser = (args, capture = false) => spawnSync("sudo", ["-u", user, "-H", "env", `PATH=${PATH}`, process.execPath, path.join(copy, "bin", "agent-socket-shell.mjs"), ...args],
      { cwd: home, encoding: "utf8", stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit" })
    const launchctl = (...a) => spawnSync("launchctl", a, { encoding: "utf8" })

    if (cmd === "status") { process.exitCode = asUser(["status"]).status ?? 1; return }

    if (cmd === "uninstall") {
      launchctl("bootout", `system/${label}`)
      fs.rmSync(daemon, { force: true })
      process.exitCode = asUser(["uninstall"]).status ?? 1
      return
    }

    // install: the user's part (files, version, the daemon's file), then root's (put it in place, start it).
    const r = asUser(["install", "--for-admin", ...relayArgs])
    if (r.status !== 0) throw new Error(`setting it up as ${user} didn't finish (see above)`)
    // The relay a reinstall keeps (as a plain install does) unless --relay names one: a URL, nothing more.
    if (!relayArgs.length) {
      try {
        const kept = JSON.parse(fs.readFileSync(path.join(home, ".agent-socket", "shell", "session.json"), "utf8")).relay
        if (typeof kept === "string" && /^https?:\/\/[A-Za-z0-9.:-]+\/?$/.test(kept)) relay = kept.replace(/\/$/, "")
      } catch {}
    }
    // Root writes the daemon's file itself: one the user wrote could leave out UserName and run as root.
    const tmp = `${daemon}.new-${process.pid}`
    fs.writeFileSync(tmp, plist(relay, true, { user, home }), { mode: 0o644, flag: "wx" })
    fs.renameSync(tmp, daemon)
    launchctl("bootout", `system/${label}`)
    const started = launchctl("bootstrap", "system", daemon)
    if (started.status !== 0) throw new Error(`launchd wouldn't start it: ${(started.stderr || started.stdout).trim()}`)
    let link = null, text = ""
    for (let i = 0; i < 40 && !link; i++) {
      await sleep(i ? 1000 : 2000)
      text = asUser(["status"], true).stdout ?? ""
      link = /^Link: (\S+)/m.exec(text)?.[1] ?? null
    }
    if (!link) throw new Error(`it runs, but hasn't connected yet. It keeps trying. See ${path.join(home, ".agent-socket", "shell", "shell.log")}`)
    out(`agent-socket shell is on for ${user}: it starts at boot with nobody logged in, comes back after a crash, and updates itself.`)
    out(`\nLink:\n  ${link}\n\nPaste it into your agents' chats. Whoever has it can run any command on this Mac as ${user}, without asking anyone.`)
    out(`Every command is in ${path.join(home, ".agent-socket", "shell", "shell.log")}. To stop it and end the link: sudo npx @agent-socket/shell uninstall --user ${user}`)
  } finally {
    fs.rmSync(copy, { recursive: true, force: true })
  }
}
