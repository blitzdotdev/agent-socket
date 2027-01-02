# Relay

The Cloudflare Worker and Durable Object behind agentsocket.dev. Apps hold a WebSocket to it; agents call tools over HTTPS; the relay forwards each call to the app and returns the reply. The wire format is in [docs/protocol.md](../docs/protocol.md).

## How it is built

- `src/worker.ts` routes requests. A new `/v1/_ws` connection gets a fresh 8-character session id, and every request for that session goes to the Durable Object named by it (`idFromName`).
- `src/relay-do.ts` is the Durable Object, built on [PartyServer](https://github.com/cloudflare/partykit/tree/main/packages/partyserver), one per session (`SessionServer`; see [Session classes](#session-classes)). It holds the app's socket and in-flight calls in memory, and the registration (tools, `agents.md`), the session's tokens and the hold deadline in its storage through the key-value API, its stored results (tasks and results answered as links) in a SQL table, reloaded in `onStart`, so a session survives hibernation, eviction and restarts. One alarm drives the hold's expiry and the liveness check. It hibernates (`hibernate: true`): the runtime answers the SDK's heartbeat frame itself (`setWebSocketAutoResponse`), so an idle session costs no duration. The storage layout is in the file's header and in [docs/protocol.md](../docs/protocol.md#storage).
- `src/ai.ts` is `/ai`, the AI providers' APIs answered by a person's agent ([docs/protocol.md](../docs/protocol.md#an-agent-as-an-ai-provider)): `src/ai-formats.ts` has each API's format, and `src/provider.ts` the queue in the link's session and the agent's instructions.
- `src/mcp.ts` and `src/apps.ts` are the two MCP servers: `/mcp` (the link door's tools, and the approved apps of `apps.json`, read by `src/app-list.ts`) and `/apps/<host>/mcp` (an app inside an AI chat). Both use `src/mcp-core.ts`: the two protocol eras and MCP tasks with sealed ids. App mode adds `src/app-manifest.ts` (the app's manifest, and `AppHost`, one Durable Object per app host that caches it in memory), `src/app-session.ts` (`AppSession`, one SQLite-backed Durable Object per session, holding its event stream); new app sessions per client address are counted in `src/limits.ts` (`LimitsServer`).
- `src/events.ts` is the MCP Events extension on both servers (protocol 2026-07-28): `app.event` from an `AppSession`'s events, `task.completed` from a link session's `task_done` table. `src/event-hooks.ts` keeps webhook subscriptions in the session's own object and POSTs from it; `src/event-streams.ts` is `EventStreams`, one object (memory only) holding every open `events/stream`. See [protocol.md](../docs/protocol.md#events-mcp).
- `src/tokens.ts` generates and parses session ids, tokens and resume secrets, and derives what is stored in their place: verifier hashes, sealed tokens, the resume check value.
- `src/connectors.ts` reads `connectors.json`: the [connector domains](#connector-domains), owners' hostnames that serve their apps' `/mcp`.
- `public/` holds the landing and privacy pages, static assets that the Worker serves through the `ASSETS` binding on the relay's own hosts (it runs first, `run_worker_first`, so a connector domain never gets them). `public/privacy.html` is generated from `PRIVACY.md` by `npm run privacy:html` at the repo root.

## Routes

| Route | |
|---|---|
| `GET /`, `GET /privacy` | Static pages from `public/`. On a [connector domain](#connector-domains) only `POST /mcp` and its apps' `/apps/*` routes exist; everything else, and every route on another host that isn't the relay's own, is `404`. |
| `GET /download` | 302 to the latest GitHub release's `agent-socket-extension.zip`. |
| `GET /v1/_ws` (WebSocket) | New app session. Rate-limited per IP. |
| `GET /v1/_ws?session=<id>` (WebSocket) | Resume that session; the first frame must carry the resume secret. |
| `GET /v1/t/<token>/agents.md` | The app's briefing. |
| `GET /v1/t/<token>/tools.json` | The app's tools. |
| `<METHOD> /v1/t/<token>/<path>` | Call a tool. Body up to 1 MiB (a file for the other agents, `POST …/_as_files`: 4 MiB). |
| `GET /v1/t/<token>/_as_tasks/<id>` | Poll an async call (`?as=link`: its result as a link). |
| `GET /v1/t/<token>/_as_results/<id>` | A stored result's bytes. |
| `POST /v1/feedback`, `POST /v1/t/<token>/_as_feedback` | Agent feedback (`src/feedback.ts`), kept in the `FEEDBACK` D1 database. |
| `POST /v1/t/<token>/_as_events/<poll\|subscribe\|unsubscribe\|stream>` | `/mcp`'s Events for the link (`task.completed`), through the link's checks. |
| `POST /mcp` | The link door's tools over MCP, and the [approved apps](#approved-apps) for clients that show MCP Apps. |
| `POST /apps/<host>/mcp` | An app inside an AI chat: its open and listen tools and its loader page, from `https://<host>/.well-known/agent-socket-app.json`. |
| `POST /apps/<host>/s/<session>/event`, `GET /apps/<host>/s/<session>/state` | The app's page posts events and asks whether the agent listens (and which tab the app is open in). Only from the page's own origin. |
| `GET /apps/<host>/tab`, `POST /apps/<host>/s/<session>/tab`, `POST /apps/<host>/s/<session>/leave` | On a connector domain with `LINK_ORIGIN`: the app in a browser tab (the session in the link's fragment), and the tab handing in its agent-socket link. [protocol.md](../docs/protocol.md#an-app-in-a-browser-tab). |
| `GET /apps/<host>/script.js` | An approved app's script, pinned: adds the manifest's script with the approved `integrity`. |
| `GET /apps/runtime.js` | The SDK's MCP App transport (`@agent-socket/sdk/mcp-app`), a static asset in `public/apps/`. |
| `GET /_debug/health`, `POST /_debug/kill-ws/<id>[?end=1\|?hold=<ms>]`, `GET /_debug/state/<id>`, `POST /_debug/evict/<id>`, `GET /_debug/usage` | Only with `DEBUG=1`. `/_debug/usage`: the last 200 [usage events](#usage-events) this isolate recorded, with or without the `USAGE` binding. |

## Configuration

`vars` in `wrangler.jsonc`:

| Var | Default | |
|---|---|---|
| `MAX_SYNC_TOOL_MS` | 30000 | Only for sessions on a key-value-backed class (a relay self-hosted before 2026-10-05, see [Session classes](#session-classes)): how long a tool call waits for the app's reply before `504 tool_timeout`. Elsewhere a call becomes a task after 5 s. |
| `RESULTS_PER_HOUR` | 1000 | Results a session may store (task results, results answered as links) in a rolling hour; past it, `429 too_many_results`. |
| `RESULT_BYTES_PER_HOUR` | 1073741824 | …and their bytes (1 GiB). |
| `RESULT_KEEP_MS` | 86400000 | How long a stored result is kept at most (24 h). A task still waiting for its app this long ends with `504 tool_timeout`. |
| `RESULT_READ_KEEP_MS` | 3600000 | …and after its first read, if that's sooner (an hour). |
| `RESULT_BYTES_HELD` | 4294967296 | Stored results a session may hold at once (4 GiB, under Cloudflare's 10 GB per object); past it, `429 too_many_results`. |
| `FILE_BYTES_HELD` | 104857600 | [Files](../docs/protocol.md#files) agents sent each other that a session may hold at once (100 MiB), within the stored results' limits above; past it, `429 too_many_results`. |
| `FILE_BYTES_PER_ADDRESS_HOUR` | 1073741824 | …and bytes of files one client address may send in a rolling hour (1 GiB), whatever the link; past it, `429 rate_limited`. `0`: no limit. |
| `MESSAGE_READ_KEEP_MS` | 3600000 | [Messages](../docs/protocol.md#messages) between agents: how long one is kept once everyone it was for has read it (an hour)… |
| `MESSAGE_KEEP_MS` | 86400000 | …and at most, read or not (24 h). |
| `MESSAGE_WAIT_MS` | 25000 | How long `GET /read?wait=true` waits for a message. |
| `MESSAGE_MAX_BYTES` | 65536 | One message's text. |
| `MESSAGES_HELD` | 500 | Messages a session may hold at once; past it, `429 too_many_messages`. `0`: no limit. |
| `MESSAGE_BYTES_HELD` | 4194304 | …and their text in all (4 MiB). `0`: no limit. |
| `MESSAGES_PER_MIN` | 60 | Messages a minute on one link. `0`: no limit. |
| `LINK_IDLE_MS` | 604800000 | [A link with no app](../docs/protocol.md#a-link-with-no-app) ends this long after its last message, file or read (7 days)… |
| `LINK_UNUSED_MS` | 3600000 | …or this long after it was made, if nobody said anything (an hour). |
| `LINKS_PER_ADDRESS_HOUR` | 1000 | New links with no app per client address in a rolling hour. `0`: no limit. |
| `HEARTBEAT_TIMEOUT_MS` | 50000 | How long the app's socket may stay silent before the relay drops it and holds the session for resume. The SDK pings every 25 s. |
| `RESUME_GRACE_MS` | 86400000 | How long a dropped app's session is held for resume (24 h), in Durable Object storage. A session registered with `keep` is held until the app ends it. `0` turns resume off. |
| `APP_MANIFEST_TTL_MS` | 3600000 | How long an app's manifest is cached (an hour); a manifest that failed to load is retried after a minute at most. |
| `AI_NO_AGENT_MS` | 60000 | An app's AI request on a [provider link](../docs/protocol.md#an-agent-as-an-ai-provider) fails when no agent has listened for this long… |
| `AI_AGENT_GONE_MS` | 600000 | …or when the one that took it hasn't called for this long. |
| `AI_PING_MS` | 15000 | A quiet stream to the app gets a ping this often. |
| `AI_HOLD_MS` | 90000 | An answer in one piece that takes longer starts with blanks, so the app's client doesn't give up. |
| `APP_SESSIONS_PER_ADDRESS_HOUR` | 60 | New app sessions per client address in an hour, counted at the page's first event (opens store nothing and aren't capped). `0`: no limit. |
| `APP_EVENTS_PER_MIN` | 60 | Events a session's page may post in a minute. `0`: no limit. |
| `APP_EVENTS_MAX` | 200 | A session's rolling window of page events: older ones go. `0`: no limit. |
| `APP_SESSION_MAX_BYTES` | 1048576 | …and of a session's bytes (1 MiB). `0`: no limit. |
| `APP_EVENT_MAX_BYTES` | 65536 | One page event's body. `0`: the 1 MiB request cap. |
| `APP_LISTEN_WAIT_MS` | 25000 | How long the listen tool waits when the client offers no MCP tasks. |
| `APP_SESSION_TTL_MS` | 604800000 | An app session is deleted this long after its last event (7 days)… |
| `APP_UNOPENED_TTL_MS` | 3600000 | …or this long after it was made, if its page never opened (1 hour). |
| `FEEDBACK_PER_ADDRESS_HOUR` | 100 | Feedback per client address in a rolling hour. `0`: no limit. |
| `FEEDBACK_KEEP_DAYS` | 90 | How long feedback is kept; older rows are deleted as new ones arrive. |
| `FEEDBACK_PER_HOUR` | 1000 | Feedback on the whole relay in a rolling hour (the global `LimitsServer`); a refusal alerts. `0`: no limit. |
| `FEEDBACK_MAX_DB_BYTES` | 2000000000 | Past this database size new feedback gets `507 storage_full` (and an alert). `0`: no limit. |
| `EVENTS_STREAM` | unset | `1` offers Events push delivery (`events/stream`), held by the one `EventStreams` object; off otherwise (`events/stream` answers `Unsupported`). The production env sets it. |
| `EVENTS_MAX_STREAMS` | 10000 | Open streams on the relay at once. `0`: no limit. |
| `EVENTS_STREAMS_PER_PRINCIPAL` | 10 | Open streams per link (app mode: per session). `0`: no limit. |
| `EVENTS_STREAMS_PER_ADDRESS` | 100 | Open streams per client address. `0`: no limit. |
| `EVENTS_STREAM_MAX_BYTES` | 1048576 | Bytes written to one stream and not yet read (1 MiB); past it the stream ends (`terminated`) and its client reconnects. `0`: no limit. |
| `EVENTS_STREAMS_MAX_BYTES` | 67108864 | …and to all streams together (64 MiB, under the stream object's 128 MB). `0`: no limit. |
| `EVENTS_SUBS_PER_PRINCIPAL` | 50 | Events webhook subscriptions per link (app mode: per session). `0`: no limit. |
| `EVENTS_SUBS_PER_SESSION` | 200 | …and per link session, all its links together. `0`: no limit. |
| `EVENTS_DELIVERIES_PER_MIN` | 600 | Webhook delivery attempts per subscription in a minute; more wait. `0`: no limit. |
| `EVENTS_SESSION_DELIVERIES_PER_MIN` | 600 | …and per session object, all its subscriptions together. `0`: no limit. |
| `APPS_JSON` | unset | The approved apps as a JSON array, replacing `apps.json` ([below](#approved-apps)). Checked on the first request that reads it; an invalid one turns off the app door only (logged; `/apps/*` answers `500` with the reason, `/mcp`'s app requests `-32603` with it) and the link tools keep working. |
| `APPS` | unset | `only`: serve the app door alone. `/v1/*` answers `404`, and `/mcp` serves only the approved apps (no link tools, no `feedback`, no `task.completed`). |
| `CONNECTOR_DOMAINS` | unset | `on`: serve the [connector domains](#connector-domains) and answer `404` to any other host that isn't the relay's own (agentsocket.dev, aisocket.dev and their `www.`; with `DEBUG=1` also 127.0.0.1 and localhost). The production env sets it. Unset, every host is the relay. |
| `LINK_ORIGIN` | unset | The relay's own origin (`https://agentsocket.dev`): a connector domain's app opened in a [browser tab](../docs/protocol.md#an-app-in-a-browser-tab) opens its link session there, and the agent's `<name>_call` goes there. Unset (or not an https origin), connector domains serve no tabs. The production env sets it. |
| `AGENTS_MD_NOTE` | unset | A line added at the end of every agents.md the relay serves, after the app's own text. The production env sets it ("Agent Socket is a free public service. Use it freely, but please don't abuse it."); a self-hosted relay normally leaves it unset. |
| `CONNECTORS_JSON` | unset | The connector domains as a JSON array, replacing `connectors.json`. Checked on the first request that reads it; an invalid one turns off connector domains only (logged; every foreign host answers `500` with the reason). |
| `DIRECT_APPS` | unset | `off`: no per-app connector. Every `/apps/<host>/mcp` answers `404`, the approved apps' too (they are reached through `/mcp`); their page endpoints and `script.js` stay. |
| `MCP_TASK_SECRET` | unset (a secret) | Seals MCP task ids and app session ids. Without it `/mcp` offers no tasks and app mode answers an error. |
| `DEBUG` | unset | `1` enables `/_debug/*`, `?force_session=` on `/v1/_ws` and extra logging. Local only: set it in `.dev.vars`, never in `wrangler.jsonc`. |
| `APP_DEV_LOCALHOST` | unset | With `DEBUG=1`, `1` lets app hosts be `127.0.0.1:<port>` or `localhost:<port>` over http (the harness). Never in production. |

Bindings: `RELAY` (the link door's Durable Object, `SessionServer`; see [Session classes](#session-classes)), `APP_SESSION` and `APP_HOST` (app mode's), `EVENT_STREAMS` (`EventStreams`, migration `v5`: the open Events streams, one object named `all`), `LIMITS` (one Durable Object per client address: the optional session limits, and app mode's new sessions per hour; `src/limits.ts`) `WS_RATE_LIMIT` (100 `/v1/_ws` upgrades per 10 s per IP, per Cloudflare location), `APPS_RATE_LIMIT` (300 `/apps/*` requests per 10 s per IP, per Cloudflare location), `FEEDBACK` (a D1 database for agent feedback; without an id, `wrangler deploy` creates it, and without the binding the relay keeps no feedback) and, in production only, `USAGE` (a Workers Analytics Engine dataset for app mode's [usage events](#usage-events); opt-in: without the binding none are written). Read feedback with `npx wrangler d1 execute agent-socket-feedback --remote --env production --command "SELECT at, app, link_label, text FROM feedback ORDER BY id DESC LIMIT 50"`. Optional limits in `vars`, off unless set: `SESSIONS_PER_IP_DAY`, `LIVE_SESSIONS_PER_IP`, `LINK_CALLS_PER_SEC`, `LINK_CALL_BURST`, and relay-wide `GLOBAL_SESSIONS_PER_MIN` (link and app sessions), `GLOBAL_CALLS_PER_MIN` (the link door's requests and app mode's: MCP requests and the page's requests) and `GLOBAL_DELIVERIES_PER_MIN` (Events webhook POSTs, apart from agent requests; all counted in one `LimitsServer` named `global`; an alert at half and at the number, to the `ALERT_WEBHOOK_URL` secret, and refused at twice it); the production env sets them. Fixed limits in the code: 50 tokens, 100 in-flight calls and 100 pending async tasks per session, 4 MiB WebSocket frames and stored results, 5 s before an unanswered call becomes a task, results over 256 KiB answered as links, 65,536-character `agents.md`, 10 s to register or resume. The full list, with what happens at each, is in [docs/protocol.md](../docs/protocol.md#limits).

## Usage events

App mode records anonymous usage events (`src/usage.ts`), so the operator sees which steps of an app inside an AI chat work and which fail, on every door: `/apps/<host>/mcp`, the approved apps on `/mcp` and the connector domains. One Workers Analytics Engine data point per step, in the dataset `agent_socket_app_events` (binding `USAGE`; Analytics Engine creates the dataset on the first write). Opt-in: only the `production` env has the binding, and a relay without it writes nothing. With `DEBUG=1` the last 200 are kept in memory for `GET /_debug/usage` either way. A wake is recorded once, by the poll that took its events, and a replaced listen by the listen that replaced it. Requests refused by the per-address rate limit are recorded at most once per serving host and app host per isolate every 10 s.

| Field | |
|---|---|
| `blob1` | The serving host: the connector domain, or the relay's own host. |
| `blob2` | The door: `app_mcp` (`/apps/<host>/mcp`), `mcp` (`/mcp`), `page` (the page's endpoints). |
| `blob3`, `index1` | The app host (the sampling key). `(invalid)`: not a host name; `(unknown)`: a card or task of no app this server serves. |
| `blob4` | The app's name, when known. |
| `blob5` | The step: `open`, `card` (the card's `resources/read`), `listen` (started), `woken`, `listen_end` (without an event), `page_event`, `fallback`, `state` (errors only), `events` (`events/subscribe`, `events/stream`, `events/unsubscribe`, and failed polls), `request` (anything else that failed). |
| `blob6` | The detail: the page event's kind; the listen's mode (`task`, `wait`, `at_once`); the Events method; the MCP method (`other` for a name the relay doesn't know). |
| `blob7` | The outcome: `ok`, `started`, `stored`, `sent`, `timeout`, `replaced`, or the error code answered (`manifest_failed`, `rate_limited`, `csrf_denied`, `unlisted_app`, `bad_session`, `unknown_task`, `session_ended`, an Events error name such as `Forbidden` or `CallbackEndpointError`, …). |
| `blob8` | The client: MCP `clientInfo` as `name/version` (protocol 2026-07-28 sends it on every request), else `ua:` and the User-Agent's first product token; on the page's endpoints `claude.ai` (its sandbox origin) or `page`. |
| `blob9` | The MCP protocol version of the request, when it names one. |
| `double1`, `double2`, `double3` | How long a listen waited (ms); how many events a wake or a fallback carried; `1` when a page event came while an agent listened. |

Never content, event text or data, session or task ids, tokens, IP addresses or full user agents ([PRIVACY.md](../PRIVACY.md)). Analytics Engine keeps them 3 months. Harness scenario 87 checks the steps and that nothing private is written.

Read them with `node relay/scripts/app-usage.mjs [hours]` (per serving host and app: opens, cards, listens, wakes, page events by kind, fallbacks, Events, errors by code, clients; the last 24 hours by default) or `node relay/scripts/app-usage.mjs --errors [hours]` (the error events, newest first). It uses the Analytics Engine SQL API with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN` from the environment or the repo's `.env` (`ENV_FILE` names another); the token needs Account > Account Analytics > Read.

Cost: each data point is one write. Workers Paid includes 10 million a month (then $0.25 per million) and 1 million SQL queries (then $1.00 per million); Workers Free 100,000 writes and 10,000 queries a day ([pricing](https://developers.cloudflare.com/analytics/analytics-engine/pricing/), which also says Analytics Engine isn't billed yet). An app session is a few dozen events, so testing costs nothing.

## Approved apps

`apps.json` lists the apps the generic `/mcp` serves next to the link tools, to clients that show MCP Apps (claude.ai, for one): one connector, `https://<relay>/mcp`, for the link door and every approved app. Each entry is `{name, host, integrity}`: the manifest's `name` (the tools are `open_<name>` and `<name>_listen`), the host that serves the manifest, and the Subresource Integrity value of the manifest's `script`. The page runs that script only if it matches, so approving an app approves that version of its code. The list ships empty. How `/mcp` serves them: [protocol.md](../docs/protocol.md#approved-apps-on-mcp).

To add an app:

1. Check that the app works through its own connector, `https://agentsocket.dev/apps/<host>/mcp`, and read its manifest (`https://<host>/.well-known/agent-socket-app.json`) and its script.
2. Check that the script is served with CORS (`Access-Control-Allow-Origin: *` or the page's origin): the integrity check needs it. `curl -sI <script URL> | grep -i access-control`.
3. Hash the exact script the manifest names: `curl -s <script URL> | openssl dgst -sha384 -binary | openssl base64 -A`, and prefix `sha384-`.
4. Add `{"name": "<manifest name>", "host": "<host>", "integrity": "sha384-…"}` to `apps.json`. The manifest's `open.name`, if it sets one, must be `open_<name>`. A bad entry (an unknown key, a host listed twice, tool names that clash with another app's) stops the Worker at startup: `npm run dev` shows it, and a deploy with it fails.
5. Open a pull request; it takes effect with the next deploy.

What approving means:

- Only the entry script is pinned. The live manifest can still change, without a new approval, its CSP domains (where the page may connect and load from), its text (`title`, `card`, `open.description` and `inputSchema`, `agentsMd`), and whatever the script loads itself (chunks, other scripts). Approving an app trusts its host for those.
- Approved apps on `/mcp` share one page origin on claude.ai: one browser storage, and one app's page could post into another approved app's session if it learned that session's id. Approve an app on `/mcp` only if you would trust it like every other approved app. Its own address, `/apps/<host>/mcp`, keeps one origin per app.
- On `/mcp` no page may call the link tools or an open tool (`_meta.ui.visibility: ["model"]`), so an app's page can't use another app's or a link's tools through the shared server.

When the app ships a new script, its pages fail to run it (the card says so) until its `integrity` is updated the same way. A new approval reaches open chats at once: the relay serves the pin from `/apps/<host>/script.js` with `no-cache`, not from the card that claude.ai keeps.

## Connector domains

`connectors.json` lists app owners' hostnames that serve their apps' connector from the hosted relay, such as `https://socket.example.com/mcp`. Each entry is `{hostname, title?, apps}` (`title`: the name its `/mcp` gives itself, which a chat pre-fills as the connector's name; default the hostname); `apps` is checked like `apps.json`, per hostname, except that `integrity` is optional (the owner vouches for their own apps by the CNAME; with it the script is pinned). The list ships empty. It needs `CONNECTOR_DOMAINS=on` (the production env). What the hostname serves: [protocol.md](../docs/protocol.md#connector-domains).

The routes: agentsocket.dev has Cloudflare for SaaS on, with the fallback origin `connect.agentsocket.dev` (an `AAAA 100::` record, proxied; the Worker answers, there is no origin server). The production env routes `connect.agentsocket.dev/*` to the Worker (for owners whose CNAME is proxied by their own Cloudflare zone; untested, so owners are asked for a DNS-only CNAME), and one route per listed hostname. There is no `*/*` route: a route takes precedence over a Custom Domain on the same host, so it would take `registry.agentsocket.dev` and `mail.agentsocket.dev` from their Workers. `npm run check -w relay` and `scripts/deploy.sh deploy` fail when a listed hostname has no route or a route has no listed hostname (`scripts/check-connector-routes.mjs`).

To add a hostname:

1. Check the owner's apps work through their own connector, `https://agentsocket.dev/apps/<host>/mcp`. For a pinned app, hash its script as in [Approved apps](#approved-apps).
2. The owner adds a CNAME from their hostname to `connect.agentsocket.dev`, **DNS-only** (grey cloud) if their DNS is on Cloudflare. A proxied CNAME runs their own zone's settings first (bot challenges, WAF, cache) and reaches the Worker only through the `connect.agentsocket.dev/*` route; that path isn't tested yet.
3. Add the hostname as a custom hostname on agentsocket.dev, and wait until it's active (before the deploy: the route for it most likely needs it): SSL/TLS, Custom Hostnames, Add (HTTP validation), or by the API with a token that has "SSL and Certificates: Edit" on the zone: `POST /zones/<zone id>/custom_hostnames` with `{"hostname": "socket.example.com", "ssl": {"method": "http", "type": "dv"}}`. Cloudflare issues the certificate once the CNAME is in place.
4. Add `{"hostname": "socket.example.com", "title": "<the app's name>", "apps": [{"name": "<manifest name>", "host": "<host>"}]}` to `connectors.json` (with `"integrity": "sha384-…"` to pin an app's script), and in the same change add `{ "pattern": "socket.example.com/*", "zone_name": "agentsocket.dev" }` to `env.production.routes` in `wrangler.jsonc`. A bad entry stops the Worker at startup, so a deploy with it fails.
5. Open a pull request; it takes effect with the next deploy, whose smoke test checks each listed hostname (`POST /mcp` answers, `/` is 404). The owner's connector is then `https://socket.example.com/mcp`. A custom hostname without a route doesn't reach the Worker at all (Cloudflare answers from the empty fallback origin, a 52x error).

## Session classes

A session is one Durable Object of the class bound as `RELAY`, `SessionServer`, SQLite-backed. It was called `RelayServer`. The hosted relay's `RelayServer` was created key-value-backed, before SQLite-backed classes existed, and a class can't change its storage backend, so production's migration `v4` (2026-12-12) added `SessionServer`, the same code under a new name, for new sessions, and the old class stayed bound as `RELAY_OLD` while its sessions drained.

Production's `v6` (2026-12-26) deleted `RelayServer` (`deleted_classes`), with `RELAY_OLD` and the worker's fallback to it. It came early, without the planned backup: 22,541 of its objects still held data, against the privacy policy's 24 hours, and a Durable Object's storage can't be exported anyway. An app still on the old class gets `resume_failed` and opens a new session; the SDK, the extension, the shell and Blender handle that and show the new link. At the top level, `v6` renames `RelayServer` to `SessionServer` instead, so a relay set up from this config keeps its sessions.

An object that holds no session answers an agent request with an `x-as-no-session` header before PartyServer's setup runs, so it writes nothing and stays without storage; the worker strips the header, and every request to a session that isn't there gets the same answer.

Stored results (calls that become tasks after 5 s, `Prefer: respond-async`, results as links; [protocol.md](../docs/protocol.md#async-calls)) and Events' `task.completed` need SQLite. The session class keeps the earlier path for a key-value-backed object (`MAX_SYNC_TOOL_MS` and `504`, task results in key-value storage up to 64 KiB, `Prefer` ignored): a relay set up from the top level before 2026-10-05 has one (its `v1` made a key-value-backed class then), and keeps it after `v6` renames it.

`HARNESS_ENV=production npm run harness` runs the integration harness against the production config locally; scenario 72 makes a session with the production config from before `v4`, then checks it after `v6`.

## Changing tools mid-session

A second `register` is refused, but a registered app can replace its tool list with an `update_tools` frame; every agent URL stays the same:

```jsonc
// app → relay
{ "type": "update_tools", "id": "u1", "tools": [{ "method": "POST", "path": "/b", "description": "…", "input_schema": {} }], "agentsMd": "# optional" }
// relay → app
{ "type": "update_tools_reply", "id": "u1", "ok": true }
{ "type": "update_tools_reply", "id": "u1", "ok": false, "error": { "code": "reserved_path", "message": "path is reserved: /agents.md" } }
```

`tools` and `agentsMd` are validated exactly like `register`'s (path syntax, reserved `/agents.md` / `/tools.json` / `/_as_*` paths, duplicate `METHOD path`, 64 KB agents.md); error codes are the same (`reserved_path`, `protocol_error`, `agents_md_too_large`). On success the whole list is replaced (tools not in it stop being routed: `404`) and `agentsMd` too when the frame has it (omit it to keep the current one). On error nothing changes and, unlike a bad `register`, the session stays up. Calls already forwarded to the app aren't affected. Before `register` the frame gets `protocol_error` "register first". A later `resume` carries a full registration and replaces the tools again, so the app must resume with its current set (the SDK does: `session.updateTools(tools, agentsMd?)`).

## Local development

From the repo root:

```bash
npm install
cp relay/.dev.vars.example relay/.dev.vars   # optional: DEBUG=1
npm run dev                                  # wrangler dev on http://localhost:8787
```

The integration harness (`npm run harness`) starts its own relay with short timeouts. To run it against a relay you started with `DEBUG=1` in `.dev.vars`: `npm run build -w sdk`, then `RELAY_URL=http://localhost:8787 node harness/run.mjs all`.

## Deploy

The top level of `wrangler.jsonc` deploys to your workers.dev subdomain with `npx wrangler deploy --env=""`. See [docs/self-hosting.md](../docs/self-hosting.md) for custom domains.

The `production` environment is the hosted relay at agentsocket.dev (and its alias aisocket.dev). Maintainers deploy it with `bash scripts/deploy.sh deploy`, which reads `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` from `.env` (see `.env.example`), runs `wrangler deploy --env production` and smoke-tests the live URLs.
