// Sealed secrets: a secret crosses between the app and the agent's machine
// encrypted, so it never enters the model's context or the relay in plaintext.
// RSA-OAEP with SHA-1 (OAEP and MGF1), the one OAEP that both OpenSSL and
// LibreSSL (macOS's openssl) speak: `openssl pkeyutl -decrypt|-encrypt …
// -pkeyopt rsa_padding_mode:oaep`; LibreSSL has no option for another hash.
// SHA-1's collisions don't weaken OAEP.
// Keys travel as base64 SPKI DER (`openssl pkey -pubout -outform DER`), the
// ciphertext as base64. WebCrypto only, so it runs in browsers, Workers and Node.
//
// To the agent: it sends its public key in the `x-as-seal-to` header and the
// handler answers `{ sealed: await ctx.seal(secret) }`.
// From the agent: it fetches the app's public key at `GET $BASE/_as_seal_key`
// (answered by the SDK, from a key pair it starts making at connect) and the handler
// reads `await ctx.unseal(sealed)`.

/** Request header carrying the agent's public key (base64 SPKI DER). */
export const SEAL_HEADER = "x-as-seal-to"
/** Reserved path where the SDK serves the app's public key (base64 SPKI DER, text/plain). */
export const SEAL_KEY_PATH = "/_as_seal_key"

const OAEP = { name: "RSA-OAEP", hash: "SHA-1" } as const
const HASH_BYTES = 20
const APP_KEY_BITS = 3072
const MIN_KEY_BITS = 2048
const MAX_KEY_BITS = 8192

export type SealErrorCode = "seal_required" | "seal_key_invalid" | "seal_too_large" | "unseal_failed"

/**
 * Thrown by `ctx.seal()` and `ctx.unseal()`. A handler that lets it through
 * answers `400 {"error": {"code", "message"}}` with its code; `status` and
 * `body` are that reply, for a handler that answers itself.
 */
export class SealError extends Error {
  readonly status = 400
  constructor(readonly code: SealErrorCode, message: string) {
    super(message)
    this.name = "SealError"
  }
  get body(): { error: { code: SealErrorCode; message: string } } {
    return { error: { code: this.code, message: this.message } }
  }
}

function subtle(): SubtleCrypto {
  const s = (globalThis as { crypto?: Crypto }).crypto?.subtle
  if (!s) throw new Error("sealed secrets need WebCrypto (globalThis.crypto.subtle): a browser secure context, Workers, or Node 19+")
  return s
}

const B64 = /^[A-Za-z0-9+/]+={0,2}$/

// Standard base64, whitespace ignored (GNU base64 wraps at 76). null if invalid.
function fromBase64(text: string): Uint8Array<ArrayBuffer> | null {
  const s = text.replace(/\s+/g, "")
  if (!s || s.length % 4 !== 0 || !B64.test(s)) return null
  const bin = atob(s)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function toBase64(bytes: ArrayBuffer): string {
  const u = new Uint8Array(bytes)
  let bin = ""
  for (let i = 0; i < u.length; i++) bin += String.fromCharCode(u[i]!)
  return btoa(bin)
}

/** The most UTF-8 bytes one RSA-OAEP (SHA-1) block holds for a key of this size (342 for 3072 bits). */
export function maxSealBytes(modulusBits: number): number {
  return Math.floor(modulusBits / 8) - 2 * HASH_BYTES - 2
}

// The agent's key from x-as-seal-to, imported; SealError when missing or unusable.
async function importSealKey(publicKey: string | undefined | null): Promise<{ key: CryptoKey; bits: number }> {
  if (publicKey === undefined || publicKey === null || publicKey.trim() === "") {
    throw new SealError("seal_required", `This returns a secret, so it is only sent sealed: send your public key (base64 SPKI DER of an RSA key) in the ${SEAL_HEADER} header.`)
  }
  const der = fromBase64(publicKey)
  let key: CryptoKey | null = null
  if (der) {
    try { key = await subtle().importKey("spki", der, OAEP, false, ["encrypt"]) } catch { key = null }
  }
  const bits = (key?.algorithm as RsaHashedKeyAlgorithm | undefined)?.modulusLength ?? 0
  if (!key || bits < MIN_KEY_BITS || bits > MAX_KEY_BITS) {
    throw new SealError("seal_key_invalid", `The ${SEAL_HEADER} header must be the base64 SPKI DER of an RSA key of ${MIN_KEY_BITS}–${MAX_KEY_BITS} bits (openssl pkey -in key.pem -pubout -outform DER | openssl enc -base64 -A).`)
  }
  return { key, bits }
}

/**
 * Check a key for sealTo() without sealing anything, e.g. before running work
 * whose result will be sealed: rejects with the same SealError sealTo() would
 * (`seal_required`, `seal_key_invalid`).
 */
export async function checkSealKey(publicKey: string | undefined | null): Promise<void> {
  await importSealKey(publicKey)
}

/**
 * Encrypt `secret` to `publicKey` (base64 SPKI DER of an RSA key): base64
 * ciphertext that `openssl pkeyutl -decrypt` with the matching private key and
 * `-pkeyopt rsa_padding_mode:oaep` turns back into the secret's UTF-8 bytes.
 */
export async function sealTo(publicKey: string | undefined | null, secret: string): Promise<string> {
  if (typeof secret !== "string") throw new TypeError("seal: the secret must be a string")
  const { key, bits } = await importSealKey(publicKey)
  const data = new TextEncoder().encode(secret)
  const max = maxSealBytes(bits)
  // Not the secret's own length: that would tell its reader something about it.
  if (data.byteLength > max) throw new SealError("seal_too_large", `The secret is too long: a sealed secret holds at most ${max} bytes of UTF-8 (with a ${bits}-bit key).`)
  return toBase64(await subtle().encrypt(OAEP, key, data))
}

/** Read the agent's key from a call's headers (any case). */
export function sealKeyOf(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === SEAL_HEADER) return v
  return undefined
}

/**
 * The app's key pair for secrets sealed to it (RSA-OAEP 3072, SHA-1), made
 * once, on the first call. The private key can't be exported; it lives as long as this
 * object, so a restarted app has a new key and the agent fetches it again.
 */
export class SealKeyPair {
  private keys: Promise<{ privateKey: CryptoKey; spki: string }> | null = null

  private get(): Promise<{ privateKey: CryptoKey; spki: string }> {
    if (!this.keys) {
      const made = (async () => {
        const pair = await subtle().generateKey(
          { ...OAEP, modulusLength: APP_KEY_BITS, publicExponent: new Uint8Array([1, 0, 1]) },
          false,
          ["encrypt", "decrypt"],
        ) as CryptoKeyPair
        return { privateKey: pair.privateKey, spki: toBase64(await subtle().exportKey("spki", pair.publicKey)) }
      })()
      // A failed generation is tried again on the next call.
      made.catch(() => { if (this.keys === made) this.keys = null })
      this.keys = made
    }
    return this.keys
  }

  /** The public key, base64 SPKI DER. */
  async publicKey(): Promise<string> {
    return (await this.get()).spki
  }

  /** Decrypt base64 ciphertext sealed to `publicKey()`; the result must be UTF-8. */
  async unseal(sealed: string): Promise<string> {
    const fail = (why: string) => new SealError("unseal_failed", `${why} Seal it to the app's current key from GET $BASE${SEAL_KEY_PATH} (a new one after the app restarts), with RSA-OAEP (openssl's rsa_padding_mode:oaep).`)
    if (typeof sealed !== "string") throw fail("The sealed value must be a base64 string.")
    const data = fromBase64(sealed)
    if (!data) throw fail("The sealed value isn't base64.")
    const { privateKey } = await this.get()
    let plain: ArrayBuffer
    try { plain = await subtle().decrypt(OAEP, privateKey, data) } catch { throw fail("The sealed value doesn't decrypt with this app's key.") }
    try { return new TextDecoder("utf-8", { fatal: true }).decode(plain) } catch { throw fail("The sealed secret isn't UTF-8 text.") }
  }
}
