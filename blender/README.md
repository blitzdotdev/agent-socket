# Blender

Give an agent anywhere (a cloud Claude session, a chat with a code sandbox, anything that can make HTTPS calls) a link to the Blender you have open. It can read the scene, take screenshots and render on its own; **every Python script it sends waits in Blender until you run it.** Nothing to install on the agent's side, no local MCP server, no open port on your machine: the add-on connects out to the relay.

Blender 4.2 or newer, on macOS, Windows or Linux. Pure Python, no dependencies.

## Install

1. Download [`agent-socket-blender.zip`](https://github.com/blitzdotdev/agent-socket/releases/latest/download/agent-socket-blender.zip) (or build it: `npm run blender:zip`, which writes `blender/dist/agent-socket-blender.zip`).
2. In Blender: **Edit → Preferences → Get Extensions**, the **⌄** menu at the top right → **Install from Disk…**, pick the zip (or drag the zip into Blender).
3. The add-on needs Blender's **Allow Online Access** (Preferences → System → Network) to reach the relay. If it's off, Connect says so and does nothing.

## Use

1. Click **Connect** next to **Agent Socket** at the right of Blender's top bar. The link is copied.
2. Paste it into your agent's chat and say what you want ("make the table legs thinner and render it from the camera").
3. While connected the top bar shows `● AI connected · last action 8s ago`, **Copy link** and **Stop**.

When the agent sends a script, a popup shows why it wants to run it and the first lines:

| Button | |
|---|---|
| **Run** | Run it, as it is now in its Text datablock (`Agent script 3`). One undo step: Ctrl-Z takes the whole script back. |
| **Refuse…** | Don't run it. A small dialog takes a note for the agent ("keep the cube, move it instead"), which it is told to follow. |
| **Allow for this session** | Run this one and every later script without asking. **Scripts: allowed** in the top bar switches back to asking. |
| **Open full script** | Show the whole script in a Text Editor window. Edit it there if you like: Run runs your version, and the agent is told what actually ran. |

Esc closes the popup without deciding; **Script waiting: Review** in the top bar opens it again. The agent's call waits (it polls) until you decide.

**Stop** ends the session and the link stops working at once. The session also ends after 60 minutes (Preferences → Add-ons → Agent Socket → Session length; 0 for no limit) and when you quit Blender. The relay URL is in the same preferences (`https://agentsocket.dev` by default, or your own relay).

## What the agent can do

The link's `agents.md` ([agent_socket/agents.md](agent_socket/agents.md)) explains it to the agent.

| Tool | |
|---|---|
| `GET /info` | Blender version, file, scene, mode, active and selected objects, render engine, whether scripts are allowed for the session, when the session ends. |
| `GET /scene` | Objects (transform, dimensions, parent, collections, modifiers, materials; up to 300), collections, cameras, lights, frame range, render settings, units. |
| `POST /object {name}` | One object in detail: world bounds, mesh stats (also after modifiers), modifier settings, material node summary, constraints, custom properties. |
| `POST /screenshot {area?, max_size?}` | The 3D viewport (default) or the whole window, as a JPEG data URL. |
| `POST /render {kind, max_size?}` | `viewport` (fast, what the 3D view shows) or `final` (the scene's engine through its camera, scaled down so the long side is at most `max_size`, default 512). |
| `POST /python {code, note}` | Run a script once you approve it. The result: status (`done`, `error`), stdout, stderr, the `result` variable, the traceback, and whether you edited it. A refusal is `403 denied_by_user` with your note. |

The read tools only read; the agent passes parameters, never code. Images are JPEG data URLs, so the relay's MCP endpoint hands them to the agent as images.

## How scripts run

- On Blender's main thread, as if run from the 3D viewport, with `bpy` imported. Blender is busy while one runs.
- Output (print), `result` (anything JSON-able, else its `repr`) and the traceback go back to the agent; long output is cut in the middle to fit the relay's 64 KiB limit for one result.
- One undo step per script, pushed after it runs. Ctrl-Z takes back everything it did. The `Agent script N` Text datablock arrived after the previous undo step, so it goes too.
- The Text datablocks stay in your file (and get saved with it) as a record of what ran; delete them in the Text Editor if you don't want them.
- If the connection to the relay drops while a script waits, and the agent was still waiting on the call directly, the agent already got an error and was told to send it again: the script is withdrawn and Run does nothing. A script whose call had already become an async task stays and its result goes out after the reconnect. Opening another file withdraws waiting scripts too.

## Security

- While connected, the link lets whoever holds it read your scene and see your screen (screenshots of Blender's window), and propose scripts. Scripts are Python with your user's full access to files, network and processes, which is why each waits for you. **Allow for this session** gives that up for the rest of the session.
- The agent can't approve its own scripts: the only path to running one is the popup's buttons. The script and its reason come from the agent, so control, bidi and zero-width characters in them are shown escaped (`\u{…}`) with a warning; the Text Editor shows the code itself.
- The link is a bearer credential. It dies on Stop, on the timer and when Blender quits.
- On agentsocket.dev the relay sees calls and results (scene data, images, script output) in plaintext after TLS. [Self-host the relay](../docs/self-hosting.md) if that matters.

## Notes

- TLS uses certifi's CA bundle when Blender's Python has `certifi` (official builds bundle it), else the system default; Preferences shows which.
- `/screenshot` reads Blender's window back from the GPU. On setups that can't (seen with software OpenGL on a virtual display, where Blender's own Window → Save Screenshot is black too) it answers `blank_screenshot` and points to `/render` with `kind: "viewport"`.
- A final render blocks Blender while it runs. One that takes longer than ~25 s answers as an async task, whose result is capped at 64 KiB, so the image comes back smaller.

## Development

```bash
BLENDER=/path/to/blender npm run blender:zip      # build (falls back to a plain zip without Blender)
BLENDER_PATH=/path/to/blender node harness/run.mjs 66
```

Scenario 66 builds and installs the zip with Blender's own `--command extension build` / `install-file` into a temporary user folder, starts Blender in background mode with `harness/lib/blender-driver.py`, and plays the agent over HTTP against the harness's local relay. In background mode Blender has no event loop, so the driver calls the add-on's `core.tick()` (what the timer calls) and the functions the buttons call. Without `BLENDER_PATH` (or `blender` on PATH, 4.2+) it SKIPs.

Code: `ws.py` (a minimal RFC 6455 client over `socket` + `ssl`), `relay.py` (the app protocol on a background thread: register, mint, heartbeat, resume, `end`; it never touches `bpy`), `core.py` (the main-thread tick that answers calls), `tools.py`, `scripts.py`, `__init__.py` (preferences, top bar, popup).
