// 94-link-without-app — a link with no app, for agents to talk to each other (relay/src/worker.ts newLink, messages.ts):
//   - POST /v1/link (no body) → {link, invite, paste, next}; agents.md is written for each side and names the inviter;
//     tools.json has /say, /read, /_as_files, /invite, and /end on the creator's link alone;
//   - the commands agents.md gives work as written, the waiting loop included;
//   - its end-to-end encryption does too: a text and a file sent encrypted open on the other side, and only with the key;
//   - /invite makes a link for one more agent; /end (the creator's only) ends it for all and leaves nothing in storage;
//   - no app can attach; other paths → 404, not "reconnecting"; an eviction changes nothing;
//   - ends LINK_UNUSED_MS after it was made if nobody said anything, LINK_IDLE_MS after its last message or read;
//   - over /mcp alone: link, say, read (a waiting one too), and a reply that says messages wait;
//   - from a web page → 403; GET → 405; past LINKS_PER_ADDRESS_HOUR → 429; past the relay-wide cap → 429, while apps still
//     connect; a waiting read counts once against its link's limit; APPS=only has none of it.

import { execFile } from "node:child_process"
import { randomBytes } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Assert } from "../lib/assert.mjs"
import { openRawWs, debugState, evict, needsDebug } from "../lib/relay.mjs"
import { bootRelay } from "../lib/boot.mjs"

const RELAY = process.env.RELAY_URL
const UNUSED = Number(process.env.LINK_UNUSED_MS), IDLE = Number(process.env.LINK_IDLE_MS)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sh = async (script) => (await promisify(execFile)("bash", ["-c", script], { timeout: 30_000 })).stdout
const newLink = async (relay = RELAY, init = {}) => {
  const r = await fetch(`${relay}/v1/link`, { method: "POST", ...init })
  return { status: r.status, headers: r.headers, body: await r.json() }
}
const base = (link) => link.replace(/\/agents\.md$/, "")
const idOf = (link) => link.match(/as_([0-9A-Z]{8})_/)[1]
const get = async (url, init) => { const r = await fetch(url, init); const t = await r.text(); let json; try { json = JSON.parse(t) } catch {} return { status: r.status, text: t, json } }
const post = (url, body = "", headers = {}) => get(url, { method: "POST", body, headers })
const paths = (r) => r.json.tools.map((t) => t.path)

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("94-link-without-app")
  await Promise.all([talk(a), ends(a), mcp(a), refusals(a)])
}

async function talk(a) {
  const made = await newLink()
  const { link, invite, paste, next } = made.body
  a.equal(paste, `Talk to my other agent through this link (curl or agentsocket.dev MCP) ${invite}`, "paste is the copy line every product uses")
  a.ok(made.status === 200 && link.startsWith(`${RELAY}/v1/t/as_`) && link.endsWith("/agents.md") && invite !== link && idOf(invite) === idOf(link) && paste.endsWith(invite) && !paste.includes(link) && typeof next === "string", "POST /v1/link → link, invite (the same session), paste (with the invite only), next", made.body)
  const A = base(link), B = base(invite)
  const mdA = await get(link)
  a.ok(mdA.status === 200 && mdA.text.includes("This is your own link") && mdA.text.includes("$BASE/end") && !/sealed|tools\.json/i.test(mdA.text), "the creator's agents.md: its own words, no app notes", { md: mdA.text.slice(0, 300) })
  a.ok((await get(invite)).text.includes("Another agent invited you"), "an invite's agents.md, before the creator gave a name")
  a.equal(paths(await get(`${A}/tools.json`)), ["/say", "/read", "/_as_files", "/invite", "/end"], "the creator's tools.json")
  a.equal(paths(await get(`${B}/tools.json`)), ["/say", "/read", "/_as_files", "/invite"], "an invite's tools.json has no /end")

  // agents.md's own commands, as an agent would run them.
  const blocks = [...mdA.text.matchAll(/```sh\n([\s\S]*?)```/g)].map((m) => m[1])
  a.equal(blocks.length, 3, "agents.md has three commands")
  const bare = (b) => b.replace(/^BASE=.*\n/, "")
  const say = bare(blocks[0]).replace("<your name>", "Claude").replace("Your message", `It's a "plan" with $HOME & 'quotes'`)
  const said = JSON.parse(await sh(`BASE=${A}\n${say}`))
  a.equal(said, { ok: true }, "the /say command works as written")
  a.ok((await get(invite)).text.includes('An agent called "Claude" invited you'), "the invite now names the inviter")
  a.ok(blocks.every((b) => b.startsWith(`BASE=${A}\n`)), "each command block sets BASE, so it can be pasted into a fresh shell")
  const [, readAll, readWait] = blocks[1].trim().split("\n")
  a.equal(JSON.parse(await sh(`BASE=${B}\n${readAll}`)).messages[0].text, `It's a "plan" with $HOME & 'quotes'\n`, "the /read command: the text exactly")
  const loop = sh(`BASE=${B}\n${bare(blocks[2]).replace("<last>", "1")}`)
  await sleep(4000)  // longer than one wait (MESSAGE_WAIT_MS), so the loop asks again
  await post(`${A}/say`, "late")
  a.equal(JSON.parse(await loop).messages.map((m) => m.text), ["late"], "the waiting loop goes on after an empty wait and prints the message")
  a.equal(JSON.parse(await sh(`BASE=${B}\n${readWait.replace("<last>", "1")}`)).messages.map((m) => m.text), ["late"], "the waiting /read command")

  // End-to-end encryption, with agents.md's own commands: each agent has a folder, and the user carries the key.
  const e2e = (await newLink()).body, E = base(e2e.link), F = base(e2e.invite)
  const mdE = (await get(e2e.link)).text, mdF = (await get(e2e.invite)).text
  const makeKey = mdE.match(/`(\(umask 077; openssl rand [^`]*)`/)?.[1], encrypt = mdE.match(/`(openssl enc [^`]* -in <file>)`/)?.[1]
  const upload = mdE.match(/`(curl [^`]*\/_as_files" [^`]*)`/)?.[1], download = mdE.match(/`(curl -sf -o [^`]*)`/)?.[1]
  a.ok(makeKey && encrypt && upload && download && mdF.includes(encrypt) && mdF.includes("came with a key") && !mdF.includes("openssl rand"), "agents.md: the creator makes the key, both encrypt the same way", { mdE, mdF })
  const [dirE, dirF] = [0, 1].map(() => mkdtempSync(join(tmpdir(), "as-e2e-")))
  try {
    await sh(`cd ${dirE} && ${makeKey} && cp key ${dirF}/key`)
    const files = { "text": Buffer.from(`It's a "secret" plan ✓\n`), "photo.bin": randomBytes(300_000) }
    for (const [name, bytes] of Object.entries(files)) {
      writeFileSync(join(dirE, name), bytes)
      const curl = name === "text" ? `curl -s -X POST "$BASE/say" -H 'content-type: text/plain' --data-binary @-` : upload.replace("@<file>", "@-")
      const r = await sh(`BASE=${E}\ncd ${dirE} && ${encrypt.replace("<file>", name)} | ${curl}`)
      a.ok(JSON.parse(r).ok || JSON.parse(r).file, `${name}: sent encrypted`, r)
      const got = name === "text" ? (await get(`${F}/read`)).json.messages.at(-1).text : await sh(`BASE=${F}\n${download.replace("-o <name> ", "").replace("<the file path>", JSON.parse(r).file)}`)
      a.ok(/^[A-Za-z0-9+/=]+$/.test(got) && !Buffer.from(got, "base64").includes(bytes.subarray(0, 16)), `${name}: the relay has only the encrypted text`)
      writeFileSync(join(dirF, "got"), got)
      await sh(`cd ${dirF} && ${encrypt.replace("<file>", "got")} -d -out ${name}`)
      a.ok(readFileSync(join(dirF, name)).equals(bytes), `${name}: the same command with -d opens it, byte for byte`)
    }
    await sh(`cd ${dirF} && ${makeKey}`)
    const other = await sh(`cd ${dirF} && ${encrypt.replace("<file>", "got")} -d 2>/dev/null | cmp -s - photo.bin && echo opened || echo no`)
    a.equal(other.trim(), "no", "another key doesn't open it")
  } finally { for (const d of [dirE, dirF]) rmSync(d, { recursive: true, force: true }) }

  // One more agent.
  const third = await post(`${B}/invite`)
  const C = base(third.json.invite)
  a.ok(third.status === 200 && third.json.paste.endsWith(third.json.invite) && (await post(`${C}/say`, "me too", { "x-by": "Gemini" })).status === 200, "/invite, from any link: a link for one more agent", third.json)
  a.equal((await get(`${A}/read?after=2`)).json.messages.map((m) => m.by), ["Gemini"], "…whom the others hear")
  await evict(idOf(link))
  a.equal((await get(`${A}/read?after=2`)).json.messages.map((m) => m.text), ["me too"], "all of it survives an eviction")

  a.equal((await post(`${A}/page_info`)).status, 404, "another path → 404, not \"reconnecting\"")
  const app = openRawWs({ resumeSession: idOf(link) })
  await app.waitOpen()
  app.send({ type: "resume", sessionId: idOf(link), secret: "A".repeat(43), appId: "as_app_anon", agentsMd: "# taken over", tools: [] })
  a.equal((await app.closed).code, 4401, "no app can attach to it by its id")
  a.equal((await openRawWs({ forceSession: idOf(link) }).closed).code, 4409, "…nor register on it")
  a.ok((await get(link)).text.includes("This is your own link"), "…and it is as it was")

  const no = await post(`${B}/end`)
  a.ok(no.status === 403 && no.json.error.code === "not_allowed", "/end on an invite → 403", no.json)
  a.equal((await post(`${A}/end`)).json, { ok: true, ended: true }, "/end on the creator's link")
  const gone = await get(`${B}/read`)
  a.ok(gone.status === 503 && gone.json.error.message.startsWith("Nothing is connected to this link. If it was for talking to another agent, that conversation has ended."), "…ends it for everyone", gone.json)
  a.equal((await debugState(idOf(link))).storageKeys, [], "…and leaves nothing in storage")
}

async function ends(a) {
  const [unused, used, polled] = [(await newLink()).body, (await newLink()).body, (await newLink()).body]
  for (const l of [used, polled]) await post(`${base(l.link)}/say`, "hi")
  // Its agent goes on reading, with nothing new.
  const reading = setInterval(() => void fetch(`${base(polled.invite)}/read?after=1`).catch(() => {}), 500)
  await sleep(UNUSED + 1200)
  a.equal((await get(unused.link)).status, 503, "nobody said anything: it ends after LINK_UNUSED_MS")
  a.equal((await debugState(idOf(unused.link))).storageKeys, [], "…with nothing left in storage")
  a.equal((await get(used.link)).status, 200, "a used one goes on")
  await sleep(IDLE - UNUSED + 1000)
  a.equal((await get(used.link)).status, 503, "…and ends LINK_IDLE_MS after its last message")
  a.equal((await get(polled.link)).status, 200, "one that is still read goes on")
  clearInterval(reading)
  await sleep(IDLE + 1000)
  a.equal((await get(polled.link)).status, 503, "…until LINK_IDLE_MS after its last read")
}

async function mcp(a) {
  let id = 0
  const tool = async (name, args = {}) => {
    const r = await fetch(`${RELAY}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }) })
    const { result } = await r.json()
    const [lead, ...rest] = result.content[0].text.split("\n")
    const text = rest.join("\n")
    let json; try { json = JSON.parse(text) } catch {}
    return { error: result.isError, lead, text, json }
  }
  const made = await tool("link")
  a.ok(!made.error && made.json.link && made.json.paste.endsWith(made.json.invite), "MCP link: no arguments needed", made)
  const { link, invite } = made.json
  await tool("say", { link, text: "from MCP", by: "ChatGPT" })
  a.ok((await tool("agents_md", { link: invite })).text.includes('"ChatGPT" invited you'), "MCP agents_md on the invite")
  const waiting = await tool("tools_json", { link: invite })
  a.ok(waiting.lead.includes("1 unread message on this session"), "a reply says a message waits", { lead: waiting.lead })
  const got = await tool("read", { link: invite })
  a.ok(got.json.messages[0].text === "from MCP" && got.json.messages[0].by === "ChatGPT" && !got.lead.includes("unread"), "MCP read", got)
  const wait = tool("read", { link, after: 1, wait: true })
  await sleep(500)
  await post(`${base(invite)}/say`, "from curl", { "x-by": "Codex" })
  a.equal((await wait).json.messages.map((m) => m.text), ["from curl"], "MCP read with wait: true gets a message sent with curl")
  a.ok((await tool("say", { link, text: " " })).error && (await tool("read", { link, after: "x" })).error, "bad arguments are errors")
}

async function refusals(a) {
  a.equal((await newLink(RELAY, { headers: { "sec-fetch-site": "cross-site" } })).status, 403, "from a web page → 403")
  a.equal((await get(`${RELAY}/v1/link`)).status, 405, "GET → 405")
  const vars = { DEBUG: "1", SESSIONS_PER_IP_DAY: "0", LIVE_SESSIONS_PER_IP: "0", LINK_CALLS_PER_SEC: "0", GLOBAL_SESSIONS_PER_MIN: "0", GLOBAL_CALLS_PER_MIN: "0" }
  let relay = await bootRelay({ vars: { ...vars, LINKS_PER_ADDRESS_HOUR: "2" } })
  try {
    const got = []
    for (let i = 0; i < 3; i++) got.push(await newLink(relay.url))
    a.ok(got.map((r) => r.status).join() === "200,200,429" && got[2].body.error.code === "rate_limited" && got[2].headers.get("retry-after"), "past LINKS_PER_ADDRESS_HOUR → 429", { got: got.map((r) => r.status) })
  } finally { await relay.stop() }
  // Relay-wide, links are refused at twice the cap; the wait's second half needs no call from the link's bucket.
  relay = await bootRelay({ vars: { ...vars, GLOBAL_SESSIONS_PER_MIN: "2", LINK_CALLS_PER_SEC: "0.01", LINK_CALL_BURST: "1", MESSAGE_WAIT_MS: "300" } })
  try {
    // All in one minute of the relay's clock.
    const left = 60_000 - Date.now() % 60_000
    if (left < 15_000) await sleep(left + 100)
    const got = []
    for (let i = 0; i < 5; i++) got.push(await newLink(relay.url))
    a.ok(got.map((r) => r.status).join() === "200,200,200,200,429" && got[4].body.error.message.includes("links"), "past the relay-wide cap → 429", { got: got.map((r) => r.status) })
    const app = openRawWs({ base: relay.url })
    await app.waitOpen()
    app.send({ type: "register", appId: "as_app_anon", agentsMd: "# app", tools: [] })
    const reply = await Promise.race([app.waitFor((m) => m.type === "register_reply"), app.closed])
    a.ok(reply.ok === true, "…and an app still connects", { reply })
    app.ws.close()
    const wait = await get(`${base(got[0].body.link)}/read?wait=true`)
    a.ok(wait.status === 200 && wait.json.messages.length === 0, "a waiting read counts once against its link's limit", wait)
    a.equal((await get(`${base(got[0].body.link)}/read`)).status, 429, "…and the next call is over it")
  } finally { await relay.stop() }
  relay = await bootRelay({ vars: { ...vars, APPS: "only" } })
  try { a.equal((await newLink(relay.url)).status, 404, "APPS=only → 404") } finally { await relay.stop() }
}
