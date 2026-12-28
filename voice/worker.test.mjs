// Run the Worker under workerd with a local AI binding double. This covers
// compatibility-date-dependent behavior that Node's WebSocket mocks miss.
import assert from "node:assert/strict"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import test from "node:test"
import { Miniflare } from "miniflare"
import WebSocket from "ws"

const mock = `
  import voice from "./worker.js"
  const AI = {
    async run(name, args, options) {
      if (name.endsWith("turbo")) return { text: atob(args.audio) }
      if (name.includes("aura")) return new Response("audio").body
      if (!options.websocket) throw Error("Expected a streaming request")
      const [app, provider] = Object.values(new WebSocketPair())
      provider.binaryType = "arraybuffer"
      provider.accept()
      provider.addEventListener("message", e => provider.send(JSON.stringify({ bytes: e.data.byteLength })))
      return { webSocket: app }
    },
  }
  export default { fetch(req, env) { return voice.fetch(req, { AI, VOICE_TOKEN: env.VOICE_TOKEN }) } }
`

test("workerd accepts audio uploads and forwards a binary microphone frame to Flux", { timeout: 15000 }, async t => {
  const token = "a".repeat(32)
  const config = JSON.parse(readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8"))
  const mf = new Miniflare({
    host: "127.0.0.1", compatibilityDate: config.compatibility_date, modulesRoot: import.meta.dirname,
    bindings: { VOICE_TOKEN: token },
    modules: [
      { type: "ESModule", path: import.meta.dirname + "/mock.js", contents: mock },
      { type: "ESModule", path: import.meta.dirname + "/worker.js" },
      { type: "ESModule", path: import.meta.dirname + "/live.js" },
    ],
  })
  t.after(() => mf.dispose())
  const base = await mf.ready
  const post = (path, body) => fetch(new URL(path, base), {
    method: "POST", headers: { "Content-Type": "audio/webm", Authorization: "Bearer " + token }, body,
  })
  assert.deepEqual(await (await post("/dictate", "message")).json(), { text: "message" })
  assert.equal(await (await post("/speak", "hello")).text(), "audio")
  const socket = new WebSocket(new URL("/live", base).href.replace(/^http/, "ws"))
  t.after(() => socket.terminate())
  await once(socket, "open")
  const reply = async data => {
    socket.send(data)
    const [bytes] = await once(socket, "message", { signal: AbortSignal.timeout(3000) })
    return JSON.parse(bytes)
  }
  assert.equal((await reply(token)).event, "Ready")
  assert.equal((await reply(Buffer.alloc(2560))).bytes, 2560)
  socket.close()
  await once(socket, "close")
})
