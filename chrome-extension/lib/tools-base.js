// Universal toolset — works on any website.
//
// Each tool defines a `path`, `description`, `input_schema`, and a `handler`.
// Handlers receive { body } (string) and run in the SERVICE WORKER; they act
// only on the bound tab (via `getTabId`), executing code in its MAIN world.
// With a site lock (`pinTab`), code only runs in the document the lock checked.

import { normalizeLocalHost, validateProfile } from "./profiles.js"
import { SEAL_HEADER, SealError, checkSealKey } from "./sdk/index.js"
import { SAFARI } from "./platform.js"
import { STORE } from "./target.js"
import { OPTIONS_MAX, OPTION_MAX, cleanOptions } from "./talk.js"
import { NAME_SCHEMA, NOTE_MAX, cleanName, cleanNote } from "./notes.js"
import { runWithoutUserScripts } from "./page-code.js"

// ── helpers ─────────────────────────────────────────────────────────

function parseBody(body) {
  if (!body) return {}
  try { return JSON.parse(body) } catch { return { __parse_error: true, raw: body } }
}

function bad(msg, extra) {
  return { status: 400, body: { error: { code: "bad_input", message: msg, ...(extra ?? {}) } } }
}

// Reading back what a sealed /fill typed: /fill marks the field with
// data-as-sealed, and /dom_query, /get_text, /get_html, /click and /wait_for
// read such fields, anything inside them, and password fields' value
// attribute from a masked copy (view()). Each page function carries its own
// copy of view(): they run in the page, apart, and MV3 allows no eval to share it.
const MASKED = "[hidden]"

// `e.response`: a ready error response, e.g. the site lock's 403.
function runtimeError(e) {
  if (e?.response) return e.response
  if (e instanceof SealError) return { status: e.status, body: e.body }
  // The document a call was pinned to is gone: the tab navigated meanwhile.
  if (/^No document with id/.test(e?.message ?? "")) {
    return { status: 409, body: { error: { code: "page_changed", message: "The tab navigated as this call started, so nothing ran. Call again (or /page_info to see where it went)." } } }
  }
  return { status: 500, body: { error: { code: "runtime_error", message: e?.message ?? String(e) } } }
}

// SSRF / local-resource guard for AI-driven navigation. The driver is a
// remote party (the AI, via the relay), so the bound tab must not be pointed
// at the local machine, the LAN, cloud metadata, or local files. Checks the
// parsed URL's host literal only (no DNS), so it's a guardrail, not a sandbox.
function isPrivateV4([a, b]) {
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||  // CGNAT
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

function isPrivateV6(h) {
  // `new URL` has already normalized the address to hex groups.
  const [head, tail] = h.split("::")
  const hi = head ? head.split(":") : [], lo = tail ? tail.split(":") : []
  const x = (tail === undefined ? hi : [...hi, ...Array(8 - hi.length - lo.length).fill("0"), ...lo]).map((g) => parseInt(g, 16))
  const v4 = [x[6] >> 8, x[6] & 255, x[7] >> 8, x[7] & 255]
  if (x.slice(0, 5).every((g) => g === 0) && (x[5] === 0 || x[5] === 0xffff)) {
    return (x[5] === 0 && x[6] === 0) || isPrivateV4(v4)  // ::, ::1, IPv4-mapped/compatible
  }
  if (x[0] === 0x64 && x[1] === 0xff9b && x.slice(2, 6).every((g) => g === 0)) return isPrivateV4(v4)  // NAT64
  return (x[0] & 0xfe00) === 0xfc00 || (x[0] & 0xffc0) === 0xfe80  // ULA, link-local
}

function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/\.$/, "")
  if (h.startsWith("[")) return isPrivateV6(h.slice(1, -1))
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return isPrivateV4(h.split(".").map(Number))
  return !h.includes(".") || /\.(localhost|local|lan|internal|home\.arpa)$/.test(h)
}

// Returns null if safe, or an error message string if the URL must be rejected.
export function navUrlError(url) {
  let u
  try { u = new URL(url) } catch { return "invalid url" }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return `scheme ${u.protocol} not allowed (only http/https)`
  }
  if (isPrivateHost(u.hostname)) {
    return `host ${u.hostname} is local/private and not allowed`
  }
  return null
}

// Page-side wrapper for /eval and site-profile tools: runs `code` as an async
// function body with `args` in scope, races a timeout, and serializes the
// result. Resolves to { ok, value } or { __err, __stack }.
function buildPageScript(code, args, timeoutMs) {
  return `(async () => {
  function safeSerialize(v, depth) {
    if (depth == null) depth = 0;
    if (depth > 6) return "[max depth]";
    if (v === null || v === undefined) return v;
    const t = typeof v;
    if (t === "string" || t === "number" || t === "boolean") return v;
    if (t === "function") return "[Function " + (v.name || "anonymous") + "]";
    if (t === "bigint") return v.toString() + "n";
    if (typeof Element !== "undefined" && v instanceof Element) {
      return { __type: "Element", tag: v.tagName.toLowerCase(),
        id: v.id || undefined,
        classes: (typeof v.className === "string") ? v.className : undefined,
        text: (v.textContent || "").slice(0, 200) };
    }
    if ((typeof NodeList !== "undefined" && v instanceof NodeList) ||
        (typeof HTMLCollection !== "undefined" && v instanceof HTMLCollection)) {
      return Array.from(v).slice(0, 50).map(x => safeSerialize(x, depth + 1));
    }
    if (Array.isArray(v)) return v.slice(0, 200).map(x => safeSerialize(x, depth + 1));
    if (t === "object") {
      const out = {}; let i = 0;
      for (const k of Object.keys(v)) {
        if (i++ > 100) { out.__truncated = true; break; }
        try { out[k] = safeSerialize(v[k], depth + 1); } catch (_) { out[k] = "[unserializable]"; }
      }
      return out;
    }
    return String(v);
  }
  const args = ${JSON.stringify(args ?? {})};
  const __timeout = new Promise((_, rej) => setTimeout(() => rej(new Error("timeout after ${timeoutMs}ms")), ${timeoutMs}));
  const __work = (async () => {
${code}
  })();
  try {
    const value = await Promise.race([__work, __timeout]);
    return { ok: true, value: safeSerialize(value) };
  } catch (e) {
    return { __err: (e && e.message) ? e.message : String(e), __stack: e && e.stack };
  }
})()`
}

export function userScriptsAvailable() {
  // Throws when the user hasn't allowed user scripts for this extension.
  try { void chrome.userScripts.getScripts().catch(() => {}); return typeof chrome.userScripts.execute === "function" }
  catch { return false }
}

const CSP_HINT = SAFARI
  ? "This site's Content Security Policy blocks running code from /eval, and Safari has no way around it. The other tools (/page_info, /dom_query, /get_text, /get_html, /click, /fill, /wait_for, /scroll, /navigate, /screenshot) still work here: use those."
  : STORE ? "Running code in the page is off until the user allows it. Ask them to open chrome://extensions → Agent Socket → Details and turn on 'Allow User Scripts', then call again. Until then use the other tools: /page_info, /dom_query, /get_text, /get_html, /click, /fill, /wait_for, /scroll, /navigate, /screenshot."
  : "This site's Content Security Policy blocks running code without chrome.userScripts. Ask the user to enable it: chrome://extensions → Agent Socket → Details → 'Allow User Scripts' (Chrome 138+; on Chrome 135–137 turn on Developer mode instead)."

/**
 * Run `code` (see buildPageScript) in the tab's MAIN world. Primary path:
 * chrome.userScripts.execute injects the source directly, bypassing page CSP.
 * Fallback: lib/page-code.js, on pages that allow 'unsafe-eval' (not in the
 * Chrome Web Store build).
 */
async function runPageCode(target, code, args, timeoutMs) {
  const src = buildPageScript(code, args, timeoutMs)
  let r, failure
  if (userScriptsAvailable()) {
    try {
      ;[r] = await chrome.userScripts.execute({ target, world: "MAIN", js: [{ code: src }] })
      if (r?.error) return runtimeError(new Error(typeof r.error === "string" ? r.error : (r.error.message ?? "user script error")))
    } catch (e) { r = null; failure = e /* e.g. cross-origin frame — try the fallback */ }
  }
  if (!r) {
    if (!runWithoutUserScripts) {
      return failure ? runtimeError(failure) : { status: 400, body: { error: { code: "csp_blocked_enable_user_scripts", message: CSP_HINT } } }
    }
    try { r = await runWithoutUserScripts(target, src) } catch (e) { return runtimeError(e) }
    if (/unsafe-eval|Content Security Policy/i.test(r?.result?.__err ?? "")) {
      return { status: 400, body: { error: { code: "csp_blocked_enable_user_scripts", message: CSP_HINT, page_error: r.result.__err } } }
    }
  }
  const v = r?.result
  if (v && typeof v === "object" && v.__err) {
    return { status: 500, body: { error: { code: "runtime_error", message: v.__err, stack: v.__stack } } }
  }
  return v
}

// The injection target for a tool call on the bound tab: with a site lock,
// pinned to the document it allowed, so a navigation between the check and
// the injection can't hand the call another site's page.
function pageTarget(getTabId, pinTab) {
  return async () => {
    const tabId = await getTabId()
    if (!tabId) throw new Error("the connected tab is gone")
    return pinTab ? pinTab(tabId) : { tabId }
  }
}

/** Execute a function in the page's main world on the bound tab. */
async function execInPage(getTarget, fn, args) {
  const [result] = await chrome.scripting.executeScript({
    target: await getTarget(),
    world: "MAIN",
    func: fn,
    args: args ?? [],
  })
  if (!result) throw new Error("script returned no result")
  if (result.result && typeof result.result === "object" && result.result.__err) {
    const err = new Error(result.result.__err)
    err.stack = result.result.__stack
    throw err
  }
  return result.result
}

// ── tool factories: produce tool objects bound to a getTabId fn ─────

// Every built-in tool path (buildBaseTools + the registry tools). Site
// profiles can't reuse these; registry/src/rules.ts BASE_TOOL_PATHS mirrors
// this list (test/profiles.unit.mjs checks both).
export const BASE_TOOL_PATHS = new Set([
  "/say", "/notify", "/pop_out",
  "/eval", "/page_info", "/dom_query", "/click", "/fill", "/set_files", "/wait_for", "/navigate", "/scroll",
  "/get_text", "/get_html", "/screenshot", "/save_site_profile",
  "/registry_search", "/registry_get", "/registry_submit",
])

// savePendingProfile({ host, notes, tools }): stores an AI-saved profile for
// the user to Keep or Discard (background.js); resolves to a refusal response
// instead if the session may not save for that host. Site lock (optional):
// pinTab(tabId) → injection target for the tab's current document, or throws
// an error with the 403 `response`; navRefusal(url) → that response for a
// /navigate target outside the allowed sites, or null. sessionInfo() → extra
// /page_info fields. say(text, name | null, { options } | null, { notify }?) shows a message or question in the bar (and, with notify, as a system notification) → the reply.
export function buildBaseTools({ getTabId, savePendingProfile, pinTab, navRefusal, sessionInfo, say, popOut }) {
  const target = pageTarget(getTabId, pinTab)
  return [
    // ── 1. The escape hatch: raw eval ────────────────────────────────
    {
      path: "/eval",
      description:
        "Run arbitrary JavaScript in the connected tab's main world. Use this FIRST on unfamiliar sites to explore the DOM, locate selectors, and figure out what other tools you should compose. The code runs as a function body; whatever you `return` is sent back (serialized via JSON). Async: you may `return await ...`. Errors are surfaced. KEEP RESULTS SMALL — large DOM dumps are expensive; prefer targeted queries.",
      input_schema: {
        type: "object",
        required: ["code"],
        properties: {
          code: { type: "string", description: "JS body. Last expression value is NOT returned automatically — use `return`." },
          timeout_ms: { type: "integer", minimum: 100, maximum: 30000, default: 5000 },
          seal: { type: "boolean", default: false, description: "For a secret (a password, a token): the code must return a string of at most 342 bytes, and the reply is { sealed } encrypted to the public key in your x-as-seal-to header, so the secret never enters your context. Sending that header seals the result even without this flag. A failing sealed call returns only its error code. See Secrets in agents.md." },
        },
      },
      handler: async (ctx) => {
        const args = parseBody(ctx.body)
        if (typeof args.code !== "string") return bad("expected { code: string }")
        const timeoutMs = Math.min(Math.max(args.timeout_ms ?? 5000, 100), 30000)
        if (args.seal !== undefined && typeof args.seal !== "boolean") return bad("seal must be true or false")
        // A key in x-as-seal-to asks for the result sealed, with or without seal: true:
        // a forgotten flag must not send the secret in plaintext.
        const key = ctx.headers?.[SEAL_HEADER]
        const seal = args.seal === true || !!key
        try {
          // Before the code runs: a seal without a usable key would only throw its result away.
          if (seal) await checkSealKey(key)
          const r = await runPageCode(await target(), args.code, null, timeoutMs)
          if (!seal) return r
          if (!(r && typeof r === "object" && r.ok === true)) {
            // The page's own error message could quote the value: keep only the code.
            const failed = r && typeof r === "object" && typeof r.status === "number" ? r : { status: 500 }
            const code = failed.body?.error?.code ?? "runtime_error"
            return { status: failed.status, body: { error: { code, message: code === "csp_blocked_enable_user_scripts" ? CSP_HINT : "The code failed. With seal, its error message isn't returned (it could quote the secret): debug without seal, on data that isn't secret." } } }
          }
          if (typeof r.value !== "string") {
            return { status: 400, body: { error: { code: "seal_not_string", message: `With seal: true the code must return a string; it returned ${r.value === null ? "null" : Array.isArray(r.value) ? "an array" : typeof r.value}.` } } }
          }
          return { sealed: await ctx.seal(r.value) }
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 2. Page info ─────────────────────────────────────────────────
    {
      path: "/page_info",
      description: "Return basic info about the connected tab: url, title, host, viewport, scroll position, document size, doc readyState, and a short text excerpt. Cheap; safe to call first. `on_screen`: whether the person can see the page now. `frames`: pages embedded in it (a game, a payment form); call the page tools with `frame` to act inside one. Also `session_ends_at` (ISO time the user's timer ends this session, or null) and `allowed_origins` (the sites you may act on in this tab, or \"any\").",
      input_schema: { type: "object", properties: {} },
      handler: async () => {
        try {
          const info = await execInPage(target, () => ({
            url: location.href,
            host: location.host,
            title: document.title,
            readyState: document.readyState,
            on_screen: document.visibilityState === "visible",
            viewport: { w: innerWidth, h: innerHeight },
            scroll: { x: scrollX, y: scrollY },
            doc: { w: document.documentElement.scrollWidth, h: document.documentElement.scrollHeight },
            text_excerpt: (document.body?.innerText || "").slice(0, 400),
          }))
          return { ...info, ...await sessionInfo?.() }
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 3. DOM query ─────────────────────────────────────────────────
    {
      path: "/dom_query",
      description: "querySelectorAll on the page. Returns matched elements as { tag, id, classes, text (truncated), attrs }. Use `limit` (default 20) to cap output. `attrs` selects specific attributes (default: ['href','name','type','value','aria-label','role','placeholder']).",
      input_schema: {
        type: "object",
        required: ["selector"],
        properties: {
          selector: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 200, default: 20 },
          attrs: { type: "array", items: { type: "string" } },
          text_max: { type: "integer", default: 200, minimum: 0, maximum: 5000 },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        if (typeof args.selector !== "string") return bad("expected { selector: string }")
        const limit = Math.min(Math.max(args.limit ?? 20, 1), 200)
        const attrs = Array.isArray(args.attrs) ? args.attrs
          : ["href", "name", "type", "value", "aria-label", "role", "placeholder", "alt", "title"]
        const text_max = Math.min(Math.max(args.text_max ?? 200, 0), 5000)
        try {
          const result = await execInPage(target, (selector, limit, attrs, textMax, masked) => {
            // view(el): el itself, or a copy with sealed fills and password values masked.
            // Inside a sealed field (its inner <p>, say), the copy holds only the marker.
            const view = (el) => {
              const S = "[data-as-sealed]", H = "[data-as-sealed], input[type=password]"
              if (el.parentElement?.closest(S)) {
                const c = el.cloneNode(false)
                c.textContent = masked
                if (c.hasAttribute("value")) c.setAttribute("value", masked)
                return c
              }
              if (!el.matches(H) && !el.querySelector(H)) return el
              const c = el.cloneNode(true)
              for (const s of [c, ...c.querySelectorAll(H)]) {
                if (!s.matches(H)) continue
                if (s.hasAttribute("value")) s.setAttribute("value", masked)
                if (s.matches(S) && !(s instanceof HTMLInputElement)) s.textContent = masked
              }
              return c
            }
            let nodes
            try { nodes = document.querySelectorAll(selector) }
            catch (e) { return { __err: `bad selector: ${e.message}` } }
            const total = nodes.length
            const out = []
            for (let i = 0; i < Math.min(nodes.length, limit); i++) {
              const real = nodes[i]
              const n = view(real)
              const a = {}
              for (const k of attrs) { const v = n.getAttribute(k); if (v != null) a[k] = v }
              out.push({
                tag: n.tagName.toLowerCase(),
                id: n.id || undefined,
                classes: n.className && typeof n.className === "string" ? n.className : undefined,
                attrs: Object.keys(a).length ? a : undefined,
                text: ((n.textContent || "").replace(/\s+/g, " ").trim()).slice(0, textMax),
                visible: !!(real.offsetParent || real === document.body),
              })
            }
            return { total, truncated: total > limit, matches: out }
          }, [args.selector, limit, attrs, text_max, MASKED])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 4. Click ─────────────────────────────────────────────────────
    {
      path: "/click",
      description: "Click the first element matching the selector. Returns { clicked: true, tag, text } or { clicked: false, reason }. Set `nth` to click the Nth match (0-indexed).",
      input_schema: {
        type: "object",
        required: ["selector"],
        properties: {
          selector: { type: "string" },
          nth: { type: "integer", minimum: 0, default: 0 },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        if (typeof args.selector !== "string") return bad("expected { selector: string }")
        try {
          const result = await execInPage(target, (selector, nth, masked) => {
            // view(el): el itself, or a copy with sealed fills and password values masked.
            // Inside a sealed field (its inner <p>, say), the copy holds only the marker.
            const view = (el) => {
              const S = "[data-as-sealed]", H = "[data-as-sealed], input[type=password]"
              if (el.parentElement?.closest(S)) {
                const c = el.cloneNode(false)
                c.textContent = masked
                if (c.hasAttribute("value")) c.setAttribute("value", masked)
                return c
              }
              if (!el.matches(H) && !el.querySelector(H)) return el
              const c = el.cloneNode(true)
              for (const s of [c, ...c.querySelectorAll(H)]) {
                if (!s.matches(H)) continue
                if (s.hasAttribute("value")) s.setAttribute("value", masked)
                if (s.matches(S) && !(s instanceof HTMLInputElement)) s.textContent = masked
              }
              return c
            }
            const nodes = document.querySelectorAll(selector)
            if (nodes.length <= nth) return { clicked: false, reason: `only ${nodes.length} matches for selector` }
            const el = nodes[nth]
            try { el.scrollIntoView({ block: "center", behavior: "instant" }) } catch {}
            el.click()
            return {
              clicked: true,
              tag: el.tagName.toLowerCase(),
              text: (view(el).textContent || "").trim().slice(0, 80),
              url_after: location.href,
            }
          }, [args.selector, args.nth ?? 0, MASKED])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 5. Fill (input/textarea/contenteditable) ────────────────────
    {
      path: "/fill",
      description: "Fill a text input, textarea, or contenteditable. Dispatches input+change events so React/Vue see it. Replaces existing value unless append:true. For a secret, send `sealed` (sealed to GET $BASE/_as_seal_key, see Secrets in agents.md) instead of `value`: the extension types the plaintext and never returns or logs it.",
      input_schema: {
        type: "object",
        required: ["selector"],
        properties: {
          selector: { type: "string" },
          value: { type: "string", description: "The text to type. Give this or `sealed`." },
          sealed: { type: "string", description: "The text sealed to this session's key (base64 RSA-OAEP, openssl rsa_padding_mode:oaep, to the key at GET $BASE/_as_seal_key): typed as plaintext, never returned or logged." },
          append: { type: "boolean", default: false },
          submit: { type: "boolean", default: false, description: "Press Enter after filling." },
        },
      },
      handler: async (ctx) => {
        const args = parseBody(ctx.body)
        const sealed = args.sealed !== undefined
        if (typeof args.selector !== "string" || (sealed ? typeof args.sealed !== "string" || args.value !== undefined : typeof args.value !== "string")) {
          return bad("expected { selector: string, value: string } or { selector: string, sealed: string }")
        }
        try {
          const value = sealed ? await ctx.unseal(args.sealed) : args.value
          const result = await execInPage(target, (selector, value, append, submit, hideValue) => {
            const el = document.querySelector(selector)
            if (!el) return { filled: false, reason: "no match" }
            try { el.scrollIntoView({ block: "center", behavior: "instant" }) } catch {}
            try { el.focus() } catch {}
            if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
              const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")?.set
              const newVal = append ? (el.value + value) : value
              if (setter) setter.call(el, newVal); else el.value = newVal
              el.dispatchEvent(new Event("input", { bubbles: true }))
              el.dispatchEvent(new Event("change", { bubbles: true }))
            } else if (el.isContentEditable) {
              if (!append) el.textContent = ""
              document.execCommand?.("insertText", false, value)
              if (el.textContent !== (append ? (el.textContent) : value) && !append) el.textContent = value
              el.dispatchEvent(new Event("input", { bubbles: true }))
            } else {
              return { filled: false, reason: `element is not editable: ${el.tagName}` }
            }
            if (submit) {
              const ev = new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true })
              el.dispatchEvent(ev)
              if (el.form) { try { el.form.requestSubmit ? el.form.requestSubmit() : el.form.submit() } catch {} }
            }
            // Marks a sealed fill so the read tools mask it; a plain fill unmarks.
            if (hideValue) el.setAttribute("data-as-sealed", ""); else el.removeAttribute("data-as-sealed")
            const filled = { filled: true, tag: el.tagName.toLowerCase(), input_type: el instanceof HTMLInputElement ? el.type : null }
            // A sealed value never comes back.
            return hideValue ? { ...filled, sealed: true } : { ...filled, value_now: el.value ?? el.textContent }
          }, [args.selector, value, !!args.append, !!args.submit, sealed])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 5b. Files into an upload box (input type=file, or a drop zone) ─
    // The extension's own function sets them, so it works where /eval can't (Safari, Trusted Types, a strict CSP).
    // The files come with the call; the extension fetches nothing.
    {
      path: "/set_files",
      description: "Put files into a file input (<input type=file>) or drop them on a drop zone, as if the user picked or dragged them: `files: [{ name, type, data }]`, `data` the file's bytes as base64. The page gets input+change (or dragenter, dragover and drop). A styled upload button usually hides an <input type=file>: find it with /dom_query. One call takes at most 1 MiB in all (about 750 KB of files); for more, send them in several calls with `append: true`, which keeps the files already in the input. Write the JSON body to a file and send it with `curl -d @body.json` (or client.sh's @file): base64 is too long for a command-line argument. The input's `accept` isn't enforced. Inputs inside a shadow root aren't reached. A drop reply's `taken: false` means the page ignored the drop. On a page that uploads as soon as files are picked, `append` uploads the earlier files again.",
      input_schema: {
        type: "object",
        required: ["selector", "files"],
        properties: {
          selector: { type: "string", description: "The <input type=file>, or the drop zone's element." },
          files: {
            type: "array", minItems: 1, maxItems: 20,
            items: {
              type: "object", required: ["name", "data"],
              properties: {
                name: { type: "string", description: "File name, e.g. shot-1.png" },
                type: { type: "string", description: "MIME type, e.g. image/png (default application/octet-stream)" },
                data: { type: "string", description: "The file's contents, base64." },
              },
            },
          },
          append: { type: "boolean", default: false, description: "Keep the files already in the input and add these." },
          drop: { type: "boolean", default: false, description: "Drop them on the element (drag-and-drop events) instead of setting a file input." },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        const files = args.files
        const ok = typeof args.selector === "string" && Array.isArray(files) && files.length >= 1 && files.length <= 20
          && files.every((f) => f && typeof f.name === "string" && f.name.length > 0 && f.name.length <= 255 && typeof f.data === "string" && (f.type === undefined || typeof f.type === "string"))
        if (!ok) return bad("expected { selector: string, files: [{ name: string, type?: string, data: base64 string }] } (1 to 20 files)")
        // Base64, checked here (linear: whitespace dropped, URL-safe -_ accepted, padding optional) so the page only
        // ever gets data it can decode.
        const norm = (d) => {
          const s = d.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/").replace(/=+$/, "")
          if (!/^[A-Za-z0-9+/]*$/.test(s) || s.length % 4 === 1) return null
          const padded = s + "=".repeat((4 - (s.length % 4)) % 4)
          try { atob(padded) } catch { return null }
          return padded
        }
        const data = files.map((f) => norm(f.data))
        const bad64 = files.find((f, i) => data[i] === null)
        if (bad64) return bad(`not base64: the data of ${bad64.name}`)
        try {
          return await execInPage(target, (selector, files, append, drop) => {
           try {
            const el = document.querySelector(selector)
            if (!el) return { set: false, reason: "no match" }
            const dt = new DataTransfer()
            const isInput = el instanceof HTMLInputElement && el.type === "file"
            if (isInput && append && !drop) for (const f of el.files ?? []) dt.items.add(f)
            for (const f of files) {
              const bin = atob(f.data.replace(/\s+/g, ""))
              const bytes = new Uint8Array(bin.length)
              for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
              dt.items.add(new File([bytes], f.name, { type: f.type || "application/octet-stream", lastModified: Date.now() }))
            }
            const list = (fl) => [...fl].map((f) => ({ name: f.name, type: f.type, size: f.size }))
            try { el.scrollIntoView({ block: "center", behavior: "instant" }) } catch {}
            if (isInput && !drop) {
              if (el.disabled) return { set: false, reason: "the input is disabled" }
              if (!el.multiple && dt.files.length > 1) return { set: false, reason: `this input takes one file (got ${dt.files.length})` }
              el.files = dt.files
              // What was set: some pages read the files on change and empty the input at once.
              const set = list(dt.files)
              el.dispatchEvent(new Event("input", { bubbles: true }))
              el.dispatchEvent(new Event("change", { bubbles: true }))
              return { set: true, tag: "input", files: set }
            }
            const ev = (type) => new DragEvent(type, { bubbles: true, cancelable: true, composed: true, dataTransfer: dt })
            el.dispatchEvent(ev("dragenter"))
            el.dispatchEvent(ev("dragover"))
            const dropped = ev("drop")
            el.dispatchEvent(dropped)
            // A page that takes the drop calls preventDefault on it.
            return { dropped: true, tag: el.tagName.toLowerCase(), taken: dropped.defaultPrevented, files: list(dt.files) }
           } catch (e) { return { __err: (e && e.message) ? e.message : String(e), __stack: e && e.stack } }
          }, [args.selector, files.map((f, i) => ({ name: f.name, type: f.type, data: data[i] })), !!args.append, !!args.drop])
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 6. Wait for selector ────────────────────────────────────────
    {
      path: "/wait_for",
      description: "Poll for a CSS selector to appear (or disappear if `absent:true`). Returns when found or timeout (default 5s).",
      input_schema: {
        type: "object",
        required: ["selector"],
        properties: {
          selector: { type: "string" },
          timeout_ms: { type: "integer", minimum: 100, maximum: 30000, default: 5000 },
          absent: { type: "boolean", default: false },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        if (typeof args.selector !== "string") return bad("expected { selector: string }")
        const timeoutMs = Math.min(Math.max(args.timeout_ms ?? 5000, 100), 30000)
        const absent = !!args.absent
        try {
          const result = await execInPage(target, async (selector, timeoutMs, absent, masked) => {
            // view(el): el itself, or a copy with sealed fills and password values masked.
            // Inside a sealed field (its inner <p>, say), the copy holds only the marker.
            const view = (el) => {
              const S = "[data-as-sealed]", H = "[data-as-sealed], input[type=password]"
              if (el.parentElement?.closest(S)) {
                const c = el.cloneNode(false)
                c.textContent = masked
                if (c.hasAttribute("value")) c.setAttribute("value", masked)
                return c
              }
              if (!el.matches(H) && !el.querySelector(H)) return el
              const c = el.cloneNode(true)
              for (const s of [c, ...c.querySelectorAll(H)]) {
                if (!s.matches(H)) continue
                if (s.hasAttribute("value")) s.setAttribute("value", masked)
                if (s.matches(S) && !(s instanceof HTMLInputElement)) s.textContent = masked
              }
              return c
            }
            const deadline = Date.now() + timeoutMs
            while (Date.now() < deadline) {
              const el = document.querySelector(selector)
              if ((absent && !el) || (!absent && el)) {
                return {
                  found: !absent,
                  elapsed_ms: timeoutMs - (deadline - Date.now()),
                  text: el ? (view(el).textContent || "").trim().slice(0, 200) : null,
                }
              }
              await new Promise((r) => setTimeout(r, 50))
            }
            return { found: !absent ? false : true, timed_out: true, elapsed_ms: timeoutMs }
          }, [args.selector, timeoutMs, absent, MASKED])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 7. Navigate ─────────────────────────────────────────────────
    {
      path: "/navigate",
      description: "Navigate the connected tab to an http(s) URL. If `wait_load` is true (default), waits for the `load` event before returning. Refuses sites the user hasn't allowed for this session (403 origin_not_allowed; see `allowed_origins` in /page_info); the user then sees a one-click Allow that opens the URL, so ask them to click it and check /page_info. Also refuses local/private-network hosts (localhost, private/link-local/CGNAT IPs, single-label and .local/.lan/.internal names) by URL only — no DNS check; that part is a guardrail, not a sandbox.",
      input_schema: {
        type: "object",
        required: ["url"],
        properties: {
          url: { type: "string" },
          wait_load: { type: "boolean", default: true },
          timeout_ms: { type: "integer", minimum: 100, maximum: 60000, default: 15000 },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        if (typeof args.url !== "string") return bad("expected { url: string }")
        const urlErr = navUrlError(args.url)
        if (urlErr) return bad(urlErr)
        const refused = navRefusal?.(args.url)
        if (refused) return refused
        const wait = args.wait_load !== false
        const timeoutMs = Math.min(Math.max(args.timeout_ms ?? 15000, 100), 60000)
        const tabId = await getTabId()
        if (!tabId) return runtimeError(new Error("the connected tab is gone"))
        await chrome.tabs.update(tabId, { url: args.url })
        if (!wait) return { navigated: true }
        // Wait for tab status = complete
        const ok = await new Promise((resolve) => {
          const timer = setTimeout(() => { chrome.tabs.onUpdated.removeListener(listener); resolve(false) }, timeoutMs)
          const listener = (id, info) => {
            if (id === tabId && info.status === "complete") {
              clearTimeout(timer); chrome.tabs.onUpdated.removeListener(listener); resolve(true)
            }
          }
          chrome.tabs.onUpdated.addListener(listener)
        })
        const tab = await chrome.tabs.get(tabId).catch(() => null)
        return { navigated: true, loaded: ok, url: tab?.url, title: tab?.title }
      },
    },

    // ── 8. Scroll ───────────────────────────────────────────────────
    {
      path: "/scroll",
      description: "Scroll the page. Either to a selector (scrollIntoView) or by absolute pixels (x, y), or by relative pixels (dx, dy).",
      input_schema: {
        type: "object",
        properties: {
          selector: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
          dx: { type: "number" },
          dy: { type: "number" },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        try {
          const result = await execInPage(target, (a) => {
            if (a.selector) {
              const el = document.querySelector(a.selector)
              if (!el) return { scrolled: false, reason: "no match" }
              el.scrollIntoView({ block: "center", behavior: "instant" })
              return { scrolled: true, mode: "into_view" }
            }
            if (typeof a.x === "number" || typeof a.y === "number") {
              window.scrollTo({ left: a.x ?? scrollX, top: a.y ?? scrollY, behavior: "instant" })
              return { scrolled: true, mode: "absolute", scroll: { x: scrollX, y: scrollY } }
            }
            if (typeof a.dx === "number" || typeof a.dy === "number") {
              window.scrollBy({ left: a.dx ?? 0, top: a.dy ?? 0, behavior: "instant" })
              return { scrolled: true, mode: "relative", scroll: { x: scrollX, y: scrollY } }
            }
            return { scrolled: false, reason: "no selector/x/y/dx/dy given" }
          }, [args])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 9. Get text ─────────────────────────────────────────────────
    {
      path: "/get_text",
      description: "Get the textContent of the page or a selector. Default is the whole document body (truncated to 4000 chars). Use `selector` for a region.",
      input_schema: {
        type: "object",
        properties: {
          selector: { type: "string" },
          max: { type: "integer", default: 4000, minimum: 1, maximum: 200000 },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        const max = Math.min(Math.max(args.max ?? 4000, 1), 200000)
        try {
          const result = await execInPage(target, (selector, max, masked) => {
            const root = selector ? document.querySelector(selector) : document.body
            if (!root) return { text: null, reason: "no match" }
            // view(el): el itself, or a copy with sealed fills and password values masked.
            // Inside a sealed field (its inner <p>, say), the copy holds only the marker.
            const view = (el) => {
              const S = "[data-as-sealed]", H = "[data-as-sealed], input[type=password]"
              if (el.parentElement?.closest(S)) {
                const c = el.cloneNode(false)
                c.textContent = masked
                if (c.hasAttribute("value")) c.setAttribute("value", masked)
                return c
              }
              if (!el.matches(H) && !el.querySelector(H)) return el
              const c = el.cloneNode(true)
              for (const s of [c, ...c.querySelectorAll(H)]) {
                if (!s.matches(H)) continue
                if (s.hasAttribute("value")) s.setAttribute("value", masked)
                if (s.matches(S) && !(s instanceof HTMLInputElement)) s.textContent = masked
              }
              return c
            }
            // A copy has no layout, so its innerText is its textContent (script source, hidden text, no line
            // breaks): copy only when a sealed field is involved. A password field has no text to hide here.
            const sealed = "[data-as-sealed]"
            const from = root.closest(sealed) || root.querySelector(sealed) ? view(root) : root
            const text = (from.innerText || from.textContent || "").replace(/\n{3,}/g, "\n\n")
            return { text: text.slice(0, max), truncated: text.length > max, length: text.length }
          }, [args.selector ?? null, max, MASKED])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 10. Get HTML ────────────────────────────────────────────────
    {
      path: "/get_html",
      description: "Return outerHTML of a selector (or document.documentElement). Truncated by default. Useful to find selectors when /dom_query isn't enough.",
      input_schema: {
        type: "object",
        properties: {
          selector: { type: "string" },
          max: { type: "integer", default: 8000, minimum: 1, maximum: 200000 },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        const max = Math.min(Math.max(args.max ?? 8000, 1), 200000)
        try {
          const result = await execInPage(target, (selector, max, masked) => {
            const root = selector ? document.querySelector(selector) : document.documentElement
            if (!root) return { html: null, reason: "no match" }
            // view(el): el itself, or a copy with sealed fills and password values masked.
            // Inside a sealed field (its inner <p>, say), the copy holds only the marker.
            const view = (el) => {
              const S = "[data-as-sealed]", H = "[data-as-sealed], input[type=password]"
              if (el.parentElement?.closest(S)) {
                const c = el.cloneNode(false)
                c.textContent = masked
                if (c.hasAttribute("value")) c.setAttribute("value", masked)
                return c
              }
              if (!el.matches(H) && !el.querySelector(H)) return el
              const c = el.cloneNode(true)
              for (const s of [c, ...c.querySelectorAll(H)]) {
                if (!s.matches(H)) continue
                if (s.hasAttribute("value")) s.setAttribute("value", masked)
                if (s.matches(S) && !(s instanceof HTMLInputElement)) s.textContent = masked
              }
              return c
            }
            const h = view(root).outerHTML
            return { html: h.slice(0, max), truncated: h.length > max, length: h.length }
          }, [args.selector ?? null, max, MASKED])
          return result
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── 11. Screenshot ──────────────────────────────────────────────
    {
      path: "/screenshot",
      description: "Capture the connected tab's visible viewport as a data URL: JPEG (quality 80) at most 1600 px wide by default. Options: format png|jpeg, quality 1-100 (jpeg), max_width in image pixels, scale 0.1-1. The capture is in device pixels (a 1920-wide window on a 2x screen is 3840 px), and the image is shrunk further if needed so the reply stays small. Only works while the connected tab is the selected tab of its window (409 tab_not_visible otherwise).",
      input_schema: {
        type: "object",
        properties: {
          format: { enum: ["jpeg", "png"], default: "jpeg" },
          quality: { type: "integer", minimum: 1, maximum: 100, default: 80 },
          max_width: { type: "integer", minimum: 64, maximum: 8192, default: 1600 },
          scale: { type: "number", exclusiveMinimum: 0, maximum: 1 },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        const tabId = await getTabId()
        if (!tabId) return runtimeError(new Error("the connected tab is gone"))
        // captureVisibleTab grabs whatever tab is in front of the window, so
        // only capture while that is the bound tab (checked again after).
        const notVisible = { status: 409, body: { error: { code: "tab_not_visible", message: "The connected tab is not the selected tab of its window, so it can't be captured. Ask the user to switch to it." } } }
        const tab = await chrome.tabs.get(tabId)
        if (!tab.active) return notVisible
        // iPhone: the tab stays "selected" with another app in front, and the capture is blank.
        const away = SAFARI && await execInPage(target, () => document.visibilityState === "hidden").catch((e) => e)
        if (away instanceof Error) return runtimeError(away)
        if (away) return { status: 409, body: { error: { code: "tab_not_visible", message: "The page isn't on screen (another app or tab is in front), so it can't be captured. Ask the user to go back to it." } } }
        try {
          const captured = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" })
          if (!(await chrome.tabs.get(tabId)).active) return notVisible
          if (pinTab) await pinTab(tabId)  // still on an allowed site
          return await encodeShot(captured, args)
        } catch (e) { return runtimeError(e) }
      },
    },

    // ── Say or ask the person at the page ───────────────────────────
    {
      path: "/say",
      description: `Say something to the person at the page, in the Agent Socket bar: that you're done, stuck, or what you need. With \`options\` they answer with one tap; with \`wait: true\` they type. The answer is this call's result: { answer } (or { answer: null, skipped: true }), after a 202 while they think. To explain a step, put \`note\` on its call instead. At most ${NOTE_MAX} characters, no secrets.`,
      input_schema: {
        type: "object", required: ["text"],
        properties: {
          text: { type: "string", maxLength: NOTE_MAX },
          options: { type: "array", minItems: 2, maxItems: OPTIONS_MAX, items: { type: "string", maxLength: OPTION_MAX }, description: "Makes it a question with these buttons. They can still type something else." },
          wait: { type: "boolean", default: false, description: "Wait for a typed answer (options wait by themselves)." },
          by: NAME_SCHEMA,
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        const text = cleanNote(args?.text)
        if (!text) return bad("expected { text: string }")
        const { options, error } = cleanOptions(args.options)
        if (error) return bad(error)
        return say(text, cleanName(args.by), options.length || args.wait === true ? { options } : null)
      },
    },
    // Safari web extensions have no notifications API.
    ...(SAFARI ? [] : [{
      path: "/notify",
      description: `Like /say, and it also shows a system notification, so the person sees it when they're away from the tab or in another app: that you're done, stuck, or need them. Clicking it brings the tab forward; with two \`options\` they can answer from the notification's buttons (with more, a click opens the tab to answer there). Off until the person turns on notifications in the extension: then it answers 409 \`notifications_off\` and shows nothing, so use /say or write in the chat. At most ${NOTE_MAX} characters, no secrets.`,
      input_schema: {
        type: "object", required: ["text"],
        properties: {
          text: { type: "string", maxLength: NOTE_MAX },
          options: { type: "array", minItems: 2, maxItems: OPTIONS_MAX, items: { type: "string", maxLength: OPTION_MAX }, description: "Makes it a question with these buttons. They can still type something else." },
          wait: { type: "boolean", default: false, description: "Wait for a typed answer (options wait by themselves)." },
          by: NAME_SCHEMA,
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        const text = cleanNote(args?.text)
        if (!text) return bad("expected { text: string }")
        const { options, error } = cleanOptions(args.options)
        if (error) return bad(error)
        return say(text, cleanName(args.by), options.length || args.wait === true ? { options } : null, { notify: true })
      },
    }]),

    // Safari has no windows to move a tab into.
    ...(SAFARI ? [] : [{
      path: "/pop_out",
      description: "Move this tab into its own small window at the edge of the screen, without reloading. There it is its window's front tab, so the person switching tabs elsewhere doesn't pause it (rendering, timers, video), as long as part of that window stays in sight: a window that is fully covered or minimized can still be slowed; ask the person to keep a corner of it visible. For long work in the page; you may do it on your own when `on_screen` is false and the person is away. `width` and `height` size the window (the page's viewport changes with it). `{\"back\": true}` puts the tab back where it was. The person can do both from the extension. Result: { popped, window: { width, height } }.",
      input_schema: {
        type: "object",
        properties: {
          width: { type: "integer", minimum: 320, maximum: 10000, description: "Window width in px (default 520)." },
          height: { type: "integer", minimum: 240, maximum: 10000, description: "Window height in px (default 420)." },
          back: { type: "boolean", default: false, description: "Put the tab back in the window it came from." },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body) ?? {}
        for (const k of ["width", "height"]) if (args[k] != null && (!Number.isInteger(args[k]) || args[k] < 1 || args[k] > 10000)) return bad(`${k} must be a whole number of px, up to 10000`)
        if (args.back != null && typeof args.back !== "boolean") return bad("back must be true or false")
        return popOut({ width: args.width, height: args.height, back: args.back === true })
      },
    }]),

    // ── 12. Save profile (pending until the user keeps it) ──────────
    {
      path: "/save_site_profile",
      description: STORE ? "Save tools you built for a site on the user's computer. Explore with /eval first, then save here. The save is PENDING: the extension popup shows it to the user with their code and Keep / Discard, and nothing loads until they click Keep. Once kept for this tab's host, the tools appear in tools.json on this same URL (re-fetch it) and on later connections. They run through Chrome's user scripts, like /eval. A save replaces any earlier profile for that host, so include every tool you want." : "Save tools you built for a site on the user's computer. Workflow: check /registry_search and /registry_get first; explore with /eval; then save here. The save is PENDING: the extension popup shows it to the user with Keep / Discard, and nothing loads until they click Keep. Once kept for this tab's host, the tools appear in tools.json on this same URL (re-fetch it) and on later connections; local tools replace registry tools with the same path. A save replaces any earlier local profile for that host, so include every tool you want. To share with everyone, also call /registry_submit.",
      input_schema: {
        type: "object",
        required: ["tools"],
        properties: {
          host: { type: "string", description: "Hostname, optionally with port, e.g. 'github.com' or 'localhost:3000'. Defaults to the connected tab's host (location.host)." },
          tools: {
            type: "array",
            maxItems: 50,
            items: {
              type: "object",
              required: ["path", "description", "code"],
              properties: {
                method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"], default: "POST" },
                path: { type: "string", description: "URL path starting with /. Can't reuse a built-in tool's path." },
                description: { type: "string" },
                input_schema: { type: "object", description: "JSON Schema of the body; the code sees it as `args`." },
                code: { type: "string", description: "JS function body run in the page's main world. Use args.<param>; `return` the result." },
              },
            },
          },
          notes: { type: "string", description: "Optional markdown notes about the site, shown in agents.md." },
        },
      },
      handler: async ({ body }) => {
        const args = parseBody(body)
        if (!args || args.__parse_error) return bad("body must be JSON: { host?, notes?, tools: [...] }")
        let host = args.host
        if (host === undefined) {
          const tabId = await getTabId()
          const tab = tabId ? await chrome.tabs.get(tabId).catch(() => null) : null
          try { host = new URL(tab?.url).host } catch { host = null }
        }
        const key = normalizeLocalHost(host)
        if (!key) return bad("host must be a hostname, optionally with a port (e.g. 'github.com', 'localhost:3000')")
        const v = validateProfile({ notes: args.notes, tools: args.tools }, BASE_TOOL_PATHS)
        if (!v.ok) return bad("profile failed validation; nothing was saved", { issues: v.issues.slice(0, 50) })
        if (!v.tools.length) return bad("expected at least one tool")
        const refused = await savePendingProfile({ host: key, notes: v.notes, tools: v.tools })
        if (refused) return refused
        return {
          saved: true,
          status: "pending_user_approval",
          host: key,
          tool_count: v.tools.length,
          message: "Saved as pending. Ask the user to click Keep in the Agent Socket popup; after that the tools appear in tools.json on this same URL (re-fetch it)." + (STORE ? "" : " To share them with everyone, call /registry_submit."),
        }
      },
    },
  ]
}

// ── Site-specific tool factory ──────────────────────────────────────────
// A site profile tool is { path, description, input_schema, code }. The code
// is a JS body executed in the page main world. `args` is the parsed body
// (object). Whatever it `return`s becomes the response body.

export function buildSiteTools(profile, getTabId, pinTab) {
  if (!profile || !Array.isArray(profile.tools)) return []
  const target = pageTarget(getTabId, pinTab)
  return profile.tools.map((t) => ({
    method: t.method,
    path: t.path,
    description: t.description,
    input_schema: t.input_schema,
    handler: async ({ body }) => {
      try { return await runPageCode(await target(), t.code, parseBody(body), 30000) } catch (e) { return runtimeError(e) }
    },
  }))
}

// ── screenshot encoding ─────────────────────────────────────────────
// A reply goes to the agent as one WebSocket message, which the relay caps at
// 4 MiB; a full-size PNG of a detailed WebGL canvas easily passes that. The
// capture is re-encoded at the asked size and format, then made smaller
// (narrower, and for JPEG lower quality) until it fits SHOT_MAX_CHARS.
export const SHOT_MAX_CHARS = 2.5 * 1024 * 1024
export async function encodeShot(capturedDataUrl, args = {}) {
  const format = args.format === "png" ? "png" : "jpeg"
  // The schema's ranges, enforced: numbers sent as strings are read, others fall back to the defaults.
  const num = (v) => (typeof v === "string" && v.trim() !== "" ? Number(v) : v)
  const clampInt = (v, lo, hi, dflt) => { v = num(v); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : dflt }
  let quality = clampInt(args.quality, 1, 100, 80)
  const maxWidth = clampInt(args.max_width, 64, 8192, 1600)
  const scale = num(args.scale)
  const bmp = await createImageBitmap(await (await fetch(capturedDataUrl)).blob())
  try {
    const srcW = bmp.width, srcH = bmp.height
    let width = srcW
    if (Number.isFinite(scale) && scale > 0 && scale < 1) width = srcW * scale
    width = Math.max(1, Math.round(Math.min(width, maxWidth)))
    let shrunk = false
    for (let i = 0; i < 12; i++) {
      const height = Math.max(1, Math.round(srcH * width / srcW))
      const canvas = new OffscreenCanvas(width, height)
      const ctx = canvas.getContext("2d")
      if (format === "jpeg") { ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, width, height) }
      ctx.drawImage(bmp, 0, 0, width, height)
      const blob = await canvas.convertToBlob({ type: `image/${format}`, ...(format === "jpeg" ? { quality: quality / 100 } : {}) })
      const dataUrl = `data:image/${format};base64,${await base64(blob)}`
      if (dataUrl.length <= SHOT_MAX_CHARS || width <= 320) {
        const out = { data_url: dataUrl, format, width, height, bytes: dataUrl.length, captured: { width: srcW, height: srcH } }
        if (shrunk) out.note = `shrunk to fit the reply limit (${Math.round(SHOT_MAX_CHARS / 1024 / 1024 * 10) / 10} MB): ask for a smaller max_width or jpeg to control it`
        return out
      }
      shrunk = true
      if (format === "jpeg" && quality > 50) quality = Math.max(50, quality - 15)
      else width = Math.max(1, Math.round(width * 0.75))
    }
    return { status: 413, body: { error: { code: "result_too_large", message: "The screenshot didn't fit the reply limit even shrunk; ask for a smaller max_width." } } }
  } finally {
    bmp.close?.()  // a full-size capture is tens of MB in the worker
  }
}
async function base64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let s = ""
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000))
  return btoa(s)
}
