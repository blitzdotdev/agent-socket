// The approved apps: the apps the generic /mcp serves to chats that show MCP
// Apps, next to the link tools (apps.ts, appDoor). The list is relay/apps.json,
// bundled with the Worker, so adding an app is a pull request and a deploy; a
// relay can replace it with the APPS_JSON var (a JSON array in the same shape).
//
//   [{ "name": "counter", "host": "counter.example.com", "integrity": "sha384-…" }]
//
//   name       the app's manifest name: its tools on /mcp are open_<name> and <name>_listen (and on a connector
//              hostname with tabs, <name>_call). The list names them, so a clash is found when the list loads, before
//              any manifest is fetched.
//   host       where the manifest is (https://<host>/.well-known/agent-socket-app.json), as in /apps/<host>/mcp
//   integrity  the approved script, as a Subresource Integrity value (sha256-, sha384- or sha512-, base64): the page
//              runs the manifest's script only if it hashes to this, so approving the app approves that code
//
// Unknown keys, a duplicate name or host, and two apps whose tool names clash
// are refused: the bundled list when the Worker starts (so a deploy with a bad
// list fails), APPS_JSON on the first request that reads it (/mcp and /apps/*
// then answer 500 with the reason). The link tools never clash: none starts
// with open_ or ends in _listen or _call.

import bundled from "../apps.json"
import type { Env } from "./types"
import { devHosts, hostOrigin } from "./app-manifest"

export interface ApprovedApp {
  name: string
  host: string
  /** Always set in this list; a connector domain's list (connectors.ts) may leave it out. */
  integrity?: string
}

const NAME_RE = /^[a-z][a-z0-9_]{0,31}$/
const INTEGRITY_RE = /^sha(?:256|384|512)-[A-Za-z0-9+/]{43,86}={0,2}$/

/**
 * The list, checked; throws with what is wrong. dev: the harness's 127.0.0.1:<port> hosts are allowed. integrityOptional:
 * a connector domain's list (connectors.ts), where an app without it runs its manifest's script as is.
 */
export function parseAppList(raw: unknown, dev: boolean, integrityOptional = false): ApprovedApp[] {
  if (!Array.isArray(raw)) throw new Error("the app list must be a JSON array")
  const hosts = new Set<string>()
  const tools = new Map<string, string>()
  return raw.map((e: unknown, i) => {
    const at = `app ${i + 1}`
    if (!e || typeof e !== "object" || Array.isArray(e)) throw new Error(`${at}: must be an object {name, host, integrity}`)
    const o = e as { [k: string]: unknown }
    const extra = Object.keys(o).find((k) => !["name", "host", "integrity"].includes(k))
    if (extra !== undefined) throw new Error(`${at}: unknown key ${JSON.stringify(extra)} (allowed: name, host, integrity)`)
    const { name, host, integrity } = o
    if (typeof name !== "string" || !NAME_RE.test(name)) throw new Error(`${at}: name must match [a-z][a-z0-9_]{0,31}, the manifest's name`)
    if (typeof host !== "string" || !hostOrigin(host, dev)) throw new Error(`${at} (${name}): host must be a lowercase domain name, like example.com`)
    if (!(integrityOptional && integrity === undefined) && (typeof integrity !== "string" || !INTEGRITY_RE.test(integrity))) {
      throw new Error(`${at} (${name}): integrity must be sha256-, sha384- or sha512- and the base64 of the script's hash`)
    }
    if (hosts.has(host)) throw new Error(`${at} (${name}): ${host} is listed twice`)
    hosts.add(host)
    for (const tool of [`open_${name}`, `${name}_listen`, `${name}_call`]) {
      const other = tools.get(tool)
      if (other !== undefined) throw new Error(`${at} (${name}): its tool ${tool} is also ${other}'s`)
      tools.set(tool, name)
    }
    return { name, host, ...(integrity !== undefined ? { integrity: integrity as string } : {}) }
  })
}

const BUNDLED = parseAppList(bundled, false)
let fromVar: { raw: string; dev: boolean; list: ApprovedApp[] } | null = null

/** The relay's approved apps: APPS_JSON if set, else relay/apps.json. Throws when APPS_JSON is invalid. */
export function approvedApps(env: Env): ApprovedApp[] {
  const raw = env.APPS_JSON
  if (raw === undefined || raw === "") return BUNDLED
  const dev = devHosts(env)
  if (fromVar && fromVar.raw === raw && fromVar.dev === dev) return fromVar.list
  let json: unknown
  try { json = JSON.parse(raw) } catch { throw new Error("APPS_JSON is not JSON") }
  try { fromVar = { raw, dev, list: parseAppList(json, dev) } } catch (e) { throw new Error(`APPS_JSON: ${e instanceof Error ? e.message : String(e)}`) }
  return fromVar.list
}
