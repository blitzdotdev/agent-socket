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
