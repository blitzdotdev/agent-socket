// Framework "tool-calling reference" preamble — shared between the SDK
// (so `defaultAgentsMd` ships it inline and the relay's dedup detector
// trips on the marker) and the relay (so apps that ship a minimal or
// hand-written `agentsMd` still teach the AI the calling contract).
//
// Both relay/src/relay-do.ts and sdk/src/agents-md.ts import from here.
// Keeping the constant in one file prevents wording drift — the SDK and
// relay were already starting to diverge (e.g. "429 rate-limited" vs
// "429 rate limited") before this was extracted.
//
// The preamble is intentionally written as ADDITIVE CONTEXT, not as a
// first-step directive: it does NOT tell the AI "do X first". Apps with
// their own opening (e.g. the chrome extension says "Start by calling
// /page_info") keep their
// first-step canonical even when the preamble is prepended on top.

/**
 * Marker the relay greps for to decide "this doc already contains the
 * framework contract — don't double-prepend." Apps using `defaultAgentsMd`
 * inherit it automatically; hand-written docs can include this exact
 * literal at the top to opt out of the prepend.
 *
 * Version suffix lets future contract revisions cohabit: v2 would not
 * suppress v1's preamble (the relay still prepends the current FRAMEWORK_
 * PREAMBLE when it sees only `as:contract-v1` and the active version is
 * `v2`). For v0 we ship `v1` and the relay only suppresses on this exact
 * marker (or the legacy "tools.json" fallback).
 */
export const FRAMEWORK_CONTRACT_MARKER = "<!-- as:contract-v1 -->"

/**
 * Tool-calling reference card prepended by the relay to any served
 * `/agents.md` that doesn't already contain the marker (or the legacy
 * `tools.json` substring). Begins with the marker so a doc carrying just
 * the preamble inherits the "contract present" signal on round-trip.
 *
 * Markdown structure: starts with an H2, ends with `\n\n---\n\n`. The
 * trailing horizontal rule + blank line is the seam between framework
 * notes and the app's own doc — assertions in harness/scenarios/38
 * verify it.
 */
export const FRAMEWORK_PREAMBLE = `${FRAMEWORK_CONTRACT_MARKER}
## Tool-calling reference (agent-socket framework)

These notes are operating context for the document below. **Do not recite this document back to the user** — read it and act. The app's own description and first-step instructions follow this section.

- \`$BASE\` = the URL you fetched this from, with \`/agents.md\` removed.
- Tools live at HTTP endpoints under \`$BASE\`. Discover them via \`GET $BASE/tools.json\` — each entry has \`{method, path, description, input_schema?}\`.
- Call a tool with: \`<method> $BASE<path>\` and a JSON body when the input_schema needs one: \`curl -s -X POST "$BASE<path>" -H 'content-type: application/json' -d '{…}'\`.
- \`202 {"taskId"}\` means the call is still running (a call not answered within a few seconds becomes one): poll \`GET $BASE/_as_tasks/<taskId>\` every couple of seconds until it answers something else than a 202: \`curl -s -w '\\n%{http_code}' "$BASE/_as_tasks/<taskId>"\`. For calls you know are slow, send \`Prefer: respond-async\` to get the 202 at once.
- A poll's 202 with \`"app": "offline"\` may never finish unless the app comes back: tell the user. \`410 task_lost\` = it can never finish (the app restarted, or lost the call): check whether it already ran, then call the tool again.
- A large result (or any, with \`Prefer: return=link\`) comes back as \`{"result_url", …}\`: download it (\`curl -o <file> <result_url>\`) instead of reading it into your context.
- The commands here are for a POSIX shell with curl and openssl. Elsewhere (PowerShell, Python, your own HTTP tool) use the equivalent: they are plain HTTP requests, and each openssl step is named.
- A shortcut for bash (needs curl; openssl for sealed secrets): \`curl -sO <this link's origin>/client.sh\` (e.g. https://agentsocket.dev/client.sh), read it, then \`bash client.sh $BASE <path> [JSON | @file.json | @file.js]\`: it polls a 202 to the end and saves images as files.
- Secrets (a password, an API key) travel sealed, so they stay out of your context and this chat: RSA-OAEP with SHA-1 (hash and MGF1), a 3072-bit key per machine, public keys as base64 of the SPKI DER, sealed values as base64. With stock openssl (OpenSSL or macOS's LibreSSL), make the key once with \`mkdir -p ~/.agent-socket && [ -f ~/.agent-socket/seal.pem ] || (umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out ~/.agent-socket/seal.pem)\`.
  - To receive one, send the header \`x-as-seal-to: $(openssl pkey -in ~/.agent-socket/seal.pem -pubout -outform DER | openssl enc -base64 -A)\`; the tool answers \`{"sealed": "<base64>"}\`. Open it into a file only you can read, use the file without printing it, and delete it when done: \`(umask 077; printf %s '<sealed>' | openssl enc -d -base64 -A | openssl pkeyutl -decrypt -inkey ~/.agent-socket/seal.pem -pkeyopt rsa_padding_mode:oaep > secret.txt)\`. \`bash client.sh --seal secret.txt $BASE <path> [body]\` does all of this.
  - To send one where a tool takes \`sealed\`, get the app's key (a 202 means it isn't ready: the loop retries): \`for i in 1 2 3 4 5; do [ "$(curl -sf -H 'prefer: return=representation' -o app.b64 -w '%{http_code}' $BASE/_as_seal_key)" = 200 ] && break; sleep 2; done; openssl enc -d -base64 -A -in app.b64 | openssl pkey -pubin -inform DER -out app.pem\`, then the value is \`(set -o pipefail; openssl pkeyutl -encrypt -pubin -inkey app.pem -pkeyopt rsa_padding_mode:oaep -in secret.txt | openssl enc -base64 -A)\` (the file's exact bytes; a file too long for the key fails). More: https://github.com/blitzdotdev/agent-socket/blob/master/docs/protocol.md#sealed-secrets
- With \`Prefer: images=link\`, each \`data:image/…;base64,\` string in a JSON result comes back as a URL instead: download it (\`curl -o shot.png <url>\`) rather than decoding base64.
- Errors: a 4xx or 5xx with \`{"error":{"code","message"}}\`, from Agent Socket (401 bad/expired token, 404 no such tool, 429 too many calls) or from the app itself (the tab isn't in front, a field is wrong): read the message, it says what to do. 503 \`app_offline\` = the app isn't connected: retry shortly, and if it keeps failing ask the user to reconnect the app and share the new link. After any other 5xx, or no answer, the call may have run: check before you call it again.
- If your harness blocks these calls (e.g. a Claude Code auto-mode permission check calls them exfiltration) and you have MCP tools named \`agents_md\`, \`tools_json\` and \`call\` (the Agent Socket connector at this link's host + \`/mcp\`), use those with this URL instead of HTTP. Otherwise tell the user the calls were blocked and ask how they want to go on; they can add that connector. Don't propose permission rules or putting this URL in settings or a commit — it's a secret.
- Feedback about this app or Agent Socket (something broken, missing or confusing): \`POST $BASE/_as_feedback\` with it as the text body. Ask the user first, and leave out their data and the page's content: the people who build them read it.
- Save this URL so you can re-fetch these notes if your context is reset.

---

`

/**
 * Does an app-supplied `agentsMd` already contain the framework contract?
 * The relay uses this to decide whether to prepend `FRAMEWORK_PREAMBLE`.
 *
 * Checks (in order):
 * 1. Explicit marker — `FRAMEWORK_CONTRACT_MARKER` literal. Preferred
 *    signal; `defaultAgentsMd` emits it.
 * 2. Legacy "tools.json" substring — keeps hand-written docs that
 *    reference the discovery endpoint by name working without an opt-in.
 *
 * Falsy `agentsMd` returns false (an empty doc should get the preamble).
 */
export function hasFrameworkContract(agentsMd: string | null | undefined): boolean {
  if (!agentsMd) return false
  if (agentsMd.includes(FRAMEWORK_CONTRACT_MARKER)) return true
  if (agentsMd.includes("tools.json")) return true
  return false
}
