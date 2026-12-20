// @agent-socket/sdk/mcp-app: one app, two doors. connect() looks at where the
// page runs: inside an MCP Apps host such as a claude.ai chat (a parent frame that answers the MCP Apps
// handshake, ui/initialize) it serves the app there; anywhere else it opens
// the usual WebSocket session (the link door) with the same tools.
//
// Inside a host the relay's app mode (relay/src/apps.ts) loads this file (as
// /apps/runtime.js, window.AgentSocket) and then the app's script. The page:
//
// - shows a card (the app's icon, name, one line, whether it is open and
//   whether the agent listens, and Open). No app code runs before Open: boot()
//   is called only then.
// - Open asks the host for fullscreen (a side panel on desktop, the whole
//   screen on a phone), then boots the app, then posts an "opened" event,
//   which wakes a listening agent. A host that refuses fullscreen gets the
//   app inline. Back in the chat the app stays alive off screen and the card
//   shows again.
// - offers the app's tools as the page's own tools (claude.ai sends Claude's
//   calls into the page): listed at once, a call before the app is up says
//   so, every call is answered within 40 s (claude.ai gives up at about 45),
//   and a handler's {status: 202, taskId} is answered at once and finished
//   later with completeTask(), which posts a "result" event.
// - posts what the agent should hear to the session's event stream on the relay.
//   When the agent isn't listening but is answering (its last listen ended
//   recently), the relay keeps it for the agent's next listen; if no listen
//   takes it within waitForListenMs (60 s), or the agent isn't answering, the
//   page sends it as ui/message (the person allows it) after telling the relay,
//   so no listen returns it too.
// - tells the host one computed height inline (the card, or the inline app)
//   and nothing in fullscreen (a measured height grows with the frame), padded
//   by the host's safe areas.
// - keeps the app's work across cards when the app gives save() and restore():
//   app.save(), each page tool call that changed something and a teardown store
//   what save() returns in the page's Cache Storage (every card of the app
//   shares the page's origin). A later card offers Continue, which boots the
//   app and hands that back to restore().

import { connect as connectLink } from "./session.js"
import { SealError } from "./seal.js"
import { cleanSvgIcon } from "./svg-icon.js"
import type { ConnectOptions, Session } from "./types.js"
import { type PageTool, callResult, listedTool, normalizeResult, pageTools } from "./mcp-app-tools.js"

export { pageToolName } from "./mcp-app-tools.js"

export interface Card {
  title?: string
  /** One line under the title; a function gets the open tool's options. */
  subtitle?: string | ((options: Record<string, unknown>) => string)
  /** An inline SVG: "<svg …>…</svg>". */
  icon?: string
}

export interface AppOptions extends ConnectOptions {
  /** The card inside the host. Fields left out come from the app's manifest. */
  card?: Card
  /**
   * Starts the app in `el`. Inside a host it runs when the person clicks Open,
   * with the open tool's options; in the link door at once, with {}.
   */
  boot: (el: HTMLElement, options: Record<string, unknown>) => void | Promise<void>
  /** Inside a host: the host is taking the page away (ui/resource-teardown). Free what the app holds. */
  teardown?: () => void | Promise<void>
  /** The link door: where boot() draws. Default document.body. */
  el?: HTMLElement
  /** Inside a host: the inline app's height when the host refuses fullscreen. Default 600 (520 on a phone). */
  inlineHeight?: number
  /**
   * Inside a host: what to keep of the app's work, so a later card can continue it: a Blob, an ArrayBuffer, a
   * typed array, a string or any JSON value. Called by app.save(), after page tool calls (a second after the
   * last one) and before a teardown.
   */
  save?: () => unknown | Promise<unknown>
  /**
   * Inside a host: puts kept work back (what save() returned: a Blob for binary data, the string or the JSON
   * value otherwise). Runs after boot() when the person clicks Continue on a card.
   */
  restore?: (state: unknown) => void | Promise<void>
  /**
   * Inside a host: how long (ms) an event the agent wasn't listening for waits for the agent's next listen, which returns
   * it, when the agent is answering (its last listen ended within this time). After that, or at once when the agent
   * isn't answering, it goes to the chat as a message the person allows (ui/message). Default 60000; 0 never waits.
   */
  waitForListenMs?: number
}

export interface AppResult { status?: number; body?: unknown }

interface AppDoor {
  /** Finishes a tool call whose handler answered {status: 202, taskId}. */
  completeTask(taskId: string, result?: AppResult): void
  /** Tells the agent something the person did ("action") or said ("message") in the app. Inside a host only; a no-op in the link door. */
  tell(kind: "action" | "message", text: string, data?: unknown): Promise<void>
  /** Replaces what the agent reads about the app on its next turn (ui/update-model-context). Inside a host only. */
  updateModelContext(text: string): Promise<void>
  /** Keeps the app's work now (AppOptions.save), for Continue on a later card. Inside a host only; false when nothing was kept. */
  save(): Promise<boolean>
}
export interface LinkApp extends AppDoor { door: "link"; session: Session }
export interface McpApp extends AppDoor {
  door: "mcp-app"
  /** The session id from the open tool, once the host has passed it on. */
  readonly session: string | null
}
export type App = LinkApp | McpApp

const INIT_TIMEOUT_MS = 2000
const TOOL_ANSWER_MS = 40_000
// The timeout's side of the race: a symbol, so no handler result can be taken for it.
const LATE = Symbol("late")
const LISTEN_REFRESH_MS = 30_000
const WAKE_KINDS = new Set(["opened", "action", "message", "result"])
const MAX_EVENT_TEXT = 4000  // the relay's cap on an event's text
const SAVE_AFTER_CALL_MS = 1000
const WAIT_FOR_LISTEN_MS = 60_000
const MAX_HELD = 100  // the relay's cap on one fallback
const MAX_MESSAGE = 32_000  // one ui/message's text; what doesn't fit stays for the agent's next listen
const FALLBACK_RETRY_MS = 2000

/** Opens the app through the door the page is in. */
export async function connect(opts: AppOptions): Promise<App> {
  const tools = pageTools(opts.tools)  // throws on a name collision, in both doors
  const host = await mcpHost(opts)
  if (host) return new McpAppDoor(host, opts, tools)
  const el = opts.el ?? (typeof document !== "undefined" ? (await domReady(), document.body) : undefined)
  await opts.boot(el as HTMLElement, {})
  const session = await connectLink(opts)
  return {
    door: "link", session,
    completeTask: (taskId, result) => session.completeTask(taskId, result),
    tell: async () => {},
    updateModelContext: async () => {},
    save: async () => false,
  }
}

const domReady = () => new Promise<void>((r) => document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", () => r(), { once: true }) : r())

// ── The host: JSON-RPC 2.0 over postMessage with the parent frame ─────────

type Msg = { jsonrpc: "2.0"; id?: number | string; method?: string; params?: any; result?: any; error?: any }
interface Init { hostCapabilities?: { [k: string]: unknown }; hostContext?: HostContext }
interface HostContext {
  displayMode?: string; availableDisplayModes?: string[]; platform?: string; theme?: string
  containerDimensions?: { width?: number; height?: number; maxHeight?: number }
  safeAreaInsets?: { top?: number; right?: number; bottom?: number; left?: number }
  [k: string]: unknown
}

class Host {
  private nextId = 1
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: unknown) => void }>()
  // Requests that come before the door takes them (while the handshake is out) wait here.
  private queued: Msg[] = []
  private onRequest: (m: Msg) => void = (m) => { this.queued.push(m) }
  onNotification: (m: Msg) => void = () => {}

  handleRequests(fn: (m: Msg) => void): void {
    this.onRequest = fn
    for (const m of this.queued.splice(0)) fn(m)
  }

  constructor() {
    window.addEventListener("message", (ev) => {
      if (ev.source !== window.parent) return
      const m = ev.data as Msg
      if (!m || m.jsonrpc !== "2.0") return
      if (m.method === undefined && m.id !== undefined) {
        const p = this.pending.get(m.id as number)
        if (!p) return
        this.pending.delete(m.id as number)
        if (m.error) p.reject(m.error); else p.resolve(m.result)
      } else if (m.id !== undefined) this.onRequest(m)
      else if (m.method) this.onNotification(m)
    })
  }
  send(m: Msg): void { window.parent.postMessage(m, "*") }
  request(method: string, params: unknown, ms = 30_000): Promise<any> {
    const id = this.nextId++
    this.send({ jsonrpc: "2.0", id, method, params })
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: no answer`)) }, ms)
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v) }, reject: (e) => { clearTimeout(t); reject(e) } })
    })
  }
  notify(method: string, params: unknown = {}): void { this.send({ jsonrpc: "2.0", method, params }) }
  reply(id: Msg["id"], result: unknown): void { this.send({ jsonrpc: "2.0", id, result }) }
  error(id: Msg["id"], code: number, message: string): void { this.send({ jsonrpc: "2.0", id, error: { code, message } }) }
}

// Inside a frame whose parent answers ui/initialize: the host and its answer. Elsewhere null.
// The relay's loader page sets this before it loads the runtime and the app's
// script. Only there does connect() take the MCP App door: any other page in a
// frame (the app's own page framed by another site) stays on the link door, so
// a framing site that answers ui/initialize can't drive the app's tools.
const loaderRelay = (): string | null => {
  const l = (globalThis as { AgentSocketLoader?: { relay?: unknown } }).AgentSocketLoader
  return l && typeof l.relay === "string" && /^https?:\/\/[^/]+$/.test(l.relay) ? l.relay : null
}

async function mcpHost(opts: AppOptions): Promise<{ host: Host; init: Init } | null> {
  if (typeof window === "undefined" || window.parent === window || !loaderRelay()) return null
  const host = new Host()
  const me = { name: opts.appId, title: opts.card?.title ?? opts.appId, version: "1" }
  try {
    const init = await host.request("ui/initialize", {
      protocolVersion: "2026-01-26", appInfo: me, clientInfo: me,
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"], tools: { listChanged: true } },
    }, INIT_TIMEOUT_MS) as Init
    return { host, init: init ?? {} }
  } catch {
    return null
  }
}

// ── The page inside an MCP Apps host ────────────────────────────────────────────

type Phase = "card" | "opening" | "booting" | "open" | "failed"
// An event the relay keeps for the agent's next listen: what the page would send as ui/message.
interface Held { seq: number; text: string; data: unknown }
interface FromTool { session?: string; options?: Record<string, unknown>; app?: { name?: string; title?: string }; card?: Card; events?: string }

const CSS = `
:root { color-scheme: light dark; --as-bg: light-dark(#ffffff, #1f1f1e); --as-bg2: light-dark(#f2f1ec, #2b2b29); --as-fg: light-dark(#1b1b1a, #f5f4ee);
  --as-fg2: light-dark(#5c5c58, #a8a79f); --as-accent: light-dark(#c2410c, #f08a4b); --as-font: system-ui, -apple-system, "Segoe UI", sans-serif; }
:root[data-as-theme=light] { color-scheme: light; } :root[data-as-theme=dark] { color-scheme: dark; }
html, body { margin: 0; }
#as-root { box-sizing: border-box; display: flex; flex-direction: column; height: var(--as-h, 100vh); font: 13px/1.4 var(--as-font); color: var(--as-fg);
  padding: var(--as-safe-top, 0) var(--as-safe-right, 0) var(--as-safe-bottom, 0) var(--as-safe-left, 0); }
:root.as-mode-full #as-root { height: 100vh; height: 100dvh; }
.as-card { display: none; align-items: center; gap: 14px; padding: 14px 16px; background: var(--as-bg); }
:root.as-mode-card .as-card, :root.as-failed .as-card { display: flex; }
.as-app { flex: 1; min-height: 0; position: relative; }
/* In the card the app stays alive off screen, at a size it can draw at. */
:root.as-mode-card .as-app { position: fixed; left: -10000px; top: 0; width: 960px; height: 640px; flex: none; }
.as-icon { flex: none; width: 48px; height: 48px; border-radius: 14px; display: flex; align-items: center; justify-content: center; overflow: hidden; background: var(--as-bg2); color: var(--as-accent); }
.as-icon svg { width: 34px; height: 34px; }
.as-text { flex: 1; min-width: 0; }
.as-title { font-weight: 650; font-size: 15px; letter-spacing: -0.01em; }
.as-sub { color: var(--as-fg2); font-size: 12.5px; margin-top: 1px; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
.as-chips { display: flex; gap: 6px; margin-top: 7px; flex-wrap: wrap; }
.as-chip { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: var(--as-bg2); color: var(--as-fg2); white-space: nowrap; }
.as-chip.as-ok { color: light-dark(#1d7a3a, #6fd08c); } .as-chip.as-bad { color: light-dark(#b42318, #ff8a80); }
.as-open { flex: none; font: 600 14px var(--as-font); padding: 9px 18px; border-radius: 10px; border: 0; cursor: pointer; background: var(--as-accent); color: #fff; }
.as-open:disabled { opacity: .6; cursor: default; }
.as-continue { flex: none; font: 600 14px var(--as-font); padding: 8px 14px; border-radius: 10px; cursor: pointer; background: transparent; color: var(--as-accent);
  border: 1.5px solid var(--as-accent); display: none; }
.as-continue:disabled { opacity: .6; cursor: default; }
:root.as-can-continue .as-continue { display: block; }
/* The card in the side panel (opened there by the host): in the middle. */
:root.as-mode-full.as-mode-card #as-root { justify-content: center; }
:root.as-mode-full.as-mode-card .as-card { margin: 0 auto; max-width: 560px; width: 100%; box-sizing: border-box; border-radius: 16px; }
`

class McpAppDoor implements McpApp {
  readonly door = "mcp-app" as const
  session: string | null = null
  private ctx: HostContext = {}
  private caps: { [k: string]: unknown }
  private from: FromTool = {}
  private phase: Phase = "card"
  private failure = ""
  private inlineApp = false
  private listening: boolean | null = null
  private lastHeight = 0
  private laidOut = false
  private saved: SavedInfo | null = null
  private restored = ""
  private saveTimer: ReturnType<typeof setTimeout> | undefined
  private saving: Promise<boolean> = Promise.resolve(false)
  // The revision of the kept work this card last wrote or continued from (null: neither yet).
  private rev: string | null = null
  // Events no listen has taken yet, and when they go as ui/message.
  private held: Held[] = []
  private heldTimer: ReturnType<typeof setTimeout> | undefined
  private root!: HTMLElement
  private el = (cls: string) => this.root.querySelector(`.${cls}`) as HTMLElement

  constructor(private readonly h: { host: Host; init: Init }, private readonly opts: AppOptions, private readonly tools: PageTool[]) {
    const { host, init } = h
    this.caps = init.hostCapabilities ?? {}
    host.onNotification = (m) => this.notification(m)
    host.handleRequests((m) => this.request(m))
    host.notify("ui/notifications/initialized")
    void domReady().then(() => {
      this.render()
      this.applyContext({ displayMode: "inline", ...(init.hostContext ?? {}) })
      addEventListener("resize", () => this.size())
      setInterval(() => { if (this.phase === "card" && document.visibilityState === "visible") void this.refreshListening() }, LISTEN_REFRESH_MS)
    })
  }

  private get title(): string { return this.opts.card?.title ?? this.from.card?.title ?? this.from.app?.title ?? this.opts.appId }
  private get listenTool(): string { return this.from.app?.name ? `${this.from.app.name}_listen` : "the app's listen tool" }

  // ── The card and the layout ──

  private render(): void {
    document.getElementById("as-boot")?.remove()
    const style = document.createElement("style")
    style.textContent = CSS
    document.head.appendChild(style)
    this.root = document.createElement("div")
    this.root.id = "as-root"
    this.root.innerHTML = `<div class="as-card"><div class="as-icon"></div><div class="as-text"><div class="as-title"></div><div class="as-sub"></div>` +
      `<div class="as-chips"><span class="as-chip as-state"></span><span class="as-chip as-listen"></span></div></div>` +
      `<button class="as-continue" type="button">Continue</button><button class="as-open" type="button">Open</button></div><div class="as-app"></div>`
    document.body.appendChild(this.root)
    this.el("as-open").onclick = () => void this.open(false)
    this.el("as-continue").onclick = () => void this.open(true)
    this.cardInfo()
  }

  private cardInfo(): void {
    if (!this.root) return
    const card = { ...this.from.card, ...this.opts.card }
    const icon = card.icon ?? ""
    if (this.el("as-icon").dataset.icon !== icon) {
      // The icon comes from the app (its manifest or its own code), shown in the app's own page: shapes only
      // (svg-icon.ts), since the manifest isn't covered by an app's integrity pin.
      const clean = cleanSvgIcon(icon, document)
      this.el("as-icon").replaceChildren(...(clean ? [clean] : []))
      this.el("as-icon").dataset.icon = icon
    }
    this.el("as-title").textContent = this.title
    let sub = ""
    try { sub = typeof card.subtitle === "function" ? card.subtitle(this.from.options ?? {}) : card.subtitle ?? "" } catch { /* the app's subtitle threw */ }
    this.el("as-sub").textContent = this.phase === "failed" ? `Could not start: ${this.failure}` : sub
    const state = { card: this.session ? "not open" : "starting", opening: "opening…", booting: "starting…", open: "open", failed: "failed" }[this.phase]
    this.chip("as-state", state, this.phase === "open" ? "as-ok" : this.phase === "failed" ? "as-bad" : "")
    this.chip("as-listen", this.listening === null ? "AI: ?" : this.listening ? "AI listening" : "AI not listening", this.listening ? "as-ok" : "")
    const busy = !this.session || this.phase === "opening" || this.phase === "booting"
    ;(this.el("as-open") as HTMLButtonElement).disabled = busy
    const cont = this.el("as-continue") as HTMLButtonElement
    cont.disabled = busy
    const canContinue = !!this.saved && !!this.opts.restore && (this.phase === "card" || this.phase === "failed")
    document.documentElement.classList.toggle("as-can-continue", canContinue)
    cont.title = this.saved ? `Continue the work kept ${ago(this.saved.at)}` : ""
    this.el("as-open").textContent = canContinue ? "Open new" : "Open"
    this.size()
  }
  private chip(cls: string, text: string, state: string): void {
    const c = this.el(cls)
    c.textContent = text
    c.className = `as-chip ${cls} ${state}`.trim()
  }

  private modes(): string[] { return Array.isArray(this.ctx.availableDisplayModes) ? this.ctx.availableDisplayModes : [] }
  private isFull(): boolean { return this.ctx.displayMode === "fullscreen" }
  private isPhone(): boolean {
    return this.ctx.platform === "mobile" || (matchMedia("(pointer: coarse)").matches && (this.ctx.containerDimensions?.width ?? innerWidth) < 760)
  }

  private layout(): void {
    if (!this.root) return
    this.laidOut = true
    const r = document.documentElement
    r.classList.toggle("as-mode-full", this.isFull())
    // The card: inline unless the app runs inline, and in fullscreen until the app boots (the host opened the side panel itself).
    const started = this.phase === "booting" || this.phase === "open"
    r.classList.toggle("as-mode-card", !this.inlineApp && (!this.isFull() || !started))
    const inset = this.ctx.safeAreaInsets ?? {}
    for (const side of ["top", "right", "bottom", "left"] as const) r.style.setProperty(`--as-safe-${side}`, `${Number(inset[side]) || 0}px`)
    this.size()
    // Apps that size a canvas on resize.
    setTimeout(() => dispatchEvent(new Event("resize")), 50)
  }

  // One computed height inline; nothing in fullscreen.
  private size(): void {
    if (!this.laidOut) return
    const r = document.documentElement
    if (this.isFull()) { this.lastHeight = 0; return }
    const dims = this.ctx.containerDimensions ?? {}
    const inset = this.ctx.safeAreaInsets ?? {}
    let h: number
    if (r.classList.contains("as-mode-card")) h = this.el("as-card").offsetHeight + (Number(inset.top) || 0) + (Number(inset.bottom) || 0)
    else {
      const most = this.opts.inlineHeight ?? (this.isPhone() ? 520 : 600)
      h = Number(dims.height) || Math.min(Number(dims.maxHeight) || most, most)
    }
    if (Number(dims.maxHeight) > 0) h = Math.min(h, Number(dims.maxHeight))
    h = Math.round(h)
    r.style.setProperty("--as-h", `${h}px`)
    if (h === this.lastHeight) return
    this.lastHeight = h
    this.h.host.notify("ui/notifications/size-changed", { width: Math.round(r.clientWidth), height: h })
  }

  private applyContext(c: HostContext | undefined): void {
    if (!c) return
    this.ctx = { ...this.ctx, ...c }
    // Its own attribute: UI libraries (daisyUI, HeroUI and others) read data-theme, and an app styled for one theme would
    // switch half-way to the chat's. The chat's theme reaches the app as color-scheme (light-dark() follows it).
    if (c.theme === "light" || c.theme === "dark") document.documentElement.setAttribute("data-as-theme", c.theme)
    if ("displayMode" in c || "availableDisplayModes" in c || "containerDimensions" in c || "safeAreaInsets" in c) {
      this.layout()
    }
  }

  // ── Open ──

  private async requestMode(mode: string): Promise<void> {
    if (!this.modes().includes(mode)) return
    try {
      const r = await this.h.host.request("ui/request-display-mode", { mode })
      if (r?.mode) this.applyContext({ displayMode: r.mode })
    } catch { /* the host keeps its mode */ }
  }

  private async open(cont: boolean): Promise<void> {
    if (this.phase === "open") { await this.requestMode("fullscreen"); return }
    if (this.phase !== "card" && this.phase !== "failed") return
    // Before the open tool's result arrives the app would start without its options and session.
    if (!this.session) return
    document.documentElement.classList.remove("as-failed")
    this.phase = "opening"
    this.cardInfo()
    await this.requestMode("fullscreen")
    if (!this.isFull()) this.inlineApp = true
    this.phase = "booting"
    this.layout()
    this.cardInfo()
    try {
      await this.opts.boot(this.el("as-app"), this.from.options ?? {})
      // What is kept now is what this card starts from: a later teardown may write over it, not over what another
      // card keeps after this (Continue sets it to the revision it restored).
      if (this.opts.save) this.rev = (await readSavedInfo(this.opts.appId))?.rev ?? null
      if (cont && this.opts.restore) {
        const kept = await readSaved(this.opts.appId)
        this.restored = !kept ? "The kept work was gone, so it started fresh." : await Promise.resolve(this.opts.restore(kept.state)).then(
          () => { this.rev = kept.info.rev; return `It continues the work kept ${ago(kept.info.at)}.` },
          (e) => `It could not continue the kept work (${String((e as { message?: string })?.message ?? e).slice(0, 200)}), so it started fresh.`)
      }
    } catch (e) {
      this.phase = "failed"
      this.failure = String((e as { message?: string })?.message ?? e).slice(0, 300)
      this.inlineApp = false
      // The card says why and offers Open again, at once (shown even while the host is in fullscreen), then back to inline.
      this.cardInfo()
      document.documentElement.classList.add("as-failed")
      if (this.isFull()) await this.requestMode("inline")
      this.layout()
      this.cardInfo()
      return
    }
    this.phase = "open"
    this.cardInfo()
    this.layout()
    // The page's tools work from now on: the host may list them again.
    this.h.host.notify("notifications/tools/list_changed")
    void this.post("opened", `The person opened ${this.title}.${this.restored ? ` ${this.restored}` : ""} Use it through the page's own tools (in claude.ai: list_widget_tools, then call_widget_tool): ${this.tools.map((t) => t.name).join(", ")}.`)
  }

  // ── Messages from the host ──

  private notification(m: Msg): void {
    if (m.method === "ui/notifications/host-context-changed") this.applyContext(m.params)
    else if (m.method === "ui/notifications/tool-result") {
      const sc = (m.params?.structuredContent ?? {}) as FromTool
      // The event stream must be on the relay that served the loader, whatever the host sends.
      const relay = loaderRelay()
      if (sc.events !== undefined && (typeof sc.events !== "string" || !relay || !sc.events.startsWith(`${relay}/apps/`))) return
      if (typeof sc.session === "string" && !this.session) {
        this.session = sc.session
        this.from = sc
        this.cardInfo()
        if (this.opts.save && this.opts.restore) void readSavedInfo(this.opts.appId).then((i) => { this.saved = i; this.cardInfo() })
        // The agent usually listens within seconds of the card appearing: look
        // again soon (read only), then every LISTEN_REFRESH_MS.
        void this.refreshListening()
        for (const ms of [1_500, 5_000, 15_000]) setTimeout(() => { if (this.phase === "card") void this.refreshListening() }, ms)
      }
    }
  }

  private request(m: Msg): void {
    const host = this.h.host
    switch (m.method) {
      case "tools/list":
        host.reply(m.id, { tools: this.tools.map(listedTool) })
        return
      case "tools/call":
        void this.call(m)
        return
      case "ping":
        host.reply(m.id, {})
        return
      case "ui/resource-teardown":
        // Held events send no message: the relay keeps them for the agent's next listen.
        clearTimeout(this.heldTimer)
        this.heldTimer = undefined
        this.held = []
        void this.queueSave(true).catch(() => false).then(() => this.opts.teardown?.()).catch(() => {}).then(() => host.reply(m.id, {}))
        return
      default:
        host.error(m.id, -32601, `method not found: ${m.method}`)
    }
  }

  private async call(m: Msg): Promise<void> {
    const host = this.h.host
    const name = m.params?.name
    const p = this.tools.find((t) => t.name === name)
    if (!p) return host.error(m.id, -32602, `unknown tool: ${String(name)}`)
    const err = (text: string) => host.reply(m.id, { content: [{ type: "text", text }], isError: true })
    if (this.phase === "card") return err(`${this.title} isn't open yet: ask the person to click Open on its card in the chat, then call this again.`)
    if (this.phase === "opening" || this.phase === "booting") return err(`${this.title} is still loading: call this again in a few seconds.`)
    if (this.phase === "failed") return err(`${this.title} could not start: ${this.failure}`)
    const args = m.params?.arguments ?? {}
    const run = Promise.resolve().then(() => p.tool.handler({
      method: (p.tool.method ?? "POST").toUpperCase(), path: p.tool.path, body: JSON.stringify(args), headers: { "content-type": "application/json" },
      // A call from inside the chat carries no agent key, and the agent can't fetch the app's.
      seal: () => Promise.reject(new SealError("seal_required", "Sealed secrets go through the app's link (an HTTP call or /mcp's call with the x-as-seal-to header), not inside the chat.")),
      unseal: () => Promise.reject(new SealError("unseal_failed", "Sealed secrets go through the app's link (an HTTP call or /mcp's call), not inside the chat.")),
    }))
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<typeof LATE>((r) => { timer = setTimeout(() => r(LATE), TOOL_ANSWER_MS) })
    let out: unknown
    try {
      out = await Promise.race([run, late])
    } catch (e) {
      clearTimeout(timer)
      return err(String((e as { message?: string })?.message ?? e))
    }
    clearTimeout(timer)
    if (out === LATE) {
      // claude.ai gives up at about 45 s: answer now, and send the outcome as a result event when it comes.
      err(`Still running after ${TOOL_ANSWER_MS / 1000} s (the page is ${document.visibilityState}${document.visibilityState === "hidden" ? ": a page off screen draws no frames, so work that waits for one stalls" : ""}). ` +
        `It goes on; its outcome comes as a result event (${this.listenTool} wakes you with it).`)
      run.then((v) => { const r = normalizeResult(v); this.finish(`${p.name} finished`, r.status, r.body) },
        (e) => this.finish(`${p.name} failed`, 500, { error: String((e as { message?: string })?.message ?? e) }))
      return
    }
    const r = normalizeResult(out)
    if (r.status === 202 && r.taskId) {
      return host.reply(m.id, { content: [{ type: "text", text: `Started: task ${r.taskId} is running. Its outcome comes as a result event (${this.listenTool} wakes you with it).` }], structuredContent: { taskId: r.taskId } })
    }
    if (r.status < 400) this.saveSoon()
    let result
    try { result = callResult(r.status, r.body) } catch (e) {
      // A BigInt, a cycle or a throwing toJSON(): the handler finished, so answer with why.
      return err(`${p.name} finished, but its result can't be sent as JSON: ${String((e as { message?: string })?.message ?? e)}`)
    }
    host.reply(m.id, result)
  }

  private finish(text: string, status: number, body: unknown): void {
    if (status < 400) this.saveSoon()
    void this.post("result", text, { status, body })
  }

  // ── Events to the agent ──

  completeTask(taskId: string, result: AppResult = {}): void {
    const status = result.status ?? 200
    // Work that finished later changed the app too: keep it.
    if (status < 400) this.saveSoon()
    void this.post("result", `Task ${taskId} ${status >= 400 ? "failed" : "finished"}`, { taskId, status, body: result.body ?? null })
  }

  tell(kind: "action" | "message", text: string, data?: unknown): Promise<void> {
    return this.post(kind, text, data)
  }

  save(): Promise<boolean> { return this.queueSave(false) }

  private queueSave(onTeardown: boolean): Promise<boolean> {
    clearTimeout(this.saveTimer)
    // One save at a time, in order: an older save() that resolves late must not overwrite a newer one's state.
    const run = this.saving.then(() => this.saveNow(onTeardown))
    this.saving = run.catch(() => false)
    return run
  }

  private async saveNow(onTeardown: boolean): Promise<boolean> {
    if (!this.opts.save || this.phase !== "open") return false
    // A card going away keeps nothing over what another card kept since this one last wrote or continued: its
    // state is older (the person continued elsewhere). Saves after its own changes still write.
    if (onTeardown) {
      const now = await readSavedInfo(this.opts.appId)
      if (now && now.rev !== this.rev) return false
    }
    const state = await this.opts.save()
    if (state === undefined) return false
    const rev = await writeSaved(this.opts.appId, state, this.session)
    if (!rev) return false
    this.rev = rev
    this.saved = { at: Date.now(), session: this.session, rev }
    return true
  }

  private saveSoon(): void {
    if (!this.opts.save) return
    clearTimeout(this.saveTimer)
    this.saveTimer = setTimeout(() => void this.save().catch(() => {}), SAVE_AFTER_CALL_MS)
  }

  async updateModelContext(text: string): Promise<void> {
    if (!this.caps.updateModelContext) return
    await this.h.host.request("ui/update-model-context", { content: [{ type: "text", text }] }).catch(() => {})
  }

  /**
   * Posts an event to the session's stream. A wake event the agent isn't listening for waits for its next listen (held),
   * and one the relay didn't take goes as ui/message at once.
   */
  private async post(kind: string, text: string | undefined, data?: unknown): Promise<void> {
    // Data that can't go as JSON (a BigInt, a cycle, a throwing toJSON) is sent as the reason instead.
    try { JSON.stringify(data) } catch (e) { data = { error: `can't be sent as JSON: ${String((e as { message?: string })?.message ?? e)}` } }
    let heard = false
    let seq: number | null = null
    if (text !== undefined && text.length > MAX_EVENT_TEXT) text = text.slice(0, MAX_EVENT_TEXT - 1) + "…"
    let hold = false
    const wait = Math.max(0, this.opts.waitForListenMs ?? WAIT_FOR_LISTEN_MS)
    if (this.from.events) {
      // hold: this page says which events it sends to the chat (sendHeld), so the relay keeps the others for the next listen.
      const send = (d: unknown) => fetch(`${this.from.events}/event?hold=${wait}`, {
        method: "POST", headers: { "content-type": "text/plain" },
        body: JSON.stringify({ kind, ...(text !== undefined ? { text } : {}), ...(d !== undefined ? { data: d } : {}) }),
      })
      try {
        let res = await send(data)
        // Over the relay's event cap (64 KiB): say so rather than lose the event.
        if (res.status === 413) res = await send({ tooLarge: true, note: "The data was over the relay's event size limit; ask the app for it in parts." })
        const j = await res.json() as { seq?: number; listening?: boolean; hold?: boolean }
        if (res.ok) {
          heard = !!j.listening
          hold = !!j.hold
          this.setListening(heard)
          if (typeof j.seq === "number") seq = j.seq
        }
      } catch { /* the relay is out of reach: the message below still goes */ }
    }
    // Without ui/message (or text), what the agent didn't hear waits on the relay for its next listen.
    if (heard || !WAKE_KINDS.has(kind) || !this.caps.message || text === undefined) return
    if (seq === null) return this.message([{ seq: 0, text, data }])
    this.held.push({ seq, text, data })
    // Not held (the agent isn't answering, or the wait is 0): it goes now, after the relay has taken it out.
    // The first held event starts the wait; a full batch goes at once.
    const now = !hold || this.held.length >= MAX_HELD
    if (this.heldTimer !== undefined && !now) return
    clearTimeout(this.heldTimer)
    this.heldTimer = setTimeout(() => void this.sendHeld(), now ? 0 : wait)
  }

  // No listen took the held events in time: the relay says which of them still need to reach the agent (and no
  // listen returns those after this), and they go as one ui/message of at most MAX_MESSAGE characters. What doesn't
  // fit isn't sent: it stays on the relay for the agent's next listen.
  private async sendHeld(): Promise<void> {
    this.heldTimer = undefined
    const held = this.held.splice(0)
    let size = this.head().length
    const fits = held.filter((e, i) => (size += this.line(e).length + 3) <= MAX_MESSAGE || i === 0)
    if (!fits.length) return
    const seqs = await this.unheard(fits.map((e) => e.seq))
    // The relay didn't answer: they all go, though a listen may have returned some.
    const send = seqs === null ? fits : fits.filter((e) => seqs.includes(e.seq))
    if (send.length) await this.message(send)
  }

  // The relay's fallback: which of these no listen took (no listen returns those after this). Tried twice (after
  // Retry-After when the relay is busy); null when it didn't answer.
  private async unheard(seqs: number[]): Promise<number[] | null> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let retryMs = FALLBACK_RETRY_MS
      try {
        const res = await fetch(`${this.from.events}/fallback`, { method: "POST", headers: { "content-type": "text/plain" }, body: JSON.stringify({ seqs }) })
        if (res.ok) return ((await res.json()) as { seqs?: number[] }).seqs ?? []
        // 404: the session ended, and no listen will return them.
        if (res.status !== 429 && res.status < 500) return null
        retryMs = Math.min(Number(res.headers.get("retry-after")) * 1000 || FALLBACK_RETRY_MS, 10_000)
      } catch { /* the relay is out of reach */ }
      if (attempt === 0) await new Promise((r) => setTimeout(r, retryMs))
    }
    return null
  }

  // One event in a ui/message. Images (data URLs, or image blocks of MCP's tool-result shape) would land in the
  // person's message box as base64: a placeholder instead.
  private line(e: Held): string {
    const noImages = (_k: string, v: unknown) =>
      typeof v === "string" && v.startsWith("data:") ? "[image]"
      : v && typeof v === "object" && (v as { type?: unknown }).type === "image" && typeof (v as { data?: unknown }).data === "string" ? "[image]" : v
    return `${e.text}${e.data === undefined ? "" : ` ${JSON.stringify(e.data, noImages).slice(0, 2000)}`}`
  }

  private head(): string { return `[${this.title}${this.session ? ` ${this.session}` : ""}]` }

  private async message(events: Held[]): Promise<void> {
    const full = events.length === 1 ? `${this.head()} ${this.line(events[0]!)}` : `${this.head()}\n${events.map((e) => `- ${this.line(e)}`).join("\n")}`
    // The spec's content is one block; a host that wants a list gets one on the second try.
    const send = (content: unknown) => this.h.host.request("ui/message", { role: "user", content }, 120_000)
    await send({ type: "text", text: full }).catch(() => send([{ type: "text", text: full }])).catch(() => {})
  }

  private setListening(v: boolean): void {
    if (this.listening === v) return
    this.listening = v
    this.cardInfo()
  }

  private async refreshListening(): Promise<void> {
    if (!this.from.events) return
    try {
      const res = await fetch(`${this.from.events}/state`)
      if (res.ok) this.setListening(!!((await res.json()) as { listening?: boolean }).listening)
    } catch { /* keep what the card shows */ }
  }
}

// ── Kept work: the page's Cache Storage, one entry per app ──────────────────
// Cache Storage (not OPFS) because it is in every browser's frame, iOS's
// included, and it keeps a Blob as it is. Every card of an app shares the
// page's origin, so a new card finds what an earlier one kept.

// rev: a new id per write, so a card can tell whether another card kept something since it last wrote or continued.
interface SavedInfo { at: number; session: string | null; rev: string }
const SAVE_CACHE = "agent-socket-apps"
// A fixed URL: the cache is the page origin's already, and a srcdoc frame's location.origin is "null".
const saveKey = (appId: string) => new Request(`https://agent-socket.invalid/apps/${encodeURIComponent(appId)}/state`)

/** Keeps state for the app; its revision, or null when it couldn't. */
async function writeSaved(appId: string, state: unknown, session: string | null): Promise<string | null> {
  if (typeof caches === "undefined") return null
  let body: Blob
  let kind: string
  if (state instanceof Blob) { body = state; kind = "blob" }
  else if (state instanceof ArrayBuffer || ArrayBuffer.isView(state)) { body = new Blob([state as BlobPart]); kind = "blob" }
  else if (typeof state === "string") { body = new Blob([state], { type: "text/plain" }); kind = "text" }
  else { body = new Blob([JSON.stringify(state)], { type: "application/json" }); kind = "json" }
  const rev = Math.random().toString(36).slice(2, 12) + Date.now().toString(36)
  try {
    const cache = await caches.open(SAVE_CACHE)
    await cache.put(saveKey(appId), new Response(body, { headers: {
      "content-type": body.type || "application/octet-stream", "x-as-kind": kind, "x-as-at": String(Date.now()), "x-as-session": session ?? "", "x-as-rev": rev,
    } }))
    return rev
  } catch { return null }
}

async function savedResponse(appId: string): Promise<Response | null> {
  if (typeof caches === "undefined") return null
  try { return (await (await caches.open(SAVE_CACHE)).match(saveKey(appId))) ?? null } catch { return null }
}

const infoOf = (r: Response): SavedInfo => ({ at: Number(r.headers.get("x-as-at")) || 0, session: r.headers.get("x-as-session") || null, rev: r.headers.get("x-as-rev") || "" })

async function readSavedInfo(appId: string): Promise<SavedInfo | null> {
  const r = await savedResponse(appId)
  return r ? infoOf(r) : null
}

async function readSaved(appId: string): Promise<{ info: SavedInfo; state: unknown } | null> {
  const r = await savedResponse(appId)
  if (!r) return null
  const kind = r.headers.get("x-as-kind")
  const state = kind === "json" ? await r.json() : kind === "text" ? await r.text() : await r.blob()
  return { info: infoOf(r), state }
}

function ago(at: number): string {
  const s = Math.max(0, Math.round((Date.now() - at) / 1000))
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return `on ${new Date(at).toLocaleDateString()}`
}
