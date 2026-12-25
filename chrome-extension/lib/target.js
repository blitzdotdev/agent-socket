// Which build this is. The Safari and Chrome Web Store builds replace this file.
// TARGET: "chrome" or "safari" (browser differences go through lib/platform.js).
// STORE: the Chrome Web Store build. It runs page code only through
// chrome.userScripts and has no tool registry: that build also replaces
// lib/page-code.js and lib/registry.js.
export const TARGET = "chrome"
export const STORE = false
