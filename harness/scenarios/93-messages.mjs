// 93-messages — what agents say to each other on a session (relay/src/messages.ts):
//   - /say as plain text (quotes, line breaks, any characters), as JSON, and as curl -d sends it; /read gives every
//     message in order with its number, sender and time, the reader's own marked `mine`; ?after=;
//   - ?wait=true: answered as soon as a message comes, to every reader waiting, also after a hibernation-like reset;
//     an empty list at the end of the wait, never a 202; the reader's own messages don't end it;
//   - the sender is the link: two agents with one name don't hide each other;
//   - deleted MESSAGE_READ_KEEP_MS after everyone read it (readable again until then), MESSAGE_KEEP_MS at most;
//   - stored sealed: neither the text nor the name is in the object's storage; survives an eviction;
//   - works while the app is away; ends with the session; a link revoked or a session ended during a call; the object
//     reset during a wait;
//   - a question (options, wait) → 409 no_person; limits → 413, 429; bad input → 400;
//   - tools.json and agents.md name them, x-as-unread counts them; an app with its own /say keeps it, and gets none of this;
//   - browsers get 403 csrf_denied; the internal wait path isn't reachable from outside.

import { Assert } from "../lib/assert.mjs"
import { openRawWs, debugState, evict, needsDebug, until } from "../lib/relay.mjs"

const RELAY = process.env.RELAY_URL
const KEEP = Number(process.env.MESSAGE_READ_KEEP_MS), MAX = Number(process.env.MESSAGE_KEEP_MS), WAIT = Number(process.env.MESSAGE_WAIT_MS)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function session(tools = [{ path: "/echo", description: "echo" }]) {
  const c = openRawWs()
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "# messages", tools })
  const reg = await c.waitFor((m) => m.type === "register_reply" && m.ok)
  let k = 0
  const mint = async () => {
    const id = `m${++k}`
    c.send({ type: "mint_agent_token", id, label: id })
    return (await c.waitFor((m) => m.type === "mint_agent_token_reply" && m.id === id)).token
  }
  c.ws.on("message", (d) => {
    const m = JSON.parse(d.toString())
    if (m.type === "tool_call") c.send({ type: "tool_reply", id: m.id, status: 200, body: { path: m.path } })
  })
  return { c, mint, ...reg }
}

// One link's calls.
const agent = (token) => {
  const base = `${RELAY}/v1/t/${token}`
  return {
    base,
    say: async (text, headers = {}) => {
      const r = await fetch(`${base}/say`, { method: "POST", body: text, headers })
      return { status: r.status, headers: r.headers, body: await r.json() }
    },
    read: async (query = "", headers = {}) => {
      const t0 = Date.now()
      const r = await fetch(`${base}/read${query}`, { headers })
      return { status: r.status, headers: r.headers, body: await r.json(), ms: Date.now() - t0 }
    },
  }
}
const texts = (r) => r.body.messages?.map((m) => m.text)

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("93-messages")
  // Each part has its own session, so they run side by side.
  await Promise.all([sayReadWait(a), kept(a), refusals(a), listed(a), midCall(a)])
}

async function sayReadWait(a) {
  const s = await session()
  const [A, B, C] = [agent(await s.mint()), agent(await s.mint()), agent(await s.mint())]

  // Say and read.
  const odd = `It's a "plan" with $HOME, 'quotes' and\ntwo lines ✓ 🦊`
  const s1 = await A.say(odd, { "x-by": "Claude" })
  a.ok(s1.status === 200 && JSON.stringify(s1.body) === '{"ok":true}', "/say in plain text → {ok}, without its number", s1)
  await B.say(JSON.stringify({ text: "json", by: "Claude" }), { "content-type": "application/json" })
  await A.say(JSON.stringify({ text: "as curl -d sends it" }), { "content-type": "application/x-www-form-urlencoded" })
  const r1 = await C.read()
  a.equal(texts(r1), [odd, "json", "as curl -d sends it"], "/read: every message, exact, in order; JSON with and without its content type")
  a.ok(r1.body.last === 3 && r1.body.messages.every((m, i) => m.n === i + 1 && m.from === "agent" && m.by === "Claude" && !("mine" in m) && Math.abs(Date.parse(m.at) - Date.now()) < 60_000), "…with number, sender, name (remembered for the link) and time", r1.body)
  const r2 = await B.read()
  a.ok(texts(r2).length === 3 && r2.body.messages.map((m) => !!m.mine).join() === "false,true,false", "two agents with one name see each other; your own is marked mine", r2.body)
  a.equal(texts(await B.read("?after=2")), ["as curl -d sends it"], "?after=2: only later ones")
  a.equal((await B.read("?after=3")).body, { messages: [], last: 3 }, "nothing new → an empty list")
  await A.say('{"text":"literal"}', { "content-type": "text/plain" })
  a.equal(texts(await B.read("?after=3")), ['{"text":"literal"}'], "text/plain is always the text itself")
  await A.say('{"text":"hi","color":"red"}', { "content-type": "application/x-www-form-urlencoded" })
  a.equal(texts(await B.read("?after=4")), ['{"text":"hi","color":"red"}'], "JSON that isn't exactly a /say body, sent without a type, is text: nothing is cut")

  // Waiting.
  let last = 5
  const waits = [B.read(`?after=${last}&wait=true`), C.read(`?after=${last}&wait=true`)]
  await sleep(700)
  await A.say("woken")
  const woken = await Promise.all(waits)
  a.ok(woken.every((w) => w.status === 200 && texts(w).join() === "woken" && w.ms >= 600 && w.ms < WAIT - 500), "wait=true: both waiting readers get it at once", { ms: woken.map((w) => w.ms), got: woken.map(texts) })
  a.ok(woken.every((w) => ![...w.headers.keys()].some((k) => k.includes("read-wait"))), "…without the relay's internal header")
  last = woken[0].body.last
  const now = await B.read(`?after=${last - 1}&wait=true`)
  a.ok(texts(now).join() === "woken" && now.ms < 1000, "…no wait when there is something already", { ms: now.ms })
  // Your own message doesn't end your wait, said before it or during it; it comes along with the answer.
  await C.say("mine, said before the wait")
  const ownWait = C.read(`?after=${last}&wait=true`)
  await sleep(400)
  await C.say("mine, said during it")
  await sleep(400)
  await A.say("the answer")
  const answered = await ownWait
  a.ok(answered.ms >= 750 && answered.body.messages.map((m) => `${m.mine ? "me: " : ""}${m.text}`).join("|") === "me: mine, said before the wait|me: mine, said during it|the answer", "your own messages don't end your wait", { ms: answered.ms, got: answered.body })
  last = answered.body.last
  await B.say("only mine")
  const empty = await B.read(`?after=${last}&wait=true`)
  a.ok(empty.status === 200 && empty.body.messages.length === 0 && empty.body.last === last && empty.ms >= WAIT - 200, "…an empty list at the end of the wait, not a 202", { status: empty.status, ms: empty.ms, body: empty.body })

  s.c.close()
}

// Kept until read; the app away; an eviction; the session's end.
async function kept(a) {
  const d = await session()
  const [D, E, F] = [agent(await d.mint()), agent(await d.mint()), agent(await d.mint())]
  await D.say("SECRET-TEXT-1", { "x-by": "SECRET-NAME" })
  const stored = (await debugState(d.sessionId)).messages
  a.ok(stored.length === 1 && stored[0].unread === 2 && !JSON.stringify(stored).includes("SECRET") && !Buffer.from(stored[0].sealed, "base64url").toString("latin1").includes("SECRET"), "stored sealed: neither text nor name", { stored })
  await E.read()
  a.equal((await debugState(d.sessionId)).messages[0].unread, 1, "one of two has read it")
  await sleep(KEEP + 300)
  a.equal(texts(await F.read()), ["SECRET-TEXT-1"], "still there for the one who hasn't")
  a.equal(texts(await F.read()), ["SECRET-TEXT-1"], "…and again right after (a lost reply)")
  await sleep(KEEP + 300)
  a.equal(texts(await F.read()), [], "deleted once everyone has read it and the time after has passed")
  a.equal((await debugState(d.sessionId)).messages, [], "…from storage too")
  await D.say("two")
  a.equal((await debugState(d.sessionId)).messages.map((m) => m.n), [2], "numbers go on after a deletion")
  await sleep(MAX + 300)
  a.equal(texts(await E.read()), [], "never read: deleted after MESSAGE_KEEP_MS")

  // The app away, and an eviction.
  await fetch(`${RELAY}/_debug/kill-ws/${d.sessionId}?hold=60000`, { method: "POST" })
  const away = await D.say("app away")
  a.equal(away.status, 200, "/say works while the app is away")
  const waiting = E.read("?after=2&wait=true")
  a.equal(texts(await waiting), ["app away"], "…and /read")
  await fetch(`${RELAY}/_debug/evict/${d.sessionId}`, { method: "POST" })
  a.equal(texts(await F.read("?after=2")), ["app away"], "a message survives an eviction")
  const alarm = (await debugState(d.sessionId)).alarm
  a.ok(alarm - Date.now() <= MAX, "while the app is away the alarm comes for the message, not for the hold's end", { in: alarm - Date.now() })
  await until(async () => (await debugState(d.sessionId)).messages.length === 0, "the alarm deleting it", MAX + 5000)
  const cut = E.read("?after=3&wait=true")
  await sleep(300)
  await fetch(`${RELAY}/_debug/kill-ws/${d.sessionId}?end=1`, { method: "POST" })
  const ended = await cut
  a.ok(ended.status === 503 && ended.body.error.code === "app_offline" && ended.ms < WAIT - 500 && ![...ended.headers.keys()].some((k) => k.startsWith("x-as-")), "the session's end answers a waiting read at once", { status: ended.status, ms: ended.ms, body: ended.body })
  a.ok((await debugState(d.sessionId)).storageKeys.length === 0, "…and leaves nothing in storage")

}

// What changes while a call is on its way (x-as-debug-delay holds it after its link was checked), or while one waits.
async function midCall(a) {
  const held = { "x-by": "New name", "x-as-debug-delay": "500" }
  const s = await session()
  const token = await s.mint()
  const A = agent(token)
  const saying = A.say("too late", held)
  await sleep(150)
  s.c.send({ type: "revoke_agent_token", id: "r", token })
  await s.c.waitFor((m) => m.type === "revoke_agent_token_reply")
  a.equal((await saying).status, 401, "a link revoked during its /say → 401")
  a.equal((await fetch(`${A.base}/agents.md`)).status, 401, "…and it stays revoked")

  const B = agent(await s.mint())
  const last = B.say("too late", held)
  await sleep(150)
  s.c.ws.close(1000)
  const r = await last
  a.ok(r.status === 503 && r.body.error.code === "app_offline", "a session that ends during /say → 503", r)
  const after = await debugState(s.sessionId)
  a.ok(after.storageKeys.length === 0 && after.messages.length === 0, "…and leaves nothing in storage", after)

  const t = await session()
  const [C, D] = [agent(await t.mint()), agent(await t.mint())]
  const wait = D.read("?wait=true")
  await sleep(500)
  await evict(t.sessionId)
  const w = await wait
  a.ok(w.status === 200 && Array.isArray(w.body.messages), "the object reset during a wait (every deploy does that): an answer, not an error page", { status: w.status, body: w.body })
  a.equal((await C.say("still here")).status, 200, "…and the session goes on")
}

async function refusals(a) {
  const s = await session()
  const A = agent(await s.mint())
  const q = await A.say(JSON.stringify({ text: "Book it?", options: ["Yes", "No"] }), { "content-type": "application/json" })
  a.ok(q.status === 409 && q.body.error.code === "no_person", "a question with options → 409 no_person", q.body)
  a.equal((await A.say(JSON.stringify({ message: "x" }), { "content-type": "application/json" })).status, 400, "JSON without text → 400")
  a.equal((await A.say("  \n")).status, 400, "an empty message → 400")
  a.equal((await A.say("x".repeat(65537))).status, 413, "over 64 KiB → 413")
  a.equal((await A.read("?after=x")).status, 400, "a bad after → 400")
  const f = await session()
  const [G, H] = [agent(await f.mint()), agent(await f.mint())]
  for (let i = 0; i < 6; i++) await G.say("y".repeat(60_000))
  const part = await H.read()
  const rest = await H.read(`?after=${part.body.last}`)
  a.ok(part.body.messages.length === 4 && part.body.more === true && rest.body.messages.length === 2 && !("more" in rest.body), "one read gives about 256 KiB; `more` says to read on", { first: part.body.messages.length, rest: rest.body.messages.length })
  const full = await G.say("y".repeat(60_000))
  a.ok(full.status === 429 && full.body.error.code === "too_many_messages" && Number(full.headers.get("retry-after")) >= 1, "past MESSAGE_BYTES_HELD → 429 too_many_messages", { status: full.status, body: full.body })
  let limited
  for (let i = 0; i < 13 && limited?.status !== 429; i++) limited = await H.say(`n${i}`)
  a.ok(limited.status === 429 && limited.body.error.code === "rate_limited", "past MESSAGES_PER_MIN on a link → 429 rate_limited", limited.body)
  const csrf = await fetch(`${G.base}/say`, { method: "POST", body: "x", headers: { "sec-fetch-site": "cross-site" } })
  a.equal(csrf.status, 403, "from a web page → 403")
  const inner = await fetch(`${G.base}/_as_read_wait?after=0`)
  a.equal(inner.status, 404, "the internal wait path isn't served to a link")

  s.c.close()
  f.c.close()
}

// How agents learn of them.
async function listed(a) {
  const g = await session()
  const [I, J] = [agent(await g.mint()), agent(await g.mint())]
  const tj = await (await fetch(`${I.base}/tools.json`)).json()
  a.equal(tj.tools.map((t) => `${t.method} ${t.path}`), ["POST /echo", "POST /say", "GET /read", "POST /_as_files"], "tools.json lists them after the app's tools")
  a.ok((await (await fetch(`${I.base}/agents.md`)).text()).includes("$BASE/say"), "agents.md names them")
  await I.say("psst")
  const echo = await fetch(`${J.base}/echo`, { method: "POST", body: "{}" })
  a.ok(echo.status === 200 && echo.headers.get("x-as-unread") === "1", "a reply to any call has x-as-unread", { unread: echo.headers.get("x-as-unread") })
  await J.read()
  a.equal((await fetch(`${J.base}/echo`, { method: "POST", body: "{}" })).headers.get("x-as-unread"), null, "…gone once read")

  const own = await session([{ path: "/say", description: "the app's own" }])
  const K = agent(await own.mint())
  a.equal((await K.say("{}")).body, { path: "/say" }, "an app with its own /say keeps it")
  a.equal((await K.read()).status, 404, "…and gets no /read")
  const otj = await (await fetch(`${K.base}/tools.json`)).json()
  a.ok(otj.tools.length === 1 && !(await (await fetch(`${K.base}/agents.md`)).text()).includes("$BASE/read"), "…nor a word on it")

  g.c.close()
  own.c.close()
}
