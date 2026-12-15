// Connector domains (src/connectors.ts): every hostname in relay/connectors.json
// needs its route on the hosted relay (wrangler.jsonc, env.production), and
// every route there but the custom domains and connect.agentsocket.dev/* must
// be a listed hostname's. A listed hostname without a route never reaches the
// Worker; a route without an entry answers 404. Run by `npm run check -w relay`
// and before `scripts/deploy.sh deploy`.

import fs from "node:fs"
import ts from "typescript"

const dir = new URL("..", import.meta.url)
const { config, error } = ts.parseConfigFileTextToJson("wrangler.jsonc", fs.readFileSync(new URL("wrangler.jsonc", dir), "utf8"))
if (error) throw new Error(`wrangler.jsonc: ${ts.flattenDiagnosticMessageText(error.messageText, "\n")}`)
const listed = JSON.parse(fs.readFileSync(new URL("connectors.json", dir), "utf8")).map((c) => c.hostname)
const routes = (config.env?.production?.routes ?? []).filter((r) => !r.custom_domain && r.pattern !== "connect.agentsocket.dev/*")
const want = (h) => (r) => r.pattern === `${h}/*` && r.zone_name === "agentsocket.dev"

const all = config.env?.production?.routes ?? []
const problems = [
  ...(all.some((r) => r.pattern === "connect.agentsocket.dev/*" && r.zone_name === "agentsocket.dev") ? [] : ["the route connect.agentsocket.dev/* (zone agentsocket.dev) is missing: owners' CNAMEs proxied by their own Cloudflare zone reach the Worker only through it"]),
  ...(config.env?.production?.vars?.CONNECTORS_JSON !== undefined ? ["env.production sets CONNECTORS_JSON: list production's hostnames in relay/connectors.json, so this check can see them"] : []),
  ...listed.filter((h) => !routes.some(want(h))).map((h) => `${h} is in connectors.json but has no route: add { "pattern": "${h}/*", "zone_name": "agentsocket.dev" } to env.production.routes`),
  ...routes.filter((r) => !listed.some((h) => want(h)(r))).map((r) => `the route ${JSON.stringify(r)} is no connectors.json hostname's ({ "pattern": "<hostname>/*", "zone_name": "agentsocket.dev" })`),
]
if (problems.length) {
  console.error(`connector routes:\n  ${problems.join("\n  ")}`)
  process.exit(1)
}
