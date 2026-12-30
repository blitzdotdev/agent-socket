// An app's manifest: what the relay needs to serve an app inside an AI chat
// (apps.ts). The app serves it at https://<host>/.well-known/agent-socket-app.json;
// the domain is the proof of who owns the app, so nothing is registered.
//
// {
//   "name": "counter",                       // [a-z][a-z0-9_]{0,31}: tools open_<name>, <name>_listen
//   "title": "Counter",                      // 1-64 characters: the connector's and the card's name
//   "agentsMd": "# Counter\n…",              // what the agent should know (up to 32 KiB; the open tool's result carries the first 4 KiB)
//   "card": { "title": "Counter", "subtitle": "…", "icon": "<svg …>…</svg>" },   // subtitle ≤ 140, icon ≤ 8 KiB
//   "script": "/app.js",              // the page's script: a path on <host>, or an https URL on <host> or a resourceDomains host
//   "csp": { "connectDomains": ["https://api.example.com"], "resourceDomains": ["https://cdn.example.com"] },
//   "open": { "name": "open_counter", "description": "…", "inputSchema": { "type": "object", … } }   // name optional
// }
//
// Unknown keys are refused at every level, so a typo fails loudly. The
// manifest is fetched with a 5 s timeout, no redirects and a 64 KiB cap.
//
// AppHost: one Durable Object per app host, memory only (it stores nothing).
// It counts the app's MCP requests relay-wide (GLOBAL_CALLS_PER_MIN, a lease
// at a time) and caches the manifest (APP_MANIFEST_TTL_MS, an hour; a failure
// for a minute at most), so every location and isolate shares one copy and the
// app's host sees at most one fetch an hour, or one a minute while it fails.
// The Cache API would keep a copy per location; storing nothing means a
// request for a made-up host leaves nothing behind once the object is
// evicted, and an evicted object only refetches.

import { DurableObject } from "cloudflare:workers"
import type { Env } from "./types"
import { readBodyCapped } from "./body"
import { CallCounter, busySeconds } from "./limits"
import { iconProblem } from "./icon-check.js"

export const MANIFEST_PATH = "/.well-known/agent-socket-app.json"
const MAX_MANIFEST_BYTES = 64 * 1024
const FETCH_TIMEOUT_MS = 5000
const FAILURE_TTL_MS = 60_000
const HOUR_MS = 3_600_000

export interface Manifest {
  name: string
  title: string
  agentsMd: string
  card: { title: string; subtitle?: string; icon?: string }
  /** Absolute: a path in the manifest is resolved against the app's origin. */
  script: string
  csp: { connectDomains: string[]; resourceDomains: string[] }
  open: { name: string; description: string; inputSchema: object }
  /** "fullscreen": the card asks the host to open it in a large view (claude.ai: the side panel). Default inline. */
  display: "inline" | "fullscreen"
}

// A host as it appears in /apps/<host>/: a lowercase DNS name with a dot and
// a letter TLD (so never an IP address), no port. With DEBUG=1 and
// APP_DEV_LOCALHOST=1 (the harness), also 127.0.0.1:<port> and
// localhost:<port>, over plain http.
const DNS_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/
const DEV_HOST_RE = /^(?:127\.0\.0\.1|localhost):\d{1,5}$/

export const devHosts = (env: Env) => env.DEBUG === "1" && env.APP_DEV_LOCALHOST === "1"

/** The app's origin for a host from the URL, or null when it isn't a valid app host. */
export const appOrigin = (host: string, env: Env): string | null => hostOrigin(host, devHosts(env))

export function hostOrigin(host: string, dev: boolean): string | null {
  if (DNS_RE.test(host)) return `https://${host}`
  if (dev && DEV_HOST_RE.test(host)) return `http://${host}`
  return null
}

/**
 * Why `url` can't be an address the relay sends requests to on a client's behalf (Events webhooks), or null.
 * The same rule as an app host: https, a DNS name (never an IP address), no port, no credentials; with the
 * harness's dev hosts, also http://127.0.0.1:<port>. Workers can't reach private networks, so a DNS name
 * that resolves to one fails at delivery rather than reaching it.
 */
export function publicUrlProblem(url: unknown, env: Env): string | null {
  if (typeof url !== "string" || url.length > 2048) return "must be a URL of at most 2048 characters"
  let u: URL
  try { u = new URL(url) } catch { return "is not a URL" }
  if (u.username || u.password) return "must not carry credentials"
  if (u.hash) return "must not have a #fragment"
  if (devHosts(env) && u.protocol === "http:" && DEV_HOST_RE.test(u.host)) return null
  if (u.protocol !== "https:") return "must be https"
  if (u.port) return "must not name a port"
  if (!DNS_RE.test(u.hostname)) return "must name a host by its DNS name (not an IP address)"
  return null
}

/** A CSP source as the manifest may name one: https://host or https://*.host (dev: also http://127.0.0.1:<port>). */
function domainOk(d: unknown, dev: boolean): d is string {
  if (typeof d !== "string") return false
  const m = d.match(/^https:\/\/(\*\.)?(.+)$/)
  if (m) return DNS_RE.test(m[2]!)
  return dev && /^http:\/\/(?:127\.0\.0\.1|localhost):\d{1,5}$/.test(d)
}

/** Whether a CSP source list lets the page load from this origin. */
export function domainsAllow(domains: string[], origin: string): boolean {
  return domains.some((d) => {
    const w = d.match(/^https:\/\/\*\.(.+)$/)
    return w ? origin.startsWith("https://") && origin.slice(8).endsWith("." + w[1]) : d === origin
  })
}

class Invalid extends Error {}
const fail = (msg: string): never => { throw new Invalid(msg) }
const isObj = (v: unknown): v is { [k: string]: unknown } => !!v && typeof v === "object" && !Array.isArray(v)
function onlyKeys(o: { [k: string]: unknown }, allowed: string[], where: string): void {
  const extra = Object.keys(o).find((k) => !allowed.includes(k))
  if (extra !== undefined) fail(`${where}: unknown key ${JSON.stringify(extra)} (allowed: ${allowed.join(", ")})`)
}
function str(v: unknown, where: string, min: number, max: number): string {
  if (typeof v !== "string" || v.length < min || v.length > max) fail(`${where} must be a string of ${min}-${max} characters`)
  return v as string
}

/** The manifest, checked; throws with what is wrong. */
export function validateManifest(raw: unknown, origin: string, dev: boolean): Manifest {
  if (!isObj(raw)) fail("the manifest must be a JSON object")
  const m = raw as { [k: string]: unknown }
  onlyKeys(m, ["name", "title", "agentsMd", "card", "script", "csp", "open", "display"], "manifest")
  const name = str(m.name, "name", 1, 32)
  if (!/^[a-z][a-z0-9_]*$/.test(name)) fail("name must match [a-z][a-z0-9_]* (it names the tools open_<name> and <name>_listen)")
  const title = str(m.title, "title", 1, 64)
  const agentsMd = str(m.agentsMd, "agentsMd", 1, 32 * 1024)

  if (!isObj(m.card)) fail("card must be an object: {title, subtitle?, icon?}")
  const c = m.card as { [k: string]: unknown }
  onlyKeys(c, ["title", "subtitle", "icon"], "card")
  const card: Manifest["card"] = { title: str(c.title, "card.title", 1, 64) }
  if (c.subtitle !== undefined) card.subtitle = str(c.subtitle, "card.subtitle", 0, 140)
  if (c.icon !== undefined) {
    card.icon = str(c.icon, "card.icon", 1, 8192).trim()
    if (!/^<svg[\s>][\s\S]*<\/svg>$/i.test(card.icon)) fail("card.icon must be an inline SVG: <svg …>…</svg>")
    // The manifest isn't covered by an app's integrity pin, so the icon may only draw: listed elements and
    // attributes, links only inside the icon. The SDK shows it through the same lists (sdk/src/svg-icon.ts).
    const bad = iconProblem(card.icon)
    if (bad) fail(`card.icon must only draw (shape elements and drawing attributes, links only to #ids): ${bad}`)
  }

  let csp: Manifest["csp"] = { connectDomains: [], resourceDomains: [] }
  if (m.csp !== undefined) {
    if (!isObj(m.csp)) fail("csp must be an object: {connectDomains?, resourceDomains?}")
    const p = m.csp as { [k: string]: unknown }
    onlyKeys(p, ["connectDomains", "resourceDomains"], "csp")
    for (const k of ["connectDomains", "resourceDomains"] as const) {
      const list = p[k] ?? []
      if (!Array.isArray(list) || list.length > 32) fail(`csp.${k} must be a list of at most 32 origins`)
      for (const d of list as unknown[]) if (!domainOk(d, dev)) fail(`csp.${k}: ${JSON.stringify(d)} is not https://<host> or https://*.<host>`)
      csp = { ...csp, [k]: [...new Set(list as string[])] }
    }
  }

  const scriptIn = str(m.script, "script", 1, 2048)
  let script: URL
  try { script = new URL(scriptIn, origin + "/") } catch { return fail("script must be a path on the app's host or an https URL") }
  if (scriptIn.startsWith("//")) fail("script must be a path starting with one / or an https URL")
  if (script.origin !== origin && !(script.protocol === "https:" && domainsAllow(csp.resourceDomains, script.origin))) {
    fail(`script must be on ${origin} or on a host in csp.resourceDomains, not ${script.origin}`)
  }
  if (script.hash) fail("script must not have a #fragment")

  if (!isObj(m.open)) fail("open must be an object: {name?, description, inputSchema}")
  const o = m.open as { [k: string]: unknown }
  onlyKeys(o, ["name", "description", "inputSchema"], "open")
  const openName = o.name === undefined ? `open_${name}` : str(o.name, "open.name", 1, 64)
  if (!/^[a-z][a-z0-9_]*$/.test(openName)) fail("open.name must match [a-z][a-z0-9_]*")
  if (openName === `${name}_listen`) fail(`open.name can't be ${name}_listen: that is the listen tool`)
  const description = str(o.description, "open.description", 1, 2000)
  if (!isObj(o.inputSchema) || (o.inputSchema as { type?: unknown }).type !== "object") fail("open.inputSchema must be a JSON Schema object with type \"object\"")

  if (m.display !== undefined && m.display !== "inline" && m.display !== "fullscreen") fail('display must be "inline" or "fullscreen"')
  const display = m.display === "fullscreen" ? "fullscreen" : "inline"

  return { name, title, agentsMd, card, script: script.href, csp, open: { name: openName, description, inputSchema: o.inputSchema as object }, display }
}

/** Fetches and checks the manifest of the app at origin; throws with a message for the developer. */
export async function fetchManifest(origin: string, dev: boolean): Promise<Manifest> {
  const url = origin + MANIFEST_PATH
  let res: Response
  try {
    res = await fetch(url, { headers: { accept: "application/json" }, redirect: "manual", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
  } catch (e) {
    throw new Error(`could not fetch ${url}: ${e instanceof Error && e.name === "TimeoutError" ? `no answer in ${FETCH_TIMEOUT_MS / 1000} s` : e instanceof Error ? e.message : String(e)}`)
  }
  if (res.status !== 200) {
    await res.body?.cancel()
    throw new Error(`${url} answered HTTP ${res.status}${res.status >= 300 && res.status < 400 ? " (redirects are not followed: serve the manifest at this URL)" : ""}`)
  }
  const body = res.body ? await readBodyCapped(res.body, MAX_MANIFEST_BYTES) : new ArrayBuffer(0)
  if (!body) throw new Error(`${url} is over ${MAX_MANIFEST_BYTES / 1024} KiB`)
  let json: unknown
  try { json = JSON.parse(new TextDecoder().decode(body)) } catch { throw new Error(`${url} is not JSON`) }
  try {
    return validateManifest(json, origin, dev)
  } catch (e) {
    if (e instanceof Invalid) throw new Error(`${url}: ${e.message}`)
    throw e
  }
}

/** A numeric var: unset or not a number → dflt. For a limit, 0 turns it off. */
export const envNum = (v: string | undefined, dflt: number) => { const n = v === undefined || v === "" ? NaN : Number(v); return Number.isFinite(n) && n >= 0 ? n : dflt }

/** How long a stored result stays after its first read. */
export const resultReadKeepMs = (env: Env) => envNum(env.RESULT_READ_KEEP_MS, 3_600_000)

export type ManifestResult = { manifest: Manifest } | { error: string }

export class AppHost extends DurableObject<Env> {
  private cached: { result: ManifestResult; until: number } | null = null
  private loading: Promise<ManifestResult> | null = null
  // App mode's MCP requests count against the relay-wide request count here, where each of them already comes.
  private readonly counter = new CallCounter(this.env)

  /**
   * An MCP request for this app, of `messages` messages (a batch counts each): counted (GLOBAL_CALLS_PER_MIN), then
   * the manifest; {busy: seconds} while the count refuses.
   */
  async serve(host: string, messages = 1): Promise<ManifestResult | { busy: number }> {
    for (let i = 0; i < messages; i++) if (!(await this.counter.take())) return { busy: busySeconds() }
    return this.manifest(host)
  }

  /** The app's manifest, from memory while fresh. */
  async manifest(host: string): Promise<ManifestResult> {
    if (this.cached && Date.now() < this.cached.until) return this.cached.result
    // One fetch at a time, however many requests wait for it.
    this.loading ??= this.load(host).finally(() => { this.loading = null })
    return this.loading
  }

  private async load(host: string): Promise<ManifestResult> {
    const origin = appOrigin(host, this.env)
    let result: ManifestResult
    if (!origin) result = { error: `not an app host: ${host}` }
    else {
      try { result = { manifest: await fetchManifest(origin, devHosts(this.env)) } } catch (e) { result = { error: e instanceof Error ? e.message : String(e) } }
    }
    const ttl = envNum(this.env.APP_MANIFEST_TTL_MS, HOUR_MS)
    this.cached = { result, until: Date.now() + ("error" in result ? Math.min(ttl, FAILURE_TTL_MS) : ttl) }
    return result
  }

}
