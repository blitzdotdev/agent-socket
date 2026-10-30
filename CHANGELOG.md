# Changelog

## Unreleased

- **Chrome extension**: when the site lock refuses the AI's `/navigate`, the bar and the popup offer **Allow <site>** for that request (for 10 minutes): one click allows the site for the session and opens the page the AI asked for, **No** drops it. Before, you had to open the site yourself and then click Allow. The agents.md briefing gains a "Working in the tab" section: render canvas/WebGL/3D frames from `/eval` since `requestAnimationFrame` stops in background tabs, and hold a screen wake lock for long tasks.
- **Shell** (`@agent-socket/shell` 0.1.0, new): `npx @agent-socket/shell` lets an agent run shell commands on your machine through a link. Every command is shown in your terminal and runs only when you press Enter; `n` refuses it with an optional note to the agent, `e` edits and runs it, `a` switches to auto. Results go back as plain text (status, exit code, output cut to fit the relay's limit), directly or as an async task when you take longer than ~25 s. The session ends with `q`, Ctrl-C at the prompt, or its timer (60 min by default), and the link stops working at once.

## 0.4.0

SDK `@agent-socket/sdk` 0.2.1, Chrome extension 0.6.0.

- **Relay**: a new landing page at agentsocket.dev: what Agent Socket is, how one call travels, the extension and the SDK, a live demo that connects the page itself, a recorded session, use cases and an FAQ. The privacy policy covers the extension's activity log and several connected tabs.
- **SDK** (0.2.1) and **relay**: the agents.md preamble tells the agent what to do when its harness blocks the calls (for example a Claude Code permission check in auto mode): ask the user to switch the permission mode to "Accept edits", rather than proposing permission rules or saving the link anywhere. The extension's briefing now carries the same preamble.
- **Docs**: examples import the SDK from `esm.sh/@agent-socket/sdk@0.2`; self-hosting describes Durable Object storage; the README and extension describe agents that send HTTP requests (Claude Code, Codex, Cursor) instead of chat apps.
- **Chrome extension** (0.6.0): an activity log of everything the AI did in the tab: every tool call (refused ones too) and session event, kept on this computer for 7 days. The popup shows the last three actions and opens the full log (`activity.html`): grouped by session, filterable, exportable as JSON, with delete for one entry, a session or everything. A Settings option picks how much is kept: a summary with typed text hidden (default), full detail (passwords always hidden), or tool + result only. The bar now names the last tool ("last: click 8s ago"). `/fill` returns the input's `type`.
- **Chrome extension** (0.6.0): connect several tabs at once (up to 10). Each connected tab has its own link, bar, badge, timer, site lock and activity-log session; Stop, the timer, closing the tab or a changed link affect only that tab, and after a worker restart each tab resumes its own link. The popup is about the tab in front: its session, or **Connect this tab** plus the other connected tabs with Show and Stop, and **Stop all** from two tabs up. Also: the "/eval is disabled on CSP-strict sites" warning now appears only for a connected tab whose page really blocks it (probed once per page, or learned from a failed `/eval`), not on every tab; incognito tabs aren't connected; turning off the extension's site access ends every session and the popup says why; a live session keeps the relay and registry it started with when Settings change (new ones use the new URLs); a tab Chrome swaps out (prerender, restore) keeps its session; the popup shows the AI's pending saves for its own tab's site (others in Settings), and a save from another tab that replaces an unreviewed one says so; the bar stays on screen when its text grows. `/save_site_profile` only saves for the sites its session may act on (else 403 `host_not_allowed`), and the popup shows which tab a pending save came from. The popup's Activity card shows the tab's own session (or, on an unconnected tab, recent calls labelled with their site), and its connection events are the tab's own. A tab closed while the background worker was stopped, or a saved session that can't be resumed, is ended on the relay at once. A page busy in one tab no longer delays Connect or Stop in others. The popup and activity page use Inter (bundled in `fonts/`, SIL Open Font License) with tabular numerals; the in-page bar uses the system sans-serif font.

## 0.3.0

Chrome extension 0.5.0.

- **Chrome extension** (0.5.0): a session timer: sessions stop 60 minutes after Connect by default (Settings: 15 min to 8 h, or no limit), shown in the bar and the popup, with Stop now, Change and Remove timer; expiry is a clean Stop. A site lock, on by default: tools act only while the tab is on an allowed origin (at first the one it was on at Connect), checked on every call and pinned to the checked document; elsewhere calls return 403 `origin_not_allowed`, `/navigate` refuses other origins, and the bar says "AI paused" with **Allow** for that site. The popup lists the allowed sites and has "Let the AI use other sites in this tab" (default in Settings). On another allowed site the session's tools swap to that site's profile on the same link. `/page_info` returns `session_ends_at` and `allowed_origins`.

## 0.2.0

SDK `@agent-socket/sdk` 0.2.0, Chrome extension 0.4.0.

- **Relay**: sessions are durable. A dropped app's session is held for 24 hours (was 60 s) in Durable Object storage, with an alarm for the deadline, so links survive laptop sleep, network loss and relay restarts. Storage keeps no resume secret or usable token (a derived check value, verifier hashes, sealed tokens). The relay hibernates between events: the runtime answers the SDK's heartbeat itself. New `end` frame ends a held session with the secret. Async results are capped at 64 KiB of UTF-8 (was characters) and their content-type at 256 characters. The held-session `app_offline` message says how long the app has been away. Deploying this drops sessions that are live at the time once (they were in memory); clients reconnect into new sessions.
- **SDK**: the heartbeat is the fixed frame `{"type":"ping","id":"as_hb"}` (works with older relays too); `close()` while disconnected ends the held session; new `endSession()`.
- **Chrome extension** (0.4.0): a worker that restarts while the relay can't be reached keeps the saved link and retries until the relay answers, instead of dropping it; Stop while waiting ends the held session. The access bar is draggable, and Stop can no longer leave a stale "AI" badge behind.
- **Docs**: protocol.md gains Storage, `end`, and a Limits table with what happens at each limit; SECURITY.md and PRIVACY.md describe the 24-hour hold.

## 0.1.0

First public release.

- **Relay** (`relay/`, hosted at agentsocket.dev): Cloudflare Worker and Durable Object. Agents use `/v1/t/<token>/agents.md`, `tools.json` and one URL per tool; apps connect over a WebSocket at `/v1/_ws`. Async tool calls with polling, session resume that keeps links working through a dropped connection (60 s), CSRF check on tool calls, sandboxed tool responses, per-session limits and a best-effort per-IP connection rate limit.
- **SDK** (`@agent-socket/sdk` 0.1.0): register tools, mint, list and revoke links, complete async tasks. Reconnects automatically, resumes the same session, and re-mints links only when the session is gone. Can resume a saved session after a page or worker restart. Runs in browsers, Workers and Node 22+, no dependencies.
- **Chrome extension** (0.3.0): lets an AI chat use one tab you choose (read, click, type, scroll, navigate, screenshot, run JavaScript). Shows a draggable in-page bar with Stop and a toolbar badge while connected, and says so when the link changes. Keeps its link across service-worker restarts. Loads the site's tools from the registry on Connect; the AI can search the registry, save tools locally (you choose Keep or Discard) and submit them for review.
- **Registry** (`registry/`): shared per-site tool profiles with search, and submissions that go live after admin review. Admin pages sit behind Cloudflare Access.
- **Examples**: `examples/minimal` (one tool, browser and Node) and `examples/pixel-art-canvas`.
- **Docs**: [protocol](docs/protocol.md) and [self-hosting](docs/self-hosting.md).
