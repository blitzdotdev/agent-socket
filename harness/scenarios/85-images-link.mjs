// 85-images-link — Prefer: images=link. Each data:image/(png|jpeg|webp|gif)
// string in a JSON result becomes the URL of a stored result serving that
// image's exact bytes and type; the rest of the JSON is unchanged:
//   - a call's reply, with Preference-Applied: images=link;
//   - a reply whose image would make it an automatic link (over 256 KiB)
//     comes inline once the image is a link;
//   - a task's result, polled with the Prefer: the same URLs on every poll,
//     and the data URLs again on a poll without it;
//   - a task's result still over 256 KiB once its images are links: one
//     kept copy, linked on every poll (nothing stored twice);
//   - at most 50 images a result (the rest stay inline, no Preference-Applied);
//   - the JSON's numbers keep their source text (big integers, 1e400, -0, 1.0);
//   - JSON nested deeper than the relay looks (5,000 arrays) is answered
//     unchanged, also through /mcp, not 500;
//   - a string that only looks like an image (bad base64) is left alone and
//     doesn't hold back Preference-Applied;
//   - without the Prefer nothing changes; a non-JSON result is unchanged.
// (74 covers an image past the session's result limits staying inline.)

import { Assert } from "../lib/assert.mjs"
import { openRawWs, needsDebug, debugState } from "../lib/relay.mjs"

const RELAY = process.env.RELAY_URL
// A real 1x1 PNG, and "JPEG" bytes covering every byte value.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
const JPEG = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256))
const BIG = Buffer.alloc(300 * 1024, 7)
const url = (type, buf) => `data:${type};base64,${buf.toString("base64")}`
const TINY = url("image/gif", Buffer.from([1, 2, 3]))
// Raw JSON text: numbers JSON.parse would change, and one image.
const EXACT = `{"big":12345678901234567890,"huge":1e400,"neg":-0,"one":1.0,"esc":"\\u00e9","img":"${url("image/png", PNG)}"}`
const DEEP = "[".repeat(5000) + JSON.stringify(TINY) + "]".repeat(5000)
const SHOTS = {
  title: "two shots", n: 42, flag: true, nil: null,
  nested: { shot: url("image/png", PNG), note: "data:image/png;base64, is how it starts" },
  list: [url("image/jpeg", JPEG), "data:text/plain;base64,aGk=", "plain"],
}

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("85-images-link")
  const c = openRawWs()
  await c.waitOpen()
  c.send({ type: "register", appId: "as_app_anon", agentsMd: "# images", tools: ["/shots", "/big", "/text", "/later", "/bigtask", "/many", "/exact", "/deep", "/fake"].map((path) => ({ path, description: path })) })
  const { sessionId } = await c.waitFor((m) => m.type === "register_reply" && m.ok)
  c.send({ type: "mint_agent_token", id: "m1", label: "images" })
  const { token } = await c.waitFor((m) => m.type === "mint_agent_token_reply")
  c.ws.on("message", (d) => {
    const m = JSON.parse(d.toString())
    if (m.type !== "tool_call") return
    const reply = (r) => c.send({ type: "tool_reply", id: m.id, ...r })
    if (m.path === "/shots") reply({ status: 200, body: SHOTS })
    if (m.path === "/big") reply({ status: 200, body: { shot: url("image/webp", BIG), w: 640 } })
    if (m.path === "/text") reply({ status: 200, body: url("image/png", PNG), headers: { "content-type": "text/plain" } })
    if (m.path === "/later") reply({ status: 202, taskId: "shots-1" })
    if (m.path === "/bigtask") reply({ status: 202, taskId: "big-1" })
    if (m.path === "/many") reply({ status: 200, body: { shots: Array.from({ length: 51 }, () => TINY) } })
    if (m.path === "/exact") reply({ status: 200, body: EXACT, headers: { "content-type": "application/json" } })
    if (m.path === "/deep") reply({ status: 200, body: DEEP, headers: { "content-type": "application/json" } })
    if (m.path === "/fake") reply({ status: 200, body: { fake: "data:image/png;base64,AA=A", real: TINY } })
  })
  const call = (path, prefer) => fetch(`${RELAY}/v1/t/${token}${path}`, { method: "POST", body: "{}", headers: prefer ? { prefer } : {} })
  const resultsBase = `${RELAY}/v1/t/${token}/_as_results/`
  const download = async (u) => {
    const r = await fetch(`${RELAY}${new URL(u).pathname}`)
    return { status: r.status, type: r.headers.get("content-type"), buf: Buffer.from(await r.arrayBuffer()) }
  }
  // The JSON with the two images taken out: everything else must be as the app sent it.
  const rest = (j) => ({ ...j, nested: { ...j.nested, shot: "" }, list: ["", ...j.list.slice(1)] })

  // A call's reply.
  const r1 = await call("/shots", "images=link")
  const j1 = await r1.json()
  a.ok(r1.status === 200 && r1.headers.get("preference-applied") === "images=link" && /application\/json/.test(r1.headers.get("content-type") ?? "") && !r1.headers.get("x-as-result"),
    "images=link → 200 JSON inline with Preference-Applied: images=link", { status: r1.status, headers: Object.fromEntries(r1.headers) })
  a.ok(j1.nested.shot.startsWith(resultsBase) && j1.list[0].startsWith(resultsBase) && j1.nested.shot !== j1.list[0], "both images are URLs under the link's /_as_results/", { j1 })
  a.equal(rest(j1), rest(SHOTS), "every other field is unchanged (a text data URL and a string that only mentions one included)")
  const png = await download(j1.nested.shot)
  a.ok(png.status === 200 && png.type === "image/png" && png.buf.equals(PNG), "the PNG's URL serves its exact bytes as image/png", { status: png.status, type: png.type, bytes: png.buf.length })
  const jpeg = await download(j1.list[0])
  a.ok(jpeg.status === 200 && jpeg.type === "image/jpeg" && jpeg.buf.equals(JPEG), "the JPEG's URL serves its exact bytes as image/jpeg", { status: jpeg.status, type: jpeg.type, bytes: jpeg.buf.length })

  // Without the Prefer, or on a non-JSON reply: unchanged.
  const r2 = await call("/shots")
  a.ok(!r2.headers.get("preference-applied") && (await r2.text()) === JSON.stringify(SHOTS), "without the Prefer the reply is the app's JSON, byte for byte")
  const r3 = await call("/text", "images=link")
  a.ok(!r3.headers.get("preference-applied") && (await r3.text()) === url("image/png", PNG), "a text/plain reply is left alone")

  // An image that would make the reply an automatic link.
  const r4 = await call("/big")
  a.equal(r4.headers.get("x-as-result"), "link", "a 400 KiB JSON reply without the Prefer → an automatic link")
  const r5 = await call("/big", "images=link")
  const j5 = await r5.json()
  a.ok(!r5.headers.get("x-as-result") && j5.w === 640 && j5.shot.startsWith(resultsBase), "with images=link it comes inline, its image a URL", { j5 })
  const big = await download(j5.shot)
  a.ok(big.type === "image/webp" && big.buf.equals(BIG), "…serving the 300 KiB image's exact bytes")

  // A task's result.
  a.equal((await call("/later")).status, 202, "the app's task starts")
  c.send({ type: "task_complete", taskId: "shots-1", status: 200, body: SHOTS })
  await new Promise((r) => setTimeout(r, 200))
  const poll = (prefer) => fetch(`${RELAY}/v1/t/${token}/_as_tasks/shots-1`, { headers: prefer ? { prefer } : {} })
  const p1 = await poll("images=link")
  const t1 = await p1.json()
  a.ok(p1.status === 200 && p1.headers.get("x-as-task-state") === "done" && p1.headers.get("preference-applied") === "images=link" && t1.nested.shot.startsWith(resultsBase) && /^shots-1\.\d+\.1$/.test(t1.nested.shot.slice(resultsBase.length)) && t1.list[0] === t1.nested.shot.replace(/1$/, "2"),
    "a task polled with images=link: its images as URLs", { t1, headers: Object.fromEntries(p1.headers) })
  a.equal(rest(t1), rest(SHOTS), "…the rest unchanged")
  a.ok((await download(t1.nested.shot)).buf.equals(PNG) && (await download(t1.list[0])).buf.equals(JPEG), "…their URLs serve the exact bytes")
  const held = (await debugState(sessionId)).results
  a.equal(await (await poll("images=link")).json(), t1, "polled again: the same URLs")
  a.equal((await debugState(sessionId)).results, held, "…and nothing stored twice")
  a.equal(await (await poll()).json(), SHOTS, "polled without the Prefer: the data URLs as the app sent them")

  // A task's result still over 256 KiB once its image is a link: one kept copy, on every poll.
  a.equal((await call("/bigtask")).status, 202, "a big task starts")
  c.send({ type: "task_complete", taskId: "big-1", status: 200, body: { text: "t".repeat(300 * 1024), shot: TINY } })
  await new Promise((r) => setTimeout(r, 200))
  const bigPoll = async () => {
    const r = await fetch(`${RELAY}/v1/t/${token}/_as_tasks/big-1`, { headers: { prefer: "images=link" } })
    return { link: r.headers.get("x-as-result"), json: await r.json(), held: (await debugState(sessionId)).results }
  }
  const b1 = await bigPoll(), b2 = await bigPoll(), b3 = await bigPoll()
  a.ok(b1.link === "link" && b1.json.result_url === b2.json.result_url && b2.json.result_url === b3.json.result_url && b1.held === b3.held,
    "a task over 256 KiB after linking: the same link on every poll, nothing stored twice", { b1: b1.json, b3: b3.json, held: [b1.held, b2.held, b3.held] })
  const bigText = await (await fetch(`${RELAY}${new URL(b1.json.result_url).pathname}`)).json()
  a.ok(bigText.text.length === 300 * 1024 && bigText.shot.startsWith(resultsBase), "…which serves the JSON with the image as a URL")

  // At most 50 images a result.
  const many = await call("/many", "images=link")
  const mj = await many.json()
  a.ok(mj.shots.slice(0, 50).every((s) => s.startsWith(resultsBase)) && mj.shots[50] === TINY && !many.headers.get("preference-applied"),
    "51 images: the first 50 are links, the 51st stays inline, no Preference-Applied", { last: mj.shots.slice(49), applied: many.headers.get("preference-applied") })

  // Numbers keep their source text; only the image changes.
  const exact = await call("/exact", "images=link")
  const exactText = await exact.text()
  const exactUrl = /"img":"([^"]+)"/.exec(exactText)?.[1] ?? ""
  a.ok(exactUrl.startsWith(resultsBase) && exactText === EXACT.replace(url("image/png", PNG), exactUrl), "the rest of the JSON is the app's text, numbers and all", { exactText })

  // Too deep to look into: unchanged, not 500.
  const deep = await call("/deep", "images=link")
  a.ok(deep.status === 200 && (await deep.text()) === DEEP && !deep.headers.get("preference-applied"), "JSON 5,000 arrays deep comes back unchanged", { status: deep.status })
  const mcpDeep = await (await fetch(`${RELAY}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "call", arguments: { link: token, path: "/deep" } } }) })).json()
  a.ok(mcpDeep.result && !mcpDeep.result.isError && mcpDeep.result.content[0].text.startsWith("HTTP 200"), "…and through /mcp", { error: mcpDeep.error })

  // A string that only looks like an image is left alone.
  const fake = await call("/fake", "images=link")
  const fj = await fake.json()
  a.ok(fj.fake === "data:image/png;base64,AA=A" && fj.real.startsWith(resultsBase) && fake.headers.get("preference-applied") === "images=link", "bad base64 is left as it is and doesn't hold back Preference-Applied", { fj, applied: fake.headers.get("preference-applied") })
  c.close()
}
