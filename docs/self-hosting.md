# Self-hosting

The relay and the registry are separate Cloudflare Workers. You can run the relay without the registry.

You need Node 22+, a Cloudflare account and this repo:

```bash
git clone https://github.com/blitzdotdev/agent-socket
cd agent-socket
npm install
```

## Relay

The relay is a Worker with five Durable Object classes and a rate-limit binding: `RelayServer` (a session of the link door), and for apps inside an AI chat ([protocol.md](protocol.md#apps-inside-an-ai-chat-mcp-apps)) `AppSession` (a session's event stream, SQLite-backed), `AppHost` (an app's cached manifest, memory only), plus `LimitsServer` (one per client address: the optional limits and new app sessions per hour, SQLite-backed) and `EventStreams` (one object holding the open MCP Events streams, memory only; [protocol.md](protocol.md#events-mcp)). It keeps each session in Durable Object storage while it lasts, and for up to 24 hours after its app drops; see [protocol.md](protocol.md#storage).

### Run locally

```bash
npm run dev    # wrangler dev on http://localhost:8787
```

Extra arguments go to `wrangler dev`, e.g. `npm run dev -- --port 9000 --ip 0.0.0.0`. To turn on the `/_debug/*` endpoints, copy `relay/.dev.vars.example` to `relay/.dev.vars`.

### Deploy to workers.dev

```bash
cd relay
npx wrangler login
npx wrangler deploy --env=""
```

The relay is then at `https://agent-socket-relay.<your-subdomain>.workers.dev`. `--env=""` selects the top level of `relay/wrangler.jsonc`. Without it wrangler deploys the same thing but warns, because the file also has a `production` environment. That environment holds the routes of the hosted relay at agentsocket.dev; don't deploy it.

For a non-interactive deploy, set `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` instead of running `wrangler login` (see `.env.example` for the token scopes).

App mode's anonymous usage events ([relay/README.md](../relay/README.md#usage-events)) are off unless you turn them on: add `"analytics_engine_datasets": [{ "binding": "USAGE", "dataset": "agent_socket_app_events" }]` to the top level of `relay/wrangler.jsonc` (as its `production` env has), and they go to a Workers Analytics Engine dataset in your own account. Read them with `node relay/scripts/app-usage.mjs` (a token with Account Analytics: Read).

For MCP tasks on `/mcp` (slow calls handed to clients that poll them, such as claude.ai), set a random secret once: `openssl rand -base64 32 | npx wrangler secret put MCP_TASK_SECRET --env=""`. Without it, `/mcp` answers slow calls with the 202 text and `task_result`.

### Use your own domain

Add a route at the top level of `relay/wrangler.jsonc`. The zone must be on the same Cloudflare account.

```jsonc
"routes": [
  { "pattern": "relay.example.com", "custom_domain": true }
],
```

Then deploy as above.

### One connector for your own apps

To give people one connector for your apps, say `https://example.com/mcp`, while the rest of `example.com` stays your site:

1. List your apps in `relay/apps.json` (or the `APPS_JSON` var): their manifest name, host and the hash of their script. See [relay/README.md](../relay/README.md#approved-apps).
2. Route only the relay's paths to the Worker, at the top level of `relay/wrangler.jsonc`:

   ```jsonc
   "routes": [
     { "pattern": "example.com/mcp", "zone_name": "example.com" },
     { "pattern": "example.com/apps/*", "zone_name": "example.com" }
   ],
   ```

   `/apps/*` carries the pages' events, the pinned script and `/apps/runtime.js`. Everything else on the domain is served as before.
3. In `vars`, set `"APPS": "only"` (no links: `/v1/*` answers 404, and `/mcp` lists only your apps) and `"DIRECT_APPS": "off"` (no per-app connector, so the relay serves only the apps on your list), and set `MCP_TASK_SECRET` as above.
4. Deploy, and add `https://example.com/mcp` as a connector in a chat that shows MCP Apps (claude.ai: Settings, Connectors, Add custom connector). Its tools are `open_<name>` and `<name>_listen` for each app; a chat that doesn't show MCP Apps sees none.

Approving an app means trusting it: only its script is pinned (its manifest's CSP domains and text, and what the script loads itself, can change without a new approval), and all apps on `/mcp` share one page origin, so one browser storage, and an app's page could post into another app's session if it learned that session's id. Each app's own `/apps/<host>/mcp` keeps one origin per app (with `DIRECT_APPS=off` it's off). See [protocol.md](protocol.md#approved-apps-on-mcp).

Each setting works alone: without `APPS=only` the same `/mcp` also has the link tools (route `/v1/*` too then); without `DIRECT_APPS=off`, `/apps/<host>/mcp` serves any app host, as agentsocket.dev does.

Connector domains (`relay/connectors.json`, `CONNECTOR_DOMAINS`) are for the hosted relay, which serves owners' hostnames through Cloudflare for SaaS; a self-hosted relay leaves them off and ignores the list.

### Things to check

- The `ratelimits` `namespace_id`s (`48001` for `/v1/_ws`, `48002` for `/apps/*`) must be unique within your Cloudflare account. Change them if another Worker already uses those numbers. Both limits are per client address and best effort: counted in each Cloudflare location separately.
- Settings are in `vars`: `HEARTBEAT_TIMEOUT_MS`, `RESUME_GRACE_MS` (how long a dropped session is held, 24 h by default; an app can ask to be held until it ends the session), the stored results' `RESULTS_PER_HOUR`, `RESULT_BYTES_PER_HOUR` and `RESULT_KEEP_MS`, the `APP_*` limits of apps inside an AI chat, the approved apps (`APPS_JSON`, `APPS`, `DIRECT_APPS`; above), and MCP Events' `EVENTS_*` (streams are off unless `EVENTS_STREAM` is `1`). Optional limits, off unless set: `SESSIONS_PER_IP_DAY`, `LIVE_SESSIONS_PER_IP`, `LINK_CALLS_PER_SEC`, `LINK_CALL_BURST`, and the relay-wide `GLOBAL_SESSIONS_PER_MIN`, `GLOBAL_CALLS_PER_MIN` and `GLOBAL_DELIVERIES_PER_MIN` (alerts to an optional `ALERT_WEBHOOK_URL` secret, a Discord webhook; see [Limits](protocol.md#limits)). See [relay/README.md](../relay/README.md).
- The `AppSession` and `AppHost` classes come with migration `v3` in `relay/wrangler.jsonc` (both the top level and `production`); `wrangler deploy` applies it. It follows `v2` (the per-address limits' `LimitsServer`): deploy `v2` first, since wrangler skips a migration whose tag comes before one already applied. Apps inside an AI chat need `MCP_TASK_SECRET`: it seals their session and listen-task ids, and without it app mode answers an error. `EventStreams` comes with migration `v5` (both configs; `v4` is the hosted relay's own).
- The Worker also exports `SessionServer`, the class the hosted relay moved its sessions to because its `RelayServer` is key-value-backed ([relay/README.md](../relay/README.md#session-classes)). The top level doesn't bind it and has no `RELAY_OLD`: a self-hosted relay's `RelayServer` is SQLite-backed already, so there is nothing to change.
- Sessions are kept in Durable Object storage while they last, so the relay bills for storage and an alarm per session as well as requests; an idle session hibernates and costs no duration. Each session's storage is deleted when it ends.
- Never set `DEBUG` in `wrangler.jsonc`. It enables endpoints that close other people's sessions.
- The relay does not know its own hostname. Minted links use the base URL the app connected with.

### Point clients at it

- SDK: `connect({ baseUrl: "https://relay.example.com", ... })`.
- Chrome extension: popup, **Settings**, relay URL.

Check it:

```bash
curl -i https://relay.example.com/v1/t/notarealtoken00000/agents.md   # 404 not_found
curl -i https://relay.example.com/v1/_ws                               # 400 protocol_error
```

## Registry

The registry (`registry/`) serves shared per-site tool profiles to the Chrome extension and takes submissions that an admin reviews. It is a Worker plus a D1 database, built with [teenybase](https://www.npmjs.com/package/teenybase), and its admin pages must sit behind Cloudflare Access.

The full steps are in [registry/README.md](../registry/README.md) under "Deploy". In short:

1. In `registry/wrangler.jsonc`, change the `routes` pattern to your domain and make sure the rate-limit `namespace_id` is unique in your account. `workers_dev` stays off, so `/admin` is only reachable through Access.
2. Create a Cloudflare Access application for `<your domain>/admin` and put its team domain and audience tag in `vars.ACCESS_TEAM_DOMAIN` and `vars.ACCESS_AUD`.
3. Put `JWT_SECRET`, `ADMIN_JWT_SECRET`, `ADMIN_SERVICE_TOKEN` and `IP_HASH_SECRET` in `registry/.prod.vars`.
4. From `registry/`: `npx teeny deploy --remote` (creates the D1 database, applies migrations, deploys), then `npx teeny secrets --remote --upload`.
5. Check `curl https://<your domain>/v1/sites`.
