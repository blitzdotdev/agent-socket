// Running code in a page without chrome.userScripts: new Function() in the
// page's main world, which works where the page's Content Security Policy
// allows it. The Chrome Web Store build replaces this file with one that has
// no such way (its policy allows remote code only through chrome.userScripts
// or chrome.debugger).

export async function runWithoutUserScripts(target, src) {
  const [r] = await chrome.scripting.executeScript({
    target,
    world: "MAIN",
    func: (src) => {
      try { return new Function("return " + src)() }
      catch (e) { return { __err: e?.message ?? String(e), __stack: e?.stack } }
    },
    args: [src],
  })
  return r
}

// Whether the tab's page forbids that. Throws if the page can't be reached.
export async function pageForbidsCode(tabId) {
  const [r] = await chrome.scripting.executeScript({
    target: { tabId },
    world: "MAIN",
    func: () => { try { return new Function("return 1")() === 1 } catch { return false } },
  })
  return r?.result === false
}
