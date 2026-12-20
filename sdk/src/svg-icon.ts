// The card's icon comes from the app's manifest (or its code) and is shown inline, so it can use the theme's
// currentColor. The manifest is not covered by an app's `integrity` pin, so an icon must not be able to run code
// or load anything: only listed shape elements and drawing attributes stay, links only to #ids in the icon, and
// no style or class. Returns null for anything that isn't an SVG. The relay checks the same lists
// (relay/src/app-manifest.ts, ICON_*), so keep them in step.

const SVG = "http://www.w3.org/2000/svg"
const SHAPES = new Set([
  "svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "defs", "use", "symbol",
  "lineargradient", "radialgradient", "stop", "clippath", "mask", "title", "desc", "text", "tspan",
])
const ATTRS = new Set([
  "xmlns", "xmlns:xlink", "version", "viewbox", "preserveaspectratio", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "fx", "fy", "d", "points", "transform", "id", "offset", "pathlength",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
  "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "opacity", "color", "clip-path", "clip-rule", "mask",
  "stop-color", "stop-opacity", "gradientunits", "gradienttransform", "spreadmethod", "clippathunits", "maskunits",
  "maskcontentunits", "vector-effect", "shape-rendering", "display", "visibility", "font-size", "font-family",
  "font-weight", "text-anchor", "dominant-baseline", "aria-hidden", "aria-label", "role", "href", "xlink:href",
])

const URL_ATTRS = new Set(["fill", "stroke", "clip-path", "mask"])

// A value may point only inside the icon: url(#id) and href="#id". Anything else that could load (url(),
// image-set, CSS escapes) drops the attribute.
export function iconValueOk(name: string, value: string): boolean {
  const v = value.trim()
  if (name === "xmlns") return v === SVG
  if (name === "xmlns:xlink") return v === "http://www.w3.org/1999/xlink"
  if (name === "href" || name === "xlink:href") return /^#[\w.:-]+$/.test(v)
  // Of the listed attributes, only these four take a url(): other values (an aria-label "Image", an id) load nothing.
  if (!URL_ATTRS.has(name)) return true
  const rest = v.replace(/url\(\s*(['"]?)#[\w.:-]+\1\s*\)/gi, "")
  return !/url|image|\\|&|@|:\/\//i.test(rest)
}

export function cleanSvgIcon(icon: string, doc: Document): Element | null {
  if (!/^\s*<svg[\s>]/i.test(icon)) return null
  // Parsed as the page would (HTML, so an svg without xmlns is still SVG), in an inert document: nothing in it
  // runs or loads while it is cleaned.
  const inert = doc.implementation.createHTMLDocument("")
  inert.body.innerHTML = icon
  const root = inert.body.firstElementChild
  if (!root || root.namespaceURI !== SVG || root.localName !== "svg") return null
  for (const el of [root, ...Array.from(root.querySelectorAll("*"))]) {
    // An SVG <title> or <desc> holds HTML in the HTML parser: only SVG elements stay.
    if (el.namespaceURI !== SVG || !SHAPES.has(el.localName.toLowerCase())) { el.remove(); continue }
    for (const at of Array.from(el.attributes)) {
      const name = at.name.toLowerCase()
      if (!ATTRS.has(name) || !iconValueOk(name, at.value)) el.removeAttribute(at.name)
    }
  }
  return doc.importNode(root, true)
}
