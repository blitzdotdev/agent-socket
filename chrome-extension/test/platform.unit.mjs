// Unit tests for what differs between the browsers (lib/platform.js).
// Run: node --test chrome-extension/test/platform.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { SAFARI, isIOS, siteAccess } from "../lib/platform.js"
import { STORE, TARGET } from "../lib/target.js"

test("the repo's own build is Chrome's, not the store's", () => {
  assert.deepEqual([TARGET, STORE, SAFARI], ["chrome", false, false])
})

test("isIOS: iPhones, and iPads that say they are a Mac", () => {
  const ua = (s) => `Mozilla/5.0 (${s}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/604.1`
  assert.equal(isIOS({ userAgent: ua("iPhone; CPU iPhone OS 18_7 like Mac OS X") }), true)
  assert.equal(isIOS({ userAgent: ua("Macintosh; Intel Mac OS X 10_15_7"), maxTouchPoints: 5 }), true)
  assert.equal(isIOS({ userAgent: ua("Macintosh; Intel Mac OS X 10_15_7"), maxTouchPoints: 0 }), false)
  assert.equal(isIOS(undefined), false)
})

test("siteAccess: every site at once in Chrome, the tab's own in Safari", () => {
  const all = { origins: ["<all_urls>"] }
  assert.deepEqual(siteAccess("https://a.example/x?y", false), all)
  assert.deepEqual(siteAccess("https://a.example:8443/x?y", true), { origins: ["https://a.example/*"] })
  for (const hidden of [undefined, "", "about:blank"]) assert.deepEqual(siteAccess(hidden, true), all)
})
