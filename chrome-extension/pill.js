// In-page indicator for the bound tab: "AI has access to this tab · last: click 8s ago · 42 min left · [Stop]".
// Injected by background.js into the isolated world on connect and after each
// load. Lives in a closed shadow root, re-attaches itself if the page removes
// it, and removes itself once the tab is no longer bound. Draggable; the
// position is kept in chrome.storage.local so it stays put across loads.
// When the link changed (the old one is dead) it turns amber with
// "Link changed — paste the new link into your AI chat · [Copy link] [Stop]".
// The link is fetched from the background on the click and goes straight to
// the clipboard; it never enters the page's DOM. When the tab is on a site the
// user hasn't allowed, it says "AI paused: tab left github.com · [Allow
// mail.google.com] [Stop]". When the AI's /navigate to another site was
// refused, it says "AI wants to open mail.google.com · [Allow
// mail.google.com] [No] [Stop]"; Allow allows the site and opens the page.

;(() => {
  if (globalThis.__asPill) return globalThis.__asPill.refresh()

  const host = document.createElement("agent-socket-indicator")
  host.style.setProperty("all", "initial", "important")
  host.style.setProperty("display", "block", "important")
  const root = host.attachShadow({ mode: "closed" })
  root.innerHTML = `<style>
    .pill { position: fixed; left: 12px; bottom: 12px; z-index: 2147483647; display: flex; align-items: center; gap: 8px;
      padding: 6px 6px 6px 10px; border-radius: 999px; background: #16161a; color: #f2f2f5; border: 1px solid #f06;
      font: 12px/1.2 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; font-variant-numeric: tabular-nums; box-shadow: 0 2px 10px rgba(0,0,0,.35);
      cursor: grab; user-select: none; touch-action: none; }
    .pill.dragging { cursor: grabbing; }
    /* The status light is the Agent Socket mark: the socket with its two holes, in the state's colour. */
    .dot { width: 14px; height: 14px; flex: none; color: #f06; display: block; }
    button { font: inherit; font-weight: 600; color: #fff; background: #f06; border: 0; border-radius: 999px; padding: 4px 10px; cursor: pointer; }
    button[hidden] { display: none; }
    button:disabled { opacity: .6; cursor: default; }
    .pill.changed { border-color: #fb4; box-shadow: 0 0 0 3px rgba(255,187,68,.35), 0 2px 10px rgba(0,0,0,.35); }
    .pill.changed .dot { color: #fb4; }
    .pill.changed .text { font-weight: 600; }
    button.copy { color: #16161a; background: #fb4; }
    .left[hidden] { display: none; }
    /* What the AI says it is doing: its own words, above the bar's. */
    .say { flex: 1 1 100%; order: -1; font-size: 1.08em; line-height: 1.35; overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow-wrap: anywhere; }
    .say[hidden] { display: none; }
    .say b { color: #ff5c98; font-weight: 700; }
    .pill.saying { flex-wrap: wrap; width: min(calc(100vw - 24px), 400px); box-sizing: border-box; border-radius: 16px; padding: 9px 10px 8px 12px; }
    .pill.saying .text { flex: 1; min-width: 0; }
    .opts { flex: 1 1 100%; order: -1; display: flex; flex-wrap: wrap; gap: 6px; overflow-y: auto; }
    .opts[hidden] { display: none; }
    .opts button { flex: 1 1 auto; max-width: 100%; white-space: normal; overflow-wrap: anywhere; background: #f2f2f5; color: #16161a; }
    .pill.touch .opts button { max-width: 100%; white-space: normal; }
    /* The time gives way to Reply on a phone; the popup has it too. */
    .pill.touch.saying .left { display: none; }
    .left.soon { color: #ff5c5c; font-weight: 700; }
    .pill.paused { border-color: #8c9cff; }
    .pill.paused .dot { color: #8c9cff; }
    button.allow { color: #16161a; background: #8c9cff; }
    .pill.asking { border-color: #8c9cff; }
    .pill.asking .dot { color: #8c9cff; }
    /* One width whatever the text, so Stop stays where it is. */
    .pill.touch { width: min(calc(100vw - 24px), 420px); box-sizing: border-box; font-size: 14px; padding: 6px 6px 6px 12px; bottom: calc(12px + env(safe-area-inset-bottom, 0px)); }
    .pill.touch button { padding: 9px 14px; flex: none; max-width: 45vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .pill.touch .text { flex: 1; min-width: 0; }
    .pill.touch .left { white-space: nowrap; }
    /* Two or three buttons don't fit beside the text on a phone: give it a row. */
    .pill.touch:is(.paused, .asking, .changed) { flex-wrap: wrap; border-radius: 20px; padding: 10px 12px; }
    .pill.touch:is(.paused, .asking, .changed) .text { flex: 1 1 calc(100% - 24px); overflow-wrap: anywhere; }
    .pill.touch :is(button.allow, button.copy) { flex: 1 1 auto; max-width: none; min-width: 0; }
    button.no { color: #f2f2f5; background: transparent; box-shadow: inset 0 0 0 1px #4a4a55; }
  </style><div class="pill" role="status"><span class="say" hidden><b>AI</b><b>:</b> <span></span></span><span class="opts" hidden></span><svg class="dot" viewBox="0 0 24 24" aria-hidden="true"><title>Agent Socket</title><rect width="24" height="24" rx="7" fill="currentColor"/><circle cx="7.3" cy="12" r="2.88" fill="#16161a"/><circle cx="16.7" cy="12" r="2.88" fill="#16161a"/></svg><span class="text">AI has access to this tab</span><span class="left" hidden></span><button type="button" class="copy" data-action="copy" hidden>Copy link</button><button type="button" class="allow" data-action="allow" hidden>Allow</button><button type="button" class="no" data-action="no" hidden>No</button><button type="button" class="no" data-action="reply" hidden>Reply</button><button type="button" data-action="stop">Stop</button></div>`
  const pill = root.querySelector(".pill")
  const text = root.querySelector(".text")
  const say = root.querySelector(".say")
  const said = say.querySelector("span")
  const sayer = say.querySelector("b")
  const opts = root.querySelector(".opts")
  const reply = root.querySelector('[data-action="reply"]')
  const left = root.querySelector(".left")
  const copy = root.querySelector('[data-action="copy"]')
  const allow = root.querySelector('[data-action="allow"]')
  const no = root.querySelector('[data-action="no"]')
  const stop = root.querySelector('[data-action="stop"]')

  // ── dragging ──
  const POS_KEY = "pill_pos"
  function place(x, y) {
    fitHeight()
    const r = pill.getBoundingClientRect()
    x = Math.min(Math.max(0, x), innerWidth - r.width)
    // Inside what can be seen: below what is scrolled off the top, above what covers the bottom.
    y = Math.max(hiddenTop(), Math.min(y, innerHeight - covered() - r.height))
    Object.assign(pill.style, { left: `${x}px`, top: `${y}px`, bottom: "auto" })
    return { x, y }
  }
  // iPhone and iPad: how much of the page's bottom is out of sight (the keyboard, which the AI filling a field can open,
  // or Safari's bottom toolbar as it grows). The bar, with Stop on it, stays above whatever covers it, by any amount.
  const vv = window.visualViewport
  const covered = () => (ios && vv && vv.scale === 1 ? Math.max(0, Math.round(innerHeight - vv.offsetTop - vv.height)) : 0)
  // …and how much of its top: with the keyboard open iOS scrolls the visible part down, so a bar the person placed at
  // the top would sit above it, its first line (what the AI says) out of sight.
  const hiddenTop = () => (ios && vv && vv.scale === 1 ? Math.max(0, Math.round(vv.offsetTop)) : 0)
  // A bar taller than what can be seen (the keyboard open, a question with many long answers): its answers scroll
  // inside it, so the AI's words at the top and Stop at the bottom both stay in sight.
  function fitHeight() {
    if (opts.hidden) { if (opts.style.maxHeight) opts.style.maxHeight = ""; return }
    const room = (ios && vv && vv.scale === 1 ? vv.height : innerHeight) - 24
    const natural = pill.getBoundingClientRect().height - opts.clientHeight + opts.scrollHeight
    const want = natural > room ? `${Math.max(48, Math.floor(opts.scrollHeight - (natural - room)))}px` : ""
    if (opts.style.maxHeight !== want) opts.style.maxHeight = want
  }
  let lifted = "0 0"
  function lift() {
    const h = covered(), seen = `${h} ${hiddenTop()}`  // a change at either edge moves it
    if (drag || seen === lifted) return
    lifted = seen
    fitHeight()
    if (pill.style.top) return restore()  // the user placed it: back to that place, or as near as fits
    pill.style.bottom = h ? `${h + 12}px` : ""
  }
  // The keyboard's and the toolbar's animations don't always end with an event (2026-12-26: the bar stayed up after
  // the keyboard closed, once hidden under the toolbar): after any change, measure again until it holds still.
  let settling = null
  function settle() {
    lift()
    if (!ios) return
    clearInterval(settling)
    let last = covered(), still = 0, n = 0
    settling = setInterval(() => {
      lift()
      const h = covered()
      still = h === last ? still + 1 : 0
      last = h
      if (still >= 3 || ++n >= 20) { clearInterval(settling); settling = null }
    }, 150)
  }
  vv?.addEventListener("resize", settle)
  vv?.addEventListener("scroll", settle)
  addEventListener("resize", settle)
  addEventListener("focusin", settle, true)
  addEventListener("focusout", settle, true)
  let drag = null
  let safari = false, ios = false  // from the background
  pill.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || e.target.tagName === "BUTTON") return
    const r = pill.getBoundingClientRect()
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top }
    pill.setPointerCapture(e.pointerId)
    pill.classList.add("dragging")
  })
  pill.addEventListener("pointermove", (e) => { if (drag) place(e.clientX - drag.dx, e.clientY - drag.dy) })
  pill.addEventListener("pointerup", () => {
    if (!drag) return
    drag = null
    pill.classList.remove("dragging")
    const r = pill.getBoundingClientRect()
    chrome.storage.local.set({ [POS_KEY]: { x: r.left / innerWidth, y: r.top / innerHeight } }).catch(() => {})
  })
  function restore() {
    chrome.storage.local.get(POS_KEY).then((v) => {
      const p = v[POS_KEY]
      if (p) place(p.x * innerWidth, p.y * innerHeight)
    }).catch(() => {})
  }
  addEventListener("resize", restore)
  // The text changes length ("last: page_info 3s ago", a message above it); keep a placed pill in sight.
  const fit = new ResizeObserver(() => {
    fitHeight()
    if (!pill.style.top || drag) return
    const r = pill.getBoundingClientRect()
    if (r.right > innerWidth || r.top < hiddenTop() || r.bottom > innerHeight - covered()) place(r.left, r.top)
  })
  fit.observe(pill)

  const ago = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)}m` : `${Math.round(ms / 3_600_000)}h`)

  // ── back on the page (Safari suspends it when another app is in front) ──
  let polled = Date.now()
  const onShow = (e) => {
    if (e && !e.isTrusted) return  // the page's own script can send these too
    if (document.visibilityState !== "visible") return
    chrome.runtime.sendMessage({ type: "page_visible" }).catch(() => {})
    void keepAwake()
  }
  document.addEventListener("visibilitychange", onShow)
  addEventListener("pageshow", onShow)

  // ── screen on (iPhone, iPad) ──
  // The phone locking would suspend the tab, so hold a wake lock while the AI is
  // connected. Safari gives it only after a tap on the page: until then the text asks for one.
  let awake = null, wantAwake = false, asking = false
  async function keepAwake() {
    if (!wantAwake || awake || asking || document.visibilityState !== "visible" || !navigator.wakeLock) return
    asking = true
    try {
      const l = await navigator.wakeLock.request("screen")
      l.addEventListener("release", () => { if (awake === l) awake = null })
      if (wantAwake) awake = l
      else void l.release().catch(() => {})
    } catch {} finally { asking = false }
  }
  const onTap = (e) => { if (e.isTrusted) void keepAwake() }
  addEventListener("click", onTap, true)
  addEventListener("touchend", onTap, true)
  function letSleep() {
    wantAwake = false
    void awake?.release().catch(() => {})
    awake = null
  }

  let note = null  // { text, until }: a short message after Copy, over the usual text

  async function refresh() {
    let s
    try { s = await chrome.runtime.sendMessage({ type: "pill_state" }) } catch { return remove() }  // extension gone
    if (!s?.bound) return remove()
    // Polls stop with the page: a gap means it was suspended, with or without an event.
    if (Date.now() - polled > 5000) onShow()
    polled = Date.now()
    safari = !!s.safari
    ios = !!s.ios
    pill.classList.toggle("touch", ios)
    settle()
    if (s.ios && !wantAwake) { wantAwake = true; void keepAwake() }
    const paused = !s.linkChanged && s.paused
    const ask = !s.linkChanged && !paused && s.navAsk
    pill.classList.toggle("changed", !!s.linkChanged)
    pill.classList.toggle("paused", !!paused)
    pill.classList.toggle("asking", !!ask)
    const talking = !s.linkChanged && !paused
    const q = talking && s.ask ? s.ask : null
    const line = talking ? q?.text ?? s.note?.text ?? "" : ""
    showOptions(ask ? null : q)
    reply.hidden = !line || !!ask
    say.hidden = !line
    const name = (line && (q ?? s.note).by) || "AI"
    if (sayer.textContent !== name) sayer.textContent = name
    if (said.textContent !== line) said.textContent = line
    pill.classList.toggle("saying", !!line)
    copy.hidden = !s.linkChanged
    const want = paused?.origin ? { ...paused, kind: "origin" } : ask ? { ...ask, kind: "nav" } : null
    allow.hidden = !want
    no.hidden = !ask
    if (want) { allow.textContent = `Allow ${want.host}`; allow.dataset.origin = want.origin; allow.dataset.kind = want.kind; allow.dataset.frame = want.frame ? "1" : "" }
    left.hidden = !s.left || !!s.linkChanged || !!paused || !!ask
    left.textContent = s.left ? `· ${s.left}` : ""
    left.classList.toggle("soon", !!s.soon)
    if (note && Date.now() < note.until) { text.textContent = note.text; return }
    note = null
    if (s.linkChanged) { text.textContent = "Link changed — paste the new link into your AI chat"; return }
    if (paused) { text.textContent = paused.from ? `AI paused: tab left ${paused.from}` : "AI paused: no site allowed"; return }
    if (ask) { text.textContent = ask.frame ? `AI wants to use ${ask.host} in this page` : `AI wants to open ${ask.host}`; return }
    if (s.ios) {
      const tool = s.lastTool ? (s.lastTool.length > 14 ? `${s.lastTool.slice(0, 13)}…` : s.lastTool) : "action"
      text.textContent = s.status !== "connected" ? "AI: reconnecting…"
        : navigator.wakeLock && !awake ? "AI connected · tap the page to keep the screen on"
          : s.lastToolCallAt ? `${line ? "" : "AI: "}${tool} ${ago(Date.now() - s.lastToolCallAt)} ago` : "AI connected · keep Safari open"
      return
    }
    const state = s.status === "connected" ? "AI has access to this tab"
      : s.status === "connecting" ? "AI access: connecting…" : "AI access: reconnecting…"
    const tool = s.lastTool ? (s.lastTool.length > 24 ? `${s.lastTool.slice(0, 23)}…` : s.lastTool) : "action"
    text.textContent = state + (s.lastToolCallAt ? ` · last: ${tool} ${ago(Date.now() - s.lastToolCallAt)} ago` : " · waiting for AI")
  }

  // Allow and an answer count only for a real click on a button the page isn't covering or hiding
  // (IntersectionObserver v2 visibility), so a page can't trick the user into it.
  let allowVisible = false
  let optsVisible = false
  const seen = new IntersectionObserver((es) => {
    for (const e of es) {
      if (e.target === allow) allowVisible = e.isVisible
      else optsVisible = e.isVisible ?? true  // Safari can't tell: one tap still answers there
    }
  }, { trackVisibility: true, delay: 100 })
  seen.observe(allow)
  seen.observe(opts)
  allow.addEventListener("click", async (e) => {
    if (!e.isTrusted) return
    if (!allowVisible) {
      // Safari has no visibility check, so there the popup asks.
      const o = safari ? await chrome.runtime.sendMessage({ type: "open_popup" }).catch(() => null) : null
      note = { text: o?.ok ? "Allow it in the Agent Socket popup" : ios ? "Allow it in Safari's page menu: Agent Socket" : "Allow it from the Agent Socket toolbar icon", until: Date.now() + 6000 }
      return void refresh()
    }
    allow.disabled = true
    const nav = allow.dataset.kind === "nav"
    try {
      const r = await chrome.runtime.sendMessage({ type: nav ? "allow_nav" : "allow_origin", origin: allow.dataset.origin }).catch(() => null)
      if (r?.ok) note = { text: nav && !allow.dataset.frame ? "Allowed: opening it" : "Allowed for this session", until: Date.now() + 3000 }
    } finally {
      allow.disabled = false
      void refresh()
    }
  })

  // The AI's question: one tap answers it. A tap meant for what was there
  // before the buttons appeared doesn't count.
  let asked = null, askedAt = 0
  function showOptions(q) {
    if ((q?.id ?? null) === asked) return
    asked = q?.id ?? null
    askedAt = Date.now()
    opts.hidden = !q?.options.length
    opts.replaceChildren(...(q?.options ?? []).map((label, index) => {
      const b = document.createElement("button")
      b.type = "button"
      b.textContent = label
      b.addEventListener("click", async (e) => {
        if (!e.isTrusted || Date.now() - askedAt < 600) return
        // The popup has the same buttons.
        if (!optsVisible) return void openPopup("Answer")
        for (const x of opts.children) x.disabled = true
        const r = await chrome.runtime.sendMessage({ type: "answer", id: q.id, index }).catch(() => null)
        if (r?.ok) note = { text: `Sent: ${label}`, until: Date.now() + 3000 }
        else for (const x of opts.children) x.disabled = false
        void refresh()
      })
      return b
    }))
  }
  // Typing happens in the popup: a page can listen to its own keyboard.
  reply.addEventListener("click", (e) => { if (e.isTrusted) void openPopup("Reply") })
  async function openPopup(what) {
    const o = await chrome.runtime.sendMessage({ type: "open_popup" }).catch(() => null)
    if (!o?.ok) note = { text: `${what} in ${ios ? "Safari's page menu: Agent Socket" : "the Agent Socket popup: click its toolbar icon"}`, until: Date.now() + 6000 }
    void refresh()
  }

  no.addEventListener("click", async (e) => {
    if (!e.isTrusted) return
    no.disabled = true
    try { await chrome.runtime.sendMessage({ type: "dismiss_nav" }).catch(() => null) }
    finally { no.disabled = false; void refresh() }
  })

  // navigator.clipboard needs a secure context. On http:// pages fall back to
  // the copy command on a field in our closed shadow root, setting the data
  // in our own copy listener so a page listener can't swap it; if the page
  // stops the event before it reaches us, report failure.
  async function writeClipboard(value) {
    try { await navigator.clipboard.writeText(value); return true } catch {}
    const field = document.createElement("textarea")
    field.value = value
    field.readOnly = true
    field.style.cssText = "position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;"
    let wrote = false
    field.addEventListener("copy", (e) => {
      e.clipboardData.setData("text/plain", value)
      e.preventDefault()
      e.stopImmediatePropagation()
      wrote = true
    })
    root.append(field)
    field.select()
    let ok = false
    try { ok = document.execCommand("copy") } catch {}
    field.remove()
    return ok && wrote
  }

  copy.addEventListener("click", async (e) => {
    if (!e.isTrusted) return
    copy.disabled = true
    try {
      const r = await chrome.runtime.sendMessage({ type: "pill_link" }).catch(() => null)
      if (r?.url && await writeClipboard(r.text ?? r.url)) {
        await chrome.runtime.sendMessage({ type: "ack_link", via: "pill" }).catch(() => {})
        note = { text: "New link copied — paste it into your AI chat", until: Date.now() + 3000 }
      } else {
        // No clipboard here: the popup has the link and its own Copy.
        const o = await chrome.runtime.sendMessage({ type: "open_popup" }).catch(() => null)
        note = { text: o?.ok ? "Copy the new link in the Agent Socket popup" : ios ? "Copy the new link in Safari's page menu: Agent Socket" : "Click the Agent Socket toolbar icon to copy the new link", until: Date.now() + 6000 }
      }
    } finally {
      copy.disabled = false
      void refresh()
    }
  })

  function remove() {
    clearInterval(timer)
    letSleep()
    document.removeEventListener("visibilitychange", onShow)
    removeEventListener("pageshow", onShow)
    removeEventListener("click", onTap, true)
    removeEventListener("touchend", onTap, true)
    seen.disconnect()
    fit.disconnect()
    removeEventListener("resize", restore)
    clearInterval(settling)
    vv?.removeEventListener("resize", settle)
    vv?.removeEventListener("scroll", settle)
    removeEventListener("resize", settle)
    removeEventListener("focusin", settle, true)
    removeEventListener("focusout", settle, true)
    keep.disconnect()
    chrome.runtime.onMessage.removeListener(onMessage)
    host.remove()
    delete globalThis.__asPill
  }

  const onMessage = (m) => {
    if (m?.type === "as_pill_remove") remove()
    else if (m?.type === "as_pill_refresh") void refresh()
  }
  stop.addEventListener("click", (e) => {
    if (!e.isTrusted) return
    stop.disabled = true
    chrome.runtime.sendMessage({ type: "disconnect" }).catch(() => {})
    remove()
  })

  const keep = new MutationObserver(() => { if (!host.isConnected) document.documentElement.appendChild(host) })
  chrome.runtime.onMessage.addListener(onMessage)
  document.documentElement.appendChild(host)
  restore()
  keep.observe(document.documentElement, { childList: true })
  const timer = setInterval(refresh, 1000)
  globalThis.__asPill = { refresh }
  refresh()
})()
