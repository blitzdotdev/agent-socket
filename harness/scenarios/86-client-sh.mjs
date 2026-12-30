// 86-client-sh — relay/public/client.sh (served at /client.sh), the ready-made
// client agents.md points to, run without python3, node, jq or perl: a sync call, a .js file sent as {code}, a call
// that goes async (polled to the end), and images saved as files through
// Prefer: images=link.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connect } from "@agent-socket/sdk"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP } from "../lib/relay.mjs"

const run = promisify(execFile)
// A 1×1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="

export default async function () {
  const a = new Assert("86-client-sh")
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-client-"))
  let calls = 0
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# client.sh", baseUrl: RELAY_HTTP, autoReconnect: false,
    tools: [
      { path: "/echo", description: "Echoes the JSON body.", handler: ({ body }) => JSON.parse(body || "{}") },
      { path: "/run", description: "Takes {code}.", handler: ({ body }) => ({ length: JSON.parse(body).code.length }) },
      { path: "/own202", description: "Its own 202.", handler: () => ({ status: 202, body: { job: { taskId: "j1" }, note: "queued" } }) },
      { path: "/late-shot", description: "An image after 6 s.", handler: async () => { await new Promise((r) => setTimeout(r, 6000)); return { img: `data:image/png;base64,${PNG}` } } },
      { path: "/code", description: "Gives {code} back as base64.", handler: ({ body }) => (calls++, { b64: Buffer.from(JSON.parse(body).code).toString("base64") }) },
      { path: "/slow", description: "Answers after 7 s.", handler: async () => { await new Promise((r) => setTimeout(r, 7000)); return { done: true } } },
      { path: "/shot", description: "Two images.", handler: () => ({ a: `data:image/png;base64,${PNG}`, b: { c: `data:image/png;base64,${PNG}` }, note: "two" }) },
    ],
  })
  try {
    const { url } = await session.mintAgentToken({ label: "client.sh" })
    const res = await fetch(`${RELAY_HTTP}/client.sh`)
    const script = path.join(dir, "client.sh")
    fs.writeFileSync(script, await res.text())
    a.ok(res.status === 200 && fs.readFileSync(script, "utf8").startsWith("#!/usr/bin/env bash"), "the relay serves /client.sh")
    // Stand-ins, first on the PATH, for what it must not need: each notes that it was called, and fails.
    const bin = path.join(dir, "bin"), called = path.join(dir, "called")
    fs.mkdirSync(bin)
    for (const c of ["python3", "python", "node", "jq", "perl"]) fs.writeFileSync(path.join(bin, c), `#!/bin/sh\necho ${c} >> "${called}"\nexit 127\n`, { mode: 0o755 })
    const client = async (...args) => (await run("bash", [script, url, ...args], { cwd: dir, timeout: 60_000, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } })).stdout

    const echo = await client("/echo", '{"x":1}')
    a.ok(echo.includes("HTTP 200") && echo.includes('{"x":1}'), "a sync call prints the status and the result", { echo })

    fs.writeFileSync(path.join(dir, "s.js"), 'return "héllo"\n')
    const js = await client("/run", "@s.js")
    a.ok(js.includes('"length":15'), "@file.js is sent as {code}", { js })

    const odd = 'const a = "q\\n\\\\";\n\tif (a) { return `é ${a}` } // \'x\' %s & /\r\n\n// end'
    fs.writeFileSync(path.join(dir, "odd.js"), odd)
    a.ok((await client("/code", "@odd.js")).includes(Buffer.from(odd).toString("base64")), "…exactly: quotes, backslashes, tabs, CR LF, blank lines, no newline at the end")
    for (const ch of ["\u0001", "\0"]) {
      fs.writeFileSync(path.join(dir, "ctl.js"), `a${ch}b`)
      a.ok(await client("/code", "@ctl.js").then(() => false, (e) => e.stderr.includes("control characters")), "a file it can't send exactly is refused", { ch: ch.charCodeAt(0) })
    }

    const slow = await client("/slow")
    a.ok(slow.includes("HTTP 200") && slow.includes('"done":true'), "a call that goes async is polled to its result", { slow })

    const shot = await client("/shot")
    const saved = fs.readdirSync(path.join(dir, "as-out")).sort()
    const bytes = fs.readFileSync(path.join(dir, "as-out", "image-1.png"))
    a.ok(saved.join() === "image-1.png,image-2.png" && bytes.equals(Buffer.from(PNG, "base64")) && shot.includes('"note":"two"') && !shot.includes(PNG),
      "images come as links and are saved as files (exact bytes); the rest of the result inline", { saved, shot })
    const lateDir = path.join(dir, "late")
    const late = (await run("bash", [script, url, "/late-shot"], { cwd: dir, timeout: 60_000, env: { ...process.env, OUT: lateDir, PATH: `${bin}:${process.env.PATH}` } })).stdout
    a.ok(fs.readdirSync(lateDir).join() === "image-1.png" && fs.readFileSync(path.join(lateDir, "image-1.png")).equals(Buffer.from(PNG, "base64")), "an image in a result that went async is saved too", { late })
    const own = await client("/own202")
    a.ok(own.includes("HTTP 202") && own.includes('"note":"queued"'), "a tool's own 202 with a taskId inside is its result: not polled", { own })
    fs.writeFileSync(path.join(dir, "latin1.js"), Buffer.from([0x22, 0xe9, 0x22, 0x3b, 0x0a, 0x31]))
    a.ok((await client("/run", "@latin1.js")).includes('"length":6'), "a file that isn't UTF-8 is sent whole")
    const before = calls
    const missing = await client("/code", "@nosuch.js").then((out) => ({ out }), (e) => ({ code: e.code, err: e.stderr }))
    a.ok(missing.code > 0 && calls === before, "a body file that can't be read: an error, and nothing is sent", { missing, calls, before })
    a.ok(!fs.existsSync(called), "it needed no python3, node, jq or perl", { called: fs.existsSync(called) && fs.readFileSync(called, "utf8") })
  } finally {
    await session.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
