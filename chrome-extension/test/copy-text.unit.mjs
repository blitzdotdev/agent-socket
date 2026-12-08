// What Copy puts on the clipboard (lib/copy-text.js).
import { test } from "node:test"
import assert from "node:assert/strict"
import { DEFAULT_COPY_PREFIX, copyText } from "../lib/copy-text.js"

const LINK = "https://agentsocket.dev/v1/t/as_ABCDEFGH_x/agents.md"

test("default: the prompt, a space, the link", () => {
  assert.equal(DEFAULT_COPY_PREFIX, "Access my browser tab through this link (curl or agentsocket.dev MCP)")
  assert.equal(copyText(LINK), `${DEFAULT_COPY_PREFIX} ${LINK}`)
  assert.equal(copyText(LINK, undefined), `${DEFAULT_COPY_PREFIX} ${LINK}`)
})
test("a custom prompt replaces it, tidied to one line", () => {
  assert.equal(copyText(LINK, "  Use my tab:\n here "), `Use my tab: here ${LINK}`)
})
test("an empty prompt copies the link alone", () => {
  assert.equal(copyText(LINK, ""), LINK)
  assert.equal(copyText(LINK, "   "), LINK)
})
test("a prompt is cut at 500 characters", () => {
  assert.equal(copyText(LINK, "x".repeat(800)), `${"x".repeat(500)} ${LINK}`)
})
