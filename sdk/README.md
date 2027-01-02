# @agent-socket/sdk

Client for [Agent Socket](https://github.com/blitzdotdev/agent-socket). Your app registers tools and gets a link; an AI chat that has the link calls the tools over HTTPS, and the SDK runs your handlers.

Runs in browsers, Cloudflare Workers and Node 22+ on the built-in `WebSocket`. No dependencies.

```bash
npm i @agent-socket/sdk
```

In a page without a bundler: `import { connect } from "https://esm.sh/@agent-socket/sdk@0.5"`.

## Example

```js
import { connect } from "@agent-socket/sdk"

let count = 0
const session = await connect({
  appId: "minimal-example",
  agentsMd: "# Counter\nA process with one counter. Call /increment to add to it.",
  tools: [{
    path: "/increment",
    description: "Add `by` (default 1) to the counter. Returns the new count.",
    input_schema: { type: "object", properties: { by: { type: "integer" } } },
    handler: ({ body }) => ({ count: (count += JSON.parse(body || "{}").by ?? 1) }),
  }],
})
const link = await session.mintAgentToken({ label: "user-42" })
console.log(link.url)  // https://agentsocket.dev/v1/t/as_.../agents.md
```

The AI fetches `agents.md` and `tools.json` from the link, then calls `POST <link without /agents.md>/increment`. Each call reaches your handler over the WebSocket, and the return value goes back as the HTTP response. More examples: [examples/](https://github.com/blitzdotdev/agent-socket/tree/master/examples).

## `connect(options): Promise<Session>`

Opens the WebSocket, registers, and resolves once the relay accepts. If this first attempt fails, the promise rejects and nothing retries.

| Option | |
|---|---|
| `appId` | Label shown in `tools.json`, `[A-Za-z0-9_.-]{1,64}`. Not a credential and not checked. |
| `agentsMd` | Markdown briefing served at `<link>/agents.md`, up to 65,536 characters. Describe your app; the relay adds the calling instructions unless the text mentions `tools.json`. |
| `appDescription` | Optional short description, shown in `tools.json`. |
| `tools` | `{ method?, path, description, input_schema?, handler }[]`. `method` defaults to `POST`. `path` is static, e.g. `/set_pixel`; `/agents.md`, `/tools.json` and `/_as_*` are reserved. |
| `baseUrl` | Relay URL. Default `https://agentsocket.dev`. |
| `autoReconnect` | Default `true`. See [Reconnects](#reconnects). |
| `onDisconnect` | `({ reason, code?, attempt, reconnect, giveUp }) => void`. Called on a drop and after each failed attempt. `code` is the WebSocket close code when a socket closed. Default: `exponentialBackoff()`, or `giveUp()` when `autoReconnect` is false. |
| `onReconnect` | `({ sessionId, resumed }) => void`. Called after every successful reconnect. |
| `onSessionChanged` | `({ priorSessionId, sessionId, tokensRemapped, reason, closeCode?, offlineMs }) => void`. Called after a reconnect when links changed. `tokensRemapped` maps old URL to new URL; `reason` says why (see [Reconnects](#reconnects)). |
| `resume` | `{ sessionId, secret, tasks? }` of an earlier session, to keep its links after a restart. See [Surviving a restart](#surviving-a-restart). |
| `onMessage` | The app shows what agents say (`POST /say` on their links) to its person. Called with `{ n, by, text, at, ask? }`, in order, also with what came while the app was away. With `ask`, a question: answer with `session.completeTask(m.ask.id, { body: { answer } })`. See [docs/protocol.md](https://github.com/blitzdotdev/agent-socket/blob/master/docs/protocol.md#messages-in-an-app). Not inside a chat ([`mcp-app`](#inside-a-chat-agent-socketsdkmcp-app)): there it is never called. |
| `onHeard` | `(n) => void`. An agent has read what the app said with `session.say()`, up to message number `n`. |
| `keep` | `true`: the relay holds the session until the app ends it (`close()`, `endSession()`), however long the app is away, so its links keep working. Without it a session the app left is held 24 h. A self-hosted relay older than release 0.7.0 ignores it and holds 24 h. |
| `heartbeatIntervalMs` | Ping after this long without traffic. Default 25000. The ping is the fixed frame `{"type":"ping","id":"as_hb"}`, which the relay's runtime answers without waking the session. |
| `heartbeatTimeoutMs` | Close and reconnect if no pong arrives within this. Default 50000. |

### Handlers

A handler gets `{ method, path, body, headers, link, seal, unseal }`. `body` is the raw request body as a string (usually JSON). `headers` has the `content-type` and the agent's `x-*` headers. `link` is the link the agent called through, `{ label, mintedAt }` as `listAgentTokens()` reports it, so an app that mints one link per agent session knows which one is calling.

Return either:

- any value: sent as JSON with status 200, or
- `{ status, body?, headers?, taskId? }`: any object with a numeric `status` is read this way. If `headers` sets `content-type` and `body` is a string, the body is sent as-is with that type (HTML and XML types are served as `text/plain`). Other headers are ignored.

A handler that throws produces `500 {"error": {"code": "handler_error", "message": ...}}`; a `SealError` it lets through, `400` with its code (below).

### Sealed secrets

A handler also gets `ctx.seal(secret)` and `ctx.unseal(sealed)`, so a secret crosses between the app and the agent's machine without entering the model's context or passing the relay in plaintext. RSA-OAEP (SHA-1, the OAEP that both OpenSSL and macOS's LibreSSL speak) through WebCrypto here, stock openssl on the agent's side; the agents.md preamble gives the agent the commands. A secret is at most 342 bytes of UTF-8.

```ts
// To the agent: it sends its public key in the x-as-seal-to header.
{ path: "/api_key", description: "Returns the API key, sealed.", handler: async (ctx) => ({ sealed: await ctx.seal(apiKey) }) }
// From the agent: it seals to the app's key at GET $BASE/_as_seal_key.
{ path: "/login", description: "Takes {sealed}: the password, sealed to the app's key.", handler: async (ctx) => login(await ctx.unseal(JSON.parse(ctx.body).sealed)) }
```

- `ctx.seal(secret)` encrypts to the key in the call's `x-as-seal-to` header and returns base64. It rejects with a `SealError` whose `code` is `seal_required` (no header), `seal_key_invalid` (not an RSA key of 2048–8192 bits) or `seal_too_large`.
- `ctx.unseal(sealed)` decrypts base64 sealed to this app's key, or rejects with `unseal_failed`. The SDK makes the key pair (RSA 3072) on the first `GET $BASE/_as_seal_key` or `ctx.unseal()`, not at connect (generating it costs CPU, which Workers limit), answers that request itself, and keeps the key for the session object's life: after a restart the agent fetches the new one. A first generation slower than the relay's 5 s answers `202`; the agent's recipe retries and gets the key.
- A `SealError` has `status` (400) and `body` (`{error: {code, message}}`), so a handler can also return it. `checkSealKey(ctx.headers["x-as-seal-to"])` checks the agent's key without sealing, before work whose result will be sealed.
- A request with `x-as-seal-to` asks for the secret sealed: a tool that can return one should never answer it in plaintext then.
- It keeps secrets out of the chat and out of a relay that only passes traffic on; a relay that rewrites traffic could swap in its own keys. Anyone with the link can send a sealed value again, the same trust as the link.

- `GET $BASE/_as_seal_key` is a reserved path: the relay refuses a tool of yours there, and the SDK answers it itself.
- `ctx.unseal()` needs a relay that passes `GET $BASE/_as_seal_key` to the app: agentsocket.dev does, and a self-hosted relay does from release 0.6.0 (older ones answer it 404). `ctx.seal()` works with any relay.

[protocol.md](https://github.com/blitzdotdev/agent-socket/blob/master/docs/protocol.md#sealed-secrets) has the agent's commands.

## Session

| Member | |
|---|---|
| `sessionId` | Current session id. Changes only when a reconnect can't resume. |
| `connected` | `true` while the socket is open and registered. |
| `resumeSecret` | Secret for resuming this session. Treat it like the links. |
| `mintAgentToken({ label })` | New link: `{ token, url, label, expiresAt: null }`. Up to 50 per session (rejects with `mint failed: too_many_tokens`). The agents on a session can write to each other and read what is said on it: give agents that mustn't know of each other a session each. |
| `listAgentTokens()` | Active links, with `mintedAt`. Needs a live connection. |
| `revokeAgentToken(token)` | Kills a link. While disconnected, the revoke is sent with the next resume. |
| `say(text, { from, by, once }?)` | Says something to every agent on the session, as the person using the app (`from: "person"`, the default) or as the app. Needs `onMessage`. Resolves with `{ n }`; `once`, your own id for the message, makes it safe to send again; `onHeard` tells when an agent has read it. In a handler, `ctx.say(text, { by }?)` says it to the other agents as the one that made the call. |
| `messages` | Whether the relay carries messages (it may be older than this SDK). |
| `updateTools(tools, agentsMd?)` | Replaces the tool list (and `agentsMd` if given) on the live session; every link keeps working. Rejects if the relay refuses the list, and then nothing changes. Calls run in order; while disconnected it waits for the reconnect. |
| `completeTask(taskId, { status?, body?, headers? })` | Finishes an async call. While disconnected, the result is sent after the resume. Throws after `close()`, or once `onDisconnect` has called `giveUp()`. |
| `ping()` | Sends a heartbeat now, e.g. from a `chrome.alarms` handler in an MV3 service worker. |
| `close()` | Closes with code 1000. The relay ends the session at once and every link stops working. Called while disconnected, it sends the relay an `end` for the held session instead (best effort; if the relay can't be reached, the session ends when its hold runs out). |

## Async tools

A handler can take as long as it needs: a call it hasn't answered within 5 s becomes a task the relay keeps (the agent gets `202 {"taskId"}` and polls), and its reply, whenever it comes, is the result ([stored results](https://github.com/blitzdotdev/agent-socket/blob/master/docs/protocol.md#async-calls)). To run work outside the handler and finish it later, return `202` with a task id of your own:

```js
{
  path: "/render_report",
  description: "Start a report. Poll the returned task.",
  handler: ({ body }) => {
    const taskId = crypto.randomUUID()
    renderReport(body).then((result) => session.completeTask(taskId, { body: result }))
    return { status: 202, taskId }
  },
}
```

The agent gets `202 {"taskId": "..."}` and polls `<link base>/_as_tasks/<taskId>` until it gets the result. Task ids must match `[A-Za-z0-9_-]{1,64}`. Tasks survive a resumed reconnect but not a new session. While the app is offline, the agent's polls say so. A resume names the tasks the session started and hasn't completed (and sends again results the relay may not have got); the relay ends the app's other tasks with `410 task_lost`, so an agent isn't left polling a task nobody will complete.

## Reconnects

When the socket drops, the relay keeps the session for 24 hours (`RESUME_GRACE_MS` on a self-hosted relay), in Durable Object storage, so it also survives the relay restarting. With `autoReconnect` on (the default), the SDK backs off via `onDisconnect`, reconnects and resumes the same session with its secret. The default backoff never gives up and waits at most 30 s (±25%) between attempts, so an app coming back after hours offline (a laptop waking up) resumes within about 30 s of the network returning. On success every link keeps working, `onReconnect` gets `resumed: true`, and `onSessionChanged` is not called. While the app is away, agents still get `agents.md` and `tools.json`, and tool calls get `503 app_offline` with `Retry-After: 2`.

If the relay refuses the resume (the hold ran out, or the relay lost the session), the SDK opens a new session in the same attempt and re-mints each link it still holds with the same label. The old URLs stop working; `onSessionChanged` reports the new ones so you can show them to the user. Tell the user plainly that the link changed: an AI still holding the old one only gets `503 app_offline`. Links revoked while offline are not re-minted.

`onSessionChanged`'s `reason` is one of:

| `reason` | `closeCode` | Meaning |
|---|---|---|
| `resume_refused` | 4401 | The relay no longer had the session: the app was away longer than the hold (24 h on agentsocket.dev), or the session was ended or lost on the relay. (A wrong secret gets the same answer.) |
| `replaced` | 4410 | Another connection resumed the session with its secret, so the SDK started a fresh one instead of taking it back. |
| `no_resume_secret` | | The relay never issued a resume secret, so there was nothing to resume. |
| `remint` | | Same session; links an earlier, interrupted re-mint missed were minted now. |

`offlineMs` is the time from the last frame the relay sent on the old connection to the new registration, roughly how long the app was unreachable (it can overstate a quiet connection by up to one heartbeat interval). Longer than the relay's hold means the outage outlasted it; much less means the relay lost or ended the session.

With `autoReconnect: false` the SDK neither reconnects nor re-mints. Your `onDisconnect` can still call `reconnect()`, which resumes when possible; if it lands in a new session, the old links are gone and `tokensRemapped` is empty.

Backoff helpers for `onDisconnect`: `exponentialBackoff({ baseMs = 1000, maxMs = 30000, jitter = 0.25 })`, `linearBackoff({ delayMs = 5000 })`, `noBackoff()`. None of them gives up; a custom `onDisconnect` that calls `giveUp()` stops reconnecting for good. Keep the interval well under the relay's hold.

### Surviving a restart

To keep links across a page reload or a service-worker restart, save `{ sessionId: session.sessionId, secret: session.resumeSecret }` and pass it as `resume` to the next `connect()`. If the session is still held, you get the same `sessionId` and its links keep working. If not, `connect()` opens a new session; compare `sessionId` to tell, and mint new links. Tasks the previous instance started are left alone, unless you pass `resume.tasks`: the ones you will still complete. Then the relay ends the others with `410 task_lost`, so their agents stop waiting. Store the secret no more widely than the links themselves (`sessionStorage` or `chrome.storage.session`, not `localStorage`). If the relay can't be reached yet, `connect()` rejects: keep what you saved and try again later rather than throwing it away, since the relay keeps the session for its hold.

`endSession({ baseUrl, sessionId, secret })` ends a saved session without reconnecting to it (e.g. the user pressed Stop while offline): the links stop at once. It resolves `true` when the relay confirmed, `false` when it refused or couldn't be reached within 10 s.

## Inside a chat: `@agent-socket/sdk/mcp-app`

The same app can also open inside an AI chat that supports MCP Apps (claude.ai, for one), as an MCP App, with the same tools and no server of yours. Use `connect` from `@agent-socket/sdk/mcp-app`: inside such a chat (a parent frame that answers the MCP Apps handshake) it serves the app there; in the relay's browser tab for an app session (below) it joins that session; anywhere else it opens the link door as above.

```js
import { connect } from "@agent-socket/sdk/mcp-app"   // or window.AgentSocket from the relay's /apps/runtime.js

const app = await connect({
  appId: "counter", agentsMd: "…", tools,              // the same tools
  card: { subtitle: (options) => `Starts at ${options.start ?? 0}` },
  boot: (el, options) => { /* start the app in el */ },
})
if (app.door === "link") console.log((await app.session.mintAgentToken({ label: "me" })).url)
```

- `boot(el, options)` starts the app. Inside a chat it runs when the person clicks **Open** on the app's card, with the open tool's options; in a tab at once, with the open tool's options; in the link door at once, with `{}`.
- Each tool becomes a page tool named from its path: `/page_info` → `page_info`, `/a/b.c` → `a_b_c`; when two tools share a name (one path, two methods) the method goes in front: `get_info`, `post_info`. The schema is `input_schema`, the body the handler gets is the call's arguments as JSON.
- A handler that answers `{ status: 202, taskId }` is answered at once ("started"); `app.completeTask(taskId, { status, body })` sends the outcome to the agent later. A call still running after 40 s is answered then and finished the same way (Claude gives up on a page tool at about 45 s).
- `app.tell("action" | "message", text, data?)` tells the agent what the person did (inside a chat and in a tab); `app.updateModelContext(text)` replaces what the agent reads about the app on its next turn (inside a chat). They do nothing where they don't apply.
- What the app tells the agent (and the opened and result events) while the agent isn't listening but is answering (its last listen ended lately) waits for the agent's next listen, which returns it at once. `waitForListenMs` (default 60000; 0 never waits) is how long: after that, or at once when the agent isn't answering, the page sends it to the chat as a message the person allows (`ui/message`, one message of at most 32,000 characters for all that waited; what doesn't fit stays for the next listen), and no listen returns it then. A page that goes away while it waits sends nothing; the agent's next listen still gets the events. Needs a relay from this release (agentsocket.dev has it).
- `card` (`title`, `subtitle`, `icon`) overrides the card from the app's manifest; `teardown` runs when the host takes the page away; `inlineHeight` (600) is the app's height when the host refuses fullscreen.
- A handler can answer in MCP's tool-result shape, `{ content: [{ type: "text", text }, { type: "image", data, mimeType }] }` (base64 `data`): the agent then gets the text as text and the images as images, in both doors. Any other body reaches it as JSON, with `data:` image URLs in it pulled out as images.
- `save()` and `restore(state)` keep the app's work across cards. `save()` returns what to keep (a Blob, an ArrayBuffer or typed array, a string, or any JSON value; `undefined` keeps nothing). The SDK calls it a second after page tool calls, before a teardown, and when the app calls `app.save()` (after the person's own edits, say). It is kept in the page's Cache Storage, which every card of the app shares (a card going away doesn't overwrite what a later card kept), so a later card offers **Continue** next to **Open new**: Continue boots the app, then hands what was kept to `restore()`, and the agent hears that the work continued. Inside a chat only.

**In a browser tab** (`app.door === "tab"`). On a connector hostname (your own domain, served by the hosted relay), the app also opens in a browser tab: for chats that can't show the card (Claude Code in a terminal), whose agent gives the person the link the open tool returns, and from the card's **Open in new tab** (when the chat can open links). The relay serves the tab page at `https://<hostname>/apps/<your host>/tab`, with the session in the link's fragment. There `connect()` boots the app at once, full window, with the open tool's options, under a thin strip that says an AI is connected; opens a link session (`app.session`, as in the link door) and hands its link to the app session, so the agent calls the tools with `<name>_call`; and sends `opened` and what `app.tell()` says to the agent's next listen (there is no chat to send them to). A newer tab of the same session (another device) takes it over: the agent is told, and the older tab says so and closes its link. Closing the tab leaves the session. The card pauses once the app runs in a tab: it keeps the work (`save()`), frees the app (`teardown`), and its page tools point the agent to `<name>_call`; when the tab leaves, it offers **Open** again. Work kept by a card doesn't carry to a tab (another origin), and a tab has no Continue yet. Code that shows its own link in the link door should check `app.door === "link"`, as the example does, so a tab shows none.

The app also needs a manifest at `https://<your host>/.well-known/agent-socket-app.json`; the person adds `https://agentsocket.dev/apps/<your host>/mcp` as a connector. See [Open your app inside an AI chat](https://github.com/blitzdotdev/agent-socket#open-your-app-inside-an-ai-chat-mcp-apps) and [examples/mcp-app](https://github.com/blitzdotdev/agent-socket/tree/master/examples/mcp-app).

## Your user's agent as the AI provider: `@agent-socket/sdk/provider`

A model for the [AI SDK](https://ai-sdk.dev) (`ai` 7) whose answers come from the agent your user already has. Your app shows a text, the person pastes it into Claude Code, Codex or their own agent, and that agent answers your app's AI requests: by itself, or by passing them on to their Ollama, OpenRouter or any OpenAI-compatible API. Your app needs no API key, and the person installs nothing.

```js
import { connectProvider } from "@agent-socket/sdk/provider"
import { streamText } from "ai"

const ai = await connectProvider({ appId: "trip-planner", appName: "Trip planner" })
showToUser(ai.paste)   // "Answer Trip planner's AI requests through this link (curl or agentsocket.dev MCP) https://…"
await ai.ready         // their agent is there

const result = streamText({ model: ai.model, prompt: "Three days in Porto" })
for await (const text of result.textStream) show(text)
```

`connectProvider()` takes the options of [`connect()`](#connectoptions-promisesession) without `tools` and `agentsMd`, plus `appName` (default: `appId`), and resolves to:

| | |
|---|---|
| `model` | For `streamText`, `generateText`, `Output.object` and the rest. Your app's own `tools` work: the agent asks for a call, the AI SDK runs it. Images and files in a prompt reach the agent inside the request. |
| `chat(request, { onText, signal })` | The same without the AI SDK, for your own code: [below](#without-the-ai-sdk). |
| `paste`, `link` | The text for the person's agent, and the link alone. They change only when `onSessionChanged` is called: show the new one then. With `resume`, the earlier link is kept. |
| `ready` | Resolves when an agent first asks for a request. |
| `session` | The [session](#session). |
| `close()` | Ends the session: the link stops working, and model calls still waiting fail. |

- It is an ordinary app with two tools, described in the link's `agents.md`. `POST /next` waits for the app's next request and returns `{id, stream, request}`, where `request` is an OpenAI chat-completions body. `POST /answer` takes `{id, text}`, several times with `done: false` to stream; `{id, tool_calls}`; or `{id, error}`.
- An agent that writes the answers itself needs a few seconds for each and streams in pieces, not word by word. Passing requests on to another model takes about as long as that model.
- A call waits until the agent answers, also while no agent is connected. Pass an `abortSignal` to stop waiting.
- The app holds the connection, so it runs in a page or a process that stays up, not in a function that ends with each request.
- Token counts are `undefined`: the agent doesn't report them. A request can be up to 4 MiB with its images.
- The AI provider's terms apply to the person's account: some don't let an app use a person's subscription this way. Their own API key or a local model avoids the question.

### Without the AI SDK

`ai.chat()` sends one OpenAI chat-completions body and resolves with the assistant's message, ready to add to `messages`. That is all a hand-written agent loop needs, and `ai` doesn't have to be installed:

```js
import { connectProvider } from "@agent-socket/sdk/provider"

const ai = await connectProvider({ appId: "my-harness" })
console.log(ai.paste)

const messages = [{ role: "user", content: "What is in this folder?" }]
for (;;) {
  const message = await ai.chat({ messages, tools }, { onText: (piece) => process.stdout.write(piece) })
  messages.push(message)
  if (!message.tool_calls) break
  for (const call of message.tool_calls) {
    const result = await run(call.function.name, JSON.parse(call.function.arguments))
    messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) })
  }
}
```

- `tools` are in OpenAI's form: `{ type: "function", function: { name, description, parameters } }`.
- `onText` gets the text as it comes; leave it out if you only want the whole message.
- It rejects when the agent says it can't answer, when `signal` aborts, and after `close()`.

An example in one page: [examples/provider](https://github.com/blitzdotdev/agent-socket/tree/master/examples/provider).

## `defaultAgentsMd(options)`

Builds a briefing with the calling instructions, a "save this URL" line and sections for what the AI can and cannot do: `{ appName, appDescription, agentsMdUrl, capabilities?, limitations?, conventions? }`. `agentsMdUrl` is shown to the AI as the URL to re-fetch; `"$BASE/agents.md"` works.

## Security

Anyone with a link can call your tools until you revoke it or the session ends. Only register tools you are willing to give to whoever ends up with the link. See [SECURITY.md](https://github.com/blitzdotdev/agent-socket/blob/master/SECURITY.md) and the [protocol](https://github.com/blitzdotdev/agent-socket/blob/master/docs/protocol.md).

## License

[Apache 2.0](https://github.com/blitzdotdev/agent-socket/blob/master/LICENSE)
