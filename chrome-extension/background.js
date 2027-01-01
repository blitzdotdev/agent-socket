// Background service worker.
//
// Owns one WebSocket connection to the agent-socket relay per connected tab
// (up to MAX_SESSIONS), each with its own link. A session's tools are base
// tools + its tab's site profile: the registry's (fetched on Connect, generic
// fallback) plus a local profile the user kept. Tool handlers only ever touch
// their own session's tab, which shows a toolbar badge and an in-page pill
// (pill.js) while the session lasts. Connect doesn't wait for the registry:
// the link shows with the base and kept local tools, and the site's profile is
// added on the same link when it arrives. Each session ends on its own timer
// (60 min by default) and is locked to the sites the user allowed for it: the
// tab's origin at Connect, plus any they Allow later. Every tool call and
// session event goes into a local activity log (lib/activity.js, activity.html).

import { connect, endSession, exponentialBackoff } from "./lib/sdk/index.js"
import { copyText, storedCopyPrefix } from "./lib/copy-text.js"
import { BASE_TOOL_PATHS, buildBaseTools, buildSiteTools, userScriptsAvailable } from "./lib/tools-base.js"
import { buildAgentsMd, findLocalProfile, mergeSiteTools, sourceLabel } from "./lib/profiles.js"
import { DEFAULT_REGISTRY_BASE, buildRegistryTools, fetchSiteProfile } from "./lib/registry.js"
import { TIMER_CHOICES, deadlineFor, originAllowed, originLabel, originOf, sessionMinutes, shortLeft, timeLeft } from "./lib/limits.js"
import { createActivityStore, describeCall, eventSummary, levelOf, parseArgs, replyOf } from "./lib/activity.js"
import { MESSAGE_SENDERS, SNAPSHOT_VERSION, senderAllowed, senderKind } from "./lib/messages.js"
import { closedFrames, frameList, takeFrame, withFrame } from "./lib/frames.js"
import { cleanName, cleanNote, noteShows, takeNote, withNote } from "./lib/notes.js"
import { ANSWERS_KEPT, ASKS_MAX, aiAsks, aiSays, answer, firstSeen, hasHeard, lastOf, newTalk, nextWaiting, openTasks, personSays, plainText, relayHas, shownThread, takeBack, wontSend } from "./lib/talk.js"
import { pageForbidsCode } from "./lib/page-code.js"
import { notificationId, notificationLive, parseNotificationId, sessionKey, sessionOfNotification } from "./lib/notify-ids.js"
import { STORE } from "./lib/target.js"
import { IOS, NO_ACCESS, PRODUCT, SAFARI, canReach } from "./lib/platform.js"

// ── state ──────────────────────────────────────────────────────────
// One tab session per connected tab (tabId → newTabSession()). Each has its
// own relay session and link, pill, badge, timer and site lock; its tool
// handlers close over it, so a call on one tab's link can only touch that tab.
const sessions = new Map()
const MAX_SESSIONS = 10
// How a tab's last session ended, when that's worth showing in its popup
// ({ status: "closed", reason }). Dropped on the tab's next Connect or close.
const ended = new Map()

function newTabSession(tabId) {
  return {
    tabId,                 // the one tab this session's tool calls may touch
    session: null,         // SDK Session — owns the WS to the relay
    status: { status: "connecting" },  // connecting | connected | disconnected | reconnect-failed
    base: null,            // relay base the session is on (Settings changes apply to new sessions only)
    registryBase: null,    // registry it fetches site profiles from, likewise fixed at Connect
    url: null,
    token: null,
    registry: null,        // { status, profile?, error?, hostname, base }: registry answer for the loaded tools ("loading" until it arrives)
    registryPending: null, // that "loading" answer while the request is still wanted (see applyLateRegistry)
    source: null,          // where the live tools came from (popup "Tools: …" line)
    toolsKey: null,        // fingerprint of the registered tool set, to skip no-op updates
    toolsHost: null,       // host (with port) whose site tools are loaded
    toolCallAt: null,      // the relay serves agents.md/tools.json itself; tool calls are our only sign of the AI
    note: null,            // { text, by, at, stays }: what an AI last said it is doing, and its name or null (lib/notes.js)
    talk: newTalk(),       // the conversation, and open questions (lib/talk.js)
    sending: null,         // sendWaiting's run, while it gives the relay what the person wrote
    sendLater: null,       // the timer of its next try, after the relay didn't take one
    toolName: null,        // the tool of that call, for the pill ("last: click 2m ago")
    // Set when the link changed after the user already had one (the relay
    // refused a resume, so the SDK opened a new session with a new link):
    // { at, reason, closeCode?, offlineMs?, afterRestart? }. The old link only
    // gets 503 app_offline now, so the pill, popup and badge say so until the
    // user copies the new link or a tool call arrives on it.
    linkChanged: null,
    // Session timer + site lock (lib/limits.js), saved with the session.
    endsAt: null,          // when the session auto-stops (ms epoch), or null: no limit
    allowedOrigins: [],    // origins tool calls may act on
    anyOrigin: false,      // the user let the AI use any site in this tab
    navAsk: null,          // { url, origin, host, at }: the last /navigate refused by the site lock
    connecting: null,      // in-flight connect, so double clicks don't open two sessions
    sessionIds: [],        // relay session ids this tab has had (a changed link adds one), for its activity
    held: null,            // saved session the relay is holding while we wait to resume it
    resumeRetry: null,     // { timer, attempt }: pending retry of that resume
    reconnectNow: null,    // while the SDK waits out its backoff: skip the wait (see wake)
    swapTimer: null,
    toolsChain: Promise.resolve(),
  }
}
// Still the tab's current session (not stopped, not replaced by a new Connect).
const live = (ts) => sessions.get(ts.tabId) === ts
// Its relay session id; while resuming, the held one's (the resumed session
// can take calls before ts.session is set: see doConnect).
const sessionIdOf = (ts) => ts.session?.sessionId ?? ts.held?.sessionId ?? null
const noteSessionId = (ts, id) => { if (id && !ts.sessionIds.includes(id)) ts.sessionIds = [...ts.sessionIds, id] }

// Default relay base. Overridable in the popup via chrome.storage.local.relay_base.
const DEFAULT_BASE = "https://agentsocket.dev"
const PLATFORM = !SAFARI ? "chrome" : IOS ? "safari-ios" : "safari-mac"
// Safari suspends the extension with the page (iPhone: seconds after leaving
// Safari) and the socket is often dead on return, so a dead one must show fast.
const HEARTBEAT = SAFARI ? { heartbeatIntervalMs: 10_000, heartbeatTimeoutMs: 8_000 } : {}

// ── connection diagnostics ─────────────────────────────────────────
// The last few connection events, shown in the popup's Settings to debug
// real-world drops. Memory only (gone when the worker stops), never sent
// anywhere, and no links or secrets: session ids, close codes, reasons.
const EVENTS_MAX = 20
const events = []
function logEvent(type, detail = {}) {
  events.push({ at: Date.now(), type, ...detail })
  if (events.length > EVENTS_MAX) events.shift()
}
logEvent("worker_start")

// ── activity log ───────────────────────────────────────────────────
// What the AI did, for the user to review (activity.html): one entry per tool
// call, refused ones included, plus session events. chrome.storage.local on
// this computer only, 7 days, never sent anywhere. `activity_level` (popup
// Settings) decides how much of each call is kept.
const activity = createActivityStore(chrome.storage.local)
const PRUNE_ALARM = "as-activity-prune"

async function logCall(t, ctx, call, at, result, error, note, by) {
  try {
    const level = levelOf((await chrome.storage.local.get("activity_level")).activity_level)
    const d = describeCall({ method: ctx?.method ?? t.method ?? "POST", path: t.path, args: parseArgs(ctx?.body), result, error, level })
    await activity.add({ kind: "call", at, ms: Date.now() - at, session: call.session, host: call.host, level, ...d, ...(note && level !== "minimal" ? { note, ...(by ? { by } : {}) } : {}) })
  } catch (e) { console.warn("[as-ext] activity log write failed:", e?.message ?? e) }
}

// `event`: a key of SESSION_EVENTS in lib/activity.js.
function logSession(ts, event, { session: sid = sessionIdOf(ts), host = ts.toolsHost ?? "", ...extra } = {}) {
  return activity.add({ kind: "session", event, session: sid, host, ...extra, summary: eventSummary({ event, host, ...extra }) })
    .catch((e) => console.warn("[as-ext] activity log write failed:", e?.message ?? e))
}

void activity.prune().catch(() => {})
chrome.alarms.create(PRUNE_ALARM, { periodInMinutes: 60 })

// ── helpers ────────────────────────────────────────────────────────

// SECURITY: a session's tool calls must ONLY ever touch its own tab. If the
// tab is gone or the session ended, fail closed — never substitute another tab.
const tabIdOf = (ts) => async () => {
  if (!live(ts)) return null
  try { return (await chrome.tabs.get(ts.tabId)).id } catch { return null }
}

async function getRegistryBase() {
  return ((await chrome.storage.local.get("registry_base")).registry_base || DEFAULT_REGISTRY_BASE).replace(/\/+$/, "")
}

// The tab the user is looking at: the active one in the current window, or
// (when our own page is in front, as in the e2e tests) the last one they used.
async function frontTab() {
  const own = chrome.runtime.getURL("")
  const tabs = (await chrome.tabs.query({ currentWindow: true })).filter((t) => !(t.url ?? "").startsWith(own))
  return tabs.find((t) => t.active) ?? tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0] ?? null
}

// ── /eval on CSP-strict pages ─────────────────────────────────────
// Without chrome.userScripts, page code runs through lib/page-code.js, which a
// page's Content Security Policy can forbid. The popup warns about it only
// for a connected tab whose page does forbid it: probed once per document
// (cleared when the tab starts loading another), or learned from a real
// /eval that failed that way. Tabs that aren't connected are never touched.
const evalBlocked = new Map()  // tabId → whether its current page blocks the fallback

async function evalBlockedOn(tabId, recheck = false) {
  const ts = sessions.get(tabId)
  if (userScriptsAvailable() || !ts) return false
  if (!recheck && evalBlocked.has(tabId)) return evalBlocked.get(tabId)
  // Paused on a site the user hasn't allowed: leave that page alone.
  const tab = await chrome.tabs.get(tabId).catch(() => null)
  if (!tab || !originAllowed(tab.url, lock(ts))) return false
  let blocked = false
  try {
    blocked = await pageForbidsCode(tabId)
  } catch {}  // can't probe this page (chrome://, no access): don't claim it's blocked
  evalBlocked.set(tabId, blocked)
  return blocked
}

// ── site lock ──────────────────────────────────────────────────────
// Tool calls act only while the session's tab is on an allowed origin,
// checked on every call (links the AI clicked, redirects, /eval `location=`,
// the user browsing all land here). The registry tools don't touch the page,
// so they stay usable while paused.
const LOCK_EXEMPT = new Set(["/registry_search", "/registry_get", "/registry_submit"])
const lock = (ts) => ({ origins: ts.allowedOrigins, any: ts.anyOrigin })
const allowedLabel = (ts) => ts.allowedOrigins.length === 1 ? originLabel(ts.allowedOrigins[0]) : ts.allowedOrigins.length ? "the allowed sites" : null

// Why tool calls are refused on the session's tab at `url`, or null if they
// aren't. `from`: what the tab left; `origin`: what "Allow" would add (null if it can't).
function pauseInfo(ts, url) {
  if (originAllowed(url, lock(ts))) return null
  const origin = originOf(url)
  return { host: origin ? originLabel(origin) : hostOf(url), origin, from: allowedLabel(ts) }
}

const notAllowed = (ts, message, host) => ({
  status: 403,
  body: { error: { code: "origin_not_allowed", message, host, allowed_origins: ts.allowedOrigins } },
})

function pausedResponse(ts, url) {
  const p = pauseInfo(ts, url)
  const where = p.host ? `on ${p.host}` : "on a page"
  return notAllowed(ts, `The tab is now ${where}, which the user hasn't allowed for this session, so nothing was done. `
    + (p.origin ? `Ask the user to click "Allow ${p.host}" in the Agent Socket bar or popup, or to` : "Ask the user to")
    + ` bring the tab back to ${p.from ?? "an allowed site"}.`, p.host)
}

// A refused /navigate becomes a request the user can grant in one click: the
// bar and the popup show "Allow <host>", which allows the site and opens the
// page (allow_nav below).
const NAV_ASK_MS = 10 * 60_000
const navRefusal = (ts) => (url) => {
  if (originAllowed(url, lock(ts))) return null
  const origin = originOf(url)
  const host = origin ? originLabel(origin) : hostOf(url)
  const allowed = `Navigation to ${host} refused: the user hasn't allowed it for this session (allowed: ${ts.allowedOrigins.map(originLabel).join(", ") || "none"}). `
  if (!origin) return notAllowed(ts, allowed + `Ask the user to turn on "Let the AI use other sites in this tab" in the Agent Socket extension.`, host)
  ts.navAsk = { url, origin, host, at: Date.now() }
  void saveSession(ts)
  return notAllowed(ts, allowed + `The user now sees "Allow ${host}" in the Agent Socket bar on the page and in the extension popup; `
    + `one click allows the site and opens ${url} in this tab. Ask them to click it, then call /page_info to see the page. `
    + `They can also turn on "Let the AI use other sites in this tab".`, host)
}
// The request to show, if it still stands.
function navAskOf(ts) {
  const a = ts?.navAsk
  if (!a || Date.now() - a.at > NAV_ASK_MS || originAllowed(a.url, lock(ts))) return null
  return { url: a.url, origin: a.origin, host: a.host, frame: !!a.frame }
}

// Injection target for a tool call, pinned to the document whose origin was
// checked: if the tab navigates after this, the injection fails instead of
// running on the next page.
const pinTab = (ts) => async (tabId) => {
  if (ts.anyOrigin) return { tabId }
  const [r] = await chrome.scripting.executeScript({ target: { tabId }, func: () => location.href })
  if (!originAllowed(r?.result, lock(ts))) throw Object.assign(new Error("origin_not_allowed"), { response: pausedResponse(ts, r?.result) })
  return { tabId, documentIds: [r.documentId] }
}

// ── pages embedded in the tab (lib/frames.js) ──────────────────────
const usableFrame = (ts) => (origin) => originAllowed(origin, lock(ts))

// pinTab for a call on a frame. One on a site the user hasn't allowed becomes
// a request, like a refused /navigate, but nothing is opened.
const pinFrame = (ts, frame) => async (tabId) => {
  const [r] = await chrome.scripting.executeScript({ target: { tabId, frameIds: [frame] }, injectImmediately: true, func: () => ({ origin: self.origin }) }).catch(() => [])
  const origin = r?.result?.origin
  if (!origin) {
    throw Object.assign(new Error("frame_not_found"), { response: { status: 404, body: { error: { code: "frame_not_found", message: `There is no frame ${frame} in the page that can be reached. Call /page_info for the current frames.` } } } })
  }
  if (!usableFrame(ts)(origin)) {
    const o = originOf(origin), host = o ? originLabel(o) : "an embedded page"
    if (o) {
      ts.navAsk = { url: o, origin: o, host, at: Date.now(), frame: true }
      void saveSession(ts)
    }
    throw Object.assign(new Error("frame_not_allowed"), { response: notAllowed(ts, `The embedded page is on ${host}, which the user hasn't allowed for this session. `
      + (o ? `They now see "Allow ${host}" in the Agent Socket bar: ask them to tap it, then call again.` : "It can't be used."), host) })
  }
  return { tabId, documentIds: [r.documentId] }
}

async function framesOf(ts) {
  const all = chrome.scripting.executeScript({
    target: { tabId: ts.tabId, allFrames: true }, injectImmediately: true,
    func: (safari) => ({
      url: location.href, origin: self.origin, title: document.title, w: innerWidth, h: innerHeight,
      embeds: safari ? [...document.querySelectorAll("iframe[src]")].map((f) => ({ src: f.src, w: f.offsetWidth, h: f.offsetHeight })) : [],
    }),
    args: [SAFARI],
  }).catch(() => [])
  // A frame that never answers mustn't hold up /page_info.
  const results = await Promise.race([all, new Promise((r) => setTimeout(() => r([]), 1500))])
  return [...frameList(results, usableFrame(ts)), ...closedFrames(results)]
}

// ── session timer ──────────────────────────────────────────────────
// A chrome.alarms deadline per tab, so it fires even if the worker was
// stopped. On expiry: the same clean Stop as the Stop button.
const TIMER_ALARM = "as-session-end"
const timerAlarm = (tabId) => `${TIMER_ALARM}:${tabId}`
function setDeadline(ts, at) {
  ts.endsAt = at
  if (at == null) void chrome.alarms.clear(timerAlarm(ts.tabId))
  else chrome.alarms.create(timerAlarm(ts.tabId), { when: at })
}
const expired = (ts) => ts.endsAt != null && Date.now() >= ts.endsAt

// ── local site profiles ────────────────────────────────────────────
// The AI's /save_site_profile lands in `pending_profiles` and does nothing
// until the user clicks Keep in the popup, which moves it to `kept_profiles`.
// Only kept profiles load. Both are { [host]: { host, notes, tools, savedAt,
// keptAt? } } in chrome.storage.local. Read-modify-writes are serialized.
let profilesChain = Promise.resolve()

function withProfiles(fn) {
  const run = async () => {
    const st = await chrome.storage.local.get(["pending_profiles", "kept_profiles", "site_profiles"])
    const data = { pending: st.pending_profiles ?? {}, kept: st.kept_profiles ?? {} }
    let dirty = false
    // Before 0.3.0, AI saves went straight to `site_profiles` and loaded
    // without the user's say. Move them to pending so the user decides.
    if (st.site_profiles && typeof st.site_profiles === "object") {
      for (const [h, p] of Object.entries(st.site_profiles)) {
        if (!data.pending[h] && !data.kept[h] && p && Array.isArray(p.tools)) {
          data.pending[h] = { host: h, notes: typeof p.notes === "string" ? p.notes : "", tools: p.tools, savedAt: p.savedAt ?? Date.now() }
        }
      }
      dirty = true
    }
    const before = JSON.stringify(data)
    const value = await fn(data)
    if (dirty || JSON.stringify(data) !== before) {
      await chrome.storage.local.set({ pending_profiles: data.pending, kept_profiles: data.kept })
      if (dirty) await chrome.storage.local.remove("site_profiles")
    }
    return value
  }
  const p = profilesChain.then(run, run)
  profilesChain = p.catch(() => {})
  return p
}

// A session may only save tools for the sites it may act on (its allowed
// origins, or with "other sites" on, the site the tab is on now): otherwise
// the AI in one tab could plant a pending save for an unrelated site that the
// user later reviews from that site's own popup. Pending saves are one per
// host; a save from another session (another tab) replaces the earlier one,
// and the popup says so ("replaces …").
const savePendingProfile = (ts) => async (profile) => {
  const tab = live(ts) ? await chrome.tabs.get(ts.tabId).catch(() => null) : null
  const hosts = new Set(ts.allowedOrigins.flatMap((o) => [hostOf(o), hostnameOf(o)]))
  if (ts.anyOrigin && tab) for (const h of [hostOf(tab.url), hostnameOf(tab.url)]) hosts.add(h)
  if (!hosts.has(profile.host)) {
    return { status: 403, body: { error: { code: "host_not_allowed", message: `This session can only save tools for the sites it may act on (${[...hosts].filter(Boolean).join(", ") || "none"}), not ${profile.host}.`, host: profile.host } } }
  }
  const from = { host: tab ? hostOf(tab.url) : ts.toolsHost ?? "", title: tab?.title ?? "" }
  await withProfiles((d) => {
    const prev = d.pending[profile.host]
    const by = sessionIdOf(ts)
    const replaced = prev && prev.savedBy !== by ? { tool_count: prev.tools?.length ?? 0, savedAt: prev.savedAt ?? null, from: prev.savedFrom ?? null } : prev?.replaced
    d.pending[profile.host] = { ...profile, savedAt: Date.now(), savedBy: by, savedFrom: from, ...(replaced ? { replaced } : {}) }
  })
  return null
}

const summarize = (p, withTools) => ({
  host: p.host,
  tool_count: p.tools?.length ?? 0,
  savedAt: p.savedAt ?? null,
  keptAt: p.keptAt ?? null,
  replaced: p.replaced ?? null,
  savedFrom: p.savedFrom ?? null,
  ...(withTools ? {
    notes: p.notes ?? "",
    tools: (p.tools ?? []).map((t) => ({ method: (t?.method ?? "POST").toUpperCase(), path: t?.path, description: t?.description, code: t?.code })),
  } : {}),
})

// ── tool set for a session's tab ───────────────────────────────────

// Every tool call: refused if the timer ran out or the tab is off the allowed
// sites, then run; either way written to the activity log.
const track = (ts) => (t) => ({ ...t, handler: async (sent) => {
  const at = Date.now()
  const { note, by, ctx } = takeNote(t, sent)
  if (note && live(ts) && !expired(ts)) showNote(ts, note, by)
  const call = { session: sessionIdOf(ts), host: ts.toolsHost ?? "" }
  let result
  try {
    result = await guarded(ts, t, ctx, call)
  } catch (e) {
    await logCall(t, ctx, call, at, undefined, e, note, by)
    throw e
  }
  await logCall(t, ctx, call, at, result, undefined, note, by)
  if (replyOf(result).body?.error?.code === "csp_blocked_enable_user_scripts") evalBlocked.set(ts.tabId, true)
  return result
} })

// Shown by the bar, which the message makes redraw at once. The bar holds one short line; the Messages page has it all.
function showNote(ts, text, by, stays = false) {
  ts.note = { ...short(text), by, at: Date.now(), stays }
  redrawPill(ts)
}
// One line of a message (`cut`: there is more of it).
function short(text) {
  const line = cleanNote(text) ?? "…"
  return { text: line, cut: line.endsWith("…") && !text.trimEnd().endsWith("…") }
}
const redrawPill = (ts) => void chrome.tabs.sendMessage(ts.tabId, { type: "as_pill_refresh" }).catch(() => {})
const noteOf = (ts) => ts?.note && noteShows(ts.note, ts.toolCallAt, Date.now()) ? { text: ts.note.text, cut: ts.note.cut, by: ts.note.by } : null

async function guarded(ts, t, ctx, call) {
  if (expired(ts)) {
    void stopConnect(ts, "expired")
    return { status: 403, body: { error: { code: "session_expired", message: "The user's session timer ran out, so the session is ending. Ask the user to connect again if there is more to do." } } }
  }
  // A tool call can only arrive on the current link, so the AI has it.
  ts.toolCallAt = Date.now()
  ts.toolName = t.path.replace(/^\//, "")
  if (ts.linkChanged) void clearLinkChanged(ts, "tool_call")
  const tab = live(ts) ? await chrome.tabs.get(ts.tabId).catch(() => null) : null
  if (tab) call.host = hostOf(tab.url)
  // Loading another allowed site (a slow network, a new tab): the page shown is on its way out, and the tools may
  // already be the new site's, so nothing runs until the new page is there.
  if (!LOCK_EXEMPT.has(t.path) && loadingAllowedSite(ts, tab)) {
    return { status: 409, body: { error: { code: "page_loading", message: `The tab is still loading ${hostOf(tab.pendingUrl) || "its page"}. Try again in a few seconds.` } } }
  }
  if (!LOCK_EXEMPT.has(t.path) && tab && !originAllowed(tab.url, lock(ts))) return pausedResponse(ts, tab.url)
  const { frame, ctx: rest } = takeFrame(t, ctx)
  if (frame === undefined) return { status: 400, body: { error: { code: "bad_input", message: "frame must be a frame number from /page_info" } } }
  const result = frame === null ? await t.handler(rest) : await builtIns(ts, pinFrame(ts, frame), () => ({ frame })).find((x) => x.path === t.path).handler(rest)
  return (await crashedPage(ts, result)) ?? result
}

// A page that crashed (out of memory, say) or was unloaded keeps its address in the tab, but nothing runs in it: every
// page tool then fails with the browser's own error, which reads like a permissions problem. When a call fails that way
// and a one-line script can't run either, say what happened and what to do.
async function crashedPage(ts, result) {
  if (replyOf(result).body?.error?.code !== "runtime_error") return null
  const tab = await chrome.tabs.get(ts.tabId).catch(() => null)
  if (!tab || !/^https?:/.test(tab.url ?? "")) return null
  // Without access to the tab's site (Safari grants it site by site) the page can't be reached either: that is the
  // browser's own access error, kept as it is. Asked of the browser's permissions, not by running a script in the page
  // (which fails on a crashed page too); when the browser can't say, no crash is claimed.
  const origin = originOf(tab.url)
  if (!origin || !(await chrome.permissions.contains({ origins: [`${origin}/*`] }).catch(() => false))) return null
  const alive = await chrome.scripting.executeScript({ target: { tabId: ts.tabId }, func: () => true }).then(([r]) => r?.result === true, () => false)
  if (alive) return null
  return { status: 409, body: { error: { code: "page_crashed", message: "The page in the tab has stopped working (it crashed, often from running out of memory, or the browser unloaded it); the tab still shows its address. Reload it with /navigate to the same address, or open another page. The person sees the browser's error page, not the Agent Socket bar, until then." } } }
}

// ── messages: what the agents and the person say to each other ──────
// The relay carries them (its /say and /read on the session's link) and this
// extension shows them: the bar a short line, the popup's Messages page
// everything. On a site the user hasn't allowed, the bar only says that the
// AI is paused. A question's answer is its task's result.

// What an agent said (SDK onMessage), also while this browser was away.
async function agentSaid(ts, m) {
  if (!live(ts) || expired(ts) || !firstSeen(ts.talk, m.n)) return
  const text = plainText(m.text), by = cleanName(m.by), now = Date.now()
  // It came on the current link, so the AI has that.
  ts.toolCallAt = now
  ts.toolName = "say"
  if (ts.linkChanged) void clearLinkChanged(ts, "tool_call")
  const at = Date.parse(m.at) || now
  if (m.ask) {
    addQuestion(ts, m.ask.id, text ?? "?", by, m.ask.options, at)
  } else if (text) {
    aiSays(ts.talk, text, by, at)
    showNote(ts, text, by, true)
  }
  const said = { ...m.ask ? { options: m.ask.options, wait: true } : {}, text }
  void logCall({ method: "POST", path: "/say" }, { body: JSON.stringify(said) }, { session: sessionIdOf(ts), host: ts.toolsHost ?? "" }, now, { status: 200, body: {} }, undefined, null, by)
  // The relay counts it as read once this is done, so it is saved first.
  await saveSession(ts)
}

function addQuestion(ts, id, text, by, options, at) {
  ts.talk.asks.push({ id, text, by, options, at })
  aiAsks(ts.talk, id, text, by, options, at)
  redrawPill(ts)
}

// Gives the relay what the person wrote, in order: now, or once the session is
// back. Rejects when the relay refuses one; what it may take later stays.
const LATER = new Set(["rate_limited", "too_many_messages"])
const RETRY_MS = 60_000
function sendWaiting(ts) {
  ts.sending ??= (async () => {
    for (let e; ts.session?.connected && live(ts) && (e = nextWaiting(ts.talk));) {
      const talk = ts.talk
      try {
        // Its id makes a second try safe: the relay may have it although its reply got lost.
        const { n } = await ts.session.say(e.text, { once: e.id })
        relayHas(talk, e.id, n, Date.now())
      } catch (err) {
        // Without a code the connection dropped (it goes after the reconnect), or there was no answer.
        if (!err?.code) return void sendSoon(ts)
        logEvent("message_refused", { code: err.code, tab: ts.tabId })
        const why = err.code === "unsupported" ? "the relay in Settings is too old to carry messages" : err.message
        if (LATER.has(err.code)) sendSoon(ts)
        else wontSend(talk, e.id, why)
        throw new Error(why)
      } finally { await saveSession(ts) }
    }
  })().finally(() => { ts.sending = null })
  return ts.sending
}
function sendSoon(ts) {
  clearTimeout(ts.sendLater)
  ts.sendLater = setTimeout(() => sendInBackground(ts), RETRY_MS)
}
const sendInBackground = (ts) => void sendWaiting(ts).catch(() => {})  // the Messages page says what wasn't sent

// /notify: what /say does, and a system notification. The tool is the
// extension's own, as only it can show one, so it also passes the message on
// to the other agents (`tell`).
const notifyOn = (ts) => async (text, by, question, tell) => {
  const tab = await chrome.tabs.get(ts.tabId).catch(() => null)
  if (!tab) return { status: 409, body: { error: { code: "tab_gone", message: "The tab is closed." } } }
  if (!(await notificationsOn())) return { status: 409, body: { error: { code: "notifications_off", message: "The person hasn't turned on notifications in the extension (Settings → Let the AI send notifications). Use /say, or write in the chat." } } }
  if (question && ts.talk.asks.length >= ASKS_MAX) return { status: 429, body: { error: { code: "too_many_questions", message: `${ASKS_MAX} questions are already waiting for the person.` } } }
  void tell(text).catch((e) => console.warn("[as-ext] the other agents didn't get a notification's text:", e?.message ?? e))
  const id = question ? `say_${crypto.randomUUID()}` : null
  if (question) addQuestion(ts, id, text, by, question.options, Date.now())
  else {
    aiSays(ts.talk, text, by, Date.now())
    showNote(ts, text, by, true)
  }
  await saveSession(ts)
  await showNotification(ts, tab, cleanNote(text), by, question && { id, options: question.options })
  return question ? { status: 202, taskId: id } : { ok: true }
}

// /pop_out (and the popup's Pop out / Put back): the tab moves into its own small
// window at the bottom right of the one it was in, without reloading: there it is
// its window's front tab, so switching tabs elsewhere doesn't pause it (a window
// that is fully covered or minimized can still be slowed). `ts.popped`
// remembers where it came from.
const POP_SIZE = { width: 520, height: 420 }
const aloneInWindow = async (tab) => (await chrome.tabs.query({ windowId: tab.windowId })).length === 1
const popOutOn = (ts) => async ({ width, height, back = false } = {}) => {
  const tab = await chrome.tabs.get(ts.tabId).catch(() => null)
  if (!tab) return { status: 409, body: { error: { code: "tab_gone", message: "The tab is closed." } } }
  if (back) {
    const from = ts.popped && await chrome.windows.get(ts.popped.fromWindow).catch(() => null)
    if (!from || tab.windowId === from.id) {
      ts.popped = null
      await saveSession(ts)
      return { popped: false, ...(from ? {} : { note: "the window it came from is closed; it stays where it is" }) }
    }
    await chrome.tabs.move(ts.tabId, { windowId: from.id, index: -1 })
    await chrome.tabs.update(ts.tabId, { active: true }).catch(() => {})
    ts.popped = null
    await saveSession(ts)
    void logSession(ts, "put_back", {})
    return { popped: false }
  }
  const win = await chrome.windows.get(tab.windowId).catch(() => null)
  const w = Math.max(320, Math.min(width ?? POP_SIZE.width, win?.width ?? 4000))
  const h = Math.max(240, Math.min(height ?? POP_SIZE.height, win?.height ?? 4000))
  const alone = await aloneInWindow(tab)
  // Popped out means alone in its window: a popped tab dragged into a window with
  // other tabs is popped out again from there (and Put back returns it there).
  if (alone) {
    // Already in a window of its own: only the size changes.
    // Its own size is no cap here (Chrome keeps a window on the screen): the agent may grow it to render bigger.
    if (width != null || height != null) await chrome.windows.update(tab.windowId, { ...(width != null ? { width: Math.max(320, width) } : {}), ...(height != null ? { height: Math.max(240, height) } : {}), state: "normal" }).catch(() => {})
    // A minimized window doesn't render: bring it back on screen, without taking the focus.
    else if (win?.state === "minimized") await chrome.windows.update(tab.windowId, { state: "normal", focused: false }).catch(() => {})
    const now = await chrome.windows.get(tab.windowId).catch(() => null)
    return { popped: true, window: { width: now?.width ?? w, height: now?.height ?? h }, ...(alone && !ts.popped ? { note: "it was already the only tab in its window" } : {}) }
  }
  const at = win && win.left != null ? { left: Math.max(0, win.left + win.width - w - 16), top: Math.max(0, win.top + win.height - h - 16) } : {}
  const made = await chrome.windows.create({ tabId: ts.tabId, focused: false, type: "normal", width: w, height: h, ...at })
  ts.popped = { fromWindow: tab.windowId, at: Date.now() }
  await saveSession(ts)
  void logSession(ts, "popped_out", {})
  return { popped: true, window: { width: made?.width ?? w, height: made?.height ?? h } }
}

// ── system notifications (/notify; Chrome only, an optional permission) ──
const notificationsOn = () => chrome.notifications ? chrome.permissions.contains({ permissions: ["notifications"] }).catch(() => false) : Promise.resolve(false)
async function showNotification(ts, tab, text, by, ask = null) {
  // One or two answers fit as buttons; more need the page (a click opens it).
  const buttons = ask?.options?.length && ask.options.length <= 2 ? ask.options.map((title) => ({ title })) : undefined
  const site = originLabel(originOf(tab.url) ?? "") || "this tab"
  const nid = notificationId(sessionKey(ts), ask?.id)
  // Answered (or the session ended) while the question was being saved: nothing to show.
  const live = () => notificationLive(nid, [...sessions.values()])
  if (!live()) return
  await chrome.notifications.create(nid, {
    type: "basic", iconUrl: "icons/icon-128.png",
    title: `${by || "AI"} · ${site}`, message: text,
    contextMessage: !ask ? "Agent Socket" : buttons ? "Agent Socket · answer here or in the tab" : "Agent Socket · click to answer in the tab",
    ...(buttons ? { buttons } : {}),
    requireInteraction: !!ask, priority: ask ? 2 : 1,
  }).catch(() => {})
  // …or while it was being created: the clean-up ran before it existed.
  if (!live()) void chrome.notifications.clear(nid).catch(() => {})
}
// Clears a session's notifications: one question's once it's answered; with no
// session, every one whose session has ended or whose question is gone.
async function clearNotifications(ts, askId) {
  if (!chrome.notifications) return
  const all = await chrome.notifications.getAll().catch(() => ({}))
  for (const nid of Object.keys(all ?? {})) {
    const n = parseNotificationId(nid)
    if (!n) continue
    const gone = ts ? sessionKey(ts) === n.key && n.askId === askId : !notificationLive(nid, [...sessions.values()])
    if (gone) void chrome.notifications.clear(nid).catch(() => {})
  }
}
async function focusTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null)
  if (tab) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {})
}
// Chrome gives the worker chrome.notifications only once the permission is
// granted: the handlers go on at startup if it is, and when it is granted.
let notificationHandlers = false
function addNotificationHandlers() {
  if (notificationHandlers || !chrome.notifications) return
  notificationHandlers = true
  chrome.notifications.onClicked.addListener(async (nid) => {
    if (!parseNotificationId(nid)) return
    void chrome.notifications.clear(nid).catch(() => {})
    await restored
    const ts = sessionOfNotification(nid, sessions.values())
    if (ts) void focusTab(ts.tabId)
  })
  chrome.notifications.onButtonClicked.addListener(async (nid, index) => {
    const n = parseNotificationId(nid)
    if (!n?.askId) return
    void chrome.notifications.clear(nid).catch(() => {})
    await restored
    const ts = sessionOfNotification(nid, sessions.values())
    // Answered already: show the tab instead.
    if (ts && !finishAsk(ts, n.askId, { index })) void focusTab(ts.tabId)
  })
}
addNotificationHandlers()
chrome.permissions.onAdded.addListener(() => addNotificationHandlers())

// The person's reply, sent as the question's result: now, or once the session is back.
function finishAsk(ts, id, reply) {
  const body = answer(ts.talk, id, reply, Date.now())
  if (!body) return false
  void clearNotifications(ts, id)
  ts.talk.done = [...ts.talk.done, { id, body }].slice(-ANSWERS_KEPT)
  sendAnswers(ts, [ts.talk.done.at(-1)])
  void logPersonSaid(ts, body.answer)
  void saveSession(ts)
  redrawPill(ts)
  return true
}
// "Tool + result only" keeps no text, the person's own included.
async function logPersonSaid(ts, text) {
  const minimal = levelOf((await chrome.storage.local.get("activity_level")).activity_level) === "minimal"
  await logSession(ts, "person_said", minimal ? { hidden: true } : { text: text?.slice(0, 200) })
}
// An answer stays saved after it is sent: the SDK holds it only in memory until
// the relay has it, so a restarted worker sends the last ones again. (The
// relay ignores those it has.)
function sendAnswers(ts, answers = ts.talk.done) {
  if (!ts.session) return
  for (const d of answers) {
    try { ts.session.completeTask(d.id, { status: 200, body: d.body }) } catch {}  // the session has ended
  }
}

const builtIns = (ts, pin, sessionInfo) => buildBaseTools({ getTabId: tabIdOf(ts), savePendingProfile: savePendingProfile(ts), pinTab: pin, navRefusal: navRefusal(ts), sessionInfo, notify: notifyOn(ts), popOut: popOutOn(ts) })

function baseTools(ts) {
  const getTabId = tabIdOf(ts)
  const sessionInfo = async () => {
    const frames = await framesOf(ts)
    return {
      ...(frames.length ? { frames } : {}),
      session_ends_at: ts.endsAt == null ? null : new Date(ts.endsAt).toISOString(),
      allowed_origins: ts.anyOrigin ? "any" : ts.allowedOrigins,
    }
  }
  return [
    ...builtIns(ts, pinTab(ts), sessionInfo).map(withFrame),
    ...buildRegistryTools({
      getBase: async () => ts.registryBase ?? await getRegistryBase(),
      getHostname: async () => {
        const id = await getTabId()
        return id ? hostnameOf((await chrome.tabs.get(id).catch(() => null))?.url) : ""
      },
      loadedHost: () => ts.registry?.profile?.host ?? null,
      basePaths: BASE_TOOL_PATHS,
      extVersion: chrome.runtime.getManifest().version,
    }),
  ]
}

// Base tools + registry profile + kept local profile (local wins on a
// METHOD+path clash) for `host` (with port), with the agents.md describing them.
async function computeToolSet(ts, host, registry) {
  const kept = await withProfiles((d) => d.kept)
  const local = findLocalProfile(kept, host, hostnameOf(`http://${host}`))
  const merged = mergeSiteTools(registry?.profile?.tools, local?.tools, BASE_TOOL_PATHS)
  if (merged.dropped.length) console.warn("[as-ext] skipped unusable site tools:", merged.dropped)
  const tools = [...baseTools(ts), ...buildSiteTools({ tools: merged.tools }, tabIdOf(ts), pinTab(ts))].map(withNote).map(track(ts))
  const agentsMd = buildAgentsMd({ host, registry, local, tools, platform: PLATFORM, sharing: !STORE })
  const source = {
    registry: {
      status: registry?.status ?? "none",
      host: registry?.profile?.host ?? null,
      version: registry?.profile?.version ?? null,
      ...(registry?.error ? { error: registry.error } : {}),
    },
    local: local ? { host: local.host, count: merged.tools.filter((t) => t.source === "local").length } : null,
    total: tools.length,
  }
  const key = JSON.stringify([agentsMd, tools.map(({ handler, takesNote, takesFrame, ...t }) => t), merged.tools.map((t) => t.code)])
  return { tools, agentsMd, source, key }
}

// Re-registers a session's tools on its live session (same URL): for the
// loaded host after a Keep or delete, or for another `host` + `registry` when
// the tab moved to another allowed site. Waits up to `waitMs` (the SDK holds
// an update made while reconnecting until the session is back, then applies
// it). One at a time per session; the loaded host and registry answer are
// read when its turn comes, so an earlier update in the queue isn't undone.
function refreshLiveTools(ts, waitMs = 5000, host, registry) {
  return queueTools(ts, () => applyTools(ts, waitMs, host ?? ts.toolsHost, registry ?? ts.registry))
}

function queueTools(ts, fn) {
  const p = ts.toolsChain.then(fn)
  ts.toolsChain = p.catch(() => {})
  return p
}

// The registry's answer for a session that started without it (Connect
// doesn't wait for the registry). Applied on the same link (tools.json,
// agents.md, the popup's Tools line) only if the session is still waiting for
// this very answer: Stop, the tab closing, a new Connect, or the tab moving
// to another site (swapTools then loads that site's profile) drop it.
function applyLateRegistry(ts, pending, answer) {
  void answer.then((a) => queueTools(ts, () => {
    if (!live(ts) || ts.registryPending !== pending) return { live: false }
    ts.registryPending = null
    return applyTools(ts, 5000, ts.toolsHost, { ...a, hostname: pending.hostname, base: pending.base })
  })).catch((e) => console.warn("[as-ext] registry profile not applied:", e?.message ?? e))
}

async function applyTools(ts, waitMs, host, registry) {
  const s = ts.session
  if (!s || !live(ts) || host == null) return { live: false }
  const set = await computeToolSet(ts, host, registry)
  if (set.key === ts.toolsKey) return { live: true, changed: false }
  const applied = s.updateTools(set.tools, set.agentsMd).then(() => {
    if (s !== ts.session) return
    ts.toolsKey = set.key
    ts.source = set.source
    ts.registry = registry
    ts.toolsHost = host
    void saveSession(ts)
  })
  const timedOut = await Promise.race([
    applied.then(() => false),
    new Promise((r) => setTimeout(() => r(true), waitMs)),
  ])
  if (timedOut) {
    applied.catch((e) => console.warn("[as-ext] tool update failed:", e?.message ?? e))
    return { live: false, pending: true }
  }
  return { live: true, changed: true }
}

// A Keep or delete changes the tools of every session on that host.
async function refreshAllTools() {
  const results = await Promise.all([...sessions.values()].map((ts) => refreshLiveTools(ts).catch(() => ({ live: false }))))
  return { live: results.some((r) => r.live), pending: results.some((r) => r.pending) }
}

// ── indicator: per-tab badge + in-page pill ─────────────────────────

// The toolbar icon: the loop (unplugged) by default, the socket on a connected tab.
const ICON_ON = { 16: "icons/on-16.png", 32: "icons/on-32.png" }
const ICON_OFF = { 16: "icons/off-16.png", 32: "icons/off-32.png" }

// "AI" while connected; "NEW" (amber) while the link changed and the user
// hasn't copied the new one yet.
async function updateBadge(ts) {
  const tabId = ts.tabId, changed = !!ts.linkChanged
  await chrome.action.setIcon({ tabId, path: ICON_ON }).catch(() => {})
  await chrome.action.setBadgeText({ tabId, text: changed ? "NEW" : "AI" }).catch(() => {})
  await chrome.action.setBadgeBackgroundColor?.({ tabId, color: changed ? "#fb4" : "#f06" })?.catch(() => {})
  await chrome.action.setBadgeTextColor?.({ tabId, color: changed ? "#000" : "#fff" })?.catch(() => {})
  await chrome.action.setTitle({ tabId, title: changed ? "Agent Socket: your link changed. Click to copy the new one." : "Agent Socket" }).catch(() => {})
  // Chrome unloads background tabs to save memory: never the one the AI is working in. (Safari has no such setting.)
  if (!SAFARI) await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {})
}

// Badge updates for a tab run one at a time, and each re-checks the session
// when its turn comes: otherwise a show started by a page load can land after
// Stop's hide and leave "AI" on a tab that is no longer connected. One queue
// per tab, and only the badge (browser-side, quick) is queued: the pill goes
// into the page, which can be busy for seconds, so nothing waits on it.
const badgeQueues = new Map()  // tabId → the tab's last queued badge update
function queueBadge(tabId, fn) {
  const p = (badgeQueues.get(tabId) ?? Promise.resolve()).then(fn, fn)
  const tail = p.catch(() => {})
  badgeQueues.set(tabId, tail)
  void tail.then(() => { if (badgeQueues.get(tabId) === tail) badgeQueues.delete(tabId) })
  return p
}

const PILL_INJECT_MS = 3000
// Fire and forget. A pill injected after its session ended asks for its state,
// learns the tab isn't connected and removes itself.
function injectPill(ts) {
  if (!live(ts)) return
  const done = chrome.scripting.executeScript({ target: { tabId: ts.tabId }, files: ["pill.js"] }).catch(() => {})
  void Promise.race([done, new Promise((r) => setTimeout(r, PILL_INJECT_MS))])
}

function showIndicator(ts) {
  const p = queueBadge(ts.tabId, () => live(ts) ? updateBadge(ts) : undefined)
  injectPill(ts)
  return p
}

function hideIndicator(tabId) {
  void chrome.tabs.sendMessage(tabId, { type: "as_pill_remove" }).catch(() => {})
  // The session is out of the map by now: clear what no live session owns.
  void clearNotifications(null)
  return queueBadge(tabId, async () => {
    if (sessions.has(tabId)) return  // a new session on the tab took over
    await chrome.action.setIcon({ tabId, path: ICON_OFF }).catch(() => {})
    await chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {})
    await chrome.action.setTitle({ tabId, title: "Agent Socket" }).catch(() => {})
    if (!SAFARI) await chrome.tabs.update(tabId, { autoDiscardable: true }).catch(() => {})
  })
}

const refreshBadge = (ts) => queueBadge(ts.tabId, () => live(ts) ? updateBadge(ts) : undefined)

async function markLinkChanged(ts, info) {
  ts.linkChanged = { at: Date.now(), ...info }
  ts.toolCallAt = ts.toolName = null  // that activity was on the dead link
  await refreshBadge(ts)
}

// The user copied the new link (`via` popup / pill) or the AI used it (tool_call).
async function clearLinkChanged(ts, via) {
  if (!ts.linkChanged) return
  ts.linkChanged = null
  logEvent("link_acknowledged", { via, tab: ts.tabId })
  await refreshBadge(ts)
  await saveSession(ts)
}

// Navigations reset per-tab badges and drop the pill; put both back.
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status === "loading") evalBlocked.delete(tabId)
  const ts = sessions.get(tabId)
  if (!ts) return
  if (info.status === "complete") void showIndicator(ts)
  if (info.url || info.status === "complete") scheduleToolSwap(ts)
})

// ── tools follow the tab across allowed sites ──────────────────────
// Once the tab settles on an allowed site other than the one whose tools are
// loaded, load that site's registry profile (+ kept local profile) on the
// same link. A paused tab keeps the loaded tools.
function scheduleToolSwap(ts, delay = 500) {
  clearTimeout(ts.swapTimer)
  ts.swapTimer = setTimeout(() => void swapTools(ts).catch((e) => console.warn("[as-ext] tool swap failed:", e?.message ?? e)), delay)
}

async function swapTools(ts) {
  const s = ts.session
  const tab = s && live(ts) ? await chrome.tabs.get(ts.tabId).catch(() => null) : null
  // A tab still loading counts as on the page it is loading, as at Connect: else a swap right after a Connect during
  // the load would go back to the old site's tools and drop the new one's registry answer still on its way.
  if (!tab || !originAllowed(goingTo(tab), lock(ts))) return
  const host = hostOf(goingTo(tab)), hostname = hostnameOf(goingTo(tab))
  if (!host || host === ts.toolsHost) return
  const base = ts.registryBase ?? await getRegistryBase()
  const same = ts.registry?.hostname === hostname && ts.registry.base === base
  // Another site: an answer still on its way for the site the tab left is no
  // longer wanted. (Same hostname, another port: it still is, for this host.)
  if (!same) ts.registryPending = null
  const registry = same ? ts.registry : { ...(await fetchSiteProfile(base, hostname)), hostname, base }
  if (s !== ts.session) return
  logEvent("tools_swapped", { host, tab: ts.tabId })
  await refreshLiveTools(ts, 5000, host, registry)
}

// Closing a tab (or its whole window: one event per tab) ends its session.
// After a worker wake these can fire before the saved sessions are restored,
// so they wait for that first.
chrome.tabs.onRemoved.addListener((tabId) => {
  ended.delete(tabId)
  evalBlocked.delete(tabId)
  void restored.then(() => {
    const ts = sessions.get(tabId)
    if (ts) return stopConnect(ts, "tab_closed")
  })
})

// Chrome can swap a tab's id (prerendered or restored pages): the session
// moves to the new id with its link, timer and sites.
chrome.tabs.onReplaced?.addListener((addedTabId, removedTabId) => {
  void restored.then(() => {
    const ts = sessions.get(removedTabId)
    if (ts) return rebind(ts, addedTabId)
  })
})

async function rebind(ts, tabId) {
  const old = ts.tabId
  if (sessions.has(tabId)) return void stopConnect(ts, "tab_closed")
  sessions.delete(old)
  ts.tabId = tabId
  if (ts.held) ts.held = { ...ts.held, tabId }
  sessions.set(tabId, ts)
  evalBlocked.delete(old)
  void chrome.alarms.clear(timerAlarm(old))
  if (ts.endsAt != null) setDeadline(ts, ts.endsAt)
  logEvent("tab_replaced", { from: old, tab: tabId })
  await chrome.storage.session.remove(savedKey(old)).catch(() => {})
  await saveSession(ts)
  void showIndicator(ts)
}

// Site access turned off (chrome://extensions → Site access): no session can
// act any more, so all of them end, and each popup says why. (Safari allows
// site by site: only the tabs it no longer lets us reach.)
chrome.permissions.onRemoved.addListener(() => {
  void (async () => {
    await restored
    for (const ts of [...sessions.values()]) {
      const tab = await chrome.tabs.get(ts.tabId).catch(() => null)
      if (tab && !(await canReach(tab))) void stopConnect(ts, "access_removed")
    }
  })()
})

// ── surviving a service-worker restart ─────────────────────────────
// Chrome can stop this worker (and its WebSockets) at any time. Each live
// session is saved in chrome.storage.session under its tab (memory only,
// cleared when Chrome exits; not readable by content scripts), so a restarted
// worker can resume them all: the relay holds a dropped session (24 h on
// agentsocket.dev), and with the resume secret the SAME agent URL keeps
// working. If the relay can't be reached yet (laptop just woke, network
// down), a saved session is kept and retried with backoff, here and on every
// later worker start, until the relay answers: it then resumes, or refuses
// and a new link is made.
// `as_session:<tabId>` → { tabId, base, registryBase, sessionId, secret, url, token, registry, linkChanged, endsAt, allowedOrigins, anyOrigin, navAsk, toolsHost, talk }
const SAVED_PREFIX = "as_session:"
const savedKey = (tabId) => `${SAVED_PREFIX}${tabId}`

async function saveSession(ts) {
  if (!live(ts)) return
  const limits = { endsAt: ts.endsAt, allowedOrigins: ts.allowedOrigins, anyOrigin: ts.anyOrigin, navAsk: ts.navAsk, toolsHost: ts.toolsHost, talk: ts.talk, popped: ts.popped ?? null }
  if (!ts.session) {
    // Still waiting to resume: keep the saved session, with the user's latest
    // timer and sites, and whether they have copied a changed link since.
    if (ts.held) {
      ts.held = { ...ts.held, ...limits, linkChanged: ts.linkChanged, tabId: ts.tabId }
      await chrome.storage.session.set({ [savedKey(ts.tabId)]: ts.held }).catch(() => {})
    }
    return
  }
  await chrome.storage.session.set({
    [savedKey(ts.tabId)]: {
      tabId: ts.tabId,
      base: ts.base,
      registryBase: ts.registryBase,
      sessionId: ts.session.sessionId,
      secret: ts.session.resumeSecret,
      url: ts.url,
      token: ts.token,
      registry: ts.registry,
      linkChanged: ts.linkChanged,
      sessionIds: ts.sessionIds,
      ...limits,
    },
  }).catch(() => {})
}

// Runs once per worker start. Message handlers wait for it, so the pill and
// popup never see "not connected" for a tab that is about to be resumed.
const restored = (async () => {
  const all = await chrome.storage.session.get(null).catch(() => ({}))
  const saved = Object.entries(all).filter(([k]) => k.startsWith(SAVED_PREFIX)).map(([, v]) => v)
  await Promise.all(saved.map((v) => restoreSession(v).catch(() => endHeld(v))))
  // A tab that closed while the worker was stopped leaves no session to clear its notifications.
  await clearNotifications(null)
})().catch(() => {})

// A saved session we won't resume: the relay is holding it, so end it there
// (the resume secret allows that); otherwise its link would keep answering
// agents.md and tools.json for up to 24 h.
function endHeld(saved) {
  if (saved?.secret && saved.sessionId && saved.base) void endSession({ baseUrl: saved.base, sessionId: saved.sessionId, secret: saved.secret }).catch(() => {})
}

async function restoreSession(saved) {
  if (sessions.has(saved.tabId)) return
  const tab = await chrome.tabs.get(saved.tabId).catch(() => null)
  if (!tab || !saved.sessionId || !saved.secret) {
    endHeld(saved)
    // Its tab closed while the worker was stopped.
    if (!tab && saved.sessionId) void logSession({ toolsHost: saved.toolsHost }, "tab_closed", { session: saved.sessionId })
    await chrome.storage.session.remove(savedKey(saved.tabId)).catch(() => {})
    if (tab) void hideIndicator(tab.id)
    return
  }
  const ts = newTabSession(tab.id)
  ts.held = saved
  ts.sessionIds = saved.sessionIds ?? [saved.sessionId]
  ts.allowedOrigins = saved.allowedOrigins ?? [originOf(tab.url)].filter(Boolean)
  ts.anyOrigin = !!saved.anyOrigin
  ts.navAsk = saved.navAsk ?? null
  ts.toolsHost = saved.toolsHost ?? null
  ts.popped = saved.popped ?? null
  ts.talk = saved.talk ?? newTalk()
  // While it resumes, its link (and any unacknowledged change) stays on show:
  // the relay is holding it.
  ts.linkChanged = saved.linkChanged ?? null
  sessions.set(tab.id, ts)
  setDeadline(ts, saved.endsAt ?? null)
  // The timer ran out while the worker was stopped: end the held session.
  if (expired(ts)) return void stopConnect(ts, "expired")
  // Don't await: a slow resume mustn't hold up every message handler.
  startConnect(tab.id, saved).catch((e) => console.warn("[as-ext] resume after restart failed:", e?.message ?? e))
}

// ── connection lifecycle ──────────────────────────────────────────

// Connect `tabId`, or (`saved`) resume its session from before a worker restart.
function startConnect(tabId, saved) {
  const cur = sessions.get(tabId)
  if (cur?.connecting) return cur.connecting
  if (saved) {
    cur.connecting = doConnect(cur, saved).finally(() => { cur.connecting = null })
    return cur.connecting
  }
  if (cur?.session?.connected) return Promise.resolve(alreadyConnected(cur))
  if (!cur && sessions.size >= MAX_SESSIONS) {
    return Promise.reject(new Error(`${MAX_SESSIONS} tabs are already connected: stop one to connect this tab`))
  }
  // A session on this tab that isn't connected (reconnecting, or waiting to
  // resume) is replaced by a new one.
  const ts = newTabSession(tabId)
  sessions.set(tabId, ts)
  ended.delete(tabId)
  ts.connecting = (async () => {
    if (cur) await stopConnect(cur)
    return doConnect(ts)
  })().finally(() => { ts.connecting = null })
  return ts.connecting
}

const alreadyConnected = (ts) => ({ status: "already_connected", url: ts.url, host: ts.toolsHost, profile: ts.registry?.profile?.host ?? null, source: ts.source })

function cancelResumeRetry(ts) {
  if (ts.resumeRetry) clearTimeout(ts.resumeRetry.timer)
  ts.resumeRetry = null
}

// Failures that retrying can't fix. Anything else (the socket didn't open,
// dropped, or timed out before the relay answered) is the network or the relay.
function isPermanent(e) {
  return /^(no tab to bind|connect cancelled|site access not granted|register failed)/.test(e?.message ?? "")
}

// Retry a saved session's resume, backing off to 30 s between attempts. Each
// attempt resumes ts.held as it is by then (saveSession keeps it current).
function scheduleResumeRetry(ts) {
  const attempt = (ts.resumeRetry?.attempt ?? 0) + 1
  const delay = Math.min(30_000, 1000 * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5)
  if (ts.resumeRetry) clearTimeout(ts.resumeRetry.timer)
  ts.resumeRetry = {
    attempt,
    timer: setTimeout(() => {
      if (!live(ts) || ts.session || !ts.held) return
      startConnect(ts.tabId, ts.held).catch(() => {})
    }, delay),
  }
}

// Drops a session that never got going from the map (and its saved copy),
// ending on the relay any saved session it was resuming.
async function discard(ts, reason) {
  cancelResumeRetry(ts)
  clearTimeout(ts.swapTimer)
  endHeld(ts.held)
  ts.held = null
  if (!live(ts)) return
  sessions.delete(ts.tabId)
  void chrome.alarms.clear(timerAlarm(ts.tabId))
  if (reason) ended.set(ts.tabId, { status: "closed", reason })
  void hideIndicator(ts.tabId)
  await chrome.storage.session.remove(savedKey(ts.tabId)).catch(() => {})
}

// Connect doesn't wait for the registry (the site's tools are added when it answers), so a slow network gets as long
// as the relay's own socket does; a lookup that holds something up keeps lib/registry.js's shorter budget.
const LATE_REGISTRY_MS = 15_000

// Where a tab is: the page it is loading, while it loads (Chrome's pendingUrl), else the one it shows.
const goingTo = (tab) => tab.pendingUrl || tab.url
// The tab is on its way to another site that the session allows.
const loadingAllowedSite = (ts, tab) => !!tab?.pendingUrl && originOf(tab.pendingUrl) !== originOf(tab.url) && originAllowed(tab.pendingUrl, lock(ts))

// `saved`: a session from before a worker restart, to resume rather than start.
async function doConnect(ts, saved) {
  const tab = await chrome.tabs.get(ts.tabId).catch(() => null)
  if (!tab) {
    await discard(ts)
    throw new Error("no tab to bind")
  }
  // Incognito tabs aren't connected at all: their activity log and session
  // would otherwise outlive the private window.
  if (tab.incognito) {
    const e = new Error("Agent Socket doesn't connect incognito tabs. Use a normal window.")
    await discard(ts, e.message)
    throw e
  }
  // A Safari resume can come while the tab is on a site it doesn't let us
  // reach: that session is paused, not over.
  if (!(SAFARI && saved) && !(await canReach(tab))) {
    const e = new Error(NO_ACCESS)
    await discard(ts, e.message)
    throw e
  }
  const settings = await chrome.storage.local.get(["relay_base", "session_minutes", "default_any_site", "test_session_ms"])
  // A resumed session stays on the relay and registry it started with; new
  // ones use the current Settings.
  const base = saved?.base || settings.relay_base || DEFAULT_BASE
  // Open questions are tasks of the session: named here, they stay open.
  const resume = saved ? { sessionId: saved.sessionId, secret: saved.secret, tasks: openTasks(ts.talk) } : undefined
  ts.base = base
  ts.registryBase = saved?.registryBase ?? saved?.registry?.base ?? await getRegistryBase()

  ts.toolCallAt = ts.toolName = null
  // A new session's timer counts from Connect and it is locked to this tab's
  // origin. (A saved one's were restored with it.) `test_session_ms`: a short
  // deadline for the e2e tests, settable only from devtools.
  if (!saved) {
    setDeadline(ts, settings.test_session_ms > 0 ? Date.now() + settings.test_session_ms : deadlineFor(sessionMinutes(settings.session_minutes), Date.now()))
    // A tab still loading (a slow network, a new tab) is locked to the site it is loading too, and the one it
    // shows: locked to the old page alone, it was paused ("Allow …") as soon as the new one arrived.
    ts.allowedOrigins = [...new Set([tab.url, tab.pendingUrl].map(originOf).filter(Boolean))]
    ts.anyOrigin = settings.default_any_site === true
  }
  // While resuming a saved session, its link stays on show: the relay is
  // holding it. (Its link-changed state is ts's own, set by restoreSession, so
  // a retry can't bring back one the user cleared.)
  if (saved?.url) { ts.url = saved.url; ts.token = saved.token }
  // Tools for the tab's site; a resumed session that is paused keeps the ones it had.
  const host = !originAllowed(goingTo(tab), lock(ts)) && ts.toolsHost ? ts.toolsHost : hostOf(goingTo(tab))
  ts.status = { status: ts.resumeRetry ? "reconnect-failed" : "connecting" }

  // The registry decides the shared tools, but Connect doesn't wait for it:
  // the session starts with the base and kept local tools, and the site's
  // profile is added on the same link when it arrives (applyLateRegistry). A
  // resumed session reuses the answer it was started with (same tools as
  // before the restart). If the registry is down, the session keeps base +
  // local tools.
  const hostname = hostnameOf(`http://${host}`)
  const registryBase = ts.registryBase
  const savedAnswer = saved?.registry && saved.registry.hostname === hostname && saved.registry.base === registryBase
    && saved.registry.status !== "loading" ? saved.registry : null
  const siteAnswer = savedAnswer || STORE ? null : fetchSiteProfile(registryBase, hostname, LATE_REGISTRY_MS)
  const registry = savedAnswer ?? { status: STORE ? "none" : "loading", hostname, base: registryBase }

  const reconnectBackoff = exponentialBackoff()
  let s, toolSet
  try {
    if (!live(ts)) throw new Error("connect cancelled")
    toolSet = await computeToolSet(ts, host, registry)
    const { tools, agentsMd } = toolSet
    s = await connect({
      baseUrl: base,
      appId: "as_app_anon",
      appDescription: `${PRODUCT.replace(/^an? /, "")} driving one browser tab on ${host || "unknown host"}.`,
      ...HEARTBEAT,
      agentsMd,
      tools,
      onDisconnect: (info) => {
        if (!live(ts) || (ts.session && s !== ts.session)) return info.giveUp()
        // attempt 1 = the WS just dropped; later = a reconnect attempt failed.
        logEvent(info.attempt === 1 ? "drop" : "retry_failed", { code: info.code, reason: info.reason, attempt: info.attempt, tab: ts.tabId })
        ts.status = { status: info.attempt === 1 ? "disconnected" : "reconnect-failed", reason: info.reason, attempt: info.attempt }
        reconnectBackoff(info)
        ts.reconnectNow = info.reconnect  // a no-op once the backoff has fired
      },
      // The usual reconnect resumes the same session: the URL is unchanged.
      onReconnect: ({ sessionId, resumed }) => {
        if (s !== ts.session || !resumed) return
        ts.reconnectNow = null
        logEvent("resumed", { sessionId, tab: ts.tabId })
        ts.status = { status: "connected", sessionId }
        void saveSession(ts)
        sendInBackground(ts)
      },
      onMessage: (m) => agentSaid(ts, m),
      onHeard: (n) => {
        hasHeard(ts.talk, n, Date.now())
        void saveSession(ts)
      },
      // The resume was refused, so the SDK opened a new session and re-minted
      // our token; pick up the new URL + token (or mint one if that failed),
      // and tell the user: the link they gave the AI is dead.
      onSessionChanged: async ({ priorSessionId, sessionId, tokensRemapped, reason, closeCode, offlineMs }) => {
        if (s !== ts.session) return
        if (sessionId !== priorSessionId) {
          ts.talk = newTalk(ts.talk)  // its questions went with the old session
          void clearNotifications(null)  // and their notifications
          logEvent(reason === "replaced" ? "replaced" : reason === "no_resume_secret" ? "no_resume" : "resume_refused", { code: closeCode, sessionId: priorSessionId, offlineMs, tab: ts.tabId })
          logEvent("new_session", { sessionId, tab: ts.tabId })
        } else {
          logEvent("reminted", { sessionId, tab: ts.tabId })
        }
        const priorUrl = ts.url
        try {
          const fresh = tokensRemapped.get(ts.url)
          const link = fresh
            ? (await s.listAgentTokens()).find((t) => t.url === fresh)
            : await s.mintAgentToken({ label: "chrome-extension" })
          ts.url = link?.url ?? null
          ts.token = link?.token ?? null
        } catch { ts.url = ts.token = null }
        if (priorUrl && ts.url !== priorUrl) {
          await markLinkChanged(ts, { reason: reason ?? "resume_refused", closeCode, offlineMs })
          void logSession(ts, "link_changed", { session: sessionId, prior: priorSessionId })
        }
        noteSessionId(ts, sessionId)
        ts.status = { status: "connected", sessionId }
        await saveSession(ts)
        sendInBackground(ts)
      },
      resume,
    })
    if (!live(ts)) throw new Error("connect cancelled")  // tab closed or Stop pressed meanwhile
    // Resumed after a restart: keep the saved link if the relay still has it.
    const kept = resume && s.sessionId === resume.sessionId
      ? (await s.listAgentTokens()).find((t) => t.token === saved.token)
      : null
    const link = kept ?? await s.mintAgentToken({ label: "chrome-extension" })
    if (!live(ts)) throw new Error("connect cancelled")
    if (resume && s.sessionId === resume.sessionId) logEvent("resumed", { sessionId: s.sessionId, afterRestart: true, tab: ts.tabId })
    else if (resume) {
      // connect() falls back to a fresh session only when the relay refuses (4401).
      logEvent("resume_refused", { code: 4401, sessionId: resume.sessionId, afterRestart: true, tab: ts.tabId })
      logEvent("new_session", { sessionId: s.sessionId, tab: ts.tabId })
      ts.talk = newTalk(ts.talk)
      void clearNotifications(null)  // and their notifications
    } else {
      logEvent("connected", { sessionId: s.sessionId, tab: ts.tabId })
      void logSession(ts, "connected", { session: s.sessionId, host })
    }
    // After a worker restart: the user already had saved.url. Same link →
    // carry over a change they haven't acknowledged (ts.linkChanged: a Copy or
    // a tool call during this attempt may have cleared it); a new one → it changed.
    if (saved?.url) {
      ts.linkChanged = kept ? ts.linkChanged
        : s.sessionId === resume.sessionId ? { at: Date.now(), reason: "link_missing", afterRestart: true }
        : { at: Date.now(), reason: "resume_refused", closeCode: 4401, afterRestart: true }
    }
    if (saved?.url && !kept) void logSession(ts, "link_changed", { session: s.sessionId, prior: saved.sessionId })
    ts.session = s
    ts.held = null
    sendAnswers(ts)
    noteSessionId(ts, s.sessionId)
    ts.url = link.url
    ts.token = link.token
    ts.registry = registry
    ts.registryPending = siteAnswer ? registry : null
    ts.source = toolSet.source
    ts.toolsKey = toolSet.key
    ts.toolsHost = host
  } catch (e) {
    s?.close()
    logEvent("connect_failed", { reason: e?.message ?? String(e), tab: ts.tabId })
    if (saved && live(ts) && !isPermanent(e)) {
      // Can't reach the relay yet. Keep the saved session (and the pill, now
      // "reconnecting…") and try again.
      scheduleResumeRetry(ts)
      logEvent("resume_retry", { reason: e?.message ?? String(e), attempt: ts.resumeRetry.attempt, tab: ts.tabId })
      ts.status = { status: "reconnect-failed", reason: e?.message ?? String(e), attempt: ts.resumeRetry.attempt }
      void showIndicator(ts)
      throw e
    }
    await discard(ts, e?.message ?? String(e))
    throw e
  }
  cancelResumeRetry(ts)
  await saveSession(ts)
  ts.status = { status: "connected", sessionId: ts.session.sessionId }
  await showIndicator(ts)
  sendInBackground(ts)
  if (siteAnswer) applyLateRegistry(ts, registry, siteAnswer)
  // A Keep or delete, or the tab moving to another site, while we were
  // connecting: pick it up (no-op otherwise).
  void refreshLiveTools(ts).catch(() => {})
  scheduleToolSwap(ts, 0)
  return { status: "connected", url: ts.url, host, profile: registry.profile?.host ?? null, source: toolSet.source, tool_count: toolSet.tools.length }
}

// Why a session ended, for its tab's popup, when the user didn't just press Stop.
const ENDED_REASON = {
  expired: "the session timer ran out",
  access_removed: "site access for Agent Socket was turned off",
}

// `why`: "stopped" (the user, or a new Connect on the tab), "tab_closed",
// "expired" (the timer) or "access_removed" (site access turned off).
async function stopConnect(ts, why = "stopped") {
  cancelResumeRetry(ts)
  clearTimeout(ts.swapTimer)
  const s = ts.session, token = ts.token, held = s ? null : ts.held, host = ts.toolsHost ?? ""
  // Reset synchronously: a connect in flight checks live(ts) after each await.
  const wasLive = live(ts)
  ts.session = ts.held = null
  if (wasLive) {
    sessions.delete(ts.tabId)
    void chrome.alarms.clear(timerAlarm(ts.tabId))
    if (ENDED_REASON[why]) ended.set(ts.tabId, { status: "closed", reason: ENDED_REASON[why] })
    else ended.delete(ts.tabId)
  }
  if (s || ENDED_REASON[why]) logEvent(why, { tab: ts.tabId })
  if (wasLive) await chrome.storage.session.remove(savedKey(ts.tabId)).catch(() => {})
  const sid = s?.sessionId ?? held?.sessionId
  if (sid) void logSession(ts, why, { session: sid, host })
  if (s) {
    // close() ends the session on the relay, killing every token; revoke first anyway.
    if (token && s.connected) await Promise.race([s.revokeAgentToken(token).catch(() => {}), new Promise((r) => setTimeout(r, 2000))])
    s.close()
  } else {
    // Stopped while still waiting to resume: the relay is holding it, so end it there too.
    endHeld(held)
  }
  if (wasLive) await hideIndicator(ts.tabId)
  return { status: "idle" }
}

function hostOf(url) { try { return new URL(url).host } catch { return "" } }
function hostnameOf(url) { try { return new URL(url).hostname } catch { return "" } }

const tabInfo = (tab) => ({ id: tab.id, windowId: tab.windowId, title: tab.title, url: tab.url, favIconUrl: tab.favIconUrl })

// The question to show: the oldest one still open.
function askOf(ts) {
  const ask = ts?.talk.asks[0]
  return ask ? { ...ask, ...short(ask.text) } : null
}

// The popup's view of `tabId`: its session if it has one, plus the other connected tabs.
async function snapshot(tabId) {
  const ts = sessions.get(tabId) ?? null
  const tab = ts ? await chrome.tabs.get(ts.tabId).catch(() => null) : null
  const others = []
  for (const o of sessions.values()) {
    if (o === ts) continue
    const t = await chrome.tabs.get(o.tabId).catch(() => null)
    if (t) others.push({ ...tabInfo(t), status: o.status.status, linkChanged: !!o.linkChanged })
  }
  return {
    api: SNAPSHOT_VERSION,
    tabId,
    status: ts?.status ?? ended.get(tabId) ?? { status: "idle" },
    url: ts?.url ?? null,
    connected: ts?.session?.connected ?? false,
    sessionId: ts?.session?.sessionId ?? ts?.held?.sessionId ?? null,
    sessionIds: ts?.sessionIds ?? [],
    boundTab: tab && tabInfo(tab),
    profileHost: ts?.registry?.profile?.host ?? null,
    source: ts?.session ? ts.source : null,
    sourceLabel: ts?.session ? sourceLabel(ts.source) : "",
    lastToolCallAt: ts?.toolCallAt ?? null,
    lastTool: ts?.toolName ?? null,
    linkChanged: ts?.linkChanged ?? null,
    endsAt: ts?.endsAt ?? null,
    siteLock: ts ? { origins: ts.allowedOrigins, any: ts.anyOrigin } : null,
    // A tab loading an allowed site isn't paused; otherwise the page shown decides (its Allow adds that page's site).
    paused: tab && !loadingAllowedSite(ts, tab) ? pauseInfo(ts, tab.url) : null,
    navAsk: navAskOf(ts),
    // In a window of its own (Pop out), and not since moved back, or into another window with tabs, by hand.
    popped: !!(ts?.popped && tab && tab.windowId !== ts.popped.fromWindow && await aloneInWindow(tab)),
    talk: ts ? { note: noteOf(ts), ask: askOf(ts), last: lastOf(ts.talk), openAsks: ts.talk.asks.map((a) => a.id), thread: shownThread(ts.talk) } : null,
    others,
    max: MAX_SESSIONS,
    // This tab's connection events (and the worker's own).
    events: events.filter((e) => e.tab == null || e.tab === tabId || ts?.sessionIds.includes(e.sessionId)).slice(-10),
  }
}

// Our own pages (the popup) vs content scripts (the pill, in a connected
// tab's top frame); see lib/messages.js.
const kindOf = (sender) => senderKind(sender, chrome.runtime.id, chrome.runtime.getURL(""))
const fromPopup = (sender) => kindOf(sender) === "popup"
const pillTabId = (sender) => (kindOf(sender) === "pill" ? sender.tab.id : null)

// The tab a popup message is about: `msg.tabId`, else the tab in front.
async function popupTabId(msg) {
  return Number.isInteger(msg?.tabId) ? msg.tabId : (await frontTab())?.id ?? null
}

// The session a message acts on: the pill's own tab, or the tab the popup names.
async function sessionFor(msg, sender, { pill = false } = {}) {
  const tabId = fromPopup(sender) ? await popupTabId(msg) : pill ? pillTabId(sender) : null
  const ts = tabId == null ? null : sessions.get(tabId)
  if (!ts) throw new Error("not connected")
  return ts
}

// ── popup + pill messaging ──────────────────────────────────────────
// Every message is checked against lib/messages.js before it is handled.
const MESSAGE_KNOWN = (type) => Object.hasOwn(MESSAGE_SENDERS, type ?? "")

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  ;(async () => {
    try {
      if (!senderAllowed(msg?.type, kindOf(sender))) {
        sendResponse({ ok: false, error: MESSAGE_KNOWN(msg?.type) ? "not allowed from here" : `unknown message: ${msg?.type}` })
        return
      }
      await restored
      if (msg?.type === "connect") {
        const tabId = await popupTabId(msg)
        if (tabId == null) throw new Error("no tab to bind")
        sendResponse({ ok: true, ...(await startConnect(tabId)) })
      } else if (msg?.type === "disconnect") {
        const tabId = fromPopup(sender) ? await popupTabId(msg) : pillTabId(sender)
        const ts = tabId == null ? null : sessions.get(tabId)
        sendResponse({ ok: true, ...(ts ? await stopConnect(ts) : { status: "idle" }) })
      } else if (msg?.type === "disconnect_all") {
        await Promise.all([...sessions.values()].map((ts) => stopConnect(ts)))
        sendResponse({ ok: true, status: "idle" })
      } else if (msg?.type === "snapshot") {
        sendResponse({ ok: true, ...(await snapshot(await popupTabId(msg))) })
      } else if (msg?.type === "pill_state") {
        const ts = sessions.get(pillTabId(sender))
        const left = ts ? timeLeft(ts.endsAt, Date.now()) : null
        sendResponse({
          bound: !!ts, status: ts?.status.status, lastToolCallAt: ts?.toolCallAt ?? null, lastTool: ts?.toolName ?? null, linkChanged: !!ts?.linkChanged,
          left: left == null ? null : shortLeft(left), soon: left != null && left < 60_000,
          paused: ts ? pauseInfo(ts, sender.tab.url) : null,
          navAsk: navAskOf(ts),
          safari: SAFARI, ios: IOS,
          note: noteOf(ts), ask: askOf(ts),
        })
      } else if (msg?.type === "page_visible") {
        const ts = sessions.get(pillTabId(sender))
        if (ts) wake(ts)
        sendResponse({ ok: !!ts })
      } else if (msg?.type === "set_timer") {
        // A new length from now (popup Change), or 0: no limit (Remove timer).
        const ts = await sessionFor(msg, sender)
        const minutes = Number(msg.minutes)
        if (minutes !== 0 && !TIMER_CHOICES.includes(minutes)) throw new Error(`timer must be one of ${TIMER_CHOICES.join(", ")} minutes, or 0`)
        setDeadline(ts, deadlineFor(minutes, Date.now()))
        logEvent("timer_set", { minutes, tab: ts.tabId })
        void logSession(ts, "timer_set", { minutes })
        await saveSession(ts)
        sendResponse({ ok: true, endsAt: ts.endsAt })
      } else if (msg?.type === "allow_origin") {
        // "Allow <host>": adds the origin the tab is on now, which must be the
        // one the button showed.
        const ts = await sessionFor(msg, sender, { pill: true })
        const tab = await chrome.tabs.get(ts.tabId).catch(() => null)
        const origin = originOf(tab?.url)
        if (!origin || origin !== msg.origin) throw new Error("the tab is no longer on that site")
        if (!ts.allowedOrigins.includes(origin)) ts.allowedOrigins = [...ts.allowedOrigins, origin]
        if (ts.navAsk?.origin === origin) ts.navAsk = null
        logEvent("origin_allowed", { host: originLabel(origin), tab: ts.tabId })
        void logSession(ts, "origin_allowed", { site: originLabel(origin) })
        await saveSession(ts)
        scheduleToolSwap(ts, 0)
        sendResponse({ ok: true })
      } else if (msg?.type === "allow_nav") {
        // "Allow <host>" on the AI's refused /navigate: allows that site and
        // opens the page it asked for. `origin` must be the one the button showed.
        const ts = await sessionFor(msg, sender, { pill: true })
        const ask = navAskOf(ts)
        if (!ask || ask.origin !== msg.origin) throw new Error("that request is no longer open")
        ts.navAsk = null
        if (!ts.allowedOrigins.includes(ask.origin)) ts.allowedOrigins = [...ts.allowedOrigins, ask.origin]
        logEvent("origin_allowed", { host: ask.host, tab: ts.tabId })
        void logSession(ts, ask.frame ? "origin_allowed" : "nav_allowed", { site: ask.host })
        await saveSession(ts)
        if (!ask.frame) await chrome.tabs.update(ts.tabId, { url: ask.url })
        scheduleToolSwap(ts, 0)
        sendResponse({ ok: true })
      } else if (msg?.type === "dismiss_nav") {
        const ts = await sessionFor(msg, sender, { pill: true })
        const ask = navAskOf(ts)
        ts.navAsk = null
        if (ask) void logSession(ts, "nav_dismissed", { site: ask.host })
        await saveSession(ts)
        sendResponse({ ok: true })
      } else if (msg?.type === "answer") {
        // The bar sends an option's index; the popup also typed text, or neither (skipped).
        const ts = await sessionFor(msg, sender, { pill: true })
        const text = fromPopup(sender) ? msg.text : undefined
        if (!finishAsk(ts, msg.id, { index: msg.index, text })) throw new Error("that question is no longer open")
        sendResponse({ ok: true })
      } else if (msg?.type === "pop_out") {
        const ts = await sessionFor(msg, sender)
        const r = await popOutOn(ts)({ back: msg.back === true })
        if (r.status) throw new Error(r.body.error.message)
        sendResponse({ ok: true, ...r })
      } else if (msg?.type === "person_say") {
        const ts = await sessionFor(msg, sender)
        const e = personSays(ts.talk, msg.text, Date.now())
        if (!e) throw new Error("nothing to send")
        await saveSession(ts)
        try { await sendWaiting(ts) } catch (err) {
          // Refused: the person sees why and keeps the draft, so this one doesn't also wait here.
          if (e.n === undefined) {
            takeBack(ts.talk, e.id)
            await saveSession(ts)
            throw err
          }
        }
        void logPersonSaid(ts, e.text)
        sendResponse({ ok: true })
      } else if (msg?.type === "remove_origin") {
        const ts = await sessionFor(msg, sender)
        if (ts.allowedOrigins.includes(msg.origin)) void logSession(ts, "origin_removed", { site: originLabel(msg.origin) })
        ts.allowedOrigins = ts.allowedOrigins.filter((o) => o !== msg.origin)
        await saveSession(ts)
        sendResponse({ ok: true })
      } else if (msg?.type === "set_any_origin") {
        const ts = await sessionFor(msg, sender)
        ts.anyOrigin = msg.any === true
        if (ts.anyOrigin) ts.navAsk = null
        logEvent("any_origin", { on: ts.anyOrigin, tab: ts.tabId })
        void logSession(ts, "any_origin", { on: ts.anyOrigin })
        await saveSession(ts)
        scheduleToolSwap(ts, 0)
        sendResponse({ ok: true })
      } else if (msg?.type === "pill_link") {
        // Only to the pill in its own tab's top frame (our content script;
        // page scripts can't message the extension). It never enters the DOM.
        const ts = sessions.get(pillTabId(sender))
        sendResponse(ts?.url ? { ok: true, url: ts.url, text: copyText(ts.url, await storedCopyPrefix()) } : { ok: false })
      } else if (msg?.type === "ack_link") {
        const ts = await sessionFor(msg, sender, { pill: true }).catch(() => null)
        if (ts) await clearLinkChanged(ts, msg.via === "pill" ? "pill" : "popup")
        sendResponse({ ok: true })
      } else if (msg?.type === "open_popup") {
        // The pill's fallback when it can't write the clipboard itself.
        sendResponse({ ok: await chrome.action.openPopup().then(() => true, () => false) })
      } else if (msg?.type === "list_profiles") {
        const { pending, kept } = await withProfiles((d) => d)
        const bySaved = (a, b) => (b.savedAt ?? 0) - (a.savedAt ?? 0)
        sendResponse({
          ok: true,
          pending: Object.values(pending).sort(bySaved).map((p) => summarize(p, true)),
          kept: Object.values(kept).sort(bySaved).map((p) => summarize(p, false)),
        })
      } else if (msg?.type === "keep_profile") {
        const found = await withProfiles((d) => {
          const p = d.pending[msg.host]
          if (!p) return false
          delete d.pending[msg.host]
          d.kept[msg.host] = { ...p, keptAt: Date.now() }
          return true
        })
        if (!found) throw new Error(`no pending profile for ${msg.host}`)
        sendResponse({ ok: true, ...(await refreshAllTools()) })
      } else if (msg?.type === "discard_profile") {
        await withProfiles((d) => { delete d.pending[msg.host] })
        sendResponse({ ok: true })
      } else if (msg?.type === "delete_profile") {
        await withProfiles((d) => { delete d.kept[msg.host] })
        sendResponse({ ok: true, ...(await refreshAllTools()) })
      } else if (msg?.type === "set_registry_base") {
        const base = String(msg.base ?? "").trim()
        if (base && !/^https?:\/\/[^/\s]+/.test(base)) throw new Error("registry URL must start with http:// or https://")
        if (base) await chrome.storage.local.set({ registry_base: base.replace(/\/+$/, "") })
        else await chrome.storage.local.remove("registry_base")
        sendResponse({ ok: true })
      } else if (msg?.type === "check_user_scripts") {
        const tabId = await popupTabId(msg)
        sendResponse({ ok: true, available: userScriptsAvailable(), blocked: tabId != null && await evalBlockedOn(tabId, msg.recheck === true) })
      } else if (msg?.type === "set_relay_base") {
        await chrome.storage.local.set({ relay_base: msg.base })
        sendResponse({ ok: true })
      } else {
        sendResponse({ ok: false, error: `unknown message: ${msg?.type}` })
      }
    } catch (e) {
      sendResponse({ ok: false, error: e?.message ?? String(e) })
    }
  })()
  return true  // async response
})

// ── the user is back on the page ───────────────────────────────────
// A page that was suspended (iPhone: another app was in front; a laptop that
// slept) says so when it shows again. Don't wait out a backoff that was set
// before the pause, and check a socket that only looks open.
function wake(ts) {
  if (ts.session?.connected) return ts.session.ping()
  if (ts.session) {
    const now = ts.reconnectNow
    ts.reconnectNow = null
    return now?.()
  }
  if (ts.held && !ts.connecting) startConnect(ts.tabId, ts.held).catch(() => {})
}

// ── keep-alive: MV3 service workers idle-kill after ~30s ──────────
// Chrome wakes the SW briefly when an alarm fires, but the SW goes right
// back to sleep unless something exercises it. Calling session.ping() sends
// a real WS ping frame — the outbound write + the inbound pong dispatch both
// run through the SW, keeping it (and therefore the WebSockets) alive.
//
// Chrome MV3 clamps periodInMinutes to a minimum of 0.5 (30s). The relay's
// HEARTBEAT_TIMEOUT_MS is 50s, so a 30s alarm keeps the connections alive.
chrome.alarms.create("as-keepalive", { periodInMinutes: 0.5 })
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === "as-keepalive") for (const ts of sessions.values()) if (ts.session?.connected) ts.session.ping()
  if (a.name === PRUNE_ALARM) void activity.prune().catch(() => {})
  if (a.name.startsWith(`${TIMER_ALARM}:`)) {
    const tabId = Number(a.name.slice(TIMER_ALARM.length + 1))
    void restored.then(() => {
      const ts = sessions.get(tabId)
      if (ts?.endsAt == null) return
      if (Date.now() >= ts.endsAt - 1000) void stopConnect(ts, "expired")
      else setDeadline(ts, ts.endsAt)  // fired early: re-arm
    })
  }
})
