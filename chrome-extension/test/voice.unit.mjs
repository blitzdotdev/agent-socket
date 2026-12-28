import test from "node:test"
import assert from "node:assert/strict"
import { voiceOrigin, voiceTarget, transcribe } from "../lib/voice.js"
import worker from "../../voice/worker.js"

test("only secure origins or loopback, never embedded credentials or paths", () => {
  for (const input of ["http://a.dev", "https://name@a.dev", "https://a.dev/path", "https://a.dev/?token=x"]) {
    assert.throws(() => voiceOrigin(input))
  }
  assert.equal(voiceOrigin("https://a.dev/"), "https://a.dev")
  assert.equal(voiceOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787")
})

test("refuse a new session, wrong tab, pending access and disconnection", () => {
  const target = { tabId: 1, sessionId: "first" }
  const snap = { ...target, connected: true }
  voiceTarget(snap, target)
  for (const change of [{ tabId: 2 }, { sessionId: "new" }, { linkChanged: {} }, { paused: {} }, { navAsk: {} }, { connected: false }]) {
    assert.throws(() => voiceTarget({ ...snap, ...change }, target))
  }
})

test("Worker authenticates and bounds audio before calling Whisper", async t => {
  const token = "a".repeat(32)
  const run = t.mock.fn(async () => ({ text: " hello ", segments: ["private"] }))
  const env = { VOICE_TOKEN: token, AI: { run } }
  const send = (auth, length = 3, type = "audio/webm") => worker.fetch(new Request("https://v.dev/dictate", {
    method: "POST", body: "abc", headers: { Authorization: "Bearer " + auth, "Content-Type": type, "Content-Length": String(length) },
  }), env)
  assert.equal((await send("bad")).status, 401)
  assert.equal((await send(token, 3000000)).status, 413)
  assert.equal((await send(token, 3, "application/json")).status, 415)
  assert.equal(run.mock.callCount(), 0)
  assert.deepEqual(await (await send(token)).json(), { text: "hello" })
  assert.equal(run.mock.calls[0].arguments[1].audio, "YWJj")
  delete env.VOICE_TOKEN
  assert.equal((await send("undefined")).status, 401)
})

test("voice credentials are never forwarded on redirects", async t => {
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.equal(opts.redirect, "error")
    assert.equal(opts.credentials, "omit")
    return Response.json({ text: "  " })
  })
  await assert.rejects(transcribe({ origin: "https://v.dev", token: "x" }, new Blob()), /No speech/)
})

import { bridge } from "../../voice/live.js"
import { authorized } from "../../voice/worker.js"
import { turns, maySend, conversation } from "../lib/conversation.js"

test("only one final per turn, even after an early end, resumption and replay", () => {
  const messages = [], drafts = []
  const receive = turns(s => drafts.push(s), s => messages.push(s))
  for (const event of ["StartOfTurn", "EagerEndOfTurn", "TurnResumed", "Update"]) {
    receive({ event, transcript: "move", turn_index: 0 })
  }
  assert.deepEqual(messages, [])
  for (const event of ["EndOfTurn", "EndOfTurn", "Update"]) receive({ event, transcript: "move left", turn_index: 0 })
  assert.deepEqual(messages, ["move left"])
  assert.equal(drafts.at(-1), "")
  const args = { text: "ok", auto: true }
  assert.ok(maySend(args))
  for (const change of [{ auto: false }, { draft: "pending" }, { asking: true }, { sending: true }, { text: "x".repeat(2001) }]) {
    assert.ok(!maySend({ ...args, ...change }))
  }
})

class Peer extends EventTarget {
  sent = []
  accept() {}
  send(data) { this.sent.push(data) }
  close(code = 1000) { this.code = code }
  message(data) { this.dispatchEvent(new MessageEvent("message", { data })) }
}
test("Flux starts only after auth, passes PCM and transcripts, closes both ends", async t => {
  const token = "x".repeat(32)
  const upstream = new Peer(), bad = new Peer(), client = new Peer()
  const run = t.mock.fn(async () => ({ webSocket: upstream }))
  const env = { AI: { run }, VOICE_TOKEN: token }
  bridge(bad, env, authorized)
  bad.message("bad")
  assert.equal(bad.code, 1008)
  assert.equal(run.mock.callCount(), 0)
  bridge(client, env, authorized)
  client.message(token)
  await Promise.resolve()
  assert.equal(JSON.parse(client.sent[0]).event, "Ready")
  client.message(new ArrayBuffer(2560))
  assert.equal(upstream.sent[0].byteLength, 2560)
  upstream.message("transcript")
  assert.equal(client.sent[1], "transcript")
  client.message("unwanted command")
  assert.equal(client.code, 1008)
  assert.equal(upstream.code, 1000)
})

test("Aura requires a separate credential and receives only the reply", async t => {
  const token = "x".repeat(32)
  const run = t.mock.fn(async () => new Uint8Array([1, 2]))
  const speak = auth => worker.fetch(new Request("https://voice.dev/speak", {
    method: "POST", headers: { Authorization: "Bearer " + auth, "Content-Length": "5" }, body: "hello",
  }), { AI: { run }, VOICE_TOKEN: token })
  assert.equal((await speak("no")).status, 401)
  assert.equal(run.mock.callCount(), 0)
  assert.equal((await speak(token)).headers.get("content-type"), "audio/mpeg")
  assert.equal(run.mock.calls[0].arguments[1].text, "hello")
})

test("end while waiting for mic permission releases late tracks and ignores late transcripts", async t => {
  const saved = { AudioContext: globalThis.AudioContext, WebSocket: globalThis.WebSocket, chrome: globalThis.chrome }
  const media = navigator.mediaDevices
  t.after(() => {
    Object.assign(globalThis, saved)
    navigator.mediaDevices = media
  })
  let socket, permit
  const close = t.mock.fn(), release = t.mock.fn(), final = t.mock.fn()
  globalThis.WebSocket = class extends Peer { constructor() { super(); socket = this } }
  globalThis.AudioContext = class { audioWorklet = { async addModule() {} }; async resume() {}; close = close }
  globalThis.chrome = { runtime: { getURL: s => s } }
  navigator.mediaDevices = { getUserMedia: () => new Promise(resolve => { permit = resolve }) }
  const call = conversation({ origin: "https://v.dev", token: "secret" }, {
    status() {}, interim() {}, ended() {}, final,
  })
  socket.onmessage({ data: '{"event":"Ready"}' })
  await Promise.resolve()
  call.stop()
  permit({ getTracks: () => [{ stop: release }] })
  await Promise.resolve()
  socket.onmessage({ data: '{"event":"EndOfTurn","turn_index":0,"transcript":"late"}' })
  assert.equal(close.mock.callCount(), 1)
  assert.equal(release.mock.callCount(), 1)
  assert.equal(final.mock.callCount(), 0)
})
