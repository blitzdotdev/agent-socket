# Blender add-on

Give an agent in a cloud session access to the Blender you have open, through one link, without giving it the rest of the machine by default. The Blender counterpart of the Chrome extension.

## Why not the existing Blender MCP servers

Blender Lab's official MCP (Blender 5.1+) and the community blender-mcp both run as `MCP client ⇐ stdio ⇒ local MCP server ⇐ localhost TCP ⇒ add-on`. The MCP server has to run on the same machine, and the add-on's socket has no authentication and runs whatever Python it is sent. A cloud session can't reach it, and exposing the socket would expose the machine.

## The boundary

Python in Blender runs as the user, with their files, network and processes, so "only Blender" is only as strong as what we let run:

- **Fixed tools** (scene, object detail, screenshot, render) run without asking. Their code is ours; the agent only passes parameters.
- **Scripts** (`/python`) wait in Blender for the user: Run, Refuse with a note, or Allow for this session. Same model as the shell: a human decides what runs; the agent's harness decides what to try. No parsing, no rules engine, no AI reviewer.
- Nothing runs before the first approval, so the agent can't approve itself.

## What the user does

1. Install `agent-socket-blender.zip` (Edit → Preferences → Get Extensions → Install from Disk), Blender 4.2+.
2. Click **Agent Socket** in Blender's top bar → **Connect**. The link is copied.
3. Paste the link into the agent's chat (or use the relay's `/mcp` tools with it).
4. The top bar shows `● AI connected · last action 8s ago` with Copy link and Stop. Stop ends the link at once; it also ends after 60 minutes (preference).

## Tools

| Tool | What it does |
|---|---|
| `GET /info` | Blender version, file, scene, mode, whether scripts are on Allow for this session |
| `GET /scene` | Objects (name, type, transform, dimensions, parent, modifiers, materials), collections, cameras, lights, frame range, render engine, units. Bounded. |
| `POST /object {name}` | One object in detail (mesh stats, modifiers and settings, material node summary, custom props) |
| `POST /screenshot {area?}` | The 3D viewport or the whole window as an image (`data:image/…;base64`, so `/mcp` returns it as an image) |
| `POST /render {kind: "viewport" \| "final", max_size?}` | Viewport (OpenGL) render or a small final render, as an image; async when slow |
| `POST /python {code, why}` | Waits for the user's answer in Blender (async task). Returns status (done, refused, error), printed output, `result` if the script set it, traceback, the user's note, and whether the user edited the script. One undo step per script. |

## Shape

- `blender/agent_socket/`: an extension (`blender_manifest.toml`, permission `network`), pure Python, no dependencies. A minimal RFC 6455 client over `socket` + `ssl` (certifi if Blender bundles it) on a background thread; all `bpy` work happens on the main thread through a queue drained by `bpy.app.timers`.
- It speaks the app protocol in `docs/protocol.md` like `sdk/src/session.ts`: register, mint, the exact heartbeat frame every 25 s, resume with the resume secret on reconnect, async tasks for anything that may outlast the sync limit, `end` on Stop.
- Approval UI: the script goes into a Text datablock (`Agent script 3`) and a dialog shows why plus the first lines, with Open full script, Run, Refuse (note) and Allow for this session. Run runs the Text's current content, so editing before Run works and is reported.
- If the relay link drops while a script waits, the request is withdrawn (the shell's Codex finding).
- `agents.md`: what each tool is for, that scripts wait for a human, follow a refusal note, print or set `result`, take a screenshot after changes.

## Tests

- A harness scenario drives a real Blender (background mode) with the add-on against a local relay: connect + link, `/info`, `/scene`, `/object`, `/python` run / refuse with note / edited / allow for session, link drop while waiting, reconnect keeps the link, Stop ends it, output caps.
- The interface is checked under xvfb (top bar, dialog, screenshot and viewport render), by looking at screenshots.
- Linux arm64 has no official Blender build. Tests use a Debian sid arm64 chroot with its Blender 5.2; apt's Blender 3.4 is too old for the extension format.
- Last check is on the Mac: a cloud agent working in the user's real Blender.

## Not now

The generic MCP bridge (any local stdio MCP server as a link), a macOS sandbox around Blender, a Blender Extensions platform listing.
