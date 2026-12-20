// The card icon check (app-manifest.ts): the manifest is not covered by an app's integrity pin, so its icon may
// only draw.

// The card icon's allow-lists, the same as sdk/src/svg-icon.ts (keep them in step).
const ICON_ELEMENTS = new Set([
  "svg", "g", "path", "circle", "ellipse", "line", "polyline", "polygon", "rect", "defs", "use", "symbol",
  "lineargradient", "radialgradient", "stop", "clippath", "mask", "title", "desc", "text", "tspan",
])
const ICON_ATTRS = new Set([
  "xmlns", "xmlns:xlink", "version", "viewbox", "preserveaspectratio", "width", "height", "x", "y", "x1", "y1", "x2", "y2",
  "cx", "cy", "r", "rx", "ry", "fx", "fy", "d", "points", "transform", "id", "offset", "pathlength",
  "fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-linecap", "stroke-linejoin", "stroke-miterlimit",
  "stroke-dasharray", "stroke-dashoffset", "stroke-opacity", "opacity", "color", "clip-path", "clip-rule", "mask",
  "stop-color", "stop-opacity", "gradientunits", "gradienttransform", "spreadmethod", "clippathunits", "maskunits",
  "maskcontentunits", "vector-effect", "shape-rendering", "display", "visibility", "font-size", "font-family",
  "font-weight", "text-anchor", "dominant-baseline", "aria-hidden", "aria-label", "role", "href", "xlink:href",
])

const ICON_URL_ATTRS = new Set(["fill", "stroke", "clip-path", "mask"])
const NAMESPACES: Record<string, string> = { xmlns: "http://www.w3.org/2000/svg", "xmlns:xlink": "http://www.w3.org/1999/xlink" }

// What's wrong with an icon, or null. Without a DOM here it reads the markup strictly: every tag must be read
// to its end as a name and attributes (name, or name=value quoted or not), or the icon is refused.
export function iconProblem(icon: string): string | null {
  if (/<!|<\?|\\|&/.test(icon)) return "no comments, CDATA, entities or backslashes"
  // An HTML tag splits only on tab, LF, FF, CR and space: any other whitespace (\v, U+00A0, U+2028, U+FEFF…)
  // would make this check read a tag differently from the browser.
  if (/[^\S\t\n\f\r ]|[\x00-\x08\x0e-\x1f\x7f]/.test(icon)) return "whitespace other than space, tab and newlines, or a control character"
  if (/[<>]/.test(icon.replace(/<[^<>]*>/g, ""))) return "a stray < or >"
  const attr = /[\t\n\f\r /]*([^\t\n\f\r />"'=]+)(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r "'=<>`]+)))?/y
  for (const tag of icon.match(/<[^<>]*>/g) ?? []) {
    const head = /^<[\t\n\f\r ]*\/?[\t\n\f\r ]*([^\t\n\f\r />]+)/.exec(tag)
    if (!head || !ICON_ELEMENTS.has(head[1].toLowerCase())) return `the element ${head ? `<${head[1]}>` : tag.slice(0, 20)} is not allowed`
    const body = tag.slice(head[0].length, -1)
    for (let at = 0; !/^[\t\n\f\r /]*$/.test(body.slice(at));) {
      attr.lastIndex = at
      const m = attr.exec(body)
      if (!m) return `can't read ${tag.slice(0, 60)}`
      at = attr.lastIndex
      const name = m[1].toLowerCase(), value = (m[2] ?? m[3] ?? m[4] ?? "").trim()
      if (!ICON_ATTRS.has(name)) return `the attribute ${m[1]} is not allowed`
      // Of the listed attributes, only fill, stroke, clip-path and mask take a url(): other values (an aria-label
      // "Image", an id) load nothing.
      const outside = name === "xmlns" || name === "xmlns:xlink" ? value !== NAMESPACES[name]
        : name === "href" || name === "xlink:href" ? !/^#[\w.:-]+$/.test(value)
        : ICON_URL_ATTRS.has(name) && /url|image|:\/\//i.test(value.replace(/url\(\s*(['"]?)#[\w.:-]+\1\s*\)/gi, ""))
      if (outside) return `${m[1]}="${value.slice(0, 60)}" points outside the icon`
    }
  }
  return null
}
