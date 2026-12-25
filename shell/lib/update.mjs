// Installing versions of this package under versions/, and following npm's `latest`.

import { execFileSync } from "node:child_process"
import crypto from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { at, readJson, writeJson } from "./files.mjs"

const NPM = process.env.AGENT_SOCKET_SHELL_NPM || "https://registry.npmjs.org"

function newer(a, b) {
  const [x, y] = [a, b].map((v) => v.split(/[.-]/).map(Number))
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i]
  return false
}

// Puts the package in `from` in place as `version`; what was there under that name goes.
export function placeVersion(from, version) {
  const dir = at("versions", version)
  fs.rmSync(dir, { recursive: true, force: true })
  fs.renameSync(from, dir)
}
// Makes `version` the one the next start runs, on trial, with the last one that worked to go back to: while
// another is still on trial that is not `current`. Only those two stay on disk.
export function switchTo(version, more = {}) {
  const { trial, previous, ...state } = readJson("state.json") ?? {}
  const good = trial ? previous : state.current
  writeJson("state.json", { ...state, ...more, current: version, ...(good && good !== version ? { previous: good, trial: { starts: 0 } } : {}) })
  for (const v of fs.readdirSync(at("versions"))) if (v !== version && v !== good) fs.rmSync(at("versions", v), { recursive: true, force: true })
}

/** Gets npm's latest when it is newer than `version` and makes it the next start's version. Returns it, or null. */
export async function fetchUpdate(version) {
  const get = async (url) => {
    const r = await fetch(url, { signal: AbortSignal.timeout(60_000) })
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`)
    return r
  }
  const pkg = await (await get(`${NPM}/@agent-socket%2fshell/latest`)).json()
  const v = pkg.version
  if (!/^\d+\.\d+\.\d+$/.test(v) || !newer(v, version)) return null
  const skip = readJson("state.json")?.skip
  if (skip?.version === v && skip.until > Date.now()) return null
  const node = Number(/\d+/.exec(pkg.engines?.node ?? "")?.[0] ?? 0)
  if (node > Number(process.versions.node.split(".")[0])) throw new Error(`${v} needs Node.js ${node}, this is ${process.version}`)

  const bytes = Buffer.from(await (await get(pkg.dist.tarball)).arrayBuffer())
  const sum = `sha512-${crypto.createHash("sha512").update(bytes).digest("base64")}`
  if (sum !== pkg.dist.integrity) throw new Error(`${v}: the download doesn't match npm's checksum`)
  const tmp = at("versions", `.new-${process.pid}`)
  fs.rmSync(tmp, { recursive: true, force: true })
  fs.mkdirSync(tmp, { recursive: true })
  try {
    fs.writeFileSync(path.join(tmp, "package.tgz"), bytes)
    execFileSync("tar", ["-xzf", "package.tgz"], { cwd: tmp })
    placeVersion(path.join(tmp, "package"), v)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
  switchTo(v)
  return v
}
