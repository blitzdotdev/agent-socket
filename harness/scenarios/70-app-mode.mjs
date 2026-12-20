// 70-app-mode — apps inside an AI chat, the relay's side (relay/src/apps.ts):
// the manifest (fetch, validation, cache), /apps/<host>/mcp in both eras, the
// open tool making a session, the listen tool as an MCP task (working, then
// completed by a page event) and as a wait without tasks, the events that came
// while nobody listened (the next listen returns them at once, once; the
// page's fallback takes them out), a listen a newer one replaced, the loader with its
// CSP and page domain, the page's event endpoint (origin check, CORS, caps,
// limits, the rolling window), new sessions per address, and sessions deleted
// by their alarm.
// The page itself (the SDK's MCP App transport) is 71.

import { readFileSync } from "node:fs"
import { transform } from "esbuild"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, needsDebug } from "../lib/relay.mjs"
import { serveApp, goodManifest, appClient, postEvent, postFallback, sessionState, sandboxOrigin, textOf, sleep } from "../lib/apps.mjs"

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("70-app-mode")
  const servers = []
  const app = async (manifest) => { const s = await serveApp({ manifest }); servers.push(s); return s }
  const relayOrigin = new URL(RELAY_HTTP).origin

  try {
    // ── Hosts ──
    for (const bad of ["Example.com", "1.2.3.4", "localhost", "example.com:8080", "exa_mple.com"]) {
      const r = await fetch(`${RELAY_HTTP}/apps/${bad}/mcp`, { method: "POST", body: "{}" })
      a.equal(r.status, 404, `not an app host → 404: ${bad}`)
    }

    // ── A good app, the initialize-based era ──
    const counter = await app(goodManifest())
    const c = appClient(counter.host)
    const init = await c.legacy("initialize", { protocolVersion: "2025-11-25", capabilities: {} })
    const caps = init.result?.capabilities ?? {}
    a.ok(init.result?.protocolVersion === "2025-11-25" && init.result.serverInfo?.title === "Counter" && caps.tools && caps.resources &&
      caps.extensions?.["io.modelcontextprotocol/ui"]?.mimeTypes?.[0] === "text/html;profile=mcp-app" && "io.modelcontextprotocol/tasks" in caps.extensions,
    "initialize: the app's title, tools, resources, the MCP Apps and tasks extensions", { r: init })
    a.ok(/open_counter/.test(init.result.instructions) && /counter_listen/.test(init.result.instructions), "instructions name the open and listen tools")
    const list = await c.legacy("tools/list")
    const [openT, listenT] = list.result?.tools ?? []
    a.ok(openT?.name === "open_counter" && openT._meta?.ui?.resourceUri === "ui://counter/app" && openT._meta["ui/resourceUri"] === "ui://counter/app" &&
      openT.inputSchema?.properties?.start && openT.description === "Open the counter in the chat.",
    "tools/list: open_counter names the view (both keys) with the manifest's description and schema", { openT })
    a.ok(listenT?.name === "counter_listen" && !listenT._meta && listenT.inputSchema?.required?.[0] === "session", "tools/list: counter_listen has no _meta.ui (so Claude offers tasks on it)", { listenT })

    // ── The cache ──
    for (let i = 0; i < 4; i++) await c.legacy("tools/list")
    a.equal(counter.hits(), 1, "the manifest is fetched once and cached")
    await sleep(3300)  // APP_MANIFEST_TTL_MS=3000 in the harness
    await c.legacy("tools/list")
    a.equal(counter.hits(), 2, "after the cache time it is fetched again")

    // ── 2026-07-28 ──
    const disc = await c.modern("server/discover")
    a.ok(disc.status === 200 && disc.json?.result?.resultType === "complete" && disc.json.result.ttlMs > 0 && disc.json.result.capabilities?.resources &&
      disc.json.result._meta?.["io.modelcontextprotocol/serverInfo"]?.name === "agent-socket-app-counter", "2026-07-28 server/discover", { r: disc.json })
    const mlist = await c.modern("tools/list")
    a.ok(mlist.json?.result?.tools?.length === 2 && mlist.json.result.ttlMs > 0, "2026-07-28 tools/list with a cache hint")
    const rlist = await c.modern("resources/list")
    a.ok(rlist.json?.result?.resources?.[0]?.uri === "ui://counter/app" && rlist.json.result.resources[0].mimeType === "text/html;profile=mcp-app", "resources/list: the loader", { r: rlist.json })
    const read = await c.modern("resources/read", { uri: "ui://counter/app" })
    const content = read.json?.result?.contents?.[0]
    const ui = content?._meta?.ui
    a.ok(read.status === 200 && content?.mimeType === "text/html;profile=mcp-app" && /^<!DOCTYPE html>/.test(content.text), "resources/read: the loader HTML", { r: read.json })
    a.ok(content.text.includes(`window.AgentSocketLoader = { relay: ${JSON.stringify(relayOrigin)} }`) && content.text.indexOf("AgentSocketLoader") < content.text.indexOf("/apps/runtime.js"), "the loader marks itself before the runtime loads (the SDK takes the MCP App door only there)")
    a.ok(content.text.includes(`<script src="${relayOrigin}/apps/runtime.js"`) && content.text.includes(`<script src="${counter.origin}/app.js"`) &&
      content.text.indexOf("/apps/runtime.js") < content.text.indexOf("/app.js"), "the loader loads the relay's runtime, then the app's script from its own host", { text: content.text })
    a.ok(ui && !("preferredDisplayMode" in ui), "without display in the manifest the card opens inline (no preferredDisplayMode)", { ui })
    a.equal(ui?.domain, new URL(sandboxOrigin(c.url)).host, "_meta.ui.domain = first 32 hex of SHA-256(the connector URL).claudemcpcontent.com")
    a.ok(JSON.stringify(ui?.csp?.connectDomains) === JSON.stringify(["https://api.example.com", relayOrigin]) &&
      JSON.stringify(ui?.csp?.resourceDomains) === JSON.stringify(["https://cdn.example.com", counter.origin, relayOrigin]),
    "_meta.ui.csp: the manifest's domains, the app's script host and the relay", { csp: ui?.csp })
    const again = await c.modern("resources/read", { uri: "ui://counter/app" })
    a.equal(again.json?.result?.contents?.[0]?.text, content.text, "the loader is the same on every read")
    const nores = await c.modern("resources/read", { uri: "ui://counter/other" })
    a.equal(nores.json?.error?.code, -32002, "resources/read of another URI → -32002")
    const mism = await c.modern("resources/read", { uri: "ui://counter/app" }, { headers: { "mcp-name": "ui://x" } })
    a.ok(mism.status === 400 && mism.json?.error?.code === -32020, "resources/read with a wrong Mcp-Name → 400, -32020")
    a.equal((await fetch(c.url)).status, 405, "GET /apps/<host>/mcp → 405")
    a.equal((await c.post({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { "sec-fetch-site": "cross-site" })).status, 403, "a browser page can't call the MCP endpoint")

    // ── Bad manifests ──
    const bads = [
      ["an unknown key", goodManifest({ extra: 1 }), /unknown key "extra"/],
      ["an unknown card key", goodManifest({ card: { title: "x", colour: "red" } }), /card: unknown key "colour"/],
      ["a bad name", goodManifest({ name: "Counter-App" }), /name must match/],
      ["a script on another host", goodManifest({ script: "https://evil.example.org/x.js" }), /script must be on/],
      ["an icon that isn't SVG", goodManifest({ card: { title: "x", icon: "<img src=x>" } }), /inline SVG/],
      // Through the relay: an icon that does more than draw is refused (the whole list is checked directly below).
      ...['<svg><image href="x" onerror="alert(1)"/></svg>', "<svg><script>alert(1)</script></svg>", '<svg viewBox="0 0 24 24"><rect width=\u2028\'9 onfocus=alert(1) x\' height="9"/></svg>']
        .map((icon) => [`an icon that does more than draw: ${icon}`, goodManifest({ card: { title: "x", icon } }), /card\.icon must only draw/]),
      ["no open.inputSchema", goodManifest({ open: { description: "x" } }), /inputSchema/],
      ["a bad CSP domain", goodManifest({ csp: { connectDomains: ["http://api.example.com"] } }), /is not https/],
      ["a bad display", goodManifest({ display: "sidebar" }), /display must be "inline" or "fullscreen"/],
      ["not JSON", "{nope", /is not JSON/],
      ["a 404", { status: 404 }, /answered HTTP 404/],
      ["a redirect", { status: 302, headers: { location: "https://example.com/" } }, /redirects are not followed/],
      ["over 64 KiB", JSON.stringify(goodManifest({ agentsMd: "x".repeat(70_000) })), /over 64 KiB/],
    ]
    for (const [why, m, re] of bads) {
      const s = await app(m)
      const r = await appClient(s.host).legacy("tools/list")
      a.ok(r.error?.code === -32603 && re.test(r.error.message) && r.error.message.includes("/.well-known/agent-socket-app.json"), `a manifest with ${why} → an error saying so`, { r })
    }
    const richIcon = '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" aria-hidden="true"><defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient></defs>' +
      '<path d="M10 18 L17 9 H31 Z" fill="url(\'#g\')" stroke="currentColor" stroke-width="3" stroke-linejoin="round" opacity=".75"/><circle r="2" fill="url( #g)"/><use href = "#g"/><use xlink:href="#g"/><title>Icon</title></svg>'
    const drawn = await app(goodManifest({ card: { title: "x", icon: richIcon } }))
    a.ok((await appClient(drawn.host).legacy("tools/list")).result?.tools, "an icon that only draws (gradients, url(#id), use #id, namespaces, title) is fine")

    // The relay's icon check on every case (compiled from relay/src/icon-check.ts: one request per case would hit the app rate limit).
    const { iconProblem } = await import("data:text/javascript;base64," + Buffer.from((await transform(readFileSync(new URL("../../relay/src/icon-check.ts", import.meta.url), "utf8"), { loader: "ts", format: "esm" })).code).toString("base64"))
    const refused = [
        '<svg><image href="x" onerror="alert(1)"/></svg>', "<svg><script>alert(1)</script></svg>", '<svg><use href="https://evil.example.org/i.svg#a"/></svg>',
        // From the review of the first version: a "/" before a handler, a handler right after a quote, HTML inside <desc>, CSS escapes and image-set.
        "<svg ><desc><img/src/onerror=alert(1)></desc></svg>", "<svg ><rect/onmouseover=alert(1) width=9 height=9 /></svg>", '<svg><rect width="9"onclick=alert(1) /></svg>',
        "<svg ><animate/onbegin=alert(1) attributeName=x dur=1s></animate></svg>", '<svg><rect fill="u\\72 l(https://x.example/f.svg#a)"/></svg>',
        "<svg><rect style=\"background:image-set('https://x.example/a.png' 1x)\"/></svg>", '<svg><rect title="a>b" onclick=x /></svg>', '<svg><rect class="as-title"/></svg>',
        // From the second review: whitespace the browser doesn't split a tag on, so a "quoted value" holds attributes.
        ...["\v", "\u2028", "\u00a0"].map((w) => `<svg viewBox="0 0 24 24"><rect width=${w}'9 tabindex=1 autofocus onfocus=alert(1) x' height="9"/></svg>`),
    ]
    const passed = refused.filter((icon) => iconProblem(icon) === null)
    a.ok(passed.length === 0, `the relay refuses every icon that does more than draw (${refused.length} cases from two reviews)`, { passed })
    const realIcons = [richIcon, '<svg aria-label="Image" viewBox="0 0 2 2"><path id="image" d="M0 0h1"/><use href= "#image"/><use href=\n"#image"/></svg>', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"><path d="M12 2 3 7v10l9 5 9-5V7z"/><path d="M3 7l9 5 9-5M12 12v10"/></svg>',
      '<svg viewBox="0 0 48 48" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M10 18 L17 9 H31 L38 18 L24 40 Z" fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round"/><path d="M10 18 H38 M19 9 L16.5 18 L24 40 L31.5 18 L29 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" opacity=".75"/></svg>']
    a.ok(realIcons.every((icon) => iconProblem(icon) === null), "and accepts icons that only draw (the threepipe and iJewel icons, gradients)", { problems: realIcons.map(iconProblem) })
    const scriptCdn = await app(goodManifest({ script: "https://cdn.example.com/app.js" }))
    a.ok((await appClient(scriptCdn.host).legacy("tools/list")).result?.tools, "a script on a resourceDomains host is fine")

    // ── open ──
    const opened = await c.call("open_counter", { start: 5 })
    const sc = opened.structuredContent ?? {}
    const session = sc.session
    a.ok(/^ass\.[A-Za-z0-9_-]{40,}$/.test(session ?? "") && sc.options?.start === 5 && sc.card?.title === "Counter" && sc.events === `${relayOrigin}/apps/${counter.host}/s/${session}`,
      "open_counter: a sealed session id (nothing stored), the options, the card and the event URL", { sc })
    const ot = textOf(opened)
    a.ok(ot.includes("click Open") && ot.includes(`counter_listen {"session": "${session}"}`) && ot.includes("end your turn") && ot.includes("A counter the person and you share"),
      "open_counter's text: click Open, listen, end the turn, and the app's agentsMd", { ot })
    const big = await c.call("open_counter", { blob: "x".repeat(9000) })
    a.ok(big.isError && /too large/.test(textOf(big)), "options over 8 KiB → a tool error")

    // ── listen as an MCP task ──
    let st = await sessionState(counter.host, session)
    a.ok(st.status === 200 && st.json?.listening === false, "before listen: not listening", { st })
    const task = await c.call("counter_listen", { session }, { tasks: true })
    a.ok(task.resultType === "task" && task.status === "working" && /^asl\./.test(task.taskId) && task.pollIntervalMs > 0 && task.ttlMs > 0, "listen with tasks offered → a working task", { task })
    a.ok(!Buffer.from(task.taskId.slice(4), "base64url").toString("latin1").includes(session), "the task id is sealed: the session can't be read from it")
    st = await sessionState(counter.host, session)
    a.equal(st.json?.listening, true, "after listen: listening")
    const g1 = (await c.modern("tasks/get", { taskId: task.taskId })).json?.result
    a.ok(g1?.status === "working" && g1.resultType === "complete", "tasks/get before any event → working", { g1 })
    const host1 = await postEvent(counter.host, session, { kind: "host", data: { displayMode: "inline" } })
    a.ok(host1.status === 200 && host1.json?.listening === true, "a host event (debug) is stored and doesn't wake", { host1: host1.json })
    a.equal((await c.modern("tasks/get", { taskId: task.taskId })).json?.result?.status, "working", "still working after a host event")
    const ev = await postEvent(counter.host, session, { kind: "opened", text: "The person opened Counter." })
    a.ok(ev.status === 200 && ev.json?.listening === true && ev.headers.get("access-control-allow-origin") === c.pageOrigin, "the opened event: 200, listening, CORS for the page's origin only", { ev: ev.json })
    const g2 = (await c.modern("tasks/get", { taskId: task.taskId })).json?.result
    a.ok(g2?.status === "completed" && /opened: The person opened Counter\./.test(textOf(g2.result)) && g2.result.structuredContent?.events?.[0]?.kind === "opened",
      "tasks/get after the opened event → completed with it", { g2 })
    a.equal((await c.modern("tasks/get", { taskId: task.taskId })).json?.result?.status, "completed", "a second tasks/get is still completed")
    st = await sessionState(counter.host, session)
    a.equal(st.json?.listening, false, "after a wake event: not listening (the page uses ui/message)")
    const unheard = await postEvent(counter.host, session, { kind: "action", text: "pressed +" }, { hold: 60_000 })
    a.ok(unheard.json?.listening === false && unheard.json?.hold === true, "an event while nobody listens says so; the agent's listen just ended, so the page may hold it (?hold)", { json: unheard.json })
    // ── The gap between two listens: the next listen returns what came meanwhile, at once ──
    const gap = await c.call("counter_listen", { session }, { tasks: true })
    a.ok(gap.resultType !== "task" && /action: pressed \+/.test(textOf(gap)) && gap.structuredContent?.events?.map((e) => e.text).join() === "pressed +",
      "the next listen (tasks offered) returns the event that came while nobody listened, at once, not as a task", { gap })
    a.equal((await sessionState(counter.host, session)).json?.listening, false, "a listen that returned at once doesn't listen on")
    a.ok((await c.modern("tasks/cancel", { taskId: task.taskId })).json?.error?.message?.includes("can't be cancelled"), "tasks/cancel → an error")
    a.equal((await c.modern("tasks/update", { taskId: task.taskId })).json?.result?.resultType, "complete", "tasks/update → acknowledged")
    a.equal((await c.modern("tasks/get", { taskId: "asl." + "A".repeat(60) })).json?.error?.code, -32602, "a forged listen task id → -32602")
    a.equal((await c.modern("tasks/get", { taskId: task.taskId.replace(/^asl\./, "as2.") })).json?.error?.code, -32602, "a listen id passed off as a link task id → -32602")
    const linkSide = await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/get", params: { taskId: task.taskId } }) })
    a.equal((await linkSide.json()).error?.code, -32602, "/mcp doesn't open a listen task id")
    const nosess = await c.call("counter_listen", { session: "ass." + "A".repeat(60) }, { tasks: true })
    a.ok(nosess.isError && /session id/.test(textOf(nosess)), "listen on a session id the relay didn't seal → a tool error")

    // A result event (an async page tool call that finished) wakes a new listen, with its data.
    const t2 = await c.call("counter_listen", { session }, { tasks: true })
    a.ok(t2.resultType === "task" && (await c.modern("tasks/get", { taskId: t2.taskId })).json?.result?.status === "working",
      "the listen after that is a working task: the event isn't returned twice", { t2 })
    await postEvent(counter.host, session, { kind: "result", text: "task t1 finished", data: { taskId: "t1", status: 200, body: { count: 9 } } })
    const g3 = (await c.modern("tasks/get", { taskId: t2.taskId })).json?.result
    a.ok(g3?.status === "completed" && /result: task t1 finished \{"taskId":"t1","status":200,"body":\{"count":9\}\}/.test(textOf(g3.result)), "a result event completes the next listen, data included", { text: textOf(g3?.result) })

    // ── listen without tasks: the wait ──
    let t0 = Date.now()
    const waited = await c.call("counter_listen", { session })
    const took = Date.now() - t0
    a.ok(!waited.isError && waited.resultType !== "task" && /didn't offer MCP tasks/.test(textOf(waited)) && took >= 1300 && took < 6000,
      "listen without tasks waits APP_LISTEN_WAIT_MS (1.5 s here) and says tasks weren't offered", { took, text: textOf(waited) })
    t0 = Date.now()
    const during = c.call("counter_listen", { session })
    await sleep(300)
    const posted = Date.now()
    await postEvent(counter.host, session, { kind: "message", text: "hello from the page" })
    const heard = await during
    const latency = Date.now() - posted
    a.ok(/message: hello from the page/.test(textOf(heard)) && latency < 400, "an event during the wait returns it at once (the session object answers the waiting socket; no 1 s polling)", { latency, text: textOf(heard) })
    // Without tasks too, the next listen returns what came in the gap at once, and only once.
    await postEvent(counter.host, session, { kind: "message", text: "in the gap" }, { hold: 60_000 })
    t0 = Date.now()
    const gapWait = await c.call("counter_listen", { session })
    a.ok(/message: in the gap/.test(textOf(gapWait)) && !/hello from the page/.test(textOf(gapWait)) && Date.now() - t0 < 1000, "without tasks: the next listen returns the gap's event at once", { took: Date.now() - t0, text: textOf(gapWait) })
    t0 = Date.now()
    const after2 = await c.call("counter_listen", { session })
    a.ok(/didn't offer MCP tasks/.test(textOf(after2)) && Date.now() - t0 >= 1300, "and the listen after it waits: the event isn't returned twice", { text: textOf(after2) })

    // ── The page's fallback: events it sends to the chat itself no listen returns ──
    const fb = (await postEvent(counter.host, session, { kind: "action", text: "sent by message" }, { hold: 60_000 })).json
    const fbTaken = (await postEvent(counter.host, session, { kind: "action", text: "taken by a listen" }, { hold: 60_000 })).json
    a.ok(fb?.listening === false && fbTaken?.listening === false, "two events while nobody listens")
    let fr = await postFallback(counter.host, session, { seqs: [fb.seq] })
    a.ok(fr.status === 200 && JSON.stringify(fr.json) === JSON.stringify({ seqs: [fb.seq] }), "fallback of an event no listen took: the page sends it", { fr })
    a.equal((await postFallback(counter.host, session, { seqs: [fb.seq] })).json, { seqs: [] }, "a second fallback of it: nothing to send again")
    const fbListen = await c.call("counter_listen", { session }, { tasks: true })
    const fbTexts = fbListen.structuredContent?.events?.map((e) => e.text) ?? []
    a.ok(fbListen.resultType !== "task" && fbTexts.join() === "taken by a listen", "the next listen returns the other event, not the one sent by message", { fbTexts })
    a.equal((await postFallback(counter.host, session, { seqs: [fbTaken.seq] })).json, { seqs: [] }, "fallback of an event a listen took: nothing to send")
    a.equal((await postFallback(counter.host, session, { seqs: [fbTaken.seq] }, { origin: "https://evil.example.org" })).status, 403, "fallback from another origin → 403")
    for (const bad of [{}, { seqs: [] }, { seqs: ["1"] }, { seqs: [0] }, { seqs: Array.from({ length: 101 }, (_, i) => i + 1) }]) {
      a.equal((await postFallback(counter.host, session, bad)).status, 400, `fallback with ${JSON.stringify(bad).slice(0, 40)} → 400`)
    }

    // ── A listen a newer one replaced gets nothing: the newer one returns the event ──
    const older = await c.call("counter_listen", { session }, { tasks: true })
    const newer = await c.call("counter_listen", { session }, { tasks: true })
    await postEvent(counter.host, session, { kind: "action", text: "one event, two listens" })
    const gNewer = (await c.modern("tasks/get", { taskId: newer.taskId })).json?.result
    const gOlder = (await c.modern("tasks/get", { taskId: older.taskId })).json?.result
    a.ok(gNewer?.status === "completed" && /one event, two listens/.test(textOf(gNewer.result)), "the newer listen returns the event", { gNewer })
    a.ok(gOlder?.status === "completed" && !/one event, two listens/.test(textOf(gOlder.result)) && gOlder.result.structuredContent?.replaced === true &&
      /newer counter_listen call, which is the live one/.test(textOf(gOlder.result)) && /don't call counter_listen because of it/.test(textOf(gOlder.result)),
      "the listen it replaced completes with a note (the newer one is live; don't listen for this), not the event again", { gOlder })

    // ── A page that doesn't hold (SDK 0.2.4 and earlier) sends unheard events as ui/message itself: no listen returns them ──
    const oldPage = await postEvent(counter.host, session, { kind: "action", text: "from an old page" })
    const afterOld = await c.call("counter_listen", { session }, { tasks: true })
    a.ok(oldPage.json?.listening === false && oldPage.json?.hold === false && afterOld.resultType === "task",
      "an unheard event from a page without ?hold isn't returned by the next listen (that page sent it as a message)", { oldPage: oldPage.json, afterOld })

    // ── Hold only when a listen is likely: nobody has listened lately → the page sends the message now ──
    const cold = (await c.call("open_counter", {})).structuredContent.session
    const coldEv = (await postEvent(counter.host, cold, { kind: "opened", text: "o" }, { hold: 60_000 })).json
    a.ok(coldEv?.listening === false && coldEv?.hold === false, "no listen ended lately: hold false (the page sends ui/message at once)", { coldEv })
    a.equal((await postFallback(counter.host, cold, { seqs: [coldEv.seq] })).json, { seqs: [coldEv.seq] }, "and its fallback marks it, so no listen returns it")

    // ── Two listens before the page's first event: only the later one returns the event ──
    const early = (await c.call("open_counter", {})).structuredContent.session
    const e1 = await c.call("counter_listen", { session: early }, { tasks: true })
    await sleep(5)
    const e2 = await c.call("counter_listen", { session: early }, { tasks: true })
    await postEvent(counter.host, early, { kind: "opened", text: "early opened" })
    const ge2 = (await c.modern("tasks/get", { taskId: e2.taskId })).json?.result
    const ge1 = (await c.modern("tasks/get", { taskId: e1.taskId })).json?.result
    a.ok(/early opened/.test(textOf(ge2?.result)) && !/early opened/.test(textOf(ge1?.result)) && ge1?.result?.structuredContent?.replaced === true,
      "two early listens: the later returns the event, the earlier a replaced note", { ge1, ge2 })

    // ── The event endpoint ──
    const wrongOrigin = await postEvent(counter.host, session, { kind: "action" }, { origin: "https://evil.example.org" })
    a.ok(wrongOrigin.status === 403 && wrongOrigin.json?.error?.code === "csrf_denied" && !wrongOrigin.headers.get("access-control-allow-origin"), "another origin → 403, no CORS")
    a.equal((await postEvent(counter.host, session, { kind: "action" }, { origin: "" })).status, 403, "no Origin → 403")
    const listed = await postEvent(counter.host, session, { kind: "host", data: { from: "another host" } }, { origin: "https://pages.other-host.example" })
    a.ok(listed.status === 200 && listed.headers.get("access-control-allow-origin") === "https://pages.other-host.example", "an origin in APP_PAGE_ORIGINS (another MCP Apps host) → 200, CORS for it", { status: listed.status, json: listed.json })
    a.equal((await sessionState(counter.host, session, { origin: "https://evil.example.org" })).status, 403, "state from another origin → 403")
    for (const [why, body, code] of [
      ["an unknown kind", { kind: "listen" }, 400], ["an unknown key", { kind: "action", extra: 1 }, 400], ["text not a string", { kind: "action", text: 3 }, 400],
    ]) a.equal((await postEvent(counter.host, session, body)).status, code, `an event with ${why} → ${code}`)
    a.equal((await postEvent(counter.host, session, null, { raw: "{nope" })).status, 400, "an event that isn't JSON → 400")
    a.equal((await postEvent(counter.host, session, { kind: "action", data: "x".repeat(70_000) })).status, 413, "an event over APP_EVENT_MAX_BYTES (64 KiB) → 413")
    a.equal((await postEvent(counter.host, "ass." + "B".repeat(60), { kind: "action" })).status, 404, "a session id the relay didn't seal → 404")
    const other = await app(goodManifest({ name: "other" }))
    a.equal((await postEvent(other.host, session, { kind: "action" })).status, 404, "a session of another app, at that app's URL → 404")

    // ── Limits: events per minute, the rolling window ──
    const rs = (await c.call("open_counter", {})).structuredContent.session
    let codes = []
    for (let i = 0; i < 31; i++) codes.push((await postEvent(counter.host, rs, { kind: "action", text: `#${i}` })).status)
    const last = await postEvent(counter.host, rs, { kind: "action" })
    a.ok(codes.slice(0, 30).every((s) => s === 200) && codes[30] === 429 && last.json?.error?.code === "rate_limited", "the 31st event in a minute → 429 rate_limited (APP_EVENTS_PER_MIN=30)", { codes })
    const ws = (await c.call("open_counter", {})).structuredContent.session
    const wt = await c.call("counter_listen", { session: ws }, { tasks: true })   // its cursor is before the events
    codes = []
    for (let i = 0; i < 15; i++) codes.push((await postEvent(counter.host, ws, { kind: "action", text: `w${i}` }, { hold: 60_000 })).status)
    const seen = ((await c.modern("tasks/get", { taskId: wt.taskId })).json?.result?.result?.structuredContent?.events ?? []).map((e) => e.text)
    a.ok(codes.every((s) => s === 200) && seen.length === 10 && seen[0] === "w5" && seen[9] === "w14",
      "a rolling window: all 15 events accepted, the oldest 5 gone (APP_EVENTS_MAX=10), so a long session never stops", { codes, seen })
    // The byte cap counts UTF-8 bytes, not characters: 6,000 "€" are 18,000 bytes, so three pass APP_SESSION_MAX_BYTES (40,000).
    const bs = (await c.call("open_counter", {})).structuredContent.session
    const bt = await c.call("counter_listen", { session: bs }, { tasks: true })
    for (let i = 0; i < 3; i++) await postEvent(counter.host, bs, { kind: "action", text: `b${i}`, data: "€".repeat(6000) }, { hold: 60_000 })
    const bseen = ((await c.modern("tasks/get", { taskId: bt.taskId })).json?.result?.result?.structuredContent?.events ?? []).map((e) => e.text)
    a.equal(bseen.join(","), "b1,b2", "the byte window counts UTF-8 bytes: three 18 KB events over a 40 KB cap keep the last two", { bseen })
    const pastWindow = await c.call("counter_listen", { session: ws }, { tasks: true })
    a.ok(!pastWindow.isError && pastWindow.resultType === "task", "listen still works on a session past its window", { pastWindow })
    const woke = await postEvent(counter.host, ws, { kind: "action", text: "wakes it" })
    for (let i = 0; i < 12; i++) await postEvent(counter.host, ws, { kind: "host", data: { i } })   // the window (10) drops the wake event
    const after = await postEvent(counter.host, ws, { kind: "action", text: "after" })
    a.ok(woke.json?.listening === true && after.json?.listening === false, "a listen that a wake event ended stays ended after the window drops that event (so the page sends by ui/message)", { woke: woke.json, after: after.json })

    // ── New sessions per address, counted at a page's first event; open has no cap ──
    const many = []
    for (let i = 0; i < 41; i++) many.push((await c.call("open_counter", {})).structuredContent?.session)
    a.ok(new Set(many).size === 41 && many.every(Boolean), "open stores nothing and has no per-app cap: 41 sessions in a row")
    const ipCodes = []
    // The usual order: open, listen (which stores nothing), then the page's first event: it is counted, once per session
    // even when two first events arrive together (the first session's two below take one place, not two).
    for (const [i, sess] of many.entries()) {
      await c.call("counter_listen", { session: sess }, { tasks: true })
      if (i === 0) {
        const both = await Promise.all([postEvent(counter.host, sess, { kind: "host" }, { ip: "203.0.113.7" }), postEvent(counter.host, sess, { kind: "opened", text: "o" }, { ip: "203.0.113.7" })])
        a.ok(both.every((r) => r.status === 200), "two first events of one session at once: both 200", { both: both.map((r) => r.status) })
        ipCodes.push(both[0].status)
      } else ipCodes.push((await postEvent(counter.host, sess, { kind: "host" }, { ip: "203.0.113.7" })).status)
    }
    a.ok(ipCodes.slice(0, 40).every((s) => s === 200) && ipCodes[40] === 429, "the 41st new session from one address in an hour → 429 (APP_SESSIONS_PER_ADDRESS_HOUR=40), also after a listen made the table", { ipCodes: ipCodes.slice(36) })
    a.equal((await postEvent(counter.host, many[0], { kind: "host" }, { ip: "203.0.113.7" })).status, 200, "a later event of a session already started isn't counted again")
    a.equal((await postEvent(counter.host, many[40], { kind: "host" }, { ip: "198.51.100.9" })).status, 200, "another address may still start it")

    // ── A listen task whose wake event the window has since dropped is still completed ──
    const trimS = (await c.call("open_counter", {})).structuredContent.session
    const trimT = await c.call("counter_listen", { session: trimS }, { tasks: true })
    await postEvent(counter.host, trimS, { kind: "opened", text: "opened" })
    for (let i = 0; i < 12; i++) await postEvent(counter.host, trimS, { kind: "host", data: { i } })   // the window (10) drops "opened"
    const trimG = (await c.modern("tasks/get", { taskId: trimT.taskId })).json?.result
    a.ok(trimG?.status === "completed" && /dropped it/.test(textOf(trimG.result)), "a listen woken by an event the window dropped since → still completed, not working again", { trimG })

    // ── Expiry by alarm: a session never opened after APP_UNOPENED_TTL_MS (8 s), one opened APP_SESSION_TTL_MS (15 s) after its last event ──
    const quiet = (await c.call("open_counter", {})).structuredContent.session
    const quietTask = await c.call("counter_listen", { session: quiet }, { tasks: true })
    const used = (await c.call("open_counter", {})).structuredContent.session
    await postEvent(counter.host, used, { kind: "opened", text: "opened" }, { hold: 60_000 })
    for (let i = 0; i < 12; i++) await postEvent(counter.host, used, { kind: "action", text: `u${i}` }, { hold: 60_000 })   // the window (10) drops the opened event
    const usedNow = await c.call("counter_listen", { session: used }, { tasks: true })
    const usedEvents = usedNow.structuredContent?.events ?? []
    a.ok(usedEvents.filter((e) => e.kind !== "trimmed").map((e) => e.text).join() === "u2,u3,u4,u5,u6,u7,u8,u9,u10,u11" && usedEvents.at(-1)?.kind === "trimmed" && /dropped/.test(textOf(usedNow)),
      "a listen after events nobody heard returns those the window kept, at once, and says some were dropped", { usedEvents })
    const usedTask = await c.call("counter_listen", { session: used }, { tasks: true })
    await sleep(9500)
    const gone = (await c.modern("tasks/get", { taskId: quietTask.taskId })).json?.result
    // Completed with an error result, not a JSON-RPC error: a poller stops at "completed" (claude.ai's kept polling an error).
    a.ok(gone?.status === "completed" && gone.result?.isError === true && /session ended/.test(textOf(gone.result)) && gone.result.structuredContent?.ended === true,
      "a session never opened is deleted after APP_UNOPENED_TTL_MS: its listen task completes, saying the session ended", { gone })
    a.equal((await c.modern("tasks/get", { taskId: usedTask.taskId })).json?.result?.status, "working", "an opened session is still there, though the window dropped its opened event")
    await sleep(6500)
    const gone2 = (await c.modern("tasks/get", { taskId: usedTask.taskId })).json?.result
    a.ok(gone2?.status === "completed" && gone2.result?.isError === true && gone2.result.structuredContent?.ended === true, "an opened session is deleted APP_SESSION_TTL_MS after its last event: its listen task completes, saying the session ended", { gone2 })
  } finally {
    await Promise.all(servers.map((s) => s.close()))
  }
  return a
}
