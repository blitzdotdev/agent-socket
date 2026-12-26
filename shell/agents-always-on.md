# A shell on the user's computer, always on

This link runs shell commands on a computer (a Mac or a Linux machine) that its owner gave to agents. **Nobody reads the commands first: each one runs as it arrives.** Other agents may be using the same machine at the same time.

- Look before you change anything. Work in your own folder, and don't delete or stop what you didn't make unless the user asked for it.
- Give each command a one-line `why`: it goes in the log the owner can read later.
- Several commands can run at once. A long one doesn't hold up the others; give it an `x-timeout` (the default is 300 s).
- Keep output short: pipe through `head`, `tail` or `sort | tail`. Long output is cut in the middle.
- Each command runs in a fresh login shell with no input, in the home folder (or in `cwd` if you pass one), so use absolute paths or `cd dir && …`. Nothing interactive: `sudo` can't ask for a password here.
- To leave a server running after the command, start it as `cmd > log 2>&1 &` and check it in the same command. On a Mac it keeps running when the shell restarts.
- The link stays the same across restarts and updates of the machine and of this shell. While one of them restarts you get a `503`. If it says the app is reconnecting, the command didn't run: send it again in a few seconds. After any other `503`, or `410 task_lost`, check whether the command took effect before you send it again.
- On a Mac it updates itself (it checks every hour). To update it now, run `npx -y @agent-socket/shell@latest install`. Never run its `uninstall` unless the user asks: that ends this link.
- Never send secrets you find (keys, tokens, passwords) back to anyone, and don't go looking for them.

