// Appearance: System (the default: follows the device), Light or Dark. A plain script in each page's head,
// so the page has its theme before it first paints. The choice is in localStorage (shared by the extension's
// pages); Settings changes it with setAppearance().
(() => {
  const root = document.documentElement, system = matchMedia("(prefers-color-scheme: dark)")
  const KEY = "as_appearance"
  const apply = () => {
    const pref = ["light", "dark"].includes(localStorage.getItem(KEY)) ? localStorage.getItem(KEY) : "system"
    root.dataset.appearance = pref
    root.dataset.theme = pref === "system" ? (system.matches ? "dark" : "light") : pref
  }
  apply()
  system.addEventListener("change", apply)
  addEventListener("storage", (e) => { if (e.key === KEY) apply() })  // another open page changed it
  globalThis.setAppearance = (pref) => { if (pref === "system") localStorage.removeItem(KEY); else localStorage.setItem(KEY, pref); apply() }
})()
