# Blender add-on

Give an agent in a cloud session access to the Blender you have open, through one link, without giving it the rest of the machine by default. The Blender counterpart of the Chrome extension. Built: `blender/` (add-on 0.1.0); this page says what it does and where it differs from the first plan.

## Why not the existing Blender MCP servers

Blender Lab's official MCP (Blender 5.1+) and the community blender-mcp both run as `MCP client ⇐ stdio ⇒ local MCP server ⇐ localhost TCP ⇒ add-on`. The MCP server has to run on the same machine, and the add-on's socket has no authentication and runs whatever Python it is sent. A cloud session can't reach it, and exposing the socket would expose the machine.

## The boundary

Python in Blender runs as the user, with their files, network and processes, so "only Blender" is only as strong as what we let run:

- **Fixed tools** (info, scene, object detail, screenshot, render) run without asking. Their code is ours; the agent only passes parameters.
- **Scripts** (`/python`) wait in Blender for the user: Run, Refuse with a note, or Allow for this session. Same model as the shell: a human decides what runs; the agent's harness decides what to try. No parsing, no rules engine, no AI reviewer.
- The only way a script gets approved is `scripts.decide()`, called by the popup's buttons. Nothing the agent sends runs before that. The review popup's own default action never decides: Blender calls an operator's `execute()` directly when it can't show a dialog (found in background mode, where a dialog whose OK button was Run ran the script with no decision; scenario 66 caught it).

## What the user does

1. Install `agent-socket-blender.zip` (Edit → Preferences → Get Extensions → Install from Disk), Blender 4.2+. Blender's **Allow Online Access** must be on; Connect says so if it isn't.
2. Click **Connect** next to **Agent Socket** at the right of the top bar. The link is copied.
3. Paste the link into the agent's chat (or use the relay's `/mcp` tools with it).
4. The top bar shows `● AI connected · last action 8s ago` with Copy link and Stop, plus **Script waiting: Review** while a script waits and **Scripts: allowed** after Allow for this session (click to ask again). Stop ends the link at once; so do the 60-minute timer (preference, 0 = none) and quitting Blender.

## Tools

| Tool | What it does |
|---|---|
| `GET /info` | Blender version, file, scene, mode, active/selected objects, engine, scripts ask/allowed, scripts waiting, session end |
| `GET /scene` | Objects (transform, dimensions, parent, collections, modifiers, materials; up to 300), collection tree, cameras, lights, frame range, render settings, units |
| `POST /object {name}` | One object in detail: world bounds, mesh stats (also after modifiers), modifier settings, material node summary, constraints, custom props |
| `POST /screenshot {area?, max_size?}` | The 3D viewport or the whole window as a JPEG data URL (so `/mcp` returns it as an image). `blank_screenshot` error when the GPU can't read the window back |
| `POST /render {kind: "viewport" \| "final", max_size?}` | Viewport render (`render.opengl` with the view) or a final render through the camera, scaled with `resolution_percentage` (restored after) |
| `POST /python {code, why}` | JSON, or the code as `text/plain` with `x-why`. Status `done`, `refused`, `error` or `withdrawn`; stdout, stderr, `result`, traceback, note, `edited` and `ran`, `undo_step` |

## Shape

- `blender/agent_socket/` (extension; manifest permissions `network`, `clipboard`, `files`): `ws.py` a minimal RFC 6455 client over `socket` + `ssl` (certifi when importable, else the default context); `relay.py` the app protocol on one background thread that owns the socket and never touches `bpy`; `core.py` the main-thread `tick()` (a `bpy.app.timers` timer, every 0.1 s while a session runs) that answers calls; `tools.py`; `scripts.py`; `__init__.py` (preferences, operators, top bar, popup).
- Protocol like `sdk/src/session.ts`: register, mint one link, `{"type":"ping","id":"as_hb"}` every 25 s (reconnect if no pong for 50 s), resume with the secret after a drop (backoff 1 s doubling to 30 s, never gives up), a refused resume registers a fresh session and the top bar says the link changed (the new one is copied), `__BASE__` replaced with the relay URL. Stop closes with 1000 and then always also sends `end` with the secret, so the link dies even if it was offline or the close didn't arrive as 1000 (one manual UI run saw a held session after Stop; not reproduced since).
- **Async**: any call not answered within 25 s (`HOLD`) gets `202` + a task id from the relay thread, so a dialog waiting for the user or a long render never hits the 30 s sync limit. The answer then goes as `task_complete`, fitted to 64 KiB (images re-encoded smaller; scripts' output cut in the middle); answers produced while offline are sent after the resume. The first plan made every `/python` async; holding first answers quick approvals directly, like the shell.
- **Withdrawn**: when the relay link drops, calls the agent was still waiting on synchronously are dropped (the agent got 503 and was told to retry); a script among them is withdrawn and Run does nothing. Async scripts survive a resume; a refused resume (session gone) withdraws them too. Opening another file withdraws waiting scripts.
- **Approval UI**: the script goes into a Text datablock (`Agent script 3`). A popup panel (`wm.call_panel` with `keep_open=False`, so it closes when a button is pressed) shows the why, the first 14 lines (hidden characters escaped, with a warning), Open full script (a Text Editor, scrolled to line 1), Run, Refuse… (a small dialog for the note) and Allow for this session. A props dialog was tried first: it stays open after its own buttons. Esc closes it; Review in the top bar reopens it. Run runs the Text's current content, so edits before Run are reported.
- **Running a script**: `exec` with `bpy` in a fresh namespace, inside a context override for the largest 3D viewport, stdout/stderr captured (head and tail kept), `SystemExit` caught, then one `ed.undo_push` named after the script. Ctrl-Z takes the whole script back; the Text datablock goes with it (it arrived after the previous undo step).
- **Top bar**: it is a global area, not in `screen.areas`, so `area.tag_redraw()` never reaches it. The draw function records its (window, area, region) and the tick tags that region each second; validity is checked with `temp_override(window, area, region)` (without the area the check fails for global areas).
- `agents.md` lives in the package (`blender/agent_socket/agents.md`) because the extension zip ships only that folder; it lacks "tools.json", so the relay prepends its contract section.
- Build: `npm run blender:zip` (`blender --command extension build` when Blender is found, else a plain zip via Python).

## Tests

- `harness/scenarios/66-blender.mjs` (54 checks) drives a real Blender in background mode against the harness relay. It builds and installs the zip with Blender's own CLI into a temporary user folder; `harness/lib/blender-driver.py` inside Blender plays the person by calling `core.tick()` (no event loop in background mode) and the functions the buttons call. Covers Allow Online Access, connect + link, `/info`, `/scene`, `/object`, bad input, `/python` run / 202 / refuse with note / edited / error / output cap / allow for session and back, a Cycles final render, link drop while a script waits (withdrawn, never runs) and while an async one waits (answered after the resume), reconnect keeps the link, a refused resume gives a new link, Stop and the timer end it. SKIPs without `BLENDER_PATH` (or a 4.2+ `blender` on PATH).
- The interface was checked under Xvfb by clicking it with xdotool and reading screenshots: top bar idle / connected / script waiting / after Stop, the popup, Run (popup closes, undo once removes the script's work), Refuse… with a typed note, Review reopening, Open full script and editing it before Run, `/screenshot` and `/render` output. With OpenGL (llvmpipe) Blender can't read its window back (Blender's own Save Screenshot is black too), hence `blank_screenshot`; with `--gpu-backend vulkan` (lavapipe) screenshots work.
- Linux arm64 has no official Blender build. Tests used Debian sid's arm64 Blender 5.2.3 unpacked with mmdebstrap and run on the host through sid's dynamic loader (this container can chroot but not bind-mount, and proot crashes here).
- Not tested here: Blender 4.2 itself (API calls checked against the v4.2.0 source; code compiles on Python 3.11), macOS (official build's certifi, Metal screenshots, clipboard, quitting), Windows, the hosted relay over TLS. Last check is on the Mac: a cloud agent working in the user's real Blender.

## Not now

The generic MCP bridge (any local stdio MCP server as a link), a macOS sandbox around Blender, a Blender Extensions platform listing (check the platform's license rules first; the add-on is Apache-2.0 like the repo).
