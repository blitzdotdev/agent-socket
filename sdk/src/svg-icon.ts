// The card's icon comes from the app's manifest (or its code) and is shown inline, so it can use the theme's
// currentColor. The manifest is not covered by an app's `integrity` pin, so an icon must not be able to run code:
// keep shape elements and their attributes only, drop event handlers, scripts, foreign content and links that
// leave the icon. Returns null for anything that isn't an SVG.

const SHAPES = new Set([
  "svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "defs", "use", "symbol",
  "lineargradient", "radialgradient", "stop", "clippath", "mask", "title", "desc", "text", "tspan",
])

export function cleanSvgIcon(icon: string, doc: Document): Element | null {
  if (!/^\s*<svg[\s>]/i.test(icon)) return null
  // Parsed as the page would (HTML, so an svg without xmlns is still SVG), in an inert document: nothing in it
  // runs or loads while it is cleaned.
  const inert = doc.implementation.createHTMLDocument("")
  inert.body.innerHTML = icon
  const root = inert.body.firstElementChild
  if (!root || root.namespaceURI !== "http://www.w3.org/2000/svg" || root.localName !== "svg") return null
  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    // An SVG <title> or <desc> holds HTML in the HTML parser: only SVG elements stay.
    if (el.namespaceURI !== "http://www.w3.org/2000/svg" || !SHAPES.has(el.localName.toLowerCase())) { el.remove(); continue }
    for (const at of Array.from(el.attributes)) {
      const name = at.name.toLowerCase(), value = at.value.trim().toLowerCase()
      const link = name === "href" || name.endsWith(":href")
      if (name.startsWith("on") || (link && !value.startsWith("#")) || /javascript:|url\(\s*['"]?(?!#)/.test(value)) el.removeAttribute(at.name)
    }
  }
  return doc.importNode(root, true)
}
