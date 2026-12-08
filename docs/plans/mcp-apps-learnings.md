# MCP Apps and MCP tasks in Claude: what we measured

Measured 2026-12-08 on a test connector (a WebGI 3D editor as an MCP App, a dual-era MCP server on Cloudflare) from
claude.ai on the web, the Claude iOS app (`claude-ios 1.261204.19`, iOS 18.7) and Claude Code on the web. The server
logged each MCP request's protocol era, version, method, client and capabilities (no arguments); the page reported what
its host told it. Background for [mcp-apps.md](mcp-apps.md). Where something was seen once or not tested, it says so.

## Who calls the server

One chat is several MCP clients, each with its own `clientInfo`:

| Client | What it sends |
|---|---|
| `Anthropic/ClaudeAI 1.0.0` | connector sync: `server/discover`, `tools/list`, `resources/list` |
| `Anthropic/Toolbox 1.0.0` | `server/discover`, `tools/list` |
| `claude-code 2.1.3xx` | the agent: `tools/call`, and `tasks/get` / `tasks/cancel` right after a task starts |
| `mcp-poller-worker 1.0` | polls `tasks/get` of a running task, about every 2.5–3 s at first |
| `claude-ai 0.1.0` | the page's side: `resources/read` of the ui:// resource, and the page's own `tools/call` to the server |

- With a server that speaks both eras, they all speak **2026-07-28**: `server/discover`, the version and client
  capabilities in each request's `_meta`, the `MCP-Protocol-Version` / `Mcp-Method` / `Mcp-Name` headers.
- **The tasks capability came only on 2026-07-28**: every `tools/call` from `claude-code` on 2026-07-28 carried
  `_meta["io.modelcontextprotocol/clientCapabilities"].extensions["io.modelcontextprotocol/tasks"]`; no `tools/call` on
  the `initialize` era did. One chat fell back to 2025-11-25 (after a `tools/call` showed "gateway error" although the
  server answered 200; cause not found) and then offered no tasks.
- No tasks capability on a tool that names an MCP App view (`_meta.ui.resourceUri`), as the Claude Code docs say. A
  tool meant to answer a task has no `_meta.ui`.

## MCP tasks

- **A task that completes while the person is idle starts a turn**, with no tap: claude.ai web and iOS, and Claude Code
  on the web. The page posts an event, the server completes the listen task, the poller sees it, Claude answers.
- From the Claude Code docs (https://code.claude.com/docs/en/mcp): the poll interval is clamped to 250–30000 ms outside
  the cloud; in the cloud and claude.ai, checks slow to 10 s after a minute and 30 s after 10 minutes. `-32602` reads as
  an unknown task. `tasks/result`, `tasks/list` and `notifications/tasks` are not used.
- A stateless task works: the task id can carry what the server needs (here the session and a cursor), so no task
  table is needed.

## The ui:// resource and the page

- **claude.ai keeps a ui:// resource it has read.** It did not read it again after deploys; a new URI was read only
  after the connector was reconnected. Serve a loader that never changes and fetches the page's code with
  `cache-control: no-cache`. Changing a tool definition (its `resourceUri` included) also resets the person's "Always
  allow" for it.
- **The page's origin** is `<first 32 hex of SHA-256(server URL)>.claudemcpcontent.com` (`_meta.ui.domain` may name
  it), the same for every widget of that server URL: they share storage. A different server URL gets a different origin.
- **CSP** comes from `_meta.ui.csp` (`connectDomains`, `resourceDomains`). Other hosts fail with "Load failed" and no
  clear error. `frameDomains` (framing another site) is for Verified directory listings, not custom connectors.
- **Sizing:** a page that reports its document height (`ui/notifications/size-changed` from a ResizeObserver) while it
  is `100vh` tall grows with its frame, up to iOS's `maxHeight` of 5000 px; fullscreen then showed only the middle of
  the page. Send one computed height inline, nothing in fullscreen, and pad by `safeAreaInsets`.
- **Host context seen:** iOS `platform: "mobile"`, `availableDisplayModes: ["inline", "fullscreen"]`,
  `containerDimensions: {maxHeight: 5000, width: 393}`; web `platform: "web"`, `containerDimensions: {width: 922,
  maxHeight: 5000}`, `safeAreaInsets` 12 px each side.
- **Display modes:** on web and desktop, fullscreen is a side panel next to the chat; the page reports
  `displayMode: "fullscreen"` there and can't tell it from full screen. Claude reads `_meta.ui.preferredDisplayMode:
  "fullscreen"` (an extension, not in the spec) to open the side panel without a click. A page's
  `ui/request-display-mode` needs a recent click in the page; iOS granted fullscreen without one once.
- **The label:** the side panel's tab says "Widget", the header "Widget from <connector name> <tool name, readable>".
  Neither the docs nor the spec name a field for it; the resource's `title`, the tool's `title` and the page's `<title>`
  were not used. Being tested: the page's `clientInfo` in `ui/initialize` and the resource's `name`.

## The page's own tools ("App-Provided Tools")

- Path: Claude → claude.ai (the tab that shows the chat) → `tools/call` postMessage into the page → back. The server
  never sees these calls; count them in the page.
- Claude does not get the page's tools in its own list. It gets four generic tools while a widget is loaded:
  `list_widget_tools` (the loaded widgets, then one widget's tools and schemas), `call_widget_tool {id, name, args}`,
  `read_widget_context` (what the page last put in its model context), `read_app_message`.
- **The widget must be loaded in a tab that shows the chat**, on any device: a call ran on a laptop while the person
  looked at the chat on a phone. A widget scrolled out of view is not loaded: the call fails at once ("isn't loaded in
  the person's tab").
- **The host asks for the page's tools once, early.** A page that answers `tools/list` with `[]` until it has loaded
  showed no tools. List them at once and answer "still loading" until ready.
- **A call gives up after about 45 s** ("The widget didn't answer within 45 seconds"). Answer within 40 s; long work
  goes on and is checked later.
- **Approval:** the first call in a chat asks the person; later calls ran without asking. In a Claude Code chat the
  approval shows only where the widget is loaded (the laptop); on a phone it flashes and closes. An unanswered approval
  ends the call: "The person didn't answer in time, so the call didn't run".
- The iOS app shows widgets in normal chats but not in Claude Code chats (2026-12-08).
- In a normal chat on iOS a page tool call failed before it reached the page; Claude there read the error as needing
  approval. Not retested since the fixes above.

## The page reaching Claude

| Way | Server needed | Wakes Claude | The person |
|---|---|---|---|
| `ui/message` | no | **yes**: claude.ai starts a turn; Claude reads it with `read_app_message` | allows each message: "<app> wants to send Claude a message", **Allow once / Deny**, no "always" on the card |
| an event → the server → a listen task completes | yes | yes | nothing |
| `ui/update-model-context` | no | no: read on Claude's next turn, or with `read_widget_context`; each update replaces the last | nothing |
| `tools/call` from the page to a server tool | yes | no | nothing |

- In October 2026 testing, `ui/message` only filled the chat box (the person pressed Enter). In December it started
  a turn after Allow once.
- `read_app_message` marks a message that came through a standing "Always allow" (`nobody_saw_it`); where the person
  can set that was not found (not on the card).
- A message on a server event and a message typed in the chat arrived within moments of each other.

## A page off screen

- **A page off screen draws no frames.** A hidden tab, the side panel behind another app, an iPhone app in the
  background: `requestAnimationFrame` stops. A WebGI render waiting for 64 progressive frames hung, and every page tool
  call after it waited behind it. Check `document.visibilityState` before work that needs frames, put a time limit on
  it, and answer tool calls within 40 s.
- On iOS a page off screen is suspended within 20–60 s. Work queued on the server ran when the person scrolled back.
  After an app restart the widget reloads with fresh JS state.
- Timers and `fetch` keep running in a hidden tab (the page kept polling its server).

## The card

What worked as UX:

- Inline, a card with no app code running: icon, name, one line, the state, whether Claude listens, and **Open**.
- **Open** asks for fullscreen and only then boots the app (nobody looks at an app in a card; it draws no frames off
  screen anyway). When the app is ready the page tells Claude ("opened"), which wakes a listening Claude with no second
  tap. A host that refuses fullscreen gets the app inline.
- A message box on the page added nothing over typing in the chat.

## The iOS frame (`claude-ios 1.261204.19`, WKWebView)

Probed with JavaScript run in the page. The web and desktop hosts were not probed this way.

- **Frame:** claude.ai → claude.ai → an "MCP-UI Proxy" frame on the page's own origin (its DOM is readable) → the page.
  Secure context, not cross-origin isolated (no `SharedArrayBuffer`). No injected globals: postMessage only. The CSP
  adds fonts.googleapis.com, fonts.gstatic.com and assets.claude.ai to the server's domains.
- **Storage:** localStorage, sessionStorage, IndexedDB, the Cache API and OPFS work within a run, about 1 GB quota;
  `persist()` is false; storage is partitioned as third party. **Cookies are silently dropped.** Widgets of one server
  share storage. After an app restart **only OPFS and the Cache API survive**.
- **Compute:** WebGL2, WebGPU, WASM, workers, SharedWorker, BroadcastChannel and `eval` work. Service workers are
  blocked (WKWebView App-Bound Domains). No Notifications API.
- **Network:** `fetch` and `<img>` to declared hosts only. **WebSocket is blocked**, declared host or not ("The
  operation is insecure"). The server must send CORS headers.
- So: durable state on the server, OPFS or the Cache API on the client; no cookies or logins held in the frame;
  `fetch`, not WebSockets; declare every host.

## Server state

What the test connector ended up needing per widget, after dropping a command queue, kept renders and a scene copy: the
open options, what the host told the page (debug), and what Claude should hear (opened, the person's actions), with a
listen task. One append-only event stream per session holds all of it; see [mcp-apps.md](mcp-apps.md). The widget id
(`widget_…`) exists only between claude.ai and Claude: neither the server nor the page sees it. One open tool call is one
widget is one session, and the page learns the session from the tool result.
