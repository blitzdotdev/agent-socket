// Popup controller. Talks to background via chrome.runtime.sendMessage and
// polls its snapshot once a second while open. It is about one tab, the one
// in front: that tab's session if it has one (each connected tab has its own
// link, timer and sites), else Connect, plus the other connected tabs.

import { DEFAULT_SESSION_MINUTES, TIMER_CHOICES, clock, lengthLabel, originLabel, sessionMinutes, timeLeft } from "./lib/limits.js"
import { COPY_PREFIX_MAX, DEFAULT_COPY_PREFIX, copyText, storedCopyPrefix } from "./lib/copy-text.js"
import { LEVELS, createActivityStore, isEntryKey, levelOf } from "./lib/activity.js"
import { SNAPSHOT_VERSION } from "./lib/messages.js"
import { IOS, IPAD, SAFARI, siteAccess } from "./lib/platform.js"
import { STORE } from "./lib/target.js"

const $ = (s) => document.querySelector(s)
const statusDot = $("#status-dot")
const statusText = $("#status-text")
const statusDetail = $("#status-detail")
const tabLabel = $("#tab-label")
const tabRow = $("#tab-row")
const tabIcon = $("#tab-icon")
const tabTitle = $("#tab-title")
const tabHost = $("#tab-host")
const connectBtn = $("#connect-btn")
const connectLive = $("#connect-live")
const disconnectBtn = $("#disconnect-btn")
const disconnectLabel = $("#disconnect-label")
const linkCard = $("#link-card")
const linkInput = $("#link-input")
const copyBtn = $("#copy-btn")
const copyHint = $("#copy-hint")
const shareBtn = $("#share-btn")
const relayInput = $("#relay-input")
const saveRelay = $("#save-relay")
const profilesList = $("#profiles-list")
const toolsSource = $("#tools-source")
const pendingCard = $("#pending-card")
const pendingList = $("#pending-list")
const registryInput = $("#registry-input")
const saveRegistry = $("#save-registry")
const errorMsg = $("#error-msg")
const userScriptsWarn = $("#user-scripts-warn")
const userScriptsHint = $("#user-scripts-hint")
const openExtDetailsBtn = $("#open-ext-details")
const recheckUserScriptsBtn = $("#recheck-user-scripts")
const changedCard = $("#changed-card")
const changedInput = $("#changed-input")
const changedCopy = $("#changed-copy")
const changedReason = $("#changed-reason")
const eventsList = $("#events-list")
const pausedCard = $("#paused-card")
const pausedTitle = $("#paused-title")
const pausedBody = $("#paused-body")
const allowBtn = $("#allow-btn")
const navCard = $("#nav-card")
const navTitle = $("#nav-title")
const navUrl = $("#nav-url")
const navBody = $("#nav-body")
const navAllow = $("#nav-allow")
const navNo = $("#nav-no")
const timerCard = $("#timer-card")
const timerText = $("#timer-text")
const timerStop = $("#timer-stop")
const timerChange = $("#timer-change")
const timerRemove = $("#timer-remove")
const timerChoices = $("#timer-choices")
const sitesCard = $("#sites-card")
const sitesList = $("#sites-list")
const anySite = $("#any-site")
const lengthSelect = $("#length-select")
const anyDefault = $("#any-default")
const notifyOn = $("#notify-on")
const activityList = $("#activity-list")
const activityLabel = $("#activity-label")
const openActivity = $("#open-activity")
const activityLevel = $("#activity-level")
const copyPrefixInput = $("#copy-prefix")
const saveCopyPrefixBtn = $("#save-copy-prefix")
const resetCopyPrefixBtn = $("#reset-copy-prefix")
const othersCard = $("#others-card")
const othersLabel = $("#others-label")
const othersList = $("#others-list")
const capNote = $("#cap-note")
const stopAll = $("#stop-all")
const pendingElsewhere = $("#pending-elsewhere")
const rowTimer = $("#row-timer"), rowTimerValue = $("#row-timer-value")
const rowSites = $("#row-sites"), rowSitesValue = $("#row-sites-value")
const rowOthers = $("#row-others"), rowOthersValue = $("#row-others-value")
const rowWindow = $("#row-window"), rowWindowLabel = $("#row-window-label"), rowWindowValue = $("#row-window-value")
const rowActivityValue = $("#row-activity-value")
const quickTimer = $("#quick-timer"), quickSites = $("#quick-sites")
const pendingOtherHead = $("#pending-other-head")
const pendingOtherList = $("#pending-other-list")
const staleCard = $("#stale-card")
const reloadExt = $("#reload-ext")
const activity = createActivityStore(chrome.storage.local)

document.documentElement.classList.toggle("ios", IOS)
document.documentElement.classList.toggle("ipad", IPAD)
$("#version").textContent = `Version ${chrome.runtime.getManifest().version}`
$("#registry-label").hidden = $("#registry-row").hidden = STORE
// Safari on iPhone has no windows to focus.
const focusWindow = async (id) => { await chrome.windows?.update?.(id, { focused: true })?.catch(() => {}) }

let shownTab = null  // { id, windowId } of the tab the card shows
let connectingHere = false  // this popup's Connect click is under way
let tabId = null     // the tab this popup is about (see currentTab)
let tabUrl = ""      // its address, to pick the AI's pending saves for its site

// The tab in front: the active one in this window, or (when this page is
// itself a tab, as in the e2e tests) the last one used.
async function currentTab() {
  const own = chrome.runtime.getURL("")
  const tabs = (await chrome.tabs.query({ currentWindow: true })).filter((t) => !(t.url ?? "").startsWith(own))
  return tabs.find((t) => t.active) ?? tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0] ?? null
}

// Messages about this popup's tab's session.
const send = (msg) => chrome.runtime.sendMessage({ ...msg, tabId })

const ago = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`)

// The headline, and a line under it with the details.
function statusLabel(snap) {
  switch (snap.status?.status) {
    case "connecting": return ["Connecting…"]
    case "connected":
      if (snap.linkChanged) return ["Link changed", "The AI needs the new link."]
      return [snap.lastToolCallAt ? "Agent connected" : "Waiting for agent"]  // the Activity row has the last action
    case "disconnected":
    case "reconnect-failed": return ["Reconnecting…"]
    case "closed": {
      const why = plainError(snap.status.reason)
      return ["Disconnected", why ? why[0].toUpperCase() + why.slice(1) : ""]
    }
    default: return ["Not connected"]
  }
}

// ── the plug and socket: unplugged until an agent uses the link ──────

const hero = $("#hero"), heroArt = $("#hero-art")
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)")
// art/<theme>-seat.webp (and @3x): SEAT_FRAMES frames top to bottom, one path in two parts, eased in the render
// itself so they play at an even pace (see art/README.md): 0 unplugged, SEAT_WAIT lined up with the socket
// (waiting for an agent), the last pushed home. The popup rests on those three and moves between them.
const SEAT_FRAMES = 18, SEAT_WAIT = 8, SEAT_REST = { idle: 0, waiting: SEAT_WAIT, connected: SEAT_FRAMES - 1 }
const frameMs = () => (document.documentElement.dataset.theme === "dark" ? 50 : 38)
let seatFrame = 0, seatRun = 0
const showFrame = (k) => { seatFrame = k; heroArt.style.backgroundPositionY = `${(k / (SEAT_FRAMES - 1)) * 100}%` }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
// Steps through the frames to `to`, `ms` each; false if a newer move took over.
function playTo(to, run, ms = frameMs()) {
  return new Promise((resolve) => {
    const from = seatFrame, t0 = performance.now(), total = ms * Math.abs(to - from)
    const step = (now) => {
      if (run !== seatRun) return resolve(false)
      const p = total ? Math.min(1, (now - t0) / total) : 1
      showFrame(Math.round(from + (to - from) * p))
      if (p < 1) requestAnimationFrame(step); else resolve(true)
    }
    requestAnimationFrame(step)
  })
}
async function setHero(state) {
  const first = !hero.dataset.shown
  hero.dataset.shown = "1"
  if (hero.dataset.state === state && !first) return
  hero.dataset.state = state
  hero.classList.toggle("seated", false)
  const run = ++seatRun, to = SEAT_REST[state]
  if (first || reducedMotion.matches) { showFrame(to); hero.classList.toggle("seated", state === "connected"); return }
  // The plug moves along its rendered path: lined up on Connect, pushed home when an agent starts, out on Stop.
  if (!(await playTo(to, run))) return
  hero.classList.toggle("seated", state === "connected")
  // Waiting: poised at the socket, it eases back a little and returns, until an agent comes or the tab stops.
  while (state === "waiting" && run === seatRun) {
    await wait(1400)
    if (run !== seatRun || !(await playTo(SEAT_WAIT - 2, run, 110))) return
    if (!(await playTo(SEAT_WAIT, run, 90))) return
  }
}

// ── sub-pages: Auto-stop, Site access, Other tabs, Activity, Settings ─

const views = $("#views")
let viewNow = "main", openedBy = null
async function openView(name) {
  if (name === viewNow) return
  const fromName = viewNow, from = $(`#view-${viewNow}`), to = $(`#view-${name}`), forward = name !== "main"
  if (forward) openedBy = document.activeElement
  viewNow = name
  views.dataset.view = name
  const h0 = from.offsetHeight
  to.hidden = false
  if (!reducedMotion.matches && to.animate) {
    // Slide like a sheet of paper: the sub-page covers the main view, which drifts a little behind it.
    Object.assign(to.style, { position: "absolute", top: "0", left: "0", right: "0" })
    const h1 = to.offsetHeight, w = views.offsetWidth
    const opts = { duration: 420, easing: "cubic-bezier(.22,.9,.25,1)" }
    const away = forward ? -0.28 * w : w, enter = forward ? w : -0.28 * w
    const runs = [
      from.animate([{ transform: "none" }, { transform: `translateX(${away}px)` }], opts),
      to.animate([{ transform: `translateX(${enter}px)` }, { transform: "none" }], opts),
      views.animate([{ height: `${h0}px` }, { height: `${h1}px` }], opts),
    ]
    await Promise.all(runs.map((r) => r.finished)).catch(() => {})
    to.style.position = to.style.top = to.style.left = to.style.right = ""
  }
  // Back pressed while this slide ran: that newer slide decides what shows.
  if (viewNow === fromName) return
  from.hidden = true
  if (forward) to.querySelector(".back")?.focus({ preventScroll: true })
  else { openedBy?.focus?.({ preventScroll: true }); openedBy = null }
}
for (const b of document.querySelectorAll("[data-open]")) b.addEventListener("click", () => openView(b.dataset.open))
for (const b of document.querySelectorAll(".back")) b.addEventListener("click", () => openView("main"))
addEventListener("keydown", (e) => { if (e.key === "Escape" && viewNow !== "main") { e.preventDefault(); void openView("main") } })

const GRACE_MS = 24 * 3_600_000  // how long agentsocket.dev holds a dropped session
const dur = (ms) => (ms < 90_000 ? `${Math.round(ms / 1000)} s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 3_600_000)} h`)

// Why the link changed, in a sentence. See background.js `linkChanged`.
function changeReason(c) {
  switch (c.reason) {
    case "resume_refused":
      if (c.afterRestart) return "The extension restarted and the relay no longer had the old session (it keeps one for 24 hours after a drop), so a new link was created."
      if (c.offlineMs >= GRACE_MS) return `The connection was lost for about ${dur(c.offlineMs)}, longer than the 24 hours the relay keeps a link, so a new link was created.`
      return "The relay no longer had the old session (it may have restarted), so a new link was created."
    case "replaced": return "Another connection took over the old session, so a new link was created."
    case "no_resume_secret": return "The connection dropped and this relay can't resume sessions, so a new link was created."
    default: return "The old link stopped working, so a new link was created."
  }
}

const EVENT_TEXT = {
  worker_start: () => "Extension background started",
  connected: (e) => `Connected: new session ${e.sessionId}`,
  resumed: (e) => `Resumed session ${e.sessionId}${e.afterRestart ? " after a background restart" : ""}`,
  drop: (e) => `Connection dropped (close ${e.code ?? "?"}${e.reason ? `: ${e.reason}` : ""})`,
  retry_failed: (e) => `Reconnect attempt ${e.attempt - 1} failed${e.code ? ` (close ${e.code})` : ""}: ${e.reason}`,
  resume_refused: (e) => `Resume of ${e.sessionId} refused${e.code ? ` (close ${e.code})` : ""}${e.offlineMs != null ? `, offline ${dur(e.offlineMs)}` : ""}`,
  replaced: (e) => `Session ${e.sessionId} taken over by another connection (close ${e.code ?? 4410})`,
  no_resume: (e) => `Session ${e.sessionId} could not be resumed (no resume secret)`,
  new_session: (e) => `New session ${e.sessionId}: the link changed`,
  reminted: () => "Link re-minted on the same session",
  link_acknowledged: (e) => `New link ${e.via === "tool_call" ? "used by the AI" : `copied (${e.via})`}`,
  connect_failed: (e) => `Connect failed: ${e.reason}`,
  resume_retry: (e) => `Relay not reachable (${e.reason}); keeping the link and retrying (attempt ${e.attempt})`,
  stopped: () => "Stopped by the user",
  expired: () => "Session timer ran out: stopped",
  timer_set: (e) => e.minutes ? `Timer set: stops in ${lengthLabel(e.minutes)}` : "Timer removed",
  origin_allowed: (e) => `Allowed ${e.host} for this session`,
  any_origin: (e) => e.on ? "Allowed other sites in this tab" : "Locked to the allowed sites",
  tools_swapped: (e) => `Loaded the tools for ${e.host}`,
  tab_closed: () => "Tab closed: session ended",
  tab_replaced: () => "Chrome replaced the tab; the session moved with it",
  access_removed: () => "Site access turned off: session ended",
}

let lastEventsJson = ""
function renderEvents(evs) {
  const json = JSON.stringify(evs ?? [])
  if (json === lastEventsJson) return
  lastEventsJson = json
  const items = (evs ?? []).slice().reverse().map((e) => el("li", {},
    el("span", { class: "when", text: new Date(e.at).toLocaleTimeString() }),
    el("span", { text: EVENT_TEXT[e.type]?.(e) ?? e.type })))
  eventsList.replaceChildren(...(items.length ? items : [el("li", { text: "none yet" })]))
}

function setError(msg) {
  errorMsg.textContent = msg || ""
}

// The relay's socket not opening (no network, a slow one, the relay down), said so a person can act on it.
function plainError(msg) {
  return /^ws (open timeout|failed to open)/.test(msg ?? "")
    ? "Couldn't reach the Agent Socket relay. Check your internet connection, then press Connect again."
    : msg
}
// A Connect slower than this says it is still trying.
const SLOW_CONNECT_MS = 4000
let connectStartedAt = 0  // this popup's Connect, while it runs
let connectRun = 0, cancelledRun = 0  // each Connect click's number, and the last one Cancel ended

// Connect under way: the button itself says so, with a spinner (none with
// reduced motion), from the click until the link or an error shows.
const CONNECT_LABEL = connectBtn.textContent
function showConnecting(on) {
  if (connectBtn.classList.contains("busy") === on) return
  connectBtn.classList.toggle("busy", on)
  connectBtn.setAttribute("aria-busy", String(on))
  connectBtn.replaceChildren(...(on ? [el("span", { class: "spinner", "aria-hidden": "true" }), "Connecting…"] : [CONNECT_LABEL]))
}

function showTab(tab, bound) {
  shownTab = tab ? { id: tab.id, windowId: tab.windowId } : null
  tabLabel.textContent = bound ? "Connected tab" : "This tab"
  tabTitle.textContent = tab?.title || "Current tab"
  let host = ""
  try { host = new URL(tab.url).host } catch {}
  tabHost.textContent = host
  tabIcon.hidden = !tab?.favIconUrl
  if (tab?.favIconUrl) tabIcon.src = tab.favIconUrl
}

async function render() {
  const tab = await currentTab()
  tabId = tab?.id ?? null
  const snap = await send({ type: "snapshot" })
  if (!snap?.ok) return
  // The folder was updated but Chrome still runs the old worker (see lib/messages.js).
  const stale = snap.api !== SNAPSHOT_VERSION
  document.body.classList.toggle("stale", stale)
  staleCard.hidden = !stale
  if (stale) return
  // Until the background has the session, this popup's Connect is "connecting".
  if (connectingHere && !["connecting", "connected"].includes(snap.status?.status)) snap.status = { status: "connecting" }
  const code = snap.status?.status ?? "idle"
  statusDot.dataset.status = code === "connected" && snap.linkChanged ? "changed" : code === "connected" && snap.lastToolCallAt ? "active" : code
  let [head, detail = ""] = statusLabel(snap)
  if (code === "connecting" && connectStartedAt && Date.now() - connectStartedAt > SLOW_CONNECT_MS) detail = "The relay is slow to answer. Still trying…"
  statusText.textContent = head
  statusDetail.textContent = detail
  statusDetail.hidden = !detail
  // A failed Connect's reason, said once: under the heading, not again at the bottom.
  errorMsg.hidden = !!detail && errorMsg.textContent === detail
  if (snap.boundTab) showTab(snap.boundTab, true)
  else showTab(tab, false)
  // A tab still loading: the page it is loading (the site Safari's access is asked for, and Connect locks to).
  tabUrl = (snap.boundTab ?? tab)?.pendingUrl || (snap.boundTab ?? tab)?.url || ""
  const bound = !!snap.boundTab
  // A Connect under way (this popup's, or one started before it opened) keeps
  // its busy button until the link shows; the timer card's Stop now cancels it.
  const connecting = connectingHere || (bound && code === "connecting" && !snap.url)
  const full = !bound && snap.others.length >= snap.max
  connectBtn.hidden = bound && !connecting
  connectBtn.disabled = full || connecting
  showConnecting(connecting)
  renderOthers(snap.others, bound, full ? snap.max : 0)
  stopAll.hidden = snap.others.length + (bound ? 1 : 0) < 2
  stopAll.textContent = `Stop all ${snap.others.length + (bound ? 1 : 0)} tabs`
  // While it connects, the same button cancels: a slow network shouldn't leave the popup stuck on "Connecting…".
  disconnectBtn.hidden = !bound
  disconnectLabel.textContent = connecting ? "Cancel" : "Disconnect tab"
  const changed = bound && snap.linkChanged
  changedCard.hidden = !changed
  linkCard.hidden = !(bound && snap.url) || !!changed
  if (changed) {
    changedInput.value = snap.url ?? ""
    changedCopy.disabled = !snap.url
    changedReason.textContent = changeReason(snap.linkChanged) + (snap.url ? "" : " Creating it failed: stop and connect again.")
  }
  linkInput.value = snap.url ?? ""
  // Once the agent is working, the message box takes the main place and the link becomes a small Copy link.
  const active = bound && code === "connected" && !!snap.lastToolCallAt && !changed
  linkCard.classList.toggle("compact", active)
  const copyLabel = copyBtn.querySelector(".label")
  copyLabel.dataset.text = active ? "Copy link" : "Copy connection link"
  if (!copyBtn.classList.contains("copied")) copyLabel.textContent = copyLabel.dataset.text
  void setHero(active ? "connected" : bound || connecting ? "waiting" : "idle")
  // Pop out: in its own small window the tab is its window's front tab, so switching tabs elsewhere doesn't pause it (Chrome only).
  rowWindow.hidden = SAFARI || !bound || connecting
  rowWindowLabel.textContent = snap.popped ? "Put back" : "Pop out"
  rowWindowValue.textContent = snap.popped ? "In its own window" : "Its own window: other tabs won't pause it"
  rowWindow.dataset.popped = snap.popped ? "1" : ""
  rowOthers.hidden = !snap.others.length
  rowOthersValue.textContent = String(snap.others.length)
  renderEvents(snap.events)
  // Where the tools come from: worth a line only when it is a site's own profile, a load or a problem;
  // beside Copy link (agent working) it is short.
  const r = snap.source?.registry?.status, generic = (r === "generic" || !r || r === "none") && !snap.source?.local?.count
  const activeNow = bound && code === "connected" && !!snap.lastToolCallAt && !snap.linkChanged
  toolsSource.hidden = !(bound && snap.sourceLabel) || (generic && !activeNow)
  toolsSource.textContent = activeNow && generic ? "Generic tools" : snap.sourceLabel ? `Tools: ${snap.sourceLabel}` : ""
  toolsSource.style.color = snap.source?.registry?.status === "unreachable" ? "var(--warn)" : ""
  toolsSource.title = snap.source?.registry?.error ? `Registry: ${snap.source.registry.error}` : ""
  renderLimits(bound ? snap : null)
  renderTalk(bound && !connecting && (active || snap.talk?.ask || snap.talk?.note) ? snap.talk : null)
  renderThread(bound && !connecting ? snap.talk : null)
  await renderProfiles()
  // Something needs you (a question, an approval, a changed link): the scene steps back to make room.
  const approving = [changedCard, pausedCard, navCard].some((c) => !c.hidden)
  document.body.classList.toggle("approving", approving)
  document.body.classList.toggle("alerting", approving || !!(snap.talk?.ask && bound) || !pendingCard.hidden)
  await renderActivity(bound, snap.sessionIds)
  // The connected tab's own last action (from the session, so it is fresh every second); elsewhere the log's latest.
  if (bound && snap.lastToolCallAt) { lastCallAt = snap.lastToolCallAt; lastTool = snap.lastTool ?? null } else if (!bound) lastTool = null
  showLastCall()
  await checkUserScripts()
}

// ── the other connected tabs: Show (focus it) or Stop ────────────────

let lastOthersJson = ""
function renderOthers(others, bound, cap) {
  const json = JSON.stringify([others.map((o) => [o.id, o.windowId, o.title, o.url, o.favIconUrl, o.status]), bound, cap])
  if (json === lastOthersJson) return
  lastOthersJson = json
  othersCard.hidden = !others.length
  if (!others.length && viewNow === "others") void openView("main")
  othersLabel.textContent = bound ? "Also connected:"
    : others.length === 1 ? "AI is connected to another tab:" : `AI is connected to ${others.length} other tabs:`
  capNote.hidden = !cap
  capNote.textContent = cap ? `${cap} tabs are connected, the most at once. Stop one to connect this tab.` : ""
  othersList.replaceChildren(...others.map((o) => {
    let host = ""
    try { host = new URL(o.url).host } catch {}
    const show = el("button", { class: "ghost", "data-action": "show", text: "Show" })
    show.addEventListener("click", async () => {
      await chrome.tabs.update(o.id, { active: true }).catch(() => {})
      await focusWindow(o.windowId)
    })
    const stop = el("button", { class: "ghost danger", "data-action": "stop", text: "Stop" })
    stop.addEventListener("click", async () => {
      stop.disabled = true
      await chrome.runtime.sendMessage({ type: "disconnect", tabId: o.id })
      await render()
    })
    const icon = o.favIconUrl ? el("img", { alt: "", src: o.favIconUrl }) : null
    return el("li", { "data-tab": String(o.id), "data-window": String(o.windowId) }, icon,
      el("span", { class: "tab-text" },
        el("span", { class: "ellipsis", title: o.title ?? "", text: o.title || host || "Tab" }),
        el("span", { class: "ellipsis muted", text: host })),
      show, stop)
  }))
}

stopAll.addEventListener("click", async () => {
  stopAll.disabled = true
  try { await chrome.runtime.sendMessage({ type: "disconnect_all" }) } finally { stopAll.disabled = false }
  await render()
})

// ── activity: the last few AI actions (full log in activity.html) ─────

const statusClass = (st) => (st < 300 ? "ok" : st < 500 ? "warn" : "err")
let lastActivityJson = null
// The log is searched again only when an entry was added or deleted, or the
// tab's sessions changed: not on every poll.
let activityQuery = null
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && Object.keys(changes).some(isEntryKey)) activityQuery = null
})
// A connected tab shows its own session's calls (all its session ids, so a
// changed link or a resume in progress keeps them), however far back in the
// log. Any other tab shows the latest calls anywhere, labelled with their site.
async function renderActivity(bound, sessionIds) {
  const query = JSON.stringify([bound, sessionIds])
  if (query === activityQuery) return
  activityQuery = query
  const mine = (e) => sessionIds.includes(e.session)
  const calls = await activity.find((e) => e.kind === "call" && (!bound || mine(e)), 3)
    .catch((e) => { activityQuery = null; throw e })
  const json = JSON.stringify([bound, calls.map((e) => e.id)])
  if (json === lastActivityJson) return
  lastActivityJson = json
  activityLabel.textContent = bound ? "Activity in this tab" : "Recent activity on other tabs"
  const items = calls.map((e) => {
    const what = bound ? e.summary : `${e.host || "?"} · ${e.summary}`
    return el("li", { "data-id": e.id },
      el("span", { class: "when", text: new Date(e.at).toLocaleTimeString() }),
      el("span", { class: "what", title: what, text: what }),
      el("span", { class: `st ${statusClass(e.status)}`, text: String(e.status) }))
  })
  activityList.replaceChildren(...(items.length ? items : [el("li", { class: "muted", text: "No AI actions yet." })]))
  lastCallAt = calls[0]?.at ?? null
}
let lastCallAt = null
let lastTool = null
const showLastCall = () => { rowActivityValue.textContent = lastCallAt ? `${lastTool ? `${lastTool} · ` : ""}${ago(Date.now() - lastCallAt)} ago` : "None yet" }

openActivity.addEventListener("click", () => chrome.tabs.create({ url: chrome.runtime.getURL("activity.html") }))

// ── talking with the AI: its question or last message, and a reply ───

const talkCard = $("#talk-card"), talkOptions = $("#talk-options"), talkInput = $("#talk-input"), talkState = $("#talk-state")
let askShown = null  // the open question's id
function renderTalk(talk) {
  talkCard.hidden = !talk  // (null too from a worker older than this popup)
  const q = talk?.ask ?? null
  if ((q?.id ?? null) !== askShown) showQuestion(q)
  if (!talk) return
  const said = q ?? talk.note
  $("#talk-said").hidden = !said
  $("#talk-by").textContent = `${said?.by || "AI"}:`
  $("#talk-text").textContent = said?.text ?? ""
  talkInput.placeholder = !q ? "Message agent…" : q.options.length ? "Or type an answer…" : "Type an answer…"
  // What you sent last, in full, and whether it reached the AI; the whole conversation is a tap away.
  const last = talk.last
  talkState.hidden = !last || !!q
  if (last) {
    $("#talk-mine").textContent = last.text
    const about = last.to ? ` to “${last.to.length > 40 ? `${last.to.slice(0, 39)}…` : last.to}”` : ""
    $("#talk-mine-state").textContent = last.to ? `${clockOf(last.at)} · Your answer${about} · sent`
      : last.sent ? `${clockOf(last.at)} · The AI has it`
        : last.failed ? `${clockOf(last.at)} · Not sent: ${last.failed}`
        : last.waiting ? `${clockOf(last.at)} · ${NOT_YET}` : `${clockOf(last.at)} · Goes to the AI with its next step. If it has stopped, write in your chat.`
  }
  const n = talk.thread?.length ?? 0
  $("#open-thread").hidden = n < 2 && !said?.cut
  $("#open-thread").textContent = said?.cut ? "Read it all" : `All messages (${n})`
}
const NOT_YET = "Not sent yet: it goes as soon as it can"
const clockOf = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })

// ── the Messages page: the whole conversation of this tab's link ─────

const threadList = $("#thread-list"), threadInput = $("#thread-input")
let lastThreadJson = ""
function renderThread(talk) {
  const thread = talk?.thread ?? []
  $("#row-messages").hidden = !talk
  $("#row-messages-value").textContent = thread.length ? String(thread.length) : "None yet"
  const openAsk = talk?.ask?.id ?? null
  // Every question still waiting (several agents can each ask one), not only the first the main view shows.
  const open = new Set(talk?.openAsks ?? (openAsk ? [openAsk] : []))
  const json = JSON.stringify([thread, openAsk, [...open]])
  if (json === lastThreadJson) return
  lastThreadJson = json
  const answered = new Map(thread.filter((e) => e.answers).map((e) => [e.answers, e]))
  const items = thread.map((e) => {
    if (e.from === "ai") {
      const parts = [el("div", { class: "meta" }, el("span", { class: "who", text: e.by || "AI" }), ` · ${clockOf(e.at)}${e.ask ? " · asks" : ""}`), el("div", { class: "bubble", text: e.text })]
      const waiting = e.ask && open.has(e.ask)
      if (e.ask && e.options?.length) {
        parts.push(el("div", { class: "options" }, ...e.options.map((label, index) => waiting
          ? el("button", { type: "button", text: label, onclick: () => reply({ index }, e.ask) })
          : el("span", { text: label }))))
      }
      const a = e.ask && answered.get(e.ask)
      if (a) parts.push(el("div", { class: "meta", text: a.skipped ? "You skipped it" : `You answered: ${a.text}` }))
      else if (waiting) parts.push(el("div", { class: "meta", text: e.ask === openAsk ? "Waiting for your answer: tap one, or type below" : "Waiting for your answer: tap one" }))
      else if (e.ask) parts.push(el("div", { class: "meta", text: "No longer waiting for an answer" }))
      return el("li", { class: "ai" }, ...parts)
    }
    // An answer names its question: it can come after other messages.
    const q = e.answers && thread.find((x) => x.ask === e.answers)
    const about = q ? ` to “${q.text.length > 40 ? `${q.text.slice(0, 39)}…` : q.text}”` : ""
    const state = e.answers ? (e.skipped ? `Skipped the question${about}` : `Your answer${about} · sent`) : e.sent ? "The AI has it" : e.failed ? `Not sent: ${e.failed}` : e.n === undefined ? NOT_YET : "Goes to the AI with its next step"
    return el("li", { class: `you${e.skipped ? " skipped" : ""}` }, el("div", { class: "bubble", text: e.skipped ? "Skipped" : e.text }), el("div", { class: "meta", text: `${clockOf(e.at)} · ${state}` }))
  })
  threadList.replaceChildren(...(items.length ? items : [el("li", { class: "thread-empty", text: "No messages yet. What agents on this tab say, and what you write, shows here." })]))
  threadInput.placeholder = openAsk ? "Type an answer…" : "Message agent…"
  threadList.scrollTop = threadList.scrollHeight
}
$("#thread-form").addEventListener("submit", async (e) => {
  e.preventDefault()
  const text = threadInput.value.trim()
  if (!text) return
  if (await reply({ text })) threadInput.value = ""  // a failed send keeps the draft
})
function showQuestion(q) {
  askShown = q?.id ?? null
  talkOptions.hidden = !q
  talkOptions.replaceChildren(...(q ? [
    ...q.options.map((label, index) => el("button", { type: "button", text: label, onclick: () => reply({ index }) })),
    el("button", { type: "button", class: "ghost small skip", text: "Skip", onclick: () => reply({}) }),
  ] : []))
}

// An answer to question `ask` (by default the one the main view shows), or a message. → whether it was sent.
let replying = false
async function reply(what, ask = askShown) {
  // One at a time: on a bad connection a send takes a while, and a second press would say it twice.
  if (replying) return false
  replying = true
  setError("")
  const res = await send(ask ? { type: "answer", id: ask, ...what } : { type: "person_say", ...what }).finally(() => { replying = false })
  if (!res?.ok) setError(res?.error ?? "could not send it")
  else if (what.text) talkInput.value = ""
  await render()
  return !!res?.ok
}
$("#talk-form").addEventListener("submit", (e) => {
  e.preventDefault()
  const text = talkInput.value.trim()
  if (text) void reply({ text })
})

// ── timer + site lock ───────────────────────────────────────────────

function renderLimits(snap) {
  timerCard.hidden = sitesCard.hidden = !snap
  pausedCard.hidden = !snap?.paused
  // The AI's refused /navigate, while the tab itself isn't paused.
  const ask = !snap?.paused && snap?.navAsk
  navCard.hidden = !ask
  if (ask) {
    navTitle.textContent = ask.frame ? `The AI wants to use ${ask.host}, which is part of this page` : `The AI wants to open ${ask.host}`
    navUrl.textContent = ask.frame ? "" : ask.url
    navBody.textContent = ask.frame ? `Allow adds ${ask.host} to this session's sites. The page stays as it is.` : `Allow adds ${ask.host} to this session's sites and opens this page in the tab.`
    navAllow.textContent = `Allow ${ask.host}`
    navAllow.dataset.origin = ask.origin
  }
  rowTimer.hidden = rowSites.hidden = !snap
  if (!snap) { timerChoices.hidden = true; if (["timer", "sites", "messages"].includes(viewNow)) void openView("main"); return }
  const left = timeLeft(snap.endsAt, Date.now())
  if (left == null) timerText.textContent = "No auto-stop for this session"
  else timerText.replaceChildren("Auto-stop in ", el("span", { class: "num", text: clock(left) }))
  timerCard.classList.toggle("soon", left != null && left < 60_000)
  rowTimerValue.textContent = left == null ? "Off" : clock(left)
  quickTimer.hidden = left == null
  rowTimer.classList.toggle("soon", left != null && left < 60_000)
  timerRemove.hidden = left == null
  timerChange.textContent = left == null ? "Set timer" : "Change"
  timerRemove.textContent = "No timer"
  const p = snap.paused
  if (p) {
    pausedTitle.textContent = p.from ? `AI paused: the tab left ${p.from}` : "AI paused: no site is allowed"
    pausedBody.textContent = `Tool calls on ${p.host || "this page"} are refused${p.origin ? " until you allow it" : ""}.`
    allowBtn.hidden = !p.origin
    allowBtn.textContent = `Allow ${p.host}`
    allowBtn.dataset.origin = p.origin ?? ""
  }
  renderSites(snap.siteLock)
}

let lastSitesJson = ""
function renderSites(lock) {
  const json = JSON.stringify(lock)
  if (json === lastSitesJson) return
  lastSitesJson = json
  anySite.checked = lock.any
  quickSites.setAttribute("aria-pressed", String(lock.any))
  // Short beside the All sites button: the site itself (the button says whether others are allowed).
  rowSitesValue.textContent = lock.any ? "Any site" : lock.origins.length === 1 ? originLabel(lock.origins[0]) : lock.origins.length ? `${lock.origins.length} sites` : "None"
  rowSitesValue.title = lock.origins.map(originLabel).join(", ")
  sitesList.classList.toggle("muted", lock.any)
  const items = lock.origins.map((o) => {
    const del = el("a", { href: "#", class: "link-danger", "data-action": "remove", text: "remove" })
    del.addEventListener("click", async (e) => {
      e.preventDefault()
      await send({ type: "remove_origin", origin: o })
      await render()
    })
    return el("li", { "data-origin": o }, el("span", { class: "ellipsis", title: o, text: originLabel(o) }), del)
  })
  sitesList.replaceChildren(...(items.length ? items : [el("li", { text: "none" })]))
}

for (const m of TIMER_CHOICES) {
  const b = el("button", { class: "ghost small", "data-minutes": String(m), text: lengthLabel(m) })
  b.addEventListener("click", () => setTimer(m))
  timerChoices.append(b)
}

async function setTimer(minutes) {
  setError("")
  const res = await send({ type: "set_timer", minutes })
  if (!res?.ok) setError(res?.error ?? "could not change the timer")
  timerChoices.hidden = true
  await render()
}

timerStop.addEventListener("click", async () => {
  await send({ type: "disconnect" })
  render()
})
timerChange.addEventListener("click", () => { timerChoices.hidden = !timerChoices.hidden })
timerRemove.addEventListener("click", () => setTimer(0))

allowBtn.addEventListener("click", async (e) => {
  if (!e.isTrusted) return
  setError("")
  const res = await send({ type: "allow_origin", origin: allowBtn.dataset.origin })
  if (!res?.ok) setError(res?.error ?? "could not allow the site")
  await render()
})

navAllow.addEventListener("click", async (e) => {
  if (!e.isTrusted) return
  setError("")
  const res = await send({ type: "allow_nav", origin: navAllow.dataset.origin })
  if (!res?.ok) setError(res?.error ?? "could not allow the site")
  await render()
})
navNo.addEventListener("click", async () => {
  await send({ type: "dismiss_nav" })
  await render()
})

// Quick actions on the rows: the same as on their pages, one tap. (The row behind them doesn't open.)
quickTimer.addEventListener("click", (e) => { e.stopPropagation(); void setTimer(0) })
quickSites.addEventListener("click", async (e) => {
  e.stopPropagation()
  const any = quickSites.getAttribute("aria-pressed") !== "true"
  quickSites.setAttribute("aria-pressed", String(any))
  await send({ type: "set_any_origin", any })
  await render()
})

anySite.addEventListener("change", async () => {
  await send({ type: "set_any_origin", any: anySite.checked })
  await render()
})

// ── local profiles: pending (Keep / Discard) and kept (delete) ─────────
// Everything shown here was written by the AI, so it only ever goes in via
// textContent.

function el(tag, attrs, ...children) {
  const n = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (k === "text") n.textContent = v
    else if (k === "onclick") n.addEventListener("click", v)
    else n.setAttribute(k, v)
  }
  for (const c of children) if (c) n.append(c)
  return n
}

async function profileAction(type, host, button) {
  setError("")
  button.disabled = true
  try {
    const res = await chrome.runtime.sendMessage({ type, host })
    if (!res?.ok) setError(res?.error ?? `${type} failed`)
    else if (res.pending) setError("Saved; the tools go live once the connection is back.")
  } finally {
    button.disabled = false
    lastProfilesJson = ""
    await render()
  }
}

function pendingItem(p) {
  const n = p.tool_count
  const keep = el("button", { class: "cta", "data-action": "keep", text: "Keep" })
  const discard = el("button", { class: "ghost", "data-action": "discard", text: "Discard" })
  keep.addEventListener("click", () => profileAction("keep_profile", p.host, keep))
  discard.addEventListener("click", () => profileAction("discard_profile", p.host, discard))
  const review = el("details", {}, el("summary", { text: "Review" }))
  if (p.notes) review.append(el("div", { class: "tool muted", text: p.notes.slice(0, 2000) }))
  for (const t of p.tools ?? []) {
    review.append(el("div", { class: "tool" },
      el("div", { text: `${t.method} ${t.path} — ${String(t.description ?? "").split("\n")[0].slice(0, 200)}` }),
      el("pre", { text: String(t.code ?? "") })))
  }
  const r = p.replaced
  const note = r ? el("div", { class: "replaced small", text: `Replaces an earlier save from another tab${r.from?.host ? ` (on ${r.from.host})` : ""} with ${r.tool_count} tool${r.tool_count === 1 ? "" : "s"} that you hadn't reviewed.` }) : null
  const from = p.savedFrom
  const by = from ? el("div", { class: "muted small saved-from", text: `Saved by the AI on ${from.host || "a tab"}${from.title ? ` (“${from.title.slice(0, 60)}”)` : ""}` }) : null
  return el("li", { "data-host": p.host },
    el("div", { class: "profile-head" },
      el("span", { class: "pending-title", text: `AI saved ${n} tool${n === 1 ? "" : "s"} for ${p.host}` }),
      keep, discard),
    by,
    note,
    review)
}

// A pending save is for this tab's site if its host is the tab's host (with
// port) or hostname, the same match the extension loads kept profiles by.
function forThisSite(p) {
  try {
    const u = new URL(tabUrl)
    return p.host === u.host || p.host === u.hostname
  } catch { return false }
}

function keptItem(p) {
  const del = el("a", { href: "#", class: "link-danger", "data-action": "delete", text: "delete" })
  del.addEventListener("click", (e) => { e.preventDefault(); void profileAction("delete_profile", p.host, del) })
  return el("li", { "data-host": p.host },
    el("span", { class: "ellipsis", title: p.host, text: `${p.host} · ${p.tool_count} tool${p.tool_count === 1 ? "" : "s"}` }),
    del)
}

let lastProfilesJson = ""
async function renderProfiles() {
  const list = await chrome.runtime.sendMessage({ type: "list_profiles" })
  if (!list?.ok) return
  // Re-render only on change, so an open Review stays open.
  const json = JSON.stringify([list.pending, list.kept, tabUrl])
  if (json === lastProfilesJson) return
  lastProfilesJson = json
  const here = list.pending.filter(forThisSite)
  const elsewhere = list.pending.filter((p) => !forThisSite(p))
  pendingCard.hidden = !here.length
  pendingList.replaceChildren(...here.map(pendingItem))
  pendingElsewhere.hidden = !elsewhere.length
  pendingElsewhere.textContent = elsewhere.length ? `${elsewhere.length} more for other sites, in Settings.` : ""
  pendingOtherHead.hidden = pendingOtherList.hidden = !elsewhere.length
  pendingOtherList.replaceChildren(...elsewhere.map(pendingItem))
  profilesList.replaceChildren(...(list.kept.length ? list.kept.map(keptItem) : [el("li", { text: "none" })]))
}

async function loadSettings() {
  const stored = await chrome.storage.local.get(["relay_base", "registry_base", "session_minutes", "default_any_site", "activity_level", "copy_prefix"])
  copyPrefixInput.value = typeof stored.copy_prefix === "string" ? stored.copy_prefix : DEFAULT_COPY_PREFIX
  relayInput.value = stored.relay_base ?? ""
  registryInput.value = stored.registry_base ?? ""
  lengthSelect.replaceChildren(...[...TIMER_CHOICES, 0].map((m) => el("option", { value: String(m), text: lengthLabel(m) + (m === DEFAULT_SESSION_MINUTES ? " (default)" : "") })))
  lengthSelect.value = String(sessionMinutes(stored.session_minutes))
  anyDefault.checked = stored.default_any_site === true
  // An optional permission, asked for when it's turned on (Safari has no notifications for extensions).
  $("#notify-row").hidden = SAFARI || !chrome.permissions
  notifyOn.checked = !SAFARI && await chrome.permissions.contains({ permissions: ["notifications"] }).catch(() => false)
  activityLevel.replaceChildren(...Object.entries(LEVELS).map(([v, label]) => el("option", { value: v, text: label })))
  activityLevel.value = levelOf(stored.activity_level)
}

// Appearance (lib/theme.js applies it to every extension page, before it paints).
const appearanceButtons = [...document.querySelectorAll("[data-appearance]")]
const showAppearance = () => { for (const b of appearanceButtons) b.setAttribute("aria-pressed", String(b.dataset.appearance === document.documentElement.dataset.appearance)) }
for (const b of appearanceButtons) b.addEventListener("click", () => { globalThis.setAppearance(b.dataset.appearance); showAppearance() })
showAppearance()

lengthSelect.addEventListener("change", () => chrome.storage.local.set({ session_minutes: Number(lengthSelect.value) }))
anyDefault.addEventListener("change", () => chrome.storage.local.set({ default_any_site: anyDefault.checked }))
notifyOn.addEventListener("change", async () => {
  const want = notifyOn.checked
  // Off: clear ours first; once the permission is gone they can't be cleared, and Chrome leaves them up.
  if (!want && chrome.notifications) {
    const shown = await chrome.notifications.getAll().catch(() => ({}))
    await Promise.all(Object.keys(shown ?? {}).filter((id) => id.startsWith("as|")).map((id) => chrome.notifications.clear(id).catch(() => {})))
  }
  const ok = want
    ? await chrome.permissions.request({ permissions: ["notifications"] }).catch(() => false)
    : await chrome.permissions.remove({ permissions: ["notifications"] }).catch(() => false)
  notifyOn.checked = want ? ok : !ok
})
activityLevel.addEventListener("change", () => chrome.storage.local.set({ activity_level: activityLevel.value }))
saveCopyPrefixBtn.addEventListener("click", async () => {
  copyPrefixInput.value = copyPrefixInput.value.replace(/\s+/g, " ").trim().slice(0, COPY_PREFIX_MAX)
  // The default text stays "unset", so a later default reaches this user too.
  if (copyPrefixInput.value === DEFAULT_COPY_PREFIX) await chrome.storage.local.remove("copy_prefix")
  else await chrome.storage.local.set({ copy_prefix: copyPrefixInput.value })
  saveCopyPrefixBtn.textContent = "Saved"
  setTimeout(() => (saveCopyPrefixBtn.textContent = "Save"), 1500)
})
resetCopyPrefixBtn.addEventListener("click", async () => {
  await chrome.storage.local.remove("copy_prefix")
  copyPrefixInput.value = DEFAULT_COPY_PREFIX
})

// Shown only for a connected tab whose page blocks /eval without user scripts.
async function checkUserScripts(recheck = false) {
  if (SAFARI) return  // there is nothing to turn on; agents.md tells the AI
  const us = await send({ type: "check_user_scripts", recheck })
  userScriptsWarn.hidden = !us?.ok || us.available || !us.blocked
  if (STORE) {
    $("#user-scripts-title").textContent = "The AI can't run its own code yet"
    userScriptsHint.textContent = "Reading, clicking and typing work. To let it also run code in this tab, open the extension's details and turn on \"Allow User Scripts\"."
    return
  }
  const major = Number(navigator.userAgent.match(/Chrome\/(\d+)/)?.[1] ?? 0)
  userScriptsHint.textContent = major >= 138
    ? "The AI's /eval needs user scripts on sites like x.com, Google, GitHub. Open the extension's details page and turn on \"Allow User Scripts\"."
    : major >= 135
      ? "The AI's /eval needs user scripts on sites like x.com, Google, GitHub. Turn on \"Developer mode\" at the top right of chrome://extensions."
      : "The AI's /eval needs chrome.userScripts on CSP-strict sites, which requires Chrome 135 or newer."
}

tabRow.addEventListener("click", async () => {
  if (!shownTab) return
  await chrome.tabs.update(shownTab.id, { active: true }).catch(() => {})
  await focusWindow(shownTab.windowId)
})

openExtDetailsBtn.addEventListener("click", async () => {
  // chrome:// URLs can't be opened from a popup directly; create a tab.
  await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` })
})

recheckUserScriptsBtn.addEventListener("click", async () => {
  recheckUserScriptsBtn.disabled = true
  try { await checkUserScripts(true) } finally { recheckUserScriptsBtn.disabled = false }
})

// Read ahead: Safari lets a tap write the clipboard or open the share sheet
// only right away, not after waiting for storage.
let copyPrefix
const readCopyPrefix = async () => { copyPrefix = await storedCopyPrefix() }
void readCopyPrefix()
chrome.storage.onChanged.addListener((changes, area) => { if (area === "local" && "copy_prefix" in changes) void readCopyPrefix() })

async function copyLinkToClipboard(input = linkInput) {
  const text = copyText(input.value, copyPrefix)
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Without clipboard access, copy the field after putting the full text in it.
    const shown = input.value
    input.value = text
    input.select()
    try { return document.execCommand("copy") } finally { input.value = shown }
  }
}

// "Copied!" for a moment, the icon a check, then back.
function flashCopied(button = copyBtn) {
  const label = button.querySelector(".label"), use = button.querySelector("use")
  if (!label) return
  const was = label.dataset.text ??= label.textContent
  label.textContent = "Copied!"
  use?.setAttribute("href", "icons/ui.svg#check")
  button.classList.add("copied")
  clearTimeout(button.flashTimer)
  button.flashTimer = setTimeout(() => { label.textContent = label.dataset.text ?? was; use?.setAttribute("href", "icons/ui.svg#copy"); button.classList.remove("copied") }, 1500)
}

connectBtn.addEventListener("click", async () => {
  setError("")
  // Show it at once: the site access request below resolves at once when
  // already granted, but the connect itself takes a moment.
  const run = ++connectRun
  // A Connect cancelled or replaced by a newer one leaves the popup to that one.
  const over = () => run !== connectRun || run === cancelledRun
  connectingHere = true
  connectStartedAt = Date.now()
  connectBtn.disabled = true
  showConnecting(true)
  void setHero("waiting")  // the plug comes up to the socket at once
  statusDot.dataset.status = "connecting"
  statusText.textContent = connectLive.textContent = "Connecting…"
  let outcome = ""
  try {
    // Site access is optional and asked for here, on the user's click.
    // Safari's answer isn't the last word (the site may be allowed for this tab
    // or day only): there Connect tries the page itself.
    const granted = await chrome.permissions.request(siteAccess(tabUrl)).catch((e) => { if (SAFARI) return false; throw e })
    if (!granted && !SAFARI) {
      setError(outcome = "Agent Socket needs site access to drive the tab.")
      return
    }
    tabId = (await currentTab())?.id ?? null
    const res = await send({ type: "connect" })
    if (over()) return
    connectingHere = false
    if (!res?.ok) { setError(outcome = plainError(res?.error) ?? "connect failed"); return }
    await render()
    const copied = await copyLinkToClipboard()
    if (copied) flashCopied()
    copyHint.textContent = (copied ? "Link copied — paste it into your AI. " : "Paste this into your AI. ") +
      (IOS ? "Then keep this tab open in Safari: the AI waits while you are in another app. " : "") +
      "Anyone with it can drive this tab until you stop."
    outcome = `Connected. ${copyHint.textContent}`
  } catch (e) {
    if (!over()) setError(outcome = plainError(e?.message ?? String(e)))
  } finally {
    if (over()) return
    connectingHere = false
    connectStartedAt = 0
    showConnecting(false)
    connectBtn.disabled = false
    connectLive.textContent = outcome
    await refresh()
  }
})

disconnectBtn.addEventListener("click", async () => {
  // Cancel during Connect: the popup stops showing it at once, not when the relay finally answers.
  if (connectingHere) {
    cancelledRun = connectRun
    connectingHere = false
    connectStartedAt = 0
    connectBtn.disabled = false
    connectLive.textContent = "Cancelled."
  }
  await send({ type: "disconnect" })
  render()
})

copyBtn.addEventListener("click", async () => {
  if (!(await copyLinkToClipboard())) return setError("Couldn't copy; select the link and copy it.")
  flashCopied()
})

// iPhone: straight to the Mac (AirDrop), a chat app or a message.
shareBtn.hidden = !(IOS && navigator.share)
shareBtn.addEventListener("click", () => {
  navigator.share({ text: copyText(linkInput.value, copyPrefix) }).catch((e) => { if (e?.name !== "AbortError") setError("Couldn't open the share sheet; use Copy.") })
})

// Copying the new link acknowledges the change: banner, pill and badge go back to normal.
changedCopy.addEventListener("click", async () => {
  if (!(await copyLinkToClipboard(changedInput))) { setError("Couldn't copy; select the link and copy it."); return }
  await send({ type: "ack_link", via: "popup" })
  linkInput.value = changedInput.value
  flashCopied()
  copyHint.textContent = "New link copied — paste it into your AI chat. The old one no longer works."
  await render()
})

// A reload clears chrome.storage.session, so the new worker can't end the
// sessions the old one has open, and their links would keep answering for
// 24 h. Ask the old worker to end them first: "disconnect_all", or for a
// 0.5.0 worker (one session), "disconnect". Either may be unknown to it.
reloadExt.addEventListener("click", async () => {
  reloadExt.disabled = true
  for (const type of ["disconnect_all", "disconnect"]) {
    await Promise.race([send({ type }).catch(() => {}), new Promise((r) => setTimeout(r, 5000))])
  }
  chrome.runtime.reload()
})

saveRelay.addEventListener("click", async () => {
  const v = relayInput.value.trim() || ""
  await chrome.runtime.sendMessage({ type: "set_relay_base", base: v })
  saveRelay.textContent = "Saved"
  setTimeout(() => (saveRelay.textContent = "Save"), 1500)
})

saveRegistry.addEventListener("click", async () => {
  setError("")
  const res = await chrome.runtime.sendMessage({ type: "set_registry_base", base: registryInput.value.trim() })
  if (!res?.ok) { setError(res?.error ?? "could not save"); return }
  saveRegistry.textContent = "Saved"
  setTimeout(() => (saveRegistry.textContent = "Save"), 1500)
})

// A render that throws must not leave a half-drawn popup without saying so.
const refresh = () => render().catch((e) => setError(`Couldn't show this tab: ${e?.message ?? e}`))

rowWindow.addEventListener("click", async () => {
  rowWindow.disabled = true
  try {
    const res = await send({ type: "pop_out", back: rowWindow.dataset.popped === "1" })
    if (!res?.ok) setError(res?.error ?? "Couldn't move the tab")
    await refresh()
  } finally { rowWindow.disabled = false }
})
refresh()
loadSettings()
setInterval(refresh, 1000)
