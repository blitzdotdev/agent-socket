// 95-llms-txt — what an agent finds when it knows only the website: /llms.txt, plain text; the front page points to it
// within its first bytes; /agents.md leads there and /extension to the install steps; the command it gives works;
// every link in it to the site answers.

import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { Assert } from "../lib/assert.mjs"

const RELAY = process.env.RELAY_URL
const SITE = "https://agentsocket.dev"

export default async function () {
  const a = new Assert("95-llms-txt")
  const res = await fetch(`${RELAY}/llms.txt`)
  const txt = await res.text()
  a.ok(res.status === 200 && res.headers.get("content-type").startsWith("text/plain") && txt.startsWith("# Agent Socket\n"), "/llms.txt is served as plain text", { type: res.headers.get("content-type") })
  a.ok(/^[\x20-\x7e\n]*$/.test(txt), "…plain ASCII, whatever charset a reader assumes")
  const home = await (await fetch(`${RELAY}/`)).text()
  a.ok(home.slice(0, 500).includes(`${SITE}/llms.txt`), "the front page names it in its first 500 bytes")
  for (const id of ["install", "agents"]) a.ok(home.includes(`id="${id}"`), `the front page has #${id}`)
  const to = async (p) => { const r = await fetch(`${RELAY}${p}`, { redirect: "manual" }); return `${r.status} ${new URL(r.headers.get("location")).href.replace(RELAY, "")}` }
  a.equal([await to("/extension"), await to("/agents.md")], ["302 /#install", "302 /llms.txt"], "/extension → the install steps, /agents.md → /llms.txt")

  // The one command an agent runs from it, as written but for the host.
  const cmd = txt.match(/^1\. Make a link: (curl .*)$/m)[1].replace(SITE, RELAY)
  const made = JSON.parse((await promisify(execFile)("bash", ["-c", cmd])).stdout)
  a.ok(made.link && made.paste.includes(made.invite), "its curl command makes a link", made)
  a.ok((await (await fetch(made.link)).text()).includes("$BASE/say"), "…that says how to go on")

  const provider = JSON.parse((await promisify(execFile)("bash", ["-c", txt.match(/^1\. Make a provider link: (curl .*)$/m)[1].replace(SITE, RELAY)])).stdout)
  a.ok((await (await fetch(provider.link)).text()).includes(provider.api_key), "the command for a provider link, whose agents.md has the app's settings")

  const listed = Object.entries(provider.endpoints).map(([api, path]) => `- ${api}: ${path}`)
  a.ok(listed.length === 6 && listed.every((l) => txt.includes(`${l}\n`)) && txt.includes(provider.docs), "the same endpoints and docs as the command's reply", { listed })

  const own = [...new Set([...txt.matchAll(/https:\/\/agentsocket\.dev(\/[^\s"]*)/g)].map((m) => m[1]))].filter((p) => !p.includes("as_..."))
  a.ok(own.length >= 4, "it links to the site", { own })
  for (const p of own) {
    const r = await fetch(`${RELAY}${p}`, ["/mcp", "/v1/link", "/v1/provider"].includes(p) ? { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: p === "/mcp" ? '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' : "" } : {})
    a.equal(r.status, 200, `${p} answers`)
  }
}
