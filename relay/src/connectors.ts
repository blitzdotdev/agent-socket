// Connector domains (hosted relay): an app owner's own hostname, CNAME'd to
// agentsocket.dev through Cloudflare for SaaS, serves their apps' MCP connector
// at https://<hostname>/mcp. The list is relay/connectors.json, bundled with the
// Worker; a relay can replace it with the CONNECTORS_JSON var (same shape):
//
//   [{ "hostname": "socket.example.com", "apps": [{ "name": "counter", "host": "counter.example.com", "integrity"?: "sha384-…" }] }]
//
//   hostname  the owner's hostname: a lowercase DNS name, listed once, not one of the relay's own
//   apps      the apps its /mcp serves, checked as relay/apps.json is (app-list.ts: names, hosts and tool names
//             unique within the hostname), except that integrity is optional: the owner vouches for their own apps
//             by the CNAME. With it, the page runs the script pinned to that hash, as on the relay's /mcp; without,
//             the manifest's script as is, as at /apps/<host>/mcp.
//
// Only with CONNECTOR_DOMAINS=on (the hosted relay, env.production) is a host
// that isn't the relay's own (RELAY_HOSTS; 127.0.0.1 and localhost with DEBUG=1)
// looked up here: a listed hostname gets the app door (worker.ts), any other
// host 404. Elsewhere (a self-hosted relay, on whatever host) nothing changes.
// A bad bundled list fails when the Worker starts (so the deploy fails); a bad
// CONNECTORS_JSON on the first request that reads it, and then every foreign
// host answers 500 with why, while the relay's own hosts work as before.

import bundled from "../connectors.json"
import type { Env } from "./types"
import { type ApprovedApp, parseAppList } from "./app-list"
import { devHosts, hostOrigin } from "./app-manifest"
import { RELAY_HOSTS } from "./mcp-core"
import { errorResponse } from "./errors"

export interface Connector {
  hostname: string
  /** The name its /mcp gives itself (a chat's connector name), else the hostname. */
  title: string
  apps: ApprovedApp[]
}

/** The list, checked; throws with what is wrong. dev: the apps may be on the harness's 127.0.0.1:<port> hosts. */
export function parseConnectors(raw: unknown, dev: boolean): Map<string, Connector> {
  if (!Array.isArray(raw)) throw new Error("the connector list must be a JSON array")
  const out = new Map<string, Connector>()
  raw.forEach((e: unknown, i) => {
    const at = `connector ${i + 1}`
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(`${at}: must be an object {hostname, apps}`)
    const o = e as { [k: string]: unknown }
    const extra = Object.keys(o).find((k) => !["hostname", "title", "apps"].includes(k))
    if (extra !== undefined) throw new Error(`${at}: unknown key ${JSON.stringify(extra)} (allowed: hostname, title, apps)`)
    const { hostname, title, apps } = o
    if (title !== undefined && (typeof title !== "string" || !title.trim() || title.length > 64)) throw new Error(`${at}: title must be text of 1 to 64 characters`)
    if (typeof hostname !== "string" || !hostOrigin(hostname, false)) throw new Error(`${at}: hostname must be a lowercase domain name, like socket.example.com`)
    if (RELAY_HOSTS.has(hostname)) throw new Error(`${at}: ${hostname} is one of the relay's own hosts`)
    // A route for it would win over another Worker's Custom Domain (registry., mail.) or the fallback origin's.
    if (/(^|\.)(agentsocket|aisocket)\.dev$/.test(hostname)) throw new Error(`${at}: ${hostname} is under the relay's own domains; a connector hostname is the app owner's`)
    if (out.has(hostname)) throw new Error(`${at}: ${hostname} is listed twice`)
    if (!Array.isArray(apps) || !apps.length) throw new Error(`${at} (${hostname}): apps must be a non-empty array`)
    try { out.set(hostname, { hostname, title: typeof title === "string" ? title.trim() : hostname, apps: parseAppList(apps, dev, true) }) } catch (err) {
      throw new Error(`${at} (${hostname}): ${err instanceof Error ? err.message : String(err)}`)
    }
  })
  return out
}

const BUNDLED = parseConnectors(bundled, false)
let fromVar: { raw: string; dev: boolean; list: Map<string, Connector> } | null = null

/** The connector domains: CONNECTORS_JSON if set, else relay/connectors.json. Throws when CONNECTORS_JSON is invalid. */
function connectors(env: Env): Map<string, Connector> {
  const raw = env.CONNECTORS_JSON
  if (raw === undefined || raw === "") return BUNDLED
  const dev = devHosts(env)
  if (fromVar && fromVar.raw === raw && fromVar.dev === dev) return fromVar.list
  let json: unknown
  try { json = JSON.parse(raw) } catch { throw new Error("CONNECTORS_JSON is not JSON") }
  try { fromVar = { raw, dev, list: parseConnectors(json, dev) } } catch (e) { throw new Error(`CONNECTORS_JSON: ${e instanceof Error ? e.message : String(e)}`) }
  return fromVar.list
}

/** Whether `hostname` is a listed connector hostname (any list problem counts as no). */
export function isConnectorHost(env: Env, hostname: string): boolean {
  try { return connectors(env).has(hostname) } catch { return false }
}

/**
 * Who serves this request: null for the relay itself (one of its own hosts, or connector domains are off), else the
 * listed hostname's connector, or the answer for a host it doesn't serve (404; 500 while CONNECTORS_JSON is invalid).
 */
export function connectorOf(url: URL, env: Env): Connector | Response | null {
  if (env.CONNECTOR_DOMAINS !== "on" || RELAY_HOSTS.has(url.host)) return null
  if (env.DEBUG === "1" && /^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/.test(url.host)) return null
  let list: Map<string, Connector>
  try { list = connectors(env) } catch (e) {
    const why = `This relay's connector list is invalid, so it serves no connector domains: ${e instanceof Error ? e.message : String(e)}`
    console.error(why)
    return errorResponse("internal_error", why, 500)
  }
  return list.get(url.host) ?? errorResponse("not_found", "no such host on this relay", 404)
}

/**
 * The relay's own origin for links (LINK_ORIGIN), where a connector hostname's app opened in a browser tab opens its
 * link session, or null when it isn't set or isn't one: https and a DNS name (with DEBUG=1 and APP_DEV_LOCALHOST=1 also
 * http://127.0.0.1:<port> or localhost:<port>, the harness's), no path. Without it a connector hostname serves no tabs.
 */
export function linkOrigin(env: Env): string | null {
  const v = env.LINK_ORIGIN ?? ""
  const m = /^https?:\/\/([^/]+)$/.exec(v)
  return m && hostOrigin(m[1]!, devHosts(env)) === v ? v : null
}
