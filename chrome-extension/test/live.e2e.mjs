// Local stand-in for the optional voice Worker. Chromium still runs its
// real mic, AudioWorklet, WebSocket, decoder and playback pipeline.
import assert from "node:assert/strict"
import { once } from "node:events"
import http from "node:http"
import { WebSocketServer } from "ws"

function silentReply() {
  const wav = Buffer.alloc(44 + 4 * 16000 * 2)
  wav.write("RIFF")
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write("WAVEfmt ", 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(16000, 24)
  wav.writeUInt32LE(32000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write("data", 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  return wav
}

export async function checkConversation(voice, call) {
  const token = "y".repeat(32)
  let spoken = "", frames = 0
  const server = http.createServer(async (req, res) => {
    if (req.url !== "/speak" || req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end()
    for await (const part of req) spoken += part
    res.writeHead(200, { "Content-Type": "audio/wav" }).end(silentReply())
  })
  const sockets = new WebSocketServer({ server, path: "/live" })
  sockets.on("connection", socket => {
    socket.once("message", data => {
      if (String(data) !== token) return socket.close(1008)
      socket.send('{"event":"Ready"}')
      socket.on("message", data => {
        if (data.length !== 2560) return socket.close(1008)
        if (++frames === 1) socket.send('{"event":"Update","turn_index":0,"transcript":"warmer"}')
      })
    })
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  try {
    await voice.waitForSelector("#question", { hidden: true })
    await voice.evaluate((origin, token) => {
      document.querySelector("#origin").value = origin
      document.querySelector("#token").value = token
    }, "http://127.0.0.1:" + server.address().port, token)
    await voice.click("#auto")
    await voice.click("#live")
    await voice.waitForFunction(() => document.querySelector("#partial").textContent === "warmer")
    assert.ok(frames > 0)
    assert.equal((await call("/page_info")).person_says.some(m => m.text === "warmer"), false)
    const socket = [...sockets.clients][0]
    for (let i = 0; i < 2; i++) socket.send('{"event":"EndOfTurn","turn_index":0,"transcript":"warmer lights"}')
    await voice.waitForFunction(() => document.querySelector("#status").textContent.startsWith("Queued"))
    assert.equal((await call("/page_info")).person_says.filter(m => m.text === "warmer lights").length, 1)
    await call("/say", { text: "I changed the lights" })
    await voice.waitForFunction(() => document.querySelector("#status").textContent.startsWith("Agent speaking"))
    assert.equal(spoken, "I changed the lights")
    await voice.click("#interrupt")
    await voice.waitForFunction(() => document.querySelector("#status").textContent.startsWith("Listening"))
    await voice.click("#live")
    await voice.waitForSelector("#record", { visible: true })
    assert.equal(await voice.$eval("#auto", el => el.checked), false)
  } catch (error) {
    throw new Error(error.message + " / voice status: " + await voice.$eval("#status", el => el.textContent))
  } finally {
    for (const socket of sockets.clients) socket.terminate()
    sockets.close()
    server.close()
  }
}
