// What Copy puts on the clipboard: a short prompt, then the link. A chat with
// no way to open the link still learns what it is and how to reach it (the
// link's own agents.md says more, but only to an agent that can fetch it).
// The prompt is a setting (`copy_prefix`); unset means the default, and an
// empty one copies the link alone.

export const DEFAULT_COPY_PREFIX = "Access my browser tab through this link (curl or agentsocket.dev MCP)"
export const COPY_PREFIX_MAX = 500

export function copyText(link, prefix) {
  const p = (typeof prefix === "string" ? prefix : DEFAULT_COPY_PREFIX).replace(/\s+/g, " ").trim().slice(0, COPY_PREFIX_MAX)
  return p ? `${p} ${link}` : link
}

export async function storedCopyPrefix() {
  const { copy_prefix } = await chrome.storage.local.get("copy_prefix")
  return typeof copy_prefix === "string" ? copy_prefix : undefined
}
