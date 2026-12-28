// Authenticate in the first frame so the credential never appears in a URL.
// No model connection until that frame. Cap each call at 15 minutes.
export function bridge(client, env, authorize) {
  let upstream, opening = false, closed = false
  let timer = setTimeout(() => end(1008), 10000)
  function end(code = 1000) {
    if (closed) return
    closed = true
    clearTimeout(timer)
    try { client.close(code) } catch {}
    try { upstream?.close() } catch {}
  }
  client.addEventListener("close", () => end())
  client.addEventListener("error", () => end(1011))
  client.addEventListener("message", async ({ data }) => {
    if (closed) return
    try {
      if (upstream) {
        if (!(data instanceof ArrayBuffer) || data.byteLength > 8192 || data.byteLength % 2) return end(1008)
        upstream.send(data)
        return
      }
      if (opening || !authorize(env.VOICE_TOKEN, data)) return end(1008)
      opening = true
      const result = await env.AI.run("@cf/deepgram/flux", {
        encoding: "linear16", sample_rate: "16000", mip_opt_out: "true",
      }, { websocket: true })
      upstream = result.webSocket
      upstream.accept()
      if (closed) return upstream.close()
      clearTimeout(timer)
      timer = setTimeout(() => end(), 15 * 60 * 1000)
      upstream.addEventListener("message", ({ data }) => {
        if (!closed && typeof data === "string") client.send(data)
      })
      upstream.addEventListener("close", () => end())
      upstream.addEventListener("error", () => end(1011))
      client.send(JSON.stringify({ event: "Ready" }))
    } catch { end(1011) }
  })
}
