// 97-files — a file one agent sends the others (relay-do.ts takeFile):
//   - POST /_as_files (the bytes) → {file, bytes, expires_at}; every link of the session gets the exact bytes at
//     $BASE<file>, one made later too; a link of another session doesn't;
//   - its content type is kept, curl's default isn't; a browser would save it, never show it; a web page can't upload;
//   - 4 MiB fits and a byte more → 413; over FILE_BYTES_HELD, or the address's bytes in an hour → 429; an empty body → 400;
//   - the sender's link isn't in the answer, and the storage doesn't have the file's text;
//   - deleted after the first download (RESULT_READ_KEEP_MS), with no app and nothing else going on;
//   - over /mcp: an image as an image, a short text as text, the rest as its URL; a text goes up with call;
//   - with an app: also while it is away; its other results don't change.

import { randomBytes } from "node:crypto"
import { Assert } from "../lib/assert.mjs"
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bootRelay } from "../lib/boot.mjs"
import { connect } from "@agent-socket/sdk"
import { killWs, needsDebug } from "../lib/relay.mjs"

const RELAY = process.env.RELAY_URL
const MIB = 1024 * 1024
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const base = (link) => link.replace(/\/agents\.md$/, "")
const pair = async (relay = RELAY) => { const r = await (await fetch(`${relay}/v1/link`, { method: "POST" })).json(); return [base(r.link), base(r.invite)] }
const send = async (b, body, headers = { "content-type": "application/octet-stream" }) => { const r = await fetch(`${b}/_as_files`, { method: "POST", body, headers }); return { status: r.status, text: await r.clone().text(), json: await r.json().catch(() => null) } }
const get = async (b, file) => { const r = await fetch(b + file); return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) } }

export default async function () {
  const skip = await needsDebug()
  if (skip) return skip
  const a = new Assert("97-files")
  const [A, B] = await pair()

  // Bytes that aren't text: a relay that read them as text would change them.
  const bin = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x0d, 0x0a]), randomBytes(200_000)])
  const up = await send(A, bin, { "content-type": "image/png" })
  a.ok(up.status === 200 && /^\/_as_files\/[\w-]{22}$/.test(up.json.file) && up.json.bytes === bin.length && Date.parse(up.json.expires_at) > Date.now(), "POST /_as_files: {file, bytes, expires_at}", up.json)
  a.ok(!up.text.includes("/v1/t/"), "the answer has no link in it, so the sender passes none on")
  const got = await get(B, up.json.file)
  a.ok(got.status === 200 && got.body.equals(bin), "the other agent gets the exact bytes under its own link", { status: got.status, bytes: got.body.length })
  a.equal([got.headers.get("content-type"), got.headers.get("content-disposition"), got.headers.get("x-content-type-options")], ["image/png", "attachment", "nosniff"], "its type is kept, and a browser saves it")
  a.ok(got.headers.get("content-security-policy")?.includes("sandbox"), "…sandboxed like every reply")
  const third = base((await (await fetch(`${B}/invite`, { method: "POST" })).json()).invite)
  a.ok((await get(third, up.json.file)).body.equals(bin), "a link made later gets it too")
  const [other] = await pair()
  a.equal((await get(other, up.json.file)).status, 404, "a link of another session doesn't")
  a.equal((await get(B, "/_as_files/nope")).status, 404, "an unknown id → 404")

  for (const [type, want] of [["application/x-www-form-urlencoded", "application/octet-stream"], ["not a type", "application/octet-stream"], ["text/html", "text/plain; charset=utf-8"], ["text/csv", "text/csv"]]) {
    const r = await send(A, "<b>hi</b>", { "content-type": type })
    const g = await get(B, r.json.file)
    a.equal([g.headers.get("content-type"), g.headers.get("content-disposition")], [want, "attachment"], `sent as ${type}: served as ${want}, to save`)
  }

  a.equal((await send(A, bin, { "sec-fetch-site": "cross-site" })).status, 403, "a web page can't upload")
  a.equal((await send(A, "")).status, 400, "an empty body → 400")
  a.equal((await fetch(`${A}/_as_files`)).status, 405, "GET without an id → 405")
  const big = randomBytes(4 * MIB)
  const four = await send(A, big)
  a.ok(four.status === 200 && (await get(B, four.json.file)).body.equals(big), "4 MiB fits", four.json)

  await mcp(a, A, B)
  await limits(a)
  await withApp(a)

  // Last: after a body cut off at the limit, wrangler dev answers the connection's next request with a 503 of its own.
  const [C] = await pair()
  const over = await send(C, Buffer.concat([big, Buffer.from("x")]))
  a.equal([over.status, over.json?.error?.code], [413, "body_too_large"], "a byte more → 413")
}

async function mcp(a, A, B) {
  let id = 0
  const call = async (args) => (await (await fetch(`${RELAY}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "call", arguments: args } }) })).json()).result
  const bytes = randomBytes(50_000)
  const png = await call({ link: `${B}/agents.md`, path: (await send(A, bytes, { "content-type": "image/png" })).json.file })
  const img = png.content.find((c) => c.type === "image")
  a.ok(png.content[0].text.includes(B) && img?.mimeType === "image/png" && Buffer.from(img.data, "base64").equals(bytes), "/mcp: an image comes as an image, with its URL", png.content.map((c) => c.type))
  const text = await call({ link: `${B}/agents.md`, path: (await send(A, "a,b\n1,2\n", { "content-type": "text/csv" })).json.file })
  a.ok(text.content[0].text.endsWith("a,b\n1,2\n"), "/mcp: a short text as text", text.content)
  const file = (await send(A, bytes)).json.file
  const rest = await call({ link: `${B}/agents.md`, path: file })
  a.ok(rest.content[0].text.includes(B + file) && rest.content[1]?.type === "resource_link" && rest.content[1].uri === B + file && JSON.stringify(rest).length < 2000, "/mcp: the rest as its URL, under the reader's own link", rest.content)
  const docx = await call({ link: `${B}/agents.md`, path: (await send(A, bytes, { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" })).json.file })
  a.ok(JSON.stringify(docx).length < 2000, "/mcp: an Office file (its type says xml) isn't read as text", docx.content.length)
  const sent = await call({ link: `${A}/agents.md`, path: "/_as_files", body: "# Notes ✓\n", headers: { "content-type": "text/markdown" } })
  const path = sent.content[0].text.match(/"file":"([^"]+)"/)?.[1]
  a.equal(path && (await get(B, path)).body.toString(), "# Notes ✓\n", "/mcp: a text goes up with call")
  a.ok((await call({ link: `${A}/agents.md`, path: "/_as_results/x" })).isError, "/mcp: other internal paths stay refused")
}

// A relay of its own, with small limits: how much is held, and that a file goes by itself.
async function limits(a) {
  const state = mkdtempSync(join(tmpdir(), "as-files-"))
  const relay = await bootRelay({ vars: { DEBUG: "1", HEARTBEAT_TIMEOUT_MS: "15000", FILE_BYTES_HELD: "100000", RESULT_READ_KEEP_MS: "1500", RESULT_KEEP_MS: "20000", LINK_UNUSED_MS: "2500", LINK_IDLE_MS: "20000", FILE_BYTES_PER_ADDRESS_HOUR: "210000" }, state })
  try {
    const [A, B] = await pair(relay.url)
    const secret = "plain words that must not be in the storage"
    const first = await send(A, secret.padEnd(60_000, "."), { "content-type": "text/plain" })
    const over = await send(A, randomBytes(50_000))
    a.equal([first.status, over.status, over.json?.error?.code], [200, 429, "too_many_results"], "over FILE_BYTES_HELD → 429")
    const rows = async () => (await (await fetch(`${relay.url}/_debug/state/${A.match(/as_([0-9A-Z]{8})_/)[1]}`)).json()).results
    a.equal(await rows(), 1, "the refused one isn't kept")
    const stored = () => readdirSync(state, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => readFileSync(join(f.parentPath, f.name)).toString("latin1")).join("\n")
    a.ok(stored().includes("text/plain") && !stored().includes(secret), "the storage has its type, not its text")
    a.equal((await get(B, first.json.file)).status, 200, "downloaded")
    a.equal((await get(B, first.json.file)).status, 200, "…and again, soon after")
    await sleep(3500)
    a.equal(await rows(), 0, "deleted some time after the first download, by the alarm alone")
    a.equal((await get(B, first.json.file)).status, 404, "…and gone for everyone")
    a.equal((await send(A, randomBytes(90_000))).status, 200, "its room is free again, and a link where nobody said anything lives on with a file")
    const [C] = await pair(relay.url)
    const address = await send(C, randomBytes(90_000))
    a.equal([address.status, address.json?.error?.code], [429, "rate_limited"], "past FILE_BYTES_PER_ADDRESS_HOUR → 429, on another link too")
  } finally { await relay.stop(); rmSync(state, { recursive: true, force: true }) }
}

async function withApp(a) {
  let closed = false
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# an app", baseUrl: RELAY,
    onDisconnect: ({ reconnect }) => { if (!closed) setTimeout(reconnect, 2000) },
    tools: [{ path: "/info", description: "an object", handler: () => ({ title: "Page" }) }],
  })
  try {
    const [A, B] = [base((await session.mintAgentToken({ label: "one" })).url), base((await session.mintAgentToken({ label: "two" })).url)]
    const up = await send(A, "from one agent to the other")
    a.equal((await get(B, up.json?.file)).body.toString(), "from one agent to the other", "with an app too", up)
    a.equal((await (await fetch(`${B}/info`, { method: "POST", body: "{}" })).json()).title, "Page", "its own tools answer as before")
    await killWs(A.match(/as_([0-9A-Z]{8})_/)[1], { holdMs: 3000 })
    const away = await send(A, "while it is away")
    a.equal((await get(B, away.json?.file)).body.toString(), "while it is away", "…and while it is away", away)
  } finally { closed = true; await session.close() }
}
