// 88-sealed-secrets — a secret crosses between an SDK app and the agent's
// machine sealed, with stock openssl on the agent's side (the commands the
// agents.md preamble gives), through the relay over HTTP, client.sh --seal and
// /mcp's call. The plaintext never appears in what the relay answers.
//   receive: the agent sends x-as-seal-to, the tool answers {sealed: ctx.seal(secret)}
//   send:    the agent seals to GET $BASE/_as_seal_key, the tool reads ctx.unseal(sealed)

import { execFile, execFileSync } from "node:child_process"
import { promisify } from "node:util"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { connect } from "@agent-socket/sdk"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP } from "../lib/relay.mjs"

const run = promisify(execFile)
const OAEP = ["-pkeyopt", "rsa_padding_mode:oaep"]
const ssl = (args, input) => execFileSync("openssl", args, { input, stdio: ["pipe", "pipe", "ignore"] })

export default async function () {
  const a = new Assert("88-sealed-secrets")
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "as-seal-home-"))
  const keyPem = path.join(home, ".agent-socket", "seal.pem")
  const SECRET = "sk_live_hünter2_" + Math.random().toString(36).slice(2, 10)
  let received = null
  const session = await connect({
    appId: "as_app_anon", agentsMd: "# sealed secrets", baseUrl: RELAY_HTTP, autoReconnect: false,
    tools: [
      { path: "/api_key", description: "Returns the API key, sealed.", handler: async (ctx) => ({ sealed: await ctx.seal(SECRET) }) },
      { path: "/login", description: "Takes {sealed}.", handler: async (ctx) => { received = await ctx.unseal(JSON.parse(ctx.body).sealed); return { ok: true } } },
    ],
  })
  try {
    const { url } = await session.mintAgentToken({ label: "seal" })
    const base = url.replace(/\/agents\.md$/, "")

    // The machine key, made once as the preamble says.
    fs.mkdirSync(path.dirname(keyPem), { recursive: true })
    execFileSync("bash", ["-c", `umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "${keyPem}"`], { stdio: "ignore" })
    a.equal((fs.statSync(keyPem).mode & 0o777).toString(8), "600", "the machine key is mode 600")
    const pub = ssl(["enc", "-base64", "-A"], ssl(["pkey", "-in", keyPem, "-pubout", "-outform", "DER"])).toString()

    // Receive over HTTP.
    const res = await fetch(`${base}/api_key`, { method: "POST", headers: { "content-type": "application/json", "x-as-seal-to": pub }, body: "{}" })
    const text = await res.text()
    a.ok(res.status === 200 && !text.includes(SECRET), "receive: 200, and the relay's answer doesn't carry the secret", { status: res.status })
    const sealed = JSON.parse(text).sealed
    const opened = ssl(["pkeyutl", "-decrypt", "-inkey", keyPem, ...OAEP], ssl(["enc", "-d", "-base64", "-A"], sealed)).toString("utf8")
    a.equal(opened, SECRET, "receive: openssl pkeyutl -decrypt gives the secret")

    const none = await fetch(`${base}/api_key`, { method: "POST", body: "{}" })
    const noneBody = await none.json()
    a.ok(none.status === 400 && noneBody.error?.code === "seal_required" && !JSON.stringify(noneBody).includes(SECRET), "receive without x-as-seal-to: 400 seal_required", { status: none.status, noneBody })
    const bad = await fetch(`${base}/api_key`, { method: "POST", headers: { "x-as-seal-to": "bm90IGEga2V5" }, body: "{}" })
    a.equal([bad.status, (await bad.json()).error?.code], [400, "seal_key_invalid"], "receive with a bad key: 400 seal_key_invalid")

    // Send: the app's key from the reserved path, sealed with openssl.
    const keyRes = await fetch(`${base}/_as_seal_key`)
    const appKey = await keyRes.text()
    a.ok(keyRes.status === 200 && keyRes.headers.get("content-type").startsWith("text/plain") && /^[A-Za-z0-9+/]+=*$/.test(appKey), "GET $BASE/_as_seal_key: the app's public key, base64 text", { status: keyRes.status, appKey: appKey.slice(0, 80) })
    a.equal((await (await fetch(`${base}/_as_seal_key`)).text()), appKey, "the same key on a second read")
    const appPem = path.join(home, "app.pem")
    ssl(["pkey", "-pubin", "-inform", "DER", "-out", appPem], ssl(["enc", "-d", "-base64", "-A"], appKey))
    const secretFile = path.join(home, "secret.txt")
    fs.writeFileSync(secretFile, SECRET, { mode: 0o600 })
    const toApp = ssl(["enc", "-base64", "-A"], ssl(["pkeyutl", "-encrypt", "-pubin", "-inkey", appPem, ...OAEP, "-in", secretFile])).toString()
    a.ok(!toApp.includes(SECRET), "send: the sealed value isn't the secret")
    const login = await fetch(`${base}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sealed: toApp }) })
    a.ok(login.status === 200 && received === SECRET, "send: ctx.unseal gives the secret openssl sealed", { status: login.status })
    const wrong = await fetch(`${base}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sealed: sealed }) })
    a.equal([wrong.status, (await wrong.json()).error?.code], [400, "unseal_failed"], "send sealed to the wrong key: 400 unseal_failed")
    a.equal((await fetch(`${base}/_as_seal_key`, { method: "POST" })).status, 404, "POST /_as_seal_key: 404")

    // client.sh --seal, with a HOME that has no key yet: it makes one.
    const script = path.join(home, "client.sh")
    fs.writeFileSync(script, await (await fetch(`${RELAY_HTTP}/client.sh`)).text())
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "as-seal-fresh-"))
    const out = path.join(fresh, "key.txt")
    // Its own TMPDIR: client.sh's temporary files (the request body, the reply, the plaintext) must all be gone after.
    const tmpd = fs.mkdtempSync(path.join(os.tmpdir(), "as-seal-tmp-"))
    const env = { ...process.env, HOME: fresh, TMPDIR: tmpd }
    const cs = await run("bash", [script, "--seal", out, url, "/api_key"], { cwd: fresh, env, timeout: 60_000 })
    a.ok(cs.stdout.trim() === out && !cs.stdout.includes(SECRET) && !cs.stderr.includes(SECRET), "client.sh --seal prints only the file's path", { stdout: cs.stdout, stderr: cs.stderr.slice(0, 300) })
    a.ok(fs.readFileSync(out, "utf8") === SECRET && (fs.statSync(out).mode & 0o777) === 0o600, "client.sh --seal: the file holds the secret, mode 600")
    a.ok((fs.statSync(path.join(fresh, ".agent-socket", "seal.pem")).mode & 0o777) === 0o600, "client.sh --seal made the machine key, mode 600")
    a.equal(fs.readdirSync(tmpd), [], "client.sh --seal leaves no temporary files (request body, reply, plaintext)")
    const leftovers = fs.readdirSync(fresh).filter((f) => f.startsWith(".as-seal."))
    a.equal(leftovers, [], "client.sh --seal leaves no temp file")
    let failed = null
    try { await run("bash", [script, "--seal", path.join(fresh, "x.txt"), url, "/login", '{"sealed":"AAAA"}'], { cwd: fresh, env, timeout: 60_000 }) } catch (e) { failed = e }
    a.ok(failed && failed.code === 1 && /HTTP 400: no sealed secret in the reply \(unseal_failed: /.test(failed.stderr) && !fs.existsSync(path.join(fresh, "x.txt")), "client.sh --seal on a reply without `sealed`: exit 1, the error's code, no file", { stderr: failed?.stderr })
    fs.rmSync(fresh, { recursive: true, force: true })

    // The preamble's own commands, exactly as agents.md gives them, run in bash
    // with $BASE set (a fresh HOME: the key command makes the machine key).
    const md = await (await fetch(url)).text()
    const bullet = md.slice(md.indexOf("- Secrets"), md.indexOf("protocol.md#sealed-secrets"))
    const spans = [...bullet.matchAll(/`([^`]+)`/g)].map((m) => m[1])
    const pick = (re) => { const c = spans.find((x) => re.test(x)); if (!c) throw new Error(`no command matching ${re} in the preamble`); return c }
    const makeKey = pick(/^mkdir -p ~\/\.agent-socket/)
    const header = pick(/^x-as-seal-to: \$\(/).slice("x-as-seal-to: ".length)
    const open = pick(/^\(umask 077; printf %s '<sealed>' \|/)
    const fetchKey = pick(/^for i in .*\$BASE\/_as_seal_key/)
    const sealCmd = pick(/^\(set -o pipefail; openssl pkeyutl -encrypt/)
    a.ok(!/rsa_oaep_md|rsa_mgf1_md/.test(bullet) && /rsa_padding_mode:oaep/.test(open) && /rsa_padding_mode:oaep/.test(sealCmd), "the preamble's recipe has only rsa_padding_mode:oaep (LibreSSL has no digest options)")
    const agentHome = fs.mkdtempSync(path.join(os.tmpdir(), "as-seal-preamble-"))
    // Async: the app answering $BASE/_as_seal_key runs in this process.
    const sh = async (cmd) => (await run("bash", ["-c", cmd], { cwd: agentHome, env: { ...process.env, HOME: agentHome, BASE: base }, timeout: 60_000 })).stdout
    await sh(makeKey)
    a.equal((fs.statSync(path.join(agentHome, ".agent-socket", "seal.pem")).mode & 0o777).toString(8), "600", "preamble: the key command makes ~/.agent-socket/seal.pem, mode 600")
    const pre = await fetch(`${base}/api_key`, { method: "POST", headers: { "x-as-seal-to": await sh(`printf %s "${header}"`) }, body: "{}" })
    await sh(open.replace("<sealed>", (await pre.json()).sealed))
    a.equal(fs.readFileSync(path.join(agentHome, "secret.txt"), "utf8"), SECRET, "preamble receive: header + open command give the secret in secret.txt")
    a.equal((fs.statSync(path.join(agentHome, "secret.txt")).mode & 0o777).toString(8), "600", "preamble receive: secret.txt is mode 600")
    a.ok(/delete it when done/.test(bullet), "the preamble says to delete the file when done")
    await sh(fetchKey)
    const preSealed = await sh(sealCmd)
    received = null
    const preLogin = await fetch(`${base}/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sealed: preSealed }) })
    a.ok(preLogin.status === 200 && received === SECRET, "preamble send: fetch-key + seal commands; ctx.unseal gives the secret", { status: preLogin.status })
    fs.writeFileSync(path.join(agentHome, "secret.txt"), "x".repeat(343))
    let tooLong = null
    try { await sh(sealCmd) } catch (e) { tooLong = e }
    a.ok(tooLong && tooLong.code !== 0, "preamble send: a file over 342 bytes makes the seal command fail", { stdout: tooLong?.stdout })
    fs.rmSync(agentHome, { recursive: true, force: true })

    // /mcp's call: the header passes; the reply has the sealed value, never the secret.
    const mcp = async (name, args) => {
      const r = await (await fetch(`${RELAY_HTTP}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()
      return { raw: JSON.stringify(r), text: r.result?.content?.map((c) => c.text).join("\n") ?? "" }
    }
    const viaMcp = await mcp("call", { link: url, path: "/api_key", headers: { "x-as-seal-to": pub } })
    const mcpSealed = JSON.parse(viaMcp.text.slice(viaMcp.text.indexOf("{"))).sealed
    a.ok(viaMcp.text.startsWith("HTTP 200") && !viaMcp.raw.includes(SECRET), "/mcp call with x-as-seal-to: HTTP 200, no plaintext in the MCP result", { text: viaMcp.text.slice(0, 200) })
    a.equal(ssl(["pkeyutl", "-decrypt", "-inkey", keyPem, ...OAEP], ssl(["enc", "-d", "-base64", "-A"], mcpSealed)).toString("utf8"), SECRET, "/mcp call: openssl opens the sealed value")
    const mcpKey = await mcp("call", { link: url, path: "/_as_seal_key" })
    a.ok(mcpKey.text.startsWith("HTTP 200") && mcpKey.text.includes(appKey), "/mcp call /_as_seal_key (GET by default): the app's key", { text: mcpKey.text.slice(0, 120) })
    const mcpOther = await mcp("call", { link: url, path: "/_as_tasks/x" })
    a.ok(/path must be a tool path/.test(mcpOther.raw), "/mcp call still refuses other /_as_ paths", { raw: mcpOther.raw.slice(0, 200) })
  } finally {
    session.close()
    fs.rmSync(home, { recursive: true, force: true })
  }
}
