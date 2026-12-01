// Image storage: generated and uploaded images go to an R2 bucket and are
// served at <origin>/i/<random id>.<ext>. The id is 128 random bits, so a
// link is only reachable by whoever was given it. Without the bucket bound,
// images still come back inline in the tool result, just without a link.

export interface Env {
  /** Shared secret for everything but /i/: the path /s/<secret>/… or `Authorization: Bearer <secret>`. */
  MCP_SECRET?: string
  IMAGES?: R2Bucket
  ACCOUNT?: DurableObjectNamespace
  IMAGE_MODEL?: string
  CHAT_MODEL?: string
}

export const MIME: Record<string, string> = { png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" }
export const EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" }
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024
const KEY_RE = /^[A-Za-z0-9_-]{22}\.(png|jpg|webp|gif)$/

export function randomId(): string {
  const b = crypto.getRandomValues(new Uint8Array(16))
  return b64(b).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

/** Saves an image; returns its public URL, or null when no bucket is bound. */
export async function saveImage(env: Env, origin: string, bytes: Uint8Array, mime: string, meta: Record<string, string> = {}): Promise<string | null> {
  if (!env.IMAGES) return null
  const key = `${randomId()}.${EXT[mime] ?? "png"}`
  await env.IMAGES.put(key, bytes, { httpMetadata: { contentType: mime, cacheControl: "public, max-age=31536000, immutable" }, customMetadata: meta })
  return `${origin}/i/${key}`
}

export async function serveImage(env: Env, key: string): Promise<Response> {
  if (!env.IMAGES || !KEY_RE.test(key)) return new Response("not found", { status: 404 })
  const obj = await env.IMAGES.get(key)
  if (!obj) return new Response("not found", { status: 404 })
  return new Response(obj.body, {
    headers: {
      "content-type": obj.httpMetadata?.contentType ?? MIME[key.split(".").pop()!] ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  })
}

/**
 * An image the caller points at: a data: URL, one of our own /i/ links (read
 * straight from the bucket: a Worker fetching its own hostname can loop), or
 * any other http(s) URL.
 */
export async function loadImage(env: Env, origin: string, ref: string): Promise<{ bytes: Uint8Array; mime: string }> {
  const data = /^data:(image\/[a-z+]+);base64,(.+)$/s.exec(ref)
  if (data) return { mime: data[1]!, bytes: unb64(data[2]!) }
  let u: URL
  try { u = new URL(ref) } catch { throw new UserError(`not an image URL or data: URL: ${ref.slice(0, 80)}`) }
  if (u.origin === origin && u.pathname.startsWith("/i/")) {
    const key = u.pathname.slice(3)
    const obj = KEY_RE.test(key) ? await env.IMAGES?.get(key) : null
    if (!obj) throw new UserError(`image not found: ${ref}`)
    return { mime: obj.httpMetadata?.contentType ?? "image/png", bytes: new Uint8Array(await obj.arrayBuffer()) }
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new UserError(`only http(s) and data: image URLs work, not ${u.protocol}`)
  const res = await fetch(u.toString(), { headers: { accept: "image/*" } })
  if (!res.ok) throw new UserError(`fetching ${ref} answered HTTP ${res.status}`)
  const mime = (res.headers.get("content-type") ?? "").split(";")[0]!.trim()
  if (!mime.startsWith("image/")) throw new UserError(`${ref} is not an image (content-type ${mime || "missing"})`)
  const buf = new Uint8Array(await res.arrayBuffer())
  if (buf.byteLength > MAX_IMAGE_BYTES) throw new UserError(`${ref} is over ${MAX_IMAGE_BYTES >> 20} MB`)
  return { mime, bytes: buf }
}

/** The image type from its first bytes (the backend doesn't always say). */
export function sniffMime(b: Uint8Array): string {
  if (b[0] === 0x89 && b[1] === 0x50) return "image/png"
  if (b[0] === 0xff && b[1] === 0xd8) return "image/jpeg"
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return "image/gif"
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45) return "image/webp"
  return "image/png"
}

/** An error the agent can act on: becomes a tool result with isError, not a protocol error. */
export class UserError extends Error {}

export function b64(bytes: Uint8Array): string {
  let s = ""
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(s)
}

export function unb64(s: string): Uint8Array {
  const bin = atob(s.replace(/\s+/g, ""))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
