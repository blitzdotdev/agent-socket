# `@agent-socket/harness`

Runtime end-to-end scenarios for the agent-socket relay + SDK.

Not on npm; runs from the monorepo root.

## Quick start

```bash
# From the repo root:
npm run harness              # builds the SDK, then runs every scenario
node harness/run.mjs 28      # one specific scenario
node harness/run.mjs 40-49   # a range
```

Without `RELAY_URL`, `run.mjs` boots its own `wrangler dev` (`DEBUG=1`, `HEARTBEAT_TIMEOUT_MS=15000`, `RESUME_GRACE_MS=3000`) with Durable Object storage in a fresh temp dir, and stops it at the end. It listens on `HARNESS_PORT` (default: a free port); `HARNESS_INSPECTOR_PORT` pins wrangler's inspector port, and `HARNESS_ENV=production` runs the production config (its sessions are on `SessionServer`; 72 covers the key-value-backed `RelayServer` they moved from). Set `RELAY_URL` (and `WRANGLER_LOG` for log slices and the log checks in 58, 60 and 61) to run against a relay you started yourself; also export the same `HEARTBEAT_TIMEOUT_MS` / `RESUME_GRACE_MS` it runs with, or 51, 54, 60 and 61 SKIP. `LONG_GAP_MS` (default 62000) is how long 58 keeps a session waiting. SDK scenarios import `sdk/dist`, so run `npm run build -w sdk` first when calling `run.mjs` directly.

## Layout

- `run.mjs` — entry point. Discovers `scenarios/NN-*.mjs` files, runs them in numbered order, stops on first failure unless `--continue`. A scenario that returns `{ skip: "reason" }` is reported as SKIP.
- `lib/` — shared helpers:
  - `relay.mjs` — `RELAY_HTTP` / `RELAY_WS`, `httpGet`, `httpPost(path, body)`, `openRawWs({ forceSession?, resumeSession? })`, `killWs(sessionId, { end?, holdMs? })`, `debugState(sessionId)` (storage keys, alarm, hold; no secrets), `evict(sessionId)` (reset the session's Durable Object: memory and sockets gone, storage kept), `resumeGraceMs()`, `heartbeatTimeoutMs()`, `sdkHeartbeat()` (SDK ping interval that fits the relay's liveness window), `until(cond, what, ms)`.
  - `logs.mjs` — tails the wrangler log for failure output; `logMark()` / `logSince(mark)` for log checks.
  - `browser.mjs` — Puppeteer helper for visual scenarios.
  - `assert.mjs` — tiny assertion harness.
  - `blender-driver.py` — runs inside Blender for scenario 66 and stands in for the person (JSON commands on stdin, `@@AS` events on stdout).
- `scenarios/NN-name.mjs` — each scenario exports a default async function. Numbered groups:
  - **01–03** Relay boots, bad URLs, token format
  - **10–19** Raw WS handshake + register + mint + tools.json + agents.md
  - **20–29** SDK happy path, concurrency limits, post-close behavior, a slow call becoming a task
  - **31–40** CSRF defense, tool round-trip, ping-pong, async tasks (raw + SDK), content-type
  - **41–49** SDK reconnect (resume first, re-mint when the session is gone), WS takeover, bad replies/registers, body cap, header passthrough, response sandbox, register timeout, frame cap
  - **50** Puppeteer pixel-art-canvas visual test (SKIP without chromium)
  - **51** App liveness (SKIP unless `HEARTBEAT_TIMEOUT_MS` is short)
  - **52–55** Session resume: raw protocol (same URL, gap behaviour, tools replaced), refused secrets, expiry after the grace window (SKIP unless `RESUME_GRACE_MS` is short), concurrent attempts vs. the live socket
  - **56–57** `update_tools` (raw + SDK)
  - **58–62** Durable sessions: a 62 s gap with an eviction in it, a reset while the app is connected, every way a session ends wiping storage (clean close, alarm expiry, `end`, SDK close while away), hibernation + heartbeat auto-response + liveness alarm, and the limits nothing else covers
  - **63** An app in a browser tab, by a link (Chromium; SKIP without it), on a connector hostname of a relay it boots with `LINK_ORIGIN`: the tab page's headers (CSP from the manifest, no framing, no referrer, no caching) and pinned script; every client gets open, listen and `<name>_call`, and open's tab link and text by the client; the tab boots with the options from the fragment (then out of the address bar) under the AI strip, hands in its link, wakes a listen task with `opened` and its raw link; `<name>_call` (tools.json, a call, a 202 by `task_id` and as an MCP task, `/_as_seal_key`); the person's action at the next listen; `/tab`'s checks and the hour an unopened link works; a reload and a second tab taking over; a framing page refused; the card's Open in new tab (`ui/open-link`; none without `openLinks`; a refusal) and the card pausing; a closed tab; usage events without ids.
  - **64** The shell CLI end to end in a pseudo-terminal (util-linux `script`): approve, refuse with a note, edit, auto, a queue, Ctrl-C, timeout, cut output, hidden characters, ending the session
  - **91** The always-on shell, with stand-ins for launchd and npm: commands at once, the same link after kill -9, SIGTERM and updates, a bad version undone, a new link when the session ended, no network at start
  - **65** The MCP endpoint (`/mcp`): initialize, the tools, agents.md and tools.json through the link, calls (JSON and text bodies, x-headers, GET from tools.json), 202 and task_result, screenshots as image content, bad/foreign/revoked links, browser pages refused, batches and notifications
  - **66** The Blender add-on in a real Blender (background mode; SKIP without `BLENDER_PATH` or a 4.2+ `blender` on PATH): built and installed with Blender's own `--command extension build` / `install-file`, then `lib/blender-driver.py` inside Blender presses Connect / Stop and answers scripts through the same functions the buttons call (no event loop in background mode, so it calls the add-on's `core.tick()` itself). Allow Online Access, /info, /scene, /object, bad input, /python run / 202 / refuse with a note / edited / error / output cap / allow for session and back, a final render, the link dropping while a script waits (withdrawn) and while an async one waits (answered after the resume), a refused resume giving a new link, Stop, the session timer
  - **67** Results over the relay's limits: an SDK reply over 4 MiB → `413 result_too_large` and the connection stays up; an async result over 64 KiB → the task answers 413; a raw app's oversized frame → 1009, the call in flight gets `502 reply_too_large`, the session is held and the same link works after the resume.
  - **72** Production's `v6`: a session made on the old class (`RelayServer`, from before `v4`) answers like an unknown session after the deploy, its app's resume is refused and it registers anew, and new sessions work. (That Cloudflare deleted the old data is checked on production; Miniflare doesn't apply `deleted_classes`.)
  - **73** Stored results: `Prefer: return=link` and results over 256 KiB as links that serve the exact bytes (HTML downgraded), `Prefer: respond-async`, task results as links (`?as=link`, asked with the call, over 256 KiB), a relay-made task whose app goes away, `/mcp` `async` and `result: "link"`, the session's end deleting them.
  - **74** Stored results' limits, on a relay booted with small ones: results and bytes per hour, and expiry by the alarm while the app is away.
  - **84** A task that can't finish ends clearly: polls while the app is away say so (also through `/mcp`'s `task_result` and `tasks/get`, which completes the MCP task after 30 s offline), a relay-made task waiting on its call keeps waiting through the drop and a raw `resume`'s `calls` decide (a named call's late reply completes it, the others `410`), `tasks` ends the app's other tasks (`410`) and keeps the named ones (also one taken over by the app's 202), a resume without them ends none of the app's tasks but every waiting call, and the SDK's own resume names its running tasks and a call running across the drop, while a restarted app's first resume ends nothing without `resume.tasks` and its old task with `tasks: []`.
  - **85** `Prefer: images=link`: a call's JSON reply with two data-URL images comes inline with each image a URL serving its exact bytes and type (other fields unchanged, `Preference-Applied`), a reply big only because of its image comes inline instead of as an automatic link, a task's result polled with it (same URLs every poll, nothing stored twice; data URLs without it), a task still over 256 KiB after linking (one copy, the same link every poll), the 50-image cap, numbers and escapes kept as the app wrote them, 5,000-deep JSON answered unchanged (also through `/mcp`), bad base64 left alone, and no change without it or on a non-JSON reply. 74 covers an image past the limits staying inline, and every image after it.
  - **87** App mode's usage events (`relay/src/usage.ts`), read back through `GET /_debug/usage`: open, card, listen, the page's events, woken, a fallback, a listen at once and one that times out on a connector hostname, each with its fields (client from `clientInfo` or the User-Agent's first token); the errors (an unlisted app host, a rate limit, a bad page origin, a manifest that doesn't load, Events refusals); and no session or task id, token, address, page text or full User-Agent in any of them.
  - **93** Messages between the agents on a session: order, waiting, deletion once read, sealed storage, a link revoked or a session ended mid-call, limits
  - **94** A link with no app (`POST /v1/link`): the commands of its agents.md as written, `/invite`, `/end`, both ways it ends by itself, all of it over `/mcp`, limits
  - **95** `/llms.txt`: plain text, found from the front page, its command and links work
  - **96** An app that shows messages (SDK `onMessage`, `say`): both ways, riding on replies, questions, the app away
  - **97** Files agents send each other: exact bytes, every link of the session and no other, limits, deletion, sealed storage, over `/mcp`, with an app and while it is away
  - **90** `/v1/_ws` rate limit (last, so its burst can't starve the others)
  - **98** The person's agent as an AI SDK model (`@agent-socket/sdk/provider`), with the real `ai` package: agents.md's own commands, streaming, a long wait as a task, the app's tools, structured output, errors and stopped calls, two requests at once, `/mcp`, a drop and a restart with a request open

## Adding a scenario

1. Create `scenarios/NN-short-name.mjs` (next unused number).
2. Export `default async function () { /* asserts */ }`.
3. Use `new Assert("NN-short-name")` to track pass/fail.
4. Reach the relay via `RELAY_HTTP` from `lib/relay.mjs`.
5. Return `{ skip: "reason" }` if a prerequisite is missing.

Example:

```js
import { Assert } from "../lib/assert.mjs"
import { httpPost } from "../lib/relay.mjs"

export default async function () {
  const a = new Assert("99-example")
  const r = await httpPost("/v1/t/bad/agents.md", null)
  a.equal(r.status, 404, "unknown token → 404")
}
```

## Chrome extension tests

Separate from the harness because they need chromium:

```bash
node chrome-extension/test/reconnect.unit.mjs   # mocked WS; no chromium
node chrome-extension/test/reconnect.e2e.mjs    # real chromium; headless=new
```

The E2E uses `/usr/bin/chromium` by default, override with `CHROMIUM_PATH=`.
The unit test drives the vendored SDK at `chrome-extension/lib/sdk/` against a mocked WebSocket.

## CI

`.github/workflows/ci.yml` runs the harness on every push/PR. See that file for the exact matrix.
