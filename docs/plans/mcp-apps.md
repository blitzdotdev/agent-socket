# Apps inside Claude (MCP Apps)

Plan, not built. Let an app that already works over a link (the SDK's `connect()`) also open **inside** a Claude chat, as
an MCP App, with the same tools. The person adds one connector, Claude opens the app as a card, the person clicks Open,
and Claude drives it. No server for the app's developer to write.

## Why here

agent-socket is "let an AI chat use your app". Inside Claude is a second way in to the same app:

| | Link (today) | Inside Claude (this plan) |
|---|---|---|
| Where the app runs | any tab, the shell, Blender | a claude.ai chat: web, desktop, iOS |
| Agent → app | HTTPS (or `/mcp` `call`) → relay → WebSocket → app | the page's own tools, through claude.ai (no relay) |
| App → agent | a task result | a relay task that completes, or `ui/message` |
| Relay keeps | the session, in a Durable Object | the session's event stream, in a Durable Object |

The relay already has what the second door needs on the server: an MCP endpoint, MCP tasks (branch `mcp-tasks`), one
Durable Object per session, deploys and self-hosting. The page side already exists as a pattern: the tools an app
registers with `connect()`.

## What we measured (2026-12-08)

On a test connector, from claude.ai web, the iOS app and Claude Code on the web. The short version; the details, with
what was seen once or not tested, are in [mcp-apps-learnings.md](mcp-apps-learnings.md):

- **A page's own tools** (MCP Apps "App-Provided Tools") reach the page: Claude gets generic tools
  (`list_widget_tools`, `call_widget_tool`, `read_widget_context`, `read_app_message`), not the page's tools in its own
  list. A call runs only while the widget is loaded in a tab that shows the chat (any device); a widget scrolled away
  fails at once. The first call in a chat asks the person once.
- **A page off screen draws no frames** (a hidden tab, an iPhone app in the background): anything waiting for a frame
  (a render) hangs. The page must fail fast there.
- **`ui/message` now starts a turn**: the person gets an "app wants to send Claude a message" card (Allow once / Deny,
  no "always") and Claude reads it with `read_app_message`.
- **MCP tasks wake an idle chat** (web and iOS): a task that completes while the person is idle starts a turn, with no
  tap. claude.ai offered the tasks capability on protocol **2026-07-28** (`server/discover`, per-request `_meta`); one
  chat that fell back to `initialize` (2025-11-25) offered none. It never offers it on a tool that names an MCP App view.
- **claude.ai keeps a ui:// resource it has read**: the resource must be a loader that never changes and fetches the
  page's code (no-cache).
- **Sizing**: send one computed height inline, nothing in fullscreen (a measured height grew with the frame to iOS's
  5000 px). Pad by `safeAreaInsets`.
- **The page's origin** is `<first 32 hex of SHA-256(server URL)>.claudemcpcontent.com`, the same for every widget of
  that server URL: they share storage.
- **iOS frame**: WebSocket blocked, service workers blocked, cookies dropped; WebGL2, WebGPU, WASM and workers work;
  only OPFS and the Cache API survive an app restart.
- **Fullscreen**: on web and desktop it is a side panel next to the chat; Claude's `_meta.ui.preferredDisplayMode:
  "fullscreen"` opens it there without a click. A click-triggered request needs a recent click in the view.

## The UX

1. Claude calls the app's open tool. The chat shows a **card**: the app's icon, name, one line, two chips (the state,
   whether Claude listens) and **Open**. No app code runs in the card.
2. Claude asks the person to click Open, calls the listen tool and ends its turn.
3. **Open** asks for fullscreen (side panel on desktop, full screen on a phone) and only then boots the app. When it is
   ready the page posts `opened`, which completes the listen task: Claude wakes, with no second tap.
4. Claude drives the app with its tools. What the person does that Claude should hear (`action`, `message`) goes the
   same way. If Claude isn't listening, the page sends it with `ui/message` instead (the person allows it).
5. Back in the chat the app stays alive off screen and the card shows again.

A host that refuses fullscreen gets the app inline. A host without MCP Apps gets the open tool's text, with the app's
link (the link door).

## Shape

### The app (developer side)

```js
import { connect } from "@agent-socket/sdk"
connect({
  appId: "my-editor",
  agentsMd: "...",
  tools,                     // the same tools as today
  card: { title: "My editor", subtitle: (opts) => ..., icon: "<svg…>" },
  boot: async (el, opts) => { /* start the app in el */ },
})
```

`connect()` picks the door: inside a Claude host (a parent frame that answers `ui/initialize`) it uses the Claude
transport; otherwise the WebSocket. Tools are the same objects; the Claude transport serves them as one page tool per
tool (name from the path, schema from `input_schema`). uiconfig.js's agent renderer plugs in unchanged
(`agentSocketTools(agent)`, repalash/uiconfig.js#39): a settings-and-script tool for any app with a uiConfig.

### The app's manifest

The relay needs, per app: name, card, the script URL, the hosts for its CSP, the open tool's name, description and
input schema. Proposal: the app serves `https://<host>/.well-known/agent-socket-app.json`, and its connector address is
`https://agentsocket.dev/apps/<host>/mcp`. The domain proves who owns it, nothing is registered, and each app gets its
own server URL, so its own page origin (no shared storage between apps) and its own connector name. The relay caches the
manifest (an hour; the loader always fetches the current script).

### The relay: app mode

- `POST /apps/<host>/mcp`: MCP in both eras (2026-07-28 with `server/discover`, and `initialize` up to 2025-11-25),
  JSON answers. Ported from mcp-app-test (`app.js`: era detection, the header checks, `-32020`/`-32022`).
  - `open_<app>` (`_meta.ui.resourceUri`): makes a session, returns its id and the open options, with a text fallback
    and the link.
  - `<app>_listen {session}`: with the tasks capability a task, otherwise a 25 s wait. No `_meta.ui`.
  - `tasks/get`, `tasks/cancel`.
  - `resources/read` of the loader: fixed HTML that loads `/apps/<host>/app.js` (no-cache), with `_meta.ui.csp` from the
    manifest and `_meta.ui.domain`.
- `GET /apps/<host>/app.js`: the SDK's Claude runtime, then the app's script.
- `POST /apps/<host>/s/<session>/event`: the page posts what happened (`text/plain` JSON, no preflight; not under the
  CSRF rule, since it runs no app code). The session id is the only key: 16 random bytes, unlike the link's public 8-char
  id.

### The relay: one stream per session

A new Durable Object class (SQLite storage), one per session, with one table:

```
events (seq INTEGER PRIMARY KEY, kind TEXT, data TEXT, at INTEGER)
```

| kind | written by |
|---|---|
| `open` | the open tool: the options |
| `host` | the page: what the host told it (debug) |
| `opened`, `action`, `message` | the page: what Claude should hear |
| `listen` | the listen tool: Claude listens from seq N |
| `alive` | the listen task's polls, at most once a minute |

Everything else is read from it: a listen task's id carries the session and N, and each poll asks for wake events after
N (nothing is marked as taken). "Claude listens" = a `listen` with no wake event after it and an `alive` in the last 90
s; the page uses it to choose the stream or `ui/message`. An alarm deletes the session 7 days after its last event, and
`alive` rows older than a few minutes.

### The SDK: the Claude transport

The page side of mcp-app-test's editor, made generic: the `ui/initialize` handshake (declares `inline`, `fullscreen`,
`tools.listChanged`), host context and `host-context-changed`, the computed height, safe areas, the card and Open,
`ui/request-display-mode`, `tools/list` answered at once (before `boot` finishes; a call before then says "still
loading"), `tools/call` answered within 40 s, events (the stream if Claude listens, else `ui/message`), model context
(`ui/update-model-context`), `ui/resource-teardown`.

## Steps (one PR each)

1. **Relay `/mcp` on 2026-07-28** (both eras), on top of `mcp-tasks`, so Claude offers tasks. Review of `mcp-tasks`
   (`bbbac67`): it reads the tasks capability from a request's `_meta` but speaks only the `initialize` era, and in our
   logs no client sent that `_meta` on the `initialize` era (claude-code sent it on 2026-07-28); harness 65 passes
   because it sends the `_meta` itself. Also: a finished result is kept in the Workers cache, which is per data center,
   so a poll that lands elsewhere misses it, finds the app's task already read (404) and the result is lost: keep a
   completed task in the session's Durable Object for an hour instead. Then a live test in claude.ai from a preview
   relay. Harness scenario for both eras.
2. **Relay app mode**: manifest fetch and cache, `/apps/<host>/mcp`, the loader, `app.js`, the stream Durable Object,
   the listen task. Harness scenarios with a fake host page.
3. **SDK Claude transport**: `connect()` picks the door; card, Open, sizing, page tools, events, `ui/message` fallback.
   SDK tests and a Playwright run in a fake host (as mcp-app-test's checks).
4. **Example** `examples/claude-app/` (the counter, both doors) and docs (`docs/protocol.md`, README "Open your app
   inside Claude").
5. **First real app**: the iJewel 3D editor (in its own repo) moves onto it (WebGI `boot`, its helpers, its CSP hosts); its
   test connector's own server goes away.

## Open questions

- Manifest at a well-known URL (above) or entries in `registry/`?
- Default wake: the stream (needs Claude to call listen; no tap) with `ui/message` as fallback, as above, or
  `ui/message` only (no relay state, a tap per message)?
- Scripts: an app tool that runs code (uiconfig's code mode) inside Claude asks nothing beyond Claude's first-call
  approval. Ask in the page per script, as the Blender add-on does?
- Whether the view's label in Claude ("Widget") can be set: testing `clientInfo` and the resource `name`.
- Not yet tested: a page tool call from a normal claude.ai chat on iOS (it failed once, before the fixes above).

## Not now

A Verified directory listing (frames of other sites, `frameDomains`), sign-in through the connector (OAuth), apps that
need the relay's link door and the Claude door at the same time in one session.
