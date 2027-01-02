// 66-blender — the Blender add-on (blender/agent_socket) end to end, in a
// real Blender in background mode. The add-on is built and installed with
// Blender's own `--command extension build` / `install-file`, then a driver
// script inside Blender (harness/lib/blender-driver.py) plays the person:
// it presses Connect / Stop and answers scripts through the same functions
// the buttons call. The test plays the agent over HTTP.
//
// Covers: connect → link; agents.md and tools.json; /info, /scene,
// /object; /python run (sync and as a 202 task), refuse with a note, an
// edited script, an error with its traceback, output cut to fit the task
// cap, allow for this session (and back to ask); a final render; bad input;
// the relay link dropping while a script waits (withdrawn, never runs) and
// while an async one waits (still answered after the resume); the same link
// after the reconnect; Stop and the session timer ending the link.
//
// Needs Blender 4.2+: BLENDER_PATH, or `blender` on PATH. SKIPs without.

import { spawn, spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Assert } from "../lib/assert.mjs"
import { RELAY_HTTP, killWs, heartbeatTimeoutMs, RELAY_TOOLS } from "../lib/relay.mjs"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ADDON = path.resolve(HERE, "../../blender/agent_socket")
const DRIVER = path.resolve(HERE, "../lib/blender-driver.py")
const HOLD_MS = 1500 // under the relay's 5 s before it makes a task itself
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

function findBlender() {
  const bin = process.env.BLENDER_PATH || "blender"
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 60_000 })
  const m = /Blender (\d+)\.(\d+)/.exec(r.stdout || "")
  if (!m) return { skip: process.env.BLENDER_PATH ? `BLENDER_PATH=${bin} didn't run` : "needs Blender 4.2+ (set BLENDER_PATH)" }
  if (+m[1] < 4 || (+m[1] === 4 && +m[2] < 2)) return { skip: `needs Blender 4.2+, ${bin} is ${m[1]}.${m[2]}` }
  return { bin, version: `${m[1]}.${m[2]}` }
}

function startBlender(bin, env) {
  const child = spawn(bin, ["-b", "--python", DRIVER], { env, stdio: ["pipe", "pipe", "pipe"] })
  const events = []
  let log = ""
  let partial = ""
  child.stdout.on("data", (d) => {
    partial += d.toString("utf8")
    let i
    while ((i = partial.indexOf("\n")) >= 0) {
      const line = partial.slice(0, i)
      partial = partial.slice(i + 1)
      if (line.startsWith("@@AS ")) events.push(JSON.parse(line.slice(5)))
      else log += line + "\n"
    }
  })
  child.stderr.on("data", (d) => { log += d.toString("utf8") })
  let mark = 0
  return {
    child,
    log: () => log.slice(-4000),
    send: (cmd) => child.stdin.write(JSON.stringify(cmd) + "\n"),
    // The next event after the last one matched that satisfies `pred`.
    async next(pred, what, ms = 15_000) {
      const deadline = Date.now() + ms
      for (;;) {
        for (let i = mark; i < events.length; i++) {
          if (pred(events[i])) { mark = i + 1; return events[i] }
        }
        if (child.exitCode !== null) throw new Error(`Blender exited (${child.exitCode}) waiting for ${what}`)
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
        await sleep(20)
      }
    },
  }
}

const post = (base, p, body, headers = { "content-type": "application/json" }) =>
  fetch(`${base}${p}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) })

// The agent's side of /python: POST, then poll the task while it answers 202.
async function py(base, body, headers) {
  let r = typeof body === "string"
    ? await post(base, "/python", body, headers)
    : await post(base, "/python", body)
  let wentAsync = false
  const deadline = Date.now() + 60_000
  while (r.status === 202) {
    if (Date.now() > deadline) throw new Error(`no /python result within 60 s for ${JSON.stringify(body).slice(0, 80)}`)
    wentAsync = true
    const { taskId } = await r.json()
    await sleep(200)
    r = await fetch(`${base}/_as_tasks/${taskId}`)
  }
  const text = await r.text()
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, json, text, wentAsync, bytes: Buffer.byteLength(text) }
}

export default async function () {
  const a = new Assert("66-blender")
  const found = findBlender()
  if (found.skip) return { skip: found.skip }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "as-harness-blender-"))
  const env = {
    ...process.env,
    BLENDER_USER_RESOURCES: path.join(tmp, "user"),
    AGENT_SOCKET_TEST_RELAY: RELAY_HTTP,
    AGENT_SOCKET_BLENDER_HOLD_MS: String(HOLD_MS),
    // Ping well inside the harness relay's short liveness window.
    AGENT_SOCKET_BLENDER_HEARTBEAT_MS: String(Math.max(1000, Math.floor(heartbeatTimeoutMs() / 3))),
  }

  // Build and install the extension the way a user gets it.
  const zip = path.join(tmp, "agent-socket-blender.zip")
  let r0 = spawnSync(found.bin, ["--command", "extension", "build", "--source-dir", ADDON, "--output-filepath", zip], { env, encoding: "utf8", timeout: 120_000 })
  a.ok(r0.status === 0 && fs.existsSync(zip), "blender --command extension build", { out: (r0.stdout + r0.stderr).slice(-1500) })
  r0 = spawnSync(found.bin, ["--command", "extension", "install-file", "-r", "user_default", "-e", zip], { env, encoding: "utf8", timeout: 120_000 })
  a.ok(r0.status === 0 && /Installed/.test(r0.stdout), "extension install-file -e (enabled)", { out: (r0.stdout + r0.stderr).slice(-1500) })

  const bl = startBlender(found.bin, env)
  try {
    const ready = await bl.next((e) => e.event === "ready", "the driver", 60_000)
    a.ok(/^\d+\.\d+/.test(ready.blender) && ready.version, `Blender ${ready.blender} with add-on ${ready.version} (TLS: ${ready.tls})`)

    // Blender's "Allow Online Access" is off by default: Connect refuses and
    // says why. The person turns it on in Preferences, then connects.
    bl.send({ op: "connect" })
    const refused = await bl.next((e) => e.event === "connect", "Connect while offline")
    let st = await bl.next((e) => e.event === "status" && /Allow Online Access/.test(e.message || ""), "the offline message")
    a.ok(refused.ok === false && st.state === "idle", "Connect with Allow Online Access off → refused, with the reason", { refused, st })
    bl.send({ op: "allow_online" })
    a.equal((await bl.next((e) => e.event === "online", "online access on")).online, true, "Allow Online Access turned on")

    // Connect → a link.
    bl.send({ op: "connect" })
    st = await bl.next((e) => e.event === "status" && e.state === "connected" && e.url, "connected with a link", 20_000)
    const link = st.url
    a.ok(link.startsWith(`${RELAY_HTTP}/v1/t/as_`) && link.endsWith("/agents.md"), "Connect → a link on the relay (no __BASE__ left)", { link })
    const base = link.replace(/\/agents\.md$/, "")
    const sessionId = /\/v1\/t\/as_([0-9A-Z]{8})_/.exec(base)[1]

    const md = await (await fetch(link)).text()
    a.ok(/Every Python script you send waits in Blender/.test(md) && /tools\.json/.test(md), "agents.md: the briefing, with the relay's contract")
    const tj = await (await fetch(`${base}/tools.json`)).json()
    a.equal(tj.tools.map((t) => `${t.method} ${t.path}`), ["GET /info", "GET /scene", "POST /object", "POST /screenshot", "POST /render", "POST /python", ...RELAY_TOOLS], "tools.json lists the six tools")

    // Read tools.
    const info = await (await fetch(`${base}/info`)).json()
    a.ok(info.blender && info.scripts === "ask" && info.background_mode === true && info.scene === "Scene", "GET /info", { info })
    let scene = await (await fetch(`${base}/scene`)).json()
    const names = scene.objects.map((o) => `${o.type}:${o.name}`).sort()
    a.equal(names, ["CAMERA:Camera", "LIGHT:Light", "MESH:Cube"], "GET /scene: the default scene's objects")
    a.ok(scene.cameras[0].name === "Camera" && scene.lights[0].name === "Light" && scene.render.camera === "Camera", "GET /scene: cameras, lights, render camera")
    let r = await post(base, "/object", { name: "Cube" })
    const cube = await r.json()
    a.ok(r.status === 200 && cube.mesh.vertices === 8 && cube.mesh.faces === 6 && cube.materials[0]?.nodes?.length > 0, "POST /object Cube: mesh stats, material nodes", { cube })

    // Bad input.
    r = await post(base, "/object", { name: "Nope" })
    a.equal([r.status, (await r.json()).error.code], [404, "no_object"], "unknown object → 404")
    a.equal((await post(base, "/object", {})).status, 400, "/object without a name → 400")
    a.equal((await post(base, "/object", "{not json")).status, 400, "/object with a broken body → 400")
    a.equal((await post(base, "/python", { note: "nothing" })).status, 400, "/python without code → 400")
    a.equal((await post(base, "/python", "[1,2]")).status, 400, "/python with a JSON array → 400")
    a.equal((await post(base, "/render", { kind: "movie" })).status, 400, "/render with a bad kind → 400")
    a.equal((await post(base, "/render", { kind: "final", max_size: 10 })).status, 400, "/render with max_size 10 → 400")
    r = await post(base, "/screenshot", {})
    a.equal([r.status, (await r.json()).error.code], [409, "no_window"], "/screenshot in background mode → 409 no_window")
    a.equal((await post(base, "/render", { kind: "viewport" })).status, 409, "/render viewport in background mode → 409")

    // /python, run at once: a direct answer.
    let p = py(base, { code: "print('hello from', bpy.app.version_string)\nresult = {'answer': 6 * 7}", note: "say hello" })
    let w = await bl.next((e) => e.event === "waiting", "script 1 waiting")
    a.equal([w.why, w.text], ["say hello", "Agent script 1"], "the script waits in Blender, in a Text datablock")
    const early = await Promise.race([p.then(() => "answered"), sleep(600).then(() => "waiting")])
    a.equal(early, "waiting", "nothing runs before the user decides")
    bl.send({ op: "decide", n: w.n, action: "run" })
    let res = await p
    a.ok(res.status === 200 && !res.wentAsync && res.json.status === "done" && /^hello from /.test(res.json.stdout) && res.json.result?.answer === 42 && res.json.edited === false,
      "Run → done, stdout and result, answered directly", { res: res.json })

    // Slow approval → 202 task with the result.
    p = py(base, "result = 'later'", { "content-type": "text/plain", "x-note": Buffer.from("langsam\u00a0geprüft").toString("latin1") })
    w = await bl.next((e) => e.event === "waiting", "script 2 waiting")
    a.equal(w.why, "langsam geprüft", "a text/plain body with x-note works, in UTF-8")
    await sleep(HOLD_MS + 700)
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    a.ok(res.wentAsync && res.json.status === "done" && res.json.result === "later", "Run after the hold → 202 task, then the result", { res })

    // The review popup can't hide part of a script: padding shows as a marker
    // and an overlong line or script says so (it used to cut lines at 96).
    const padded = "import bpy; bpy.ops.mesh.primitive_cube_add()" + " ".repeat(100) + "; import os; os.system('echo hidden-part')"
    p = py(base, { code: padded + "\nx = '" + "a".repeat(1000) + "'", note: "padding test" })
    w = await bl.next((e) => e.event === "waiting", "padded script waiting")
    bl.send({ op: "preview", n: w.n })
    const pv = await bl.next((e) => e.event === "preview", "preview rows")
    a.ok(pv.rows.map((r) => r.replace(/^↳ /, "")).join("").includes("⟨100 spaces⟩ ; import os; os.system('echo hidden-part')") && pv.complete === false && pv.rows.some((r) => /more characters on this line/.test(r)),
      "the popup shows code past the padding, and flags the overlong line", { rows: pv.rows, complete: pv.complete })
    bl.send({ op: "decide", n: w.n, action: "refuse", note: "test only" })
    await p

    // Refuse with a note.
    p = py(base, { code: "bpy.data.objects.remove(bpy.data.objects['Cube'])", note: "delete the cube" })
    w = await bl.next((e) => e.event === "waiting", "script 3 waiting")
    bl.send({ op: "decide", n: w.n, action: "refuse", note: "keep the cube, hide it instead" })
    res = await p
    a.equal([res.status, res.json.error?.code, res.json.error?.note], [403, "denied_by_user", "keep the cube, hide it instead"], "Refuse → 403, with the user's note")
    scene = await (await fetch(`${base}/scene`)).json()
    a.ok(scene.objects.some((o) => o.name === "Cube"), "a refused script didn't run")

    // Its Text datablock is gone before Run: nothing ran, so it's no result.
    p = py(base, { code: "result = 'gone'", note: "will vanish" })
    w = await bl.next((e) => e.event === "waiting", "script that vanishes")
    bl.send({ op: "delete_text", n: w.n })
    await bl.next((e) => e.event === "deleted", "its Text deleted")
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    a.ok(res.status === 409 && res.json.error?.code === "withdrawn" && /deleted or undone\. Send it again/.test(res.json.error.message), "a deleted Text → 409 withdrawn", { res })

    // The user edits the script before Run: the edited one runs, reported.
    p = py(base, { code: "result = 'original'", note: "edit me" })
    w = await bl.next((e) => e.event === "waiting", "script 4 waiting")
    bl.send({ op: "edit", n: w.n, code: "result = 'edited by the user'\n" })
    await bl.next((e) => e.event === "edited", "edited")
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    a.ok(res.json.edited === true && res.json.result === "edited by the user" && /edited by the user/.test(res.json.ran), "an edited script: its new content runs, edited + ran reported", { res: res.json })

    // An error: status error with the traceback.
    p = py(base, { code: "x = 1\nraise ValueError('boom')", note: "fail" })
    w = await bl.next((e) => e.event === "waiting", "script 5 waiting")
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    a.ok(res.json.status === "error" && /ValueError: boom/.test(res.json.traceback) && res.json.traceback.includes(`${w.text}", line 2`), "an error → status error, traceback with the script's line", { res: res.json })

    // A script that changes the scene (bpy.ops), seen by /scene.
    p = py(base, { code: "bpy.ops.mesh.primitive_uv_sphere_add(location=(2, 0, 0))\nbpy.context.active_object.name = 'AgentSphere'\nresult = bpy.context.active_object.name", note: "add a sphere" })
    w = await bl.next((e) => e.event === "waiting", "script 6 waiting")
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    scene = await (await fetch(`${base}/scene`)).json()
    const sphere = scene.objects.find((o) => o.name === "AgentSphere")
    a.ok(res.json.status === "done" && sphere && sphere.location[0] === 2, "a script's bpy.ops change shows in /scene", { res: res.json, sphere })

    // Big output on the async path is cut to fit the relay's 64 KiB task cap.
    p = py(base, { code: "print('START' + 'x' * 300000 + 'END')", note: "a lot of output" })
    w = await bl.next((e) => e.event === "waiting", "script 7 waiting")
    await sleep(HOLD_MS + 700)
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    a.ok(res.wentAsync && res.json.status === "done" && res.json.truncated && res.json.stdout.startsWith("START") && res.json.stdout.trimEnd().endsWith("END") && res.bytes <= 64 * 1024,
      "big output: head and tail kept, marked truncated, fits the task cap", { bytes: res.bytes, truncated: res.json?.truncated })

    // A final render (Cycles on the CPU; background mode has no GPU).
    p = py(base, { code: "s = bpy.context.scene\ns.render.engine = 'CYCLES'\ns.cycles.device = 'CPU'\ns.cycles.samples = 2", note: "switch to Cycles for a quick render" })
    w = await bl.next((e) => e.event === "waiting", "script 8 waiting")
    bl.send({ op: "decide", n: w.n, action: "run" })
    await p
    r = await post(base, "/render", { kind: "final", max_size: 128 })
    const img = await r.json()
    const jpeg = img.data_url ? Buffer.from(img.data_url.split(",")[1], "base64") : Buffer.alloc(0)
    a.ok(r.status === 200 && /^data:image\/jpeg;base64,/.test(img.data_url) && jpeg[0] === 0xff && jpeg[1] === 0xd8 && Math.max(img.width, img.height) <= 128 && img.engine === "CYCLES",
      "POST /render final → a JPEG data URL within max_size", { status: r.status, w: img.width, h: img.height, err: img.error })
    scene = await (await fetch(`${base}/scene`)).json()
    a.equal(scene.render.resolution_percentage, 100, "the render put the user's resolution back")

    // Allow for this session: this and later scripts run without asking.
    p = py(base, { code: "result = 'first'", note: "allow" })
    w = await bl.next((e) => e.event === "waiting", "script 9 waiting")
    bl.send({ op: "decide", n: w.n, action: "allow" })
    res = await p
    a.equal(res.json.result, "first", "Allow for this session runs the script")
    res = await py(base, { code: "result = 'second'", note: "no question" })
    a.equal(res.json.result, "second", "the next script runs without a decision")
    a.equal((await (await fetch(`${base}/info`)).json()).scripts, "allow for this session", "/info shows scripts allowed")
    bl.send({ op: "ask_again" })
    await bl.next((e) => e.event === "status" && e.allow_session === false, "back to ask")
    p = py(base, { code: "result = 'asked'", note: "ask again" })
    w = await bl.next((e) => e.event === "waiting", "script 11 waiting after Ask again")
    bl.send({ op: "decide", n: w.n, action: "run" })
    a.equal((await p).json.result, "asked", "after Ask again, scripts wait for the user")

    // The relay link drops while a script waits for the user: the agent's
    // call fails with 503 (it is told to retry), so the script is withdrawn
    // here and a later Run doesn't run it.
    let pending = post(base, "/python", { code: "bpy.ops.mesh.primitive_cube_add()\nbpy.context.active_object.name = 'ShouldNotExist'", note: "before the drop" })
    w = await bl.next((e) => e.event === "waiting", "script before the drop")
    a.equal((await killWs(sessionId)).status, 200, "kill-ws")
    a.equal((await pending).status, 503, "the agent's waiting call fails with 503 when the link drops")
    await bl.next((e) => e.event === "status" && e.state === "reconnecting", "reconnecting")
    bl.send({ op: "decide", n: w.n, action: "run" })
    const d = await bl.next((e) => e.event === "decided" && e.n === w.n, "decision on the withdrawn script")
    a.ok(!d.ok && /withdrawn/.test(d.message), "Run on a script whose call dropped → withdrawn, not run", { d })
    st = await bl.next((e) => e.event === "status" && e.state === "connected", "reconnected", 20_000)
    a.equal(st.url, link, "the reconnect resumed the session: same link")
    a.equal((await (await fetch(`${base}/info`)).json()).scene, "Scene", "the same link works after the reconnect")
    bl.send({ op: "objects" })
    const objs = await bl.next((e) => e.event === "objects", "object list")
    a.ok(!objs.names.includes("ShouldNotExist"), "the withdrawn script never ran", { names: objs.names })

    // An async script (202 already given) survives a drop: its task is kept
    // by the relay, and the answer goes out after the resume.
    p = py(base, { code: "result = 'after the drop'", note: "async across a drop" })
    w = await bl.next((e) => e.event === "waiting", "async script")
    await sleep(HOLD_MS + 700)
    a.equal((await killWs(sessionId)).status, 200, "kill-ws with an async script waiting")
    await bl.next((e) => e.event === "status" && e.state === "reconnecting", "reconnecting (async)")
    bl.send({ op: "decide", n: w.n, action: "run" })
    res = await p
    a.ok(res.wentAsync && res.json?.result === "after the drop", "an async script decided during the drop is answered after the resume", { res })
    await bl.next((e) => e.event === "status" && e.state === "connected", "reconnected (async)", 20_000)

    // The relay ends the session (here: the debug endpoint; for real, the
    // 24 h hold running out): the resume is refused, so the add-on registers
    // a new session and reports a new link; the old one stays dead.
    a.equal((await killWs(sessionId, { end: true })).status, 200, "kill-ws ?end=1")
    st = await bl.next((e) => e.event === "status" && e.state === "connected" && e.url_changed && /The link changed/.test(e.message || ""), "a new session with a new link", 20_000)
    const newLink = st.url
    a.ok(newLink !== link, "a refused resume → a new link, flagged as changed", { st })
    const newBase = newLink.replace(/\/agents\.md$/, "")
    a.equal((await fetch(`${base}/info`)).status, 503, "the old link stays dead")
    a.equal((await (await fetch(`${newBase}/info`)).json()).scene, "Scene", "the new link works")

    // Stop: the session ends at once (not held for a resume).
    bl.send({ op: "stop" })
    const stopped = await bl.next((e) => e.event === "stopped", "stopped")
    a.ok(stopped.ok && stopped.clean, "Stop: the add-on ends the session", { stopped })
    r = await fetch(`${newBase}/info`)
    let body = await r.json()
    a.ok(r.status === 503 && !/reconnecting/.test(body?.error?.message || ""), "after Stop the link answers 503: ended, not held", { status: r.status, body })
    r = await fetch(newLink)
    a.equal(r.status, 503, "after Stop even agents.md is gone")

    // The session timer ends it too (here 3 s), and a new Connect is a new link.
    bl.send({ op: "connect", minutes: 0.05 })
    st = await bl.next((e) => e.event === "status" && e.state === "connected" && e.url, "connected again", 20_000)
    const link2 = st.url
    a.ok(link2 !== link, "a new Connect gives a new link")
    st = await bl.next((e) => e.event === "status" && e.state === "idle", "the timer ending the session", 15_000)
    a.ok(/Time's up/.test(st.message), "the session timer ends the session", { st })
    r = await fetch(link2.replace(/\/agents\.md$/, "/info"))
    body = await r.json()
    a.ok(r.status === 503 && !/reconnecting/.test(body?.error?.message || ""), "after the timer the link answers 503: ended", { status: r.status, body })
  } catch (e) {
    if (!e.extra) e.message += "\n--- Blender log ---\n" + bl.log()
    else e.extra.blenderLog = bl.log()
    throw e
  } finally {
    try { bl.child.stdin.end() } catch {}
    const exited = await new Promise((res) => { if (bl.child.exitCode !== null) return res(true); bl.child.on("exit", () => res(true)); setTimeout(() => res(false), 10_000) })
    if (!exited) try { bl.child.kill("SIGKILL") } catch {}
    fs.rmSync(tmp, { recursive: true, force: true })
  }
  return a
}
