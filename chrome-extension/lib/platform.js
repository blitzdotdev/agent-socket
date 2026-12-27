// What differs between the Chrome build and the Safari one (Mac, iPhone, iPad).

import { TARGET } from "./target.js"

export const SAFARI = TARGET === "safari"

// iPad Safari says "Macintosh" unless asked for a mobile page; a touch screen gives it away.
export function isIOS(nav = globalThis.navigator) {
  const ua = nav?.userAgent ?? ""
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && (nav?.maxTouchPoints ?? 0) > 1)
}
export const IOS = SAFARI && isIOS()

// An iPad shows the popup as a small popover that takes the page's own width (an iPhone shows a full-width
// sheet): a screen 700 px or more on its short side is an iPad (the smallest is 744, iPhones are under 450).
export function isIPad(nav = globalThis.navigator, scr = globalThis.screen) {
  return isIOS(nav) && Math.min(scr?.width ?? 0, scr?.height ?? 0) >= 700
}
export const IPAD = SAFARI && isIPad()

// How people and agents are told what they are using.
export const PRODUCT = !SAFARI ? "a Chrome extension" : IOS ? "a Safari extension on the user's iPhone or iPad" : "a Safari extension on the user's Mac"

// The site access Connect asks for. Chrome asks once for every site. Safari
// asks the user site by site whatever is requested, so ask for the tab's site
// only (or, when Safari doesn't show us the address yet, for all).
export function siteAccess(url, safari = SAFARI) {
  if (safari) {
    try {
      const u = new URL(url)
      if (u.protocol === "http:" || u.protocol === "https:") return { origins: [`${u.protocol}//${u.hostname}/*`] }
    } catch {}
  }
  return { origins: ["<all_urls>"] }
}

// Whether the extension may act on the tab. Safari can allow a site for one
// tab, one day or for good, and permissions.contains doesn't cover all of
// them, so there the page itself is tried.
export async function canReach(tab) {
  if (!SAFARI) return chrome.permissions.contains(siteAccess())
  try {
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => location.href })
    return typeof r?.result === "string"
  } catch { return false }
}

export const NO_ACCESS = !SAFARI
  ? "site access not granted — click Connect in the extension popup to allow it"
  : `site access not granted — ${IOS ? "open Safari's page menu, tap Agent Socket" : "click Agent Socket in the toolbar"}, choose Allow for this website, then connect again`
