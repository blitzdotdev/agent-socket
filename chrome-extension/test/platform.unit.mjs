// Unit tests for what differs between the browsers (lib/platform.js).
// Run: node --test chrome-extension/test/platform.unit.mjs

import test from "node:test"
import assert from "node:assert/strict"
import { SAFARI, isIOS, isIPad, siteAccess } from "../lib/platform.js"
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

test("isIPad: an iOS device with a screen 700 px or more on its short side", () => {
  const ua = (s) => `Mozilla/5.0 (${s}) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/604.1`
  const ipad = { userAgent: ua("Macintosh; Intel Mac OS X 10_15_7"), maxTouchPoints: 5 }
  const iphone = { userAgent: ua("iPhone; CPU iPhone OS 18_7 like Mac OS X") }
  assert.equal(isIPad(ipad, { width: 1024, height: 1366 }), true)   // iPad Pro, portrait
  assert.equal(isIPad(ipad, { width: 1180, height: 820 }), true)    // iPad Air, landscape
  assert.equal(isIPad(ipad, { width: 744, height: 1133 }), true)    // iPad mini
  assert.equal(isIPad(iphone, { width: 440, height: 956 }), false)  // the biggest iPhone
  assert.equal(isIPad(iphone, { width: 956, height: 440 }), false)  // ... sideways
  assert.equal(isIPad({ userAgent: ua("Macintosh; Intel Mac OS X 10_15_7"), maxTouchPoints: 0 }, { width: 1512, height: 982 }), false)  // a Mac
  assert.equal(isIPad(undefined, undefined), false)
})

test("siteAccess: every site at once in Chrome, the tab's own in Safari", () => {
  const all = { origins: ["<all_urls>"] }
  assert.deepEqual(siteAccess("https://a.example/x?y", false), all)
  assert.deepEqual(siteAccess("https://a.example:8443/x?y", true), { origins: ["https://a.example/*"] })
  for (const hidden of [undefined, "", "about:blank"]) assert.deepEqual(siteAccess(hidden, true), all)
})
