import { bridge } from "./live.js"

// Optional, independently deployed Worker. A tab link never authorizes paid inference.
const MAX_BYTES = 2 * 1024 * 1024
function reply(status, body = {}) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } })
}

export function authorized(token, provided) {
  return typeof token === "string" && token.length >= 32 && provided === token
}

export default {
  async fetch(req, env) {
    const path = new URL(req.url).pathname
    if (path === "/live" && req.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair())
      // New Workers compatibility dates deliver binary frames as Blob by
      // default. The PCM size and alignment checks operate on ArrayBuffers.
      server.binaryType = "arraybuffer"
      server.accept()
      bridge(server, env, authorized)
      return new Response(null, { status: 101, webSocket: client })
    }
    if (!["/dictate", "/speak"].includes(path) || req.method !== "POST") return reply(404)
    if (!authorized(env.VOICE_TOKEN, req.headers.get("Authorization")?.match(/^Bearer (\S+)$/)?.[1])) return reply(401)
    if (path === "/speak") {
      const length = Number(req.headers.get("Content-Length"))
      if (!length || length > 4096) return reply(413)
      const text = (await req.text()).trim()
      if (!text || text.length > 900) return reply(400)
      try {
        const audio = await env.AI.run("@cf/deepgram/aura-2-en", { text, encoding: "mp3" })
        return new Response(audio, { headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" } })
      } catch { return reply(502) }
    }
    if (req.headers.get("Content-Type")?.split(";")[0] !== "audio/webm") return reply(415)
    const length = Number(req.headers.get("Content-Length"))
    if (!length || length > MAX_BYTES) return reply(413)
    const bytes = new Uint8Array(await req.arrayBuffer())
    if (bytes.length !== length) return reply(400)
    let binary = ""
    for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192))
    try {
      const { text } = await env.AI.run("@cf/openai/whisper-large-v3-turbo", {
        audio: btoa(binary), vad_filter: true,
      })
      return reply(200, { text: text?.trim() || "" })
    } catch {
      return reply(502)
    }
  },
}
