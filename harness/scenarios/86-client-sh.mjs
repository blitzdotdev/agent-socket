// 86-client-sh — relay/public/client.sh (served at /client.sh), the ready-made
// client agents.md points to: a sync call, a .js file sent as {code}, a call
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
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# client.sh", baseUrl: RELAY_HTTP, autoReconnect: false,
    tools: [
      { path: "/echo", description: "Echoes the JSON body.", handler: ({ body }) => JSON.parse(body || "{}") },
      { path: "/run", description: "Takes {code}.", handler: ({ body }) => ({ length: JSON.parse(body).code.length }) },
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
    const client = async (...args) => (await run("bash", [script, url, ...args], { cwd: dir, timeout: 60_000 })).stdout

    const echo = await client("/echo", '{"x":1}')
    a.ok(echo.includes("HTTP 200") && echo.includes('{"x":1}'), "a sync call prints the status and the result", { echo })

    fs.writeFileSync(path.join(dir, "s.js"), 'return "héllo"\n')
    const js = await client("/run", "@s.js")
    a.ok(js.includes('"length":15'), "@file.js is sent as {code}", { js })

    const slow = await client("/slow")
    a.ok(slow.includes("HTTP 200") && slow.includes('"done":true'), "a call that goes async is polled to its result", { slow })

    const shot = await client("/shot")
    const saved = fs.readdirSync(path.join(dir, "as-out")).sort()
    const bytes = fs.readFileSync(path.join(dir, "as-out", "image-1.png"))
    a.ok(saved.join() === "image-1.png,image-2.png" && bytes.equals(Buffer.from(PNG, "base64")) && shot.includes('"note":"two"') && !shot.includes(PNG),
      "images come as links and are saved as files (exact bytes); the rest of the result inline", { saved, shot })
  } finally {
    await session.close?.()
    fs.rmSync(dir, { recursive: true, force: true })
  }
}
