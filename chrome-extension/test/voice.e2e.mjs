// Called by reconnect.e2e.mjs with Chromium's fake microphone and a real local relay.
import { checkConversation } from "./live.e2e.mjs"
import assert from "node:assert/strict"
import http from "node:http"
import { once } from "node:events"

export async function checkVoice(browser, popup, base) {
  let uploaded = 0
  const server = http.createServer(async (req, res) => {
    for await (const bytes of req) uploaded += bytes.length
    res.writeHead(req.url === "/dictate" && req.headers.authorization === "Bearer " + "x".repeat(32) ? 200 : 401)
    res.end(JSON.stringify({ text: "Draft" }))
  })
  server.listen(0, "127.0.0.1")
  await once(server, "listening")
  const call = async (path, args = {}) => (await fetch(base + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
  })).json()
  let voice
  try {
    // Puppeteer's visibility polling needs animation frames in this test tab.
    await popup.bringToFront()
    await popup.reload({ waitUntil: "domcontentloaded" })
    await popup.waitForSelector("#talk-voice", { visible: true, timeout: 8000 })
    await popup.click("#talk-voice")
    const target = await browser.waitForTarget(t => t.url().includes("/voice.html#"))
    voice = await target.page()
    voice.setDefaultTimeout(8000)
    await voice.waitForSelector("#record:enabled")
    await voice.type("#origin", "http://127.0.0.1:" + server.address().port)
    await voice.type("#token", "x".repeat(32))
    await voice.click("#record")
    await voice.waitForSelector('#record[aria-pressed="true"]')
    await new Promise(resolve => setTimeout(resolve, 400))
    await voice.click("#record")
    await voice.waitForSelector("#send:enabled")
    assert.ok(uploaded > 0)
    assert.equal((await call("/page_info")).person_says, undefined)
    await voice.type("#draft", " edited")
    await voice.click("#send")
    await voice.waitForFunction(() => !document.querySelector("#draft").value)
    assert.equal((await call("/page_info")).person_says.at(-1).text, "Draft edited")
    const { taskId } = await call("/say", { text: "Which one?", wait: true })
    await voice.waitForSelector("#question", { visible: true })
    await voice.type("#draft", "Second")
    await voice.click("#send")
    await voice.waitForFunction(() => !document.querySelector("#draft").value)
    for (let i = 0; i < 30; i++) {
      const result = await fetch(base + "/_as_tasks/" + taskId)
      if (result.status === 200) {
        assert.equal((await result.json()).answer, "Second")
        await checkConversation(voice, call)
        return
      }
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.fail("Spoken answer did not complete the task")
  } finally {
    await voice?.close()
    server.close()
  }
}
