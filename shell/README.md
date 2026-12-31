# Shell

Let an agent anywhere (a cloud Claude session, a chat with a code sandbox, anything that can make HTTPS calls) run shell commands on your machine through an agent-socket link. **Every command shows up in your terminal first, and runs only when you press Enter.** No agent installed on your machine, no SSH, and no copy-pasting commands and output between the chat and a terminal. For a machine that belongs to your agents, it can also be [always on](#always-on-mac).

```bash
npx @agent-socket/shell
```

It prints a link and copies it to the clipboard. Paste it into the agent's chat and say what you want ("my disk is almost full, find what's using it and help me clean up"). Each command the agent sends waits in the terminal:

```
── 2 · 14:02:11 ──────────────────────────────
why: remove the old Xcode build products (31 GB)
$ rm -rf ~/Library/Developer/Xcode/DerivedData
Enter run · n refuse · e edit and run · a auto · q end
```

| Key | |
|---|---|
| Enter | Run it. The output shows here and goes back to the agent. |
| `n` | Refuse it. You can type a note, and it goes to the agent ("keep that, look at Docker instead"). |
| `e` | Edit it, then run what you typed. The agent is told what actually ran. |
| `a` | Auto: from now on commands run as they arrive, still shown here. `s` (between commands) goes back to step. |
| `+` | Add 30 minutes to the session. The link stays the same. |
| `q`, Ctrl-C at the prompt | End the session. The link stops working at once. |
| Ctrl-C while a command runs | Stop that command, as in any terminal. The session goes on. |

The link lasts 60 minutes (`--for 2h`, `--for none`; `+` adds 30 minutes while it runs). `--relay URL` uses a self-hosted relay. Needs Node.js 22 or newer, on macOS or Linux.

## Always on (Mac)

For a machine you give to agents, such as a Mac VM: install it once and leave it.

```bash
npx @agent-socket/shell@latest install     # prints the link
npx @agent-socket/shell@latest status      # link, version, log
npx @agent-socket/shell@latest uninstall   # stops it and ends the link
```

**A Mac nobody logs in to** (a Mac VM run for agents), as an admin, once:

```bash
cd ~ && sudo npx -y @agent-socket/shell@latest install --user <name>     # prints the link
cd ~ && sudo npx -y @agent-socket/shell@latest uninstall --user <name>   # stops it and ends the link
```

It runs as `<name>` from boot, with no login, as a system daemon; root only puts that in place, and the files, updates and the link stay `<name>`'s. A plain `install` on such a Mac prepares it and prints this command for an admin.

- Run it from your own folder (`cd ~`): `npx` as root uses packages and settings it finds in the folder it runs in, and `<name>` may be able to write the one you are in.
- Use a Node.js that `<name>` can't change, such as the one nodejs.org's installer puts in `/usr/local`. Root runs it, so a Homebrew that `<name>` owns would let the agents change what runs as root; it stops if so.
- Make `<name>` a standard account. If it is an admin, whoever has the link can likely do what an admin can; it says so.
- The daemon has no desktop session: screenshots, controlling apps and the Xcode simulator don't work there. For those, use automatic login and a plain `install` (below).

**Commands then run as they arrive, and nobody is asked.** Whoever has the link can do anything you can do on that Mac, for as long as it is installed. Don't install it on a computer with accounts or files the agents shouldn't reach.

- It starts when you log in, comes back after a crash, and checks npm for a new version every hour. It switches when no command is running (after a day of waiting, anyway), and goes back to the version before if the new one doesn't connect.
- The link stays the same until you run `uninstall`, however long the Mac is off.
- Several commands run at once, so agents can share the machine. They get no input: `sudo` can't ask for a password.
- Every command is logged with its reason and how it ended, not its output, in `~/.agent-socket/shell/shell.log` (kept to about 20 MB).
- What an agent leaves running (`npm run dev > log 2>&1 &`) keeps running when the shell restarts.

For a Mac nobody sits at, with apps on its screen (with no screen work, the sudo setup above is simpler):

- Turn on automatic login (System Settings → Users & Groups), which needs FileVault off. A plain `install` then runs in the desktop session, where Xcode, the simulator and other apps work. Run it from that session, not over SSH while nobody is logged in (then it asks for an admin, as above).
- Stop the Mac from sleeping (System Settings → Energy).
- For screenshots, controlling apps or protected files, allow the `node` that `install` names under Privacy & Security. After a Homebrew upgrade of Node.js you may have to allow it again.

### What you can set

| | |
|---|---|
| `install`, `status`, `uninstall` | Everything above. `install` has no other options: the link, the restarts and the updates are always on. |
| `--relay URL` | A self-hosted relay, for `install`, `serve` and the terminal mode. Also `AGENT_SOCKET_URL`. |
| `--for 2h`, `--for none` | The terminal mode's timer. The always-on shell has none. |
| `serve` | The same shell without launchd, for your own service manager. It doesn't update itself. |
| `x-timeout`, `x-cwd` | Set by the agent for each command: its time limit in seconds (300 by default) and its folder. |

`install` again to switch to the version you run it from, or to pick up a changed `PATH` or Node.js; the link stays the same.

On Linux, run `npx -y @agent-socket/shell@latest serve` under your own service manager, set to restart it (with systemd, `Restart=always`, and `KillMode=process` so that what agents left running survives). It keeps its link and log the same way. It doesn't update itself: each start gets the latest version. To end its link, stop the service and run `npx @agent-socket/shell@latest uninstall`.

## How commands run

This is about the terminal mode; the always-on one is above.

- Each command runs in a fresh `$SHELL -c`, as you, with your environment, starting in the folder you started the CLI in (or the `cwd` the agent asks for).
- The terminal is the command's while it runs: `sudo` asks you for your password here, and so does anything else that prompts.
- A command times out after 300 s unless the agent asks for another limit; a timeout stops it and everything it started.
- As in a terminal, Ctrl-C doesn't stop a command's background jobs (`cmd &`). They keep running after the command returns, and their output isn't captured.
- A single output line longer than 2,000 characters (a base64 image, minified JSON) is cut on screen so it can't bury the session; the agent still gets it.
- If the relay can't be reached, the error says why (no network, DNS, a proxy, or a certificate that isn't valid yet, which usually means the computer's clock is wrong).
- Output going back to the agent has terminal escapes removed and is cut in the middle if it's long (about 48 KiB is kept), to fit the relay's limit for one result.

The command and the reason come from the agent, so control, bidi and zero-width characters in them are shown as visible escapes (`\u{1b}`) with a warning, never sent to your terminal: what you read is what runs.

## What the agent sees

The link's `agents.md` ([agents.md](agents.md)) explains it to the agent. Two tools:

| Tool | |
|---|---|
| `GET /info` | OS, user, home, starting folder, shell, mode, when the session ends. |
| `POST /run` | The command as the body (plain text, the reason in an `x-note` header, optional `x-cwd` and `x-timeout`), or JSON `{cmd, note, cwd, timeout_s}`. |

`/run` answers within about 25 s. If you haven't answered by then, or the command is still running, the agent gets `202` with a task id and polls `/_as_tasks/<id>` for the result. The result is plain text: `status:` (`done`, `timed_out`, `killed` or `error`), `exit:`, `seconds:`, `ran:` (if you edited it), `truncated:` (if output was cut), then `---` and the output. A command you refuse answers `403 denied_by_user` with your note, if you wrote one. `agents.md` includes a small `run` shell function that does the call and the polling.

## Security

- While the CLI runs, the link is a way to run commands on your machine, gated by you at the terminal. In step mode nothing runs without a key press; auto is your choice, and you see every command.
- The link is a bearer credential: anyone who has it can send commands (which you still approve). It dies when the session ends.
- Always on, nobody approves anything and the link doesn't expire. To replace a link that got out, `uninstall` and `install` again. The saved session, in `~/.agent-socket/shell/session.json`, is as secret as the link.
- On agentsocket.dev the relay sees commands and their output in plaintext after TLS. [Self-host the relay](../docs/self-hosting.md) if that matters.

## Development

```bash
npm install && npm run build                  # builds the SDK and vendors it into shell/lib/sdk
node shell/bin/agent-socket-shell.mjs --relay http://127.0.0.1:8787
node harness/run.mjs 64                       # end to end, in a pseudo-terminal, against a local relay
node harness/run.mjs 91                       # the always-on service, with stand-ins for launchd and npm
```

The SDK in `lib/sdk/` is copied from `sdk/dist/` by `scripts/vendor-sdk.sh` (part of `npm run build`).
