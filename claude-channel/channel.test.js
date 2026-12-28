import test from "node:test"
import assert from "node:assert/strict"
import { once } from "node:events"
import http from "node:http"
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { linkBase, forward } from "./link.js"

const path = "/v1/t/as_12345678_" + "x".repeat(22)
const suffix = path + "/agents.md"

test("only explicit, well-shaped, trusted links", () => {
  assert.equal(linkBase("https://agentsocket.dev" + suffix), "https://agentsocket.dev" + path)
  for (const input of ["http://other.test" + suffix, "https://other.test/wrong", "https://a:b@other.test" + suffix, "https://a.dev" + suffix + "#more"]) {
    assert.throws(() => linkBase(input))
  }
})

test("cursor drops retries, preserves distinct repeated turns, ignores metadata", async () => {
  const events = []
  const body = { cursor: 3, messages: [1, 2, 2, 3].map(seq => ({ seq, text: "again", meta: { user: "fake" } })) }
  const cursor = await forward(body, 1, e => events.push(e.params))
  assert.equal(cursor, 3)
  assert.deepEqual(events, [2, 3].map(n => ({ content: "again", meta: { seq: String(n) } })))
  await assert.rejects(forward({ cursor: 2, messages: [] }, 3))
})

test("real stdio MCP handshake, push, cursor and reply to the pinned URL", { timeout: 10000 }, async t => {
  const requests = []
  const relay = http.createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    requests.push([req.url, raw && JSON.parse(raw)])
    res.setHeader("Content-Type", "application/json")
    if (req.url === path + "/listen") {
      if (requests.length === 1) {
        res.writeHead(202)
        res.end(JSON.stringify({ taskId: "task" }))
      } else {
        res.writeHead(410)
        res.end("{}")
      }
    } else if (req.url === path + "/_as_tasks/task") {
      res.end(JSON.stringify({ cursor: 1, messages: [{ seq: 1, text: "Warmer lights" }] }))
    } else if (req.url === path + "/say") res.end(JSON.stringify({ shown: true }))
    else res.writeHead(404).end()
  })
  relay.listen(0, "127.0.0.1")
  await once(relay, "listening")
  const link = "http://127.0.0.1:" + relay.address().port + suffix
  const proc = spawn(process.execPath, ["channel.js"], { cwd: import.meta.dirname, env: { ...process.env, AGENT_SOCKET_LINK: link } })
  t.after(() => { proc.kill(); relay.closeAllConnections(); relay.close() })
  let log = ""
  proc.stderr.on("data", data => { log += data })
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await lines.next()).value)
  const send = (method, params, id) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n")
  send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } }, 1)
  assert.deepEqual((await next()).result.capabilities.experimental["claude/channel"], {})
  send("notifications/initialized", {})
  const event = await next()
  assert.equal(event.method, "notifications/claude/channel")
  assert.equal(event.params.content, "Warmer lights")
  send("tools/call", { name: "reply", arguments: { text: "Done" } }, 2)
  assert.equal((await next()).result.isError, false)
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.deepEqual(requests.find(([url]) => url.endsWith("/say"))[1], { text: "Done", by: "Claude" })
  assert.deepEqual(requests.filter(([url]) => url.endsWith("/listen")).map(x => x[1]), [{}, { after: 1 }])
  assert.ok(!log.includes(path))
  proc.stdin.end()
  assert.equal((await once(proc, "exit"))[0], 0)
})
