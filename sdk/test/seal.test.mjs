// Sealed secrets (src/seal.ts) against stock openssl, the agent's side:
// the exact commands the agents.md preamble gives.
// Run: npm test -w sdk   (builds first; imports ../dist)

import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { SealError, SealKeyPair, checkSealKey, maxSealBytes, sealTo } from "../dist/seal.js"

// The only OAEP option LibreSSL (macOS) has: SHA-1 for the hash and MGF1.
const OAEP = ["-pkeyopt", "rsa_padding_mode:oaep"]
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "as-seal-"))
const keyPem = path.join(dir, "seal.pem")
const ssl = (args, input) => execFileSync("openssl", args, { input, stdio: ["pipe", "pipe", "ignore"] })
// openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out seal.pem
ssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:3072", "-out", keyPem])
// openssl pkey -in seal.pem -pubout -outform DER | openssl enc -base64 -A
const agentKey = ssl(["enc", "-base64", "-A"], ssl(["pkey", "-in", keyPem, "-pubout", "-outform", "DER"])).toString()
// echo <sealed> | openssl enc -d -base64 -A | openssl pkeyutl -decrypt -inkey seal.pem -pkeyopt rsa_padding_mode:oaep
const openssl_decrypt = (sealed) => ssl(["pkeyutl", "-decrypt", "-inkey", keyPem, ...OAEP], ssl(["enc", "-d", "-base64", "-A"], sealed + "\n")).toString("utf8")

const rejectsWith = (p, code) => assert.rejects(p, (e) => e instanceof SealError && e.code === code && e.status === 400 && e.body.error.code === code)

test("sealTo: openssl decrypts what WebCrypto sealed to the agent's key; the ciphertext isn't the secret", async () => {
  const secret = "hünter2 — ключ 🔑"
  const sealed = await sealTo(agentKey, secret)
  assert.match(sealed, /^[A-Za-z0-9+/]+={0,2}$/)
  assert.equal(Buffer.from(sealed, "base64").length, 384)
  assert.ok(!sealed.includes(secret) && !Buffer.from(sealed, "base64").includes(Buffer.from(secret)))
  assert.equal(openssl_decrypt(sealed), secret)
  // Each seal is randomized (OAEP).
  assert.notEqual(await sealTo(agentKey, secret), sealed)
})

test("sealTo: a key wrapped by GNU base64 (76 columns) works too", async () => {
  const wrapped = agentKey.replace(/.{76}/g, "$&\n")
  assert.ok(wrapped.includes("\n"))
  assert.equal(openssl_decrypt(await sealTo(wrapped, "x")), "x")
})

test("sealTo: 342 bytes of UTF-8 fit a 3072-bit key, 343 don't", async () => {
  assert.equal(maxSealBytes(3072), 342)
  const max = "é".repeat(171)  // 342 bytes
  assert.equal(openssl_decrypt(await sealTo(agentKey, max)), max)
  await rejectsWith(sealTo(agentKey, max + "a"), "seal_too_large")
  // The error names the limit, never the secret's own length.
  await assert.rejects(sealTo(agentKey, max + "a"), (e) => /at most 342 bytes/.test(e.message) && !/343/.test(e.message))
})

test("sealTo: no key, a bad key, or a non-RSA key is a clear error", async () => {
  await rejectsWith(sealTo(undefined, "s"), "seal_required")
  await rejectsWith(sealTo("  ", "s"), "seal_required")
  await rejectsWith(sealTo("not base64!", "s"), "seal_key_invalid")
  await rejectsWith(sealTo(btoa("garbage bytes"), "s"), "seal_key_invalid")
  const ec = ssl(["enc", "-base64", "-A"], ssl(["pkey", "-pubout", "-outform", "DER"], ssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256"]))).toString()
  await rejectsWith(sealTo(ec, "s"), "seal_key_invalid")
  const small = ssl(["enc", "-base64", "-A"], ssl(["pkey", "-pubout", "-outform", "DER"], ssl(["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:1024"]))).toString()
  await rejectsWith(sealTo(small, "s"), "seal_key_invalid")
  await assert.rejects(sealTo(agentKey, 42), TypeError)
})

test("checkSealKey: the same key checks as sealTo, without sealing", async () => {
  await checkSealKey(agentKey)
  await rejectsWith(checkSealKey(undefined), "seal_required")
  await rejectsWith(checkSealKey("not base64!"), "seal_key_invalid")
})

test("SealKeyPair: the agent seals with openssl to the app's key; unseal gives the secret", async () => {
  const pair = new SealKeyPair()
  const spki = await pair.publicKey()
  assert.equal(await pair.publicKey(), spki, "one key per pair, made once")
  // curl -s $BASE/_as_seal_key | openssl enc -d -base64 -A | openssl pkey -pubin -inform DER -out app.pem
  const appPem = path.join(dir, "app.pem")
  ssl(["pkey", "-pubin", "-inform", "DER", "-out", appPem], ssl(["enc", "-d", "-base64", "-A"], spki))
  // openssl pkeyutl -encrypt -pubin -inkey app.pem -pkeyopt rsa_padding_mode:oaep -in secret.txt | openssl enc -base64 -A
  const secretFile = path.join(dir, "secret.txt")
  const secret = "p@ss wörd"
  fs.writeFileSync(secretFile, secret)
  const sealed = ssl(["enc", "-base64", "-A"], ssl(["pkeyutl", "-encrypt", "-pubin", "-inkey", appPem, ...OAEP, "-in", secretFile])).toString()
  assert.equal(await pair.unseal(sealed), secret)
  // GNU base64 output (wrapped, trailing newline) is accepted as well.
  assert.equal(await pair.unseal(sealed.replace(/.{76}/g, "$&\n") + "\n"), secret)
})

test("SealKeyPair: what doesn't decrypt with its key is unseal_failed", async () => {
  const pair = new SealKeyPair()
  const other = new SealKeyPair()
  const toOther = await sealTo(await other.publicKey(), "s")
  await rejectsWith(pair.unseal(toOther), "unseal_failed")
  await rejectsWith(pair.unseal("not base64!"), "unseal_failed")
  await rejectsWith(pair.unseal(42), "unseal_failed")
  // Bytes that aren't UTF-8.
  const appPem = path.join(dir, "app2.pem")
  ssl(["pkey", "-pubin", "-inform", "DER", "-out", appPem], ssl(["enc", "-d", "-base64", "-A"], await pair.publicKey()))
  const binary = ssl(["enc", "-base64", "-A"], ssl(["pkeyutl", "-encrypt", "-pubin", "-inkey", appPem, ...OAEP], Buffer.from([0xff, 0xfe]))).toString()
  await rejectsWith(pair.unseal(binary), "unseal_failed")
})

test.after(() => fs.rmSync(dir, { recursive: true, force: true }))
