// A fake claude.ai chat for app mode (71): a top page that speaks the MCP Apps
// host side over postMessage, and in it the app's frame on the page origin
// claude.ai would give it (<hash>.claudemcpcontent.com, from the connector
// URL), with the CSP from the resource's _meta.ui.csp. Like claude.ai, that
// frame is a small proxy whose srcdoc child is the loader HTML. Both pages are
// served by request interception, and so are the frames' requests to the relay
// and the app host on 127.0.0.1 (local, below); anything else goes to the network.
//
// In the top page, window.H holds what the host saw and lets the test act:
//   H.context          the host context sent with ui/initialize (and changed by mode requests)
//   H.grant            whether ui/request-display-mode is granted (default true)
//   H.grantDelay       ms before answering a mode request
//   H.sizes            size-changed notifications, each with the display mode at the time
//   H.messages         ui/message params; H.modelContext the last ui/update-model-context params
//   H.links            ui/open-link params; H.refuseLinks: answer them {isError: true} (the person or the host refused)
//   H.modeRequests     the modes asked for
//   H.call(method, params) → the app's JSON-RPC answer (tools/list, tools/call, ui/resource-teardown)
//   H.setMode(mode)    the host changes the display mode itself (e.g. back to the chat)

const TOP = "https://claude.test/chat"

function topHtml(frameUrl, context, toolResult, caps) {
  return `<!doctype html><html><body style="margin:0">
<iframe id="f" src="${frameUrl}" style="border:0;width:${context.containerDimensions.width}px;height:200px"></iframe>
<script>
const frame = document.getElementById('f')
const H = window.H = { context: ${JSON.stringify(context)}, toolResult: ${JSON.stringify(toolResult)}, grant: true, grantDelay: 0,
  sizes: [], messages: [], modeRequests: [], modelContext: null, initialized: false, pending: {}, nextId: 1000, log: [], links: [], refuseLinks: false }
const send = (m) => frame.contentWindow.postMessage(m, '*')
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
H.call = (method, params) => new Promise((r) => { const id = H.nextId++; H.pending[id] = r; send({ jsonrpc: '2.0', id, method, params }) })
H.setMode = (mode) => { H.context.displayMode = mode; frame.style.height = mode === 'fullscreen' ? '900px' : '200px'; send({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: mode } }) }
addEventListener('message', async (e) => {
  if (e.source !== frame.contentWindow) return
  const m = e.data
  H.log.push(m.method || ('reply ' + m.id))
  if (m.method && m.id !== undefined) {
    if (m.method === 'ui/initialize') return reply(m.id, { protocolVersion: '2026-01-26', hostInfo: { name: 'fake-claude', version: '0' },
      hostCapabilities: ${JSON.stringify(caps)}, hostContext: H.context })
    if (m.method === 'ui/request-display-mode') {
      H.modeRequests.push(m.params.mode)
      await new Promise((r) => setTimeout(r, H.grantDelay))
      if (H.grant && H.context.availableDisplayModes.includes(m.params.mode)) {
        H.context.displayMode = m.params.mode
        frame.style.height = m.params.mode === 'fullscreen' ? '900px' : '200px'
        reply(m.id, { mode: m.params.mode })
        send({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: m.params.mode } })
      } else reply(m.id, { mode: H.context.displayMode })
      return
    }
    if (m.method === 'ui/message') { H.messages.push(m.params); return reply(m.id, {}) }
    if (m.method === 'ui/open-link') {
      H.links.push(m.params)
      // The spec's McpUiOpenLinkResult: a refusal is a result with isError, not a JSON-RPC error.
      return reply(m.id, H.refuseLinks ? { isError: true } : {})
    }
    if (m.method === 'ui/update-model-context') { H.modelContext = m.params; return reply(m.id, {}) }
    return send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'not here' } })
  }
  if (m.id !== undefined) { const p = H.pending[m.id]; delete H.pending[m.id]; if (p) p(m); return }
  if (m.method === 'ui/notifications/initialized') {
    H.initialized = true
    send({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: H.toolResult })
  }
  if (m.method === 'ui/notifications/size-changed') {
    H.sizes.push({ ...m.params, mode: H.context.displayMode })
    if (H.context.displayMode !== 'fullscreen') frame.style.height = m.params.height + 'px'
  }
})
</script></body></html>`
}

function proxyHtml(loader) {
  const esc = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;")
  return `<!doctype html><html><body style="margin:0">
<iframe id="inner" sandbox="allow-scripts allow-same-origin allow-forms allow-popups" style="border:0;display:block;width:100%;height:100vh" srcdoc="${esc(loader)}"></iframe>
<script>
const inner = document.getElementById('inner')
addEventListener('message', (e) => {
  if (e.source === inner.contentWindow) parent.postMessage(e.data, '*')
  else if (e.source === parent) inner.contentWindow.postMessage(e.data, '*')
})
</script></body></html>`
}

// The CSP a host would build from _meta.ui.csp.
function cspHeader(csp) {
  const res = (csp.resourceDomains ?? []).join(" ")
  return [`default-src 'none'`, `script-src 'unsafe-inline' ${res}`, `style-src 'unsafe-inline' ${res}`, `img-src data: ${res}`, `font-src ${res}`,
    `connect-src ${(csp.connectDomains ?? []).join(" ")}`].join("; ")
}

/**
 * Opens the fake chat in a new tab of `browser` with the app's resource
 * (resources/read's contents[0]) and the open tool's result. caps: the host
 * capabilities ui/initialize answers (default: message, updateModelContext,
 * openLinks). via: {hosts, send}: requests to http://<one of hosts>/ go through
 * send (viaHost: a connector hostname on the local relay). Returns {page,
 * appFrame(), H(fn, ...args), failNext(re), errors}; failNext answers the next
 * request to a URL matching re with 503; errors collects console errors, CSP
 * violations and failed requests (with their URL) from every frame.
 */
export const HOST_CAPS = { message: { text: {} }, updateModelContext: { text: {} }, openLinks: {} }

export async function openFakeHost(browser, { resource, toolResult, context, caps = HOST_CAPS, via }) {
  let failOnce = null
  const page = await browser.newPage()
  const errors = []
  page.on("console", (m) => { if (m.type() === "error" || /Content Security Policy|Refused to/.test(m.text())) errors.push(m.text()) })
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`))
  // Which URL failed: the console only says "Failed to load resource".
  page.on("response", (r) => { if (r.status() >= 400) errors.push(`HTTP ${r.status()} ${r.url()}`) })
  page.on("requestfailed", (r) => errors.push(`failed: ${r.url()} ${r.failure()?.errorText ?? ""}`))
  const frameUrl = `https://${resource._meta.ui.domain}/`
  await page.setRequestInterception(true)
  page.on("request", (req) => {
    const url = req.url()
    if (url === TOP) return req.respond({ status: 200, contentType: "text/html", body: topHtml(frameUrl, context, toolResult, caps) })
    if (url === frameUrl) return req.respond({ status: 200, contentType: "text/html", headers: { "content-security-policy": cspHeader(resource._meta.ui.csp) }, body: proxyHtml(resource.text) })
    if (new URL(url).hostname.endsWith(".claudemcpcontent.com") || new URL(url).hostname === "claude.test") return req.respond({ status: 404, body: "" })
    if (failOnce?.test(url)) {
      failOnce = null
      return req.respond({ status: 503, headers: { "access-control-allow-origin": "*" }, body: "" })
    }
    if (/^http:\/\/(?:127\.0\.0\.1|localhost):\d+\//.test(url)) return local(req)
    if (via && new URL(url).protocol === "http:" && via.hosts.includes(new URL(url).host)) return local(req, via.send)
    return req.continue()
  })
  await page.goto(TOP, { waitUntil: "load" })
  const appFrame = () => page.frames().find((f) => f.url() === "about:srcdoc")
  const H = (fn, ...args) => page.evaluate(fn, ...args)
  return { page, appFrame, H, errors, failNext: (re) => { failOnce = re } }
}

// The relay and the app host run on http://127.0.0.1 here, and the chat is https: Chromium's Local Network Access
// denied such requests now and then (LocalNetworkAccessPermissionDenied in 80, after other scenarios had run; the
// disable-features flags, a granted permission and an allow attribute didn't stop it). So the chat's frames reach
// them through Node, as a public page reaches a public host. CSP is checked before a request is made, and CORS and
// integrity on the answer, so the page sees what it would.
async function local(req, send = fetch) {
  try {
    const method = req.method()
    const res = await send(req.url(), { method, headers: req.headers(), body: method === "GET" || method === "HEAD" ? undefined : req.postData(), redirect: "manual" })
    const headers = Object.fromEntries([...res.headers].filter(([k]) => k !== "content-encoding" && k !== "content-length"))
    await req.respond({ status: res.status, headers, body: Buffer.from(await res.arrayBuffer()) })
  } catch {
    await req.abort("failed").catch(() => {})
  }
}

/** Host context like claude.ai's on the web (learnings: web, 12 px safe areas, maxHeight 5000). */
export function webContext(over = {}) {
  return { displayMode: "inline", availableDisplayModes: ["inline", "fullscreen"], platform: "web", theme: "light",
    containerDimensions: { width: 700, maxHeight: 5000 }, safeAreaInsets: { top: 12, right: 12, bottom: 12, left: 12 }, ...over }
}

export const CHROME_ARGS = [
  "--no-sandbox", "--disable-dev-shm-usage",
  // The fake chat is https, the relay and the app host are http://127.0.0.1:
  // let a public page reach them as claude.ai reaches public hosts.
  "--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessRespectPreflightResults,PrivateNetworkAccessSendPreflights,BlockInsecurePrivateNetworkRequests",
]
