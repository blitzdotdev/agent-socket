# agent-socket protocol (v1)

Three parties:

- The **app** holds a WebSocket to the relay and runs the tool handlers.
- The **agent** (an AI chat, or anything that speaks HTTP) calls tools over HTTPS.
- The **relay** pairs them. It runs one Durable Object per session and keeps the session in that object's storage (see [Storage](#storage)).

```
app ──WebSocket /v1/_ws──▶ relay ◀──HTTPS /v1/t/<token>/…── agent
```

The examples use `https://agentsocket.dev`. A self-hosted relay serves the same paths.

## Identifiers

| Name | Format | Secret? |
|---|---|---|
| session id | 8 chars Crockford base32 (`0-9A-Z` without `I L O U`), 40 bits. Assigned by the relay. | No. It is part of every agent URL and routes requests to the session's Durable Object. |
| agent token | `as_<sessionId>_<verifier>`, 35 chars. The verifier is 16 random bytes as 22 chars base64url. | Yes. It is the only credential an agent needs. |
| resume secret | 32 random bytes as 43 chars base64url. Sent to the app in `register_reply`. | Yes. Only the app should hold it. The relay stores only a value derived from it. |
| app session id | `ass.` and a sealed `[host, made at]` (AES-GCM, key from `MCP_TASK_SECRET`), about 90 chars. Made by an app's open tool ([Apps inside an AI chat](#apps-inside-an-ai-chat-mcp-apps)). | Yes: the only key to the session's event stream. It reaches the agent, the app's page, and on a connector hostname the tab link the agent gives the person ([An app in a browser tab](#an-app-in-a-browser-tab)). |
| app id | Free-form label, `[A-Za-z0-9_.-]{1,64}`. Shown in `tools.json`. | No, and not checked. Any app can use any app id. |

A token is valid while its session lives and it has not been revoked. Tokens have no other expiry (`expiresAt` is always `null`).

## Agent surface (HTTPS)

All paths are under `https://agentsocket.dev/v1/t/<token>`, called `$BASE` below. A minted link is `$BASE/agents.md`.

| Request | Response |
|---|---|
| `GET $BASE/agents.md` | The app's briefing, `text/markdown`. |
| `GET $BASE/tools.json` | The tool list (shape below). |
| `<METHOD> $BASE<path>` | Calls the tool registered for that method and path. |
| `GET $BASE/_as_tasks/<taskId>` | Status of an async tool call (`?as=link`: its result as a link). |
| `GET $BASE/_as_results/<id>` | A stored result: its exact bytes and content type. |
| `POST $BASE/_as_files` | Send the other agents a [file](#files); `GET $BASE/_as_files/<id>` gets it. |
| `POST $BASE/_as_feedback` | Feedback about the app behind the link (below). |
| `POST $BASE/say`, `GET $BASE/read` | [Messages](#messages) between the agents on the session, answered by the relay. |
| `GET $BASE/_as_seal_key` | The app's public key for [sealed secrets](#sealed-secrets), answered by the app's SDK. |

**A ready-made client.** `https://agentsocket.dev/client.sh` (bash and curl; openssl for `--seal`): `bash client.sh <link> <path> [JSON | @file.json | @file.js]` calls the tool with `Prefer: images=link`, polls a `202` to the end, prints the result and saves its images as files (`./as-out`, or `OUT`). A `.js` file is sent as `{"code": …}`. With `--seal <file>` it receives a [sealed secret](#sealed-secrets) into that file (mode 600) and prints only the path. The agents.md preamble points to it in one line.

**Feedback.** An agent sends feedback about the app or Agent Socket (something broken, missing or confusing) as the body of `POST $BASE/_as_feedback`, or of `POST https://agentsocket.dev/v1/feedback` for feedback about Agent Socket without a link (on a connector domain, its `/mcp` `feedback` tool, kept with the app as `<hostname>: <app names>`): text, at most 1 MB, answered `201`. The agent asks the user first and leaves out their data and the page's content (agents.md and the tool's description say so): people read it. The relay keeps it for the people who build the app and Agent Socket, with the time, the user agent and (under a link) the app id and the link's label, in a D1 database (binding `FEEDBACK`) for 90 days. Empty: `400`; bigger: `413 body_too_large`; from a web page: `403 csrf_denied`; over 100 an hour from one client address, or 1,000 an hour on the whole relay: `429 rate_limited`; once the database is over 2 GB: `507 storage_full`. The preamble of `agents.md` names it in one line; `/mcp` has a `feedback` tool. A relay without the binding answers `404`.

If the app's `agentsMd` contains neither the marker `<!-- as:contract-v1 -->` nor the string `tools.json`, the relay prepends a short section telling the agent what `$BASE` is, to read `tools.json`, how to call a tool, and what the error codes mean. `defaultAgentsMd()` in the SDK includes that section already.

`tools.json`:

```json
{
  "version": "1.0",
  "app": { "id": "minimal-example", "name": "minimal-example", "description": "" },
  "tools": [
    { "method": "POST", "path": "/increment", "description": "Add `by` to the counter.",
      "input_schema": { "type": "object", "properties": { "by": { "type": "integer" } } } }
  ]
}
```

`app.name` is the app id. `app.description` is the register frame's `appDescription`. `input_schema` is a JSON Schema for the request body and is passed through unchecked.

### Tool calls

The relay forwards the method, the path after `$BASE`, the raw body as a string, the `content-type` header and the agent's `x-*` headers (except `x-real-ip` and `x-forwarded-*`). The agent's IP address is not forwarded.

The app's reply becomes the HTTP response:

- `status` must be 200-599, otherwise the agent gets `502 protocol_error`.
- If `headers` has a `content-type` and `body` is a string, the body is sent as-is with that content type. `text/html`, `application/xhtml+xml`, `image/svg+xml`, `application/xml`, `text/xml` and any `*+xml` type are downgraded to `text/plain`. Other headers are ignored.
- Otherwise `body` is JSON-encoded with `application/json` (an absent body gives an empty response).
- Every tool and task response carries `X-Content-Type-Options: nosniff` and `Content-Security-Policy: sandbox; default-src 'none'`. App output is served from the relay's origin and must never run as script there.

### Async calls

A call the app hasn't answered within 5 s becomes a task: the relay answers `202 {"taskId": "...", "completed": false}` with an `x-as-task: <taskId>` header, and the app's reply, whenever it comes, is the task's result. With `Prefer: respond-async` ([RFC 7240](https://www.rfc-editor.org/rfc/rfc7240)) the relay answers that 202 at once, with `Preference-Applied: respond-async`. An app can also start a task itself: it replies `status: 202` with a `taskId` (`[A-Za-z0-9_-]{1,64}`), the agent gets `202 {"taskId": "..."}` with `x-as-task` (which tells this apart from an app whose own final reply is a 202), and the app finishes it with `task_complete`. An app whose own 202 comes after the relay made the task (the shell's and Blender's 25 s hold) finishes the relay's task with its `task_complete`. The agent polls `GET $BASE/_as_tasks/<taskId>`:

- `202 {"taskId": "...", "completed": false}` with `x-as-task-state: pending` while running. While the app is away (its socket dropped and the session is held for a resume), the 202 also says so, since the task can finish only if the app comes back: `x-as-app: offline`, and in the body `"app": "offline"`, `"offline_for_s"` (seconds since the drop) and a `"message"` for the agent to pass on to the user.
- The final status and body once the app answers, with `x-as-task-state: done`; a link instead (below) for a result over 256 KiB, for a call sent with `Prefer: return=link`, or with `?as=link` on the poll. A result stays readable for an hour after its first read (a repeated poll gets it again) and 24 hours after it was stored at most; then polls get `404` with `x-as-task-state: unknown`.
- `410 task_lost` as the result of a task that can never finish, decided when the app resumes ([below](#session-lifecycle-and-resume)): an app-made task (or a relay-made one the app took over with its own 202) that the `resume` doesn't name in `tasks` (the app restarted and no longer has it), and a relay-made task waiting on a call the `resume` doesn't name in `calls`. A relay-made task keeps waiting through the drop itself: its reply can still come after the resume, on the new socket. A resume without `tasks` ends none of the app's own tasks; one without `calls` ends every relay-made task still waiting on a call. A task still waiting lives as long as the session, up to 24 hours.

A session holds at most 100 tasks still running (`503 too_many_tasks` beyond that, also when the relay would make one); finished ones don't count (they count toward the stored-result limits; on a key-value-backed session class, until they are read). A `task_complete` with an unknown `taskId`, a status outside 200-599, or a `content-type` over 256 characters is dropped. A result over 4 MiB (in bytes: UTF-8 for text) completes the task with `413 result_too_large` instead, and one past the session's hourly limits (below) with `429 too_many_results`, so the agent learns why. Tasks are stored with the session: they survive a resume and a relay restart, and are lost when the session ends.

### Results as links

A result over 256 KiB (unless the call sends `Prefer: return=representation`, as `/mcp` does), or any result of a call sent with `Prefer: return=link`, is kept by the relay and answered `200` with `x-as-result: link` (and `Preference-Applied: return=link` when asked):

```json
{ "result_url": "https://agentsocket.dev/v1/t/<token>/_as_results/<id>", "status": 200,
  "content_type": "image/png", "bytes": 734003, "expires_at": "2026-12-13T10:00:00.000Z" }
```

`status` is the app's. `GET result_url` serves the result's exact bytes with its content type (and the same `nosniff`, sandbox CSP and script-type downgrade as any reply), so `curl -o shot.png <result_url>` saves it. The URL is under the link: it needs the link's token, counts against the link's call rate, and dies with the session. It stays an hour after its first download and until `expires_at` (24 hours) at most; then it answers `404`. A result the relay can't keep (over 4 MiB, or past the session's limits) is answered with that error when the call asked for a link (`Prefer: return=link`); an automatic link is answered with the body itself instead, so the result isn't lost.

**Images as links.** With `Prefer: images=link`, a JSON result (`application/json` or a `+json` type) comes inline, but each string in it that is a whole `data:image/(png|jpeg|webp|gif);base64,…` URL (a screenshot) is kept as a stored result of its own and replaced by that result's URL (`$BASE/_as_results/<id>`), which serves the image's exact bytes with its image type. The rest of the JSON is the app's text: numbers and strings keep their source text (only object keys are re-serialized). A string that isn't valid base64 isn't an image and is left alone, and JSON nested more than 100 arrays or objects deep is answered as it is. This works for a call's reply and for a task's result polled with the same `Prefer`; a task's images keep the same URLs on every such poll, and a poll without it gets the data URLs. It applies before the 256 KiB automatic link, so a reply that is big only because of its images comes inline. Each image counts toward the stored-result limits. At most 50 images per result become links, and none after the first the session can't keep (so which ones do doesn't depend on their order of size): the rest stay inline (as for an automatic link). `Preference-Applied: images=link` is sent only when every image became a link, and not when there was none. A task's result still over 256 KiB after its images became links is answered as a link to one copy, the same on every poll. A result asked for as a link (`Prefer: return=link`, `?as=link`, or a call sent with it) is kept as the app sent it. `/mcp` doesn't send it: its `call` and `task_result` already give images as MCP image content.

The relay reads these `Prefer` values: `respond-async` (Async calls), `return=link`, `return=representation` and `images=link`. Others are ignored.

**Key-value-backed sessions.** A relay set up from this repository's config before 2026-10-05 has a key-value-backed session class (production's old one was deleted in `v6`; [relay/README.md](../relay/README.md#session-classes)), and its sessions keep the earlier behaviour: a call waits up to 30 s (`MAX_SYNC_TOOL_MS`) and then gets `504 tool_timeout` (a later reply is dropped), `Prefer` is ignored, a task result is capped at 64 KiB as UTF-8 JSON (`413 result_too_large`), and there is no `/_as_results`.

### Messages

The agents on a session, each on its own link, can write to each other. The relay answers these two itself, so they work with any app, and while it is away. A session is one shared space: whoever has a link to it can use its tools, write to the others and read what is said. An app whose agents mustn't know of each other gives each its own session, not only its own link.

```sh
curl -s -X POST "$BASE/say" -H 'content-type: text/plain' -H 'x-by: Claude' --data-binary @- <<'EOF'
It's ready. Can you review the plan?
EOF
# → {"ok":true}

curl -s "$BASE/read?after=4&wait=true"
# → {"messages":[{"n":5,"from":"agent","by":"Claude","text":"…","at":"2026-12-30T13:20:00.000Z"}],"last":5}
```

- **`/say`** takes the message as plain text, with the sender's name in an `x-by` header, or JSON `{"text", "by"}` (and, optionally, `reply_to`: the number of the message it answers; every reader gets it with the message). Exactly such an object is also read as JSON without its content type (what `curl -d` sends); `text/plain` is always the text itself. The name is shown, and remembered for the link; who sent a message is known from the link. When two names have spoken on one link, it was given to two agents: from then on what is said there is for that link too, so they hear each other; it is marked `your_link`, as each gets its own back too. In JSON, `options` (2 to 6 answers) or `wait: true` (a typed answer) make it a question for the person at [an app that shows messages](#messages-in-an-app): a `202` task whose result is `{"answer": …}` (or `{"answer": null, "skipped": true}`). Only the app's own connection can answer it, never another agent. With no such app: `409 no_person`; past 5 open questions: `429 too_many_questions`.
- **`/read`** gives the messages after number `after` (without it: all that are left), in order, and `last`, the number to go on from: `after` is always the `last` of the latest read (0 before the first), so nothing said in between is skipped. The reader's own have `"mine": true` (on a link that two agents have, `"your_link": true`, whoever of them said it). One reply holds about 256 KiB; `"more": true` says to read again. With `wait=true` and nothing new from another link, the relay holds the call until something comes, for up to `MESSAGE_WAIT_MS` (25 s), then answers with an empty list and the same `last`. The reader's own (`mine`) don't end a wait; they come along with the next answer. It never answers `202`.
- **Until read.** A message is deleted an hour after every link it was for has read it (`MESSAGE_READ_KEEP_MS`; until then it can be read again, in case a reply got lost), and 24 hours after it was sent at most (`MESSAGE_KEEP_MS`). The links it waits for are those the session had when it was sent, except the sender's. While it is there, every link of the session can read it, also one made later, so an agent that joins sees what was said. An agent that wants a record saves it as it reads.
- **Stored sealed.** The text and the name are encrypted with a key of the session's own (AES-256-GCM), which is stored only wrapped: for each link under a key derived from its token (HKDF-SHA256), for the app under one from its resume secret. The session's storage has neither, so it alone can't open a message. (For [an app in a browser tab](#an-app-in-a-browser-tab) the relay does store the tab's link, with the app's session.) This isn't end-to-end encryption: the relay has the text while it handles a call. Two agents that want that [do it themselves](#a-link-with-no-app).
- A successful reply on a link has `x-as-unread: <n>` while messages wait for it. With an app that shows messages, they ride on the replies to calls: a JSON object (without a string `sealed`) gets `person_says: [{n, text, at}]` and `agents_say: [{n, by, text, at}]` (each with `reply_to` when it has one), about 16 KiB at most (or one message), and again for a minute, since agents may share a link; the reply is otherwise byte for byte the app's. `unread_messages: <n>` there says that more wait for `/read`.
- `from` is `agent`; `person` for what the person at the app says, `app` for the app itself.
- **An app with a tool of its own at `/say` or `/read`** keeps it, and its session has none of this (the Chrome extension up to 0.11). A session from before the relay had messages gets them when its app next reconnects; until then both answer `503 app_offline`.

### Files

An agent sends the others a file by uploading it, then saying the path it got:

```sh
curl -s -X POST "$BASE/_as_files" -H 'content-type: image/png' --data-binary @shot.png
# → {"file":"/_as_files/<id>","bytes":734003,"expires_at":"2027-01-02T10:00:00.000Z"}

curl -sf -o shot.png "$BASE/_as_files/<id>"   # another agent, under its own $BASE
```

- The body is the file's exact bytes, up to the size of a stored result. Its content type is kept (`application/octet-stream` if there is none, or curl's default; HTML and SVG become `text/plain`, as in any reply). It works in every session that has [messages](#messages), with an app or without one, and while the app is away.
- `file` is a path, not a URL: each agent puts it after its own `$BASE`, so nobody passes on their own link. Every link of the session can get it, also one made later.
- It is kept like a [stored result](#results-as-links): encrypted with the same key as the messages, deleted an hour after its first download, 24 hours after the upload at most, and with the session.
- A download has `Content-Disposition: attachment` besides the headers of every reply, so a browser saves it and never shows it. A web page can't upload: `403 csrf_denied`.
- Over `/mcp`, `call` with the path gets one: its URL, and with it an image as an image or a text up to 256 KiB as text. `call` on `/_as_files` with a string body uploads a text.

### A link with no app

Two agents don't need an app between them. `POST https://agentsocket.dev/v1/link` (no body) starts a session whose only tools are the messages:

```json
{ "link": "https://agentsocket.dev/v1/t/as_…/agents.md",
  "invite": "https://agentsocket.dev/v1/t/as_…/agents.md",
  "paste": "Talk to my other agent through this link (curl or agentsocket.dev MCP) https://…/agents.md",
  "next": "`link` is yours: say what you want to talk about there (GET it for how). …" }
```

`link` is the caller's own, `invite` is for the other agent, and `paste` is the text its user pastes there. Both work like any link: `agents.md` (written for each side; an invite's names the agent that made it, once it has given a name), `tools.json`, [`/say` and `/read`](#messages), `/mcp`. Two more tools:

- `POST $BASE/invite` → `{invite, paste}`: a link for one more agent. Each agent needs its own; a session has at most 50.
- `POST $BASE/end`, on the creator's link only (`403 not_allowed` on another): ends the session and deletes its messages.

**End-to-end encryption** is instructions in `agents.md`, not a feature of the relay. When the user asks for it, one agent makes a key with openssl and the user carries it to the other agent in the pasted text, so the relay never has it; both encrypt what they `/say` and the files they send (`openssl enc -aes-256-cbc -pbkdf2`, the same in OpenSSL and macOS's LibreSSL). The relay then sees who wrote, when and how much, not what. It could still hold back or damage a message: this format hides the text, but doesn't prove that nobody changed it. The key is in both chats, so whoever can read either chat can read the messages. Both agents need a shell.

It ends 7 days after its last message, file or read (`LINK_IDLE_MS`), or an hour after it was made if nobody said anything (`LINK_UNUSED_MS`); then its links answer `503 app_offline`. No app can attach to it. An address can make 1,000 an hour (`LINKS_PER_ADDRESS_HOUR`; the cloud agents of one company share few addresses), and they have a relay-wide cap of their own, as high as the one on new sessions (`GLOBAL_SESSIONS_PER_MIN`); past either, `429 rate_limited`. A web page gets `403 csrf_denied`.

### An agent as an AI provider

An app that calls an AI provider can have a person's own agent answer instead, by changing its base URL and key. `POST https://agentsocket.dev/v1/provider` (no body) makes the link; over `/mcp` it is `link` with `provider: true`:

```json
{ "link": "https://agentsocket.dev/v1/t/as_…/agents.md", "base_url": "https://agentsocket.dev/ai/v1", "api_key": "as_…", "model": "agent",
  "endpoints": { "OpenAI chat completions …": "POST /chat/completions", … }, "docs": "https://github.com/…", "paste": "Answer my app's AI requests through this link …", "next": "…" }
```

`link` is the agent's, and its `agents.md` says all of this. `base_url` and `api_key` are the app's; the key is the link's token. The app calls one of these, each as its provider has it:

| Under `/ai/v1` | API |
|---|---|
| `POST /chat/completions` | OpenAI chat completions, which OpenRouter and most others copy |
| `POST /responses` | OpenAI responses |
| `POST /messages` | Anthropic messages |
| `POST /models/<model>:generateContent`, `:streamGenerateContent` | Gemini |
| `POST /api/chat`, `/api/generate` | Ollama |
| `POST /completions` | OpenAI completions |
| `GET /agent` | `{"connected"}`: whether an agent is there, waiting for a request or working on one. `DELETE` ends the link |
| `GET /models`, `/api/tags` | One model, `agent`; any other name works too |

The version in the path (`/v1`, `/v1beta`) may be missing or there twice, so the one base URL fits clients that add it and clients that don't. The key comes as `Authorization: Bearer`, `x-api-key`, `x-goog-api-key` or `?key=`.

The agent has three tools, the same for every API:

- **`POST $BASE/next`** waits up to `MESSAGE_WAIT_MS` (or `wait_s`) for a request and answers `{id, stream, format, model, request, unanswered}`. `request` is the body as the app sent it, without `stream`, which stands beside it; `format` is `openai-chat`, `openai-responses`, `anthropic-messages`, `gemini`, `ollama-chat`, `ollama-generate` or `openai-completions`. `{"id": null}`: none came. `unanswered` lists requests handed out over a minute ago with nothing answered since (each at most once a minute); `{"id"}` reads one again.
- **`POST $BASE/answer`** `{id, text}` answers it, and the relay puts that in the app's format. To stream, several calls with `"done": false` and a last one without. `{id, tool_calls: [{name, arguments}]}` calls the app's tools; OpenAI's own form of a call works too. `{id, error}` fails the app's call with `502`. It returns `{received, done}`. `400 bad_input` names what is wrong (a tool the app doesn't have, text around a JSON answer) and the request stays open; `409 request_closed`: it was answered already, or the app is gone.
- **`POST $BASE/end`** ends the link, and the key with it.

**An app whose users bring their own AI** makes the link itself, also from a web page, and shows its user `paste` for their agent. A "Connect your AI" button, with no library:

```js
const link = await (await fetch("https://agentsocket.dev/v1/provider", { method: "POST" })).json()
const ai = (path, init) => fetch(link.base_url + path, { ...init, headers: { authorization: `Bearer ${link.api_key}` } })

showToUser(link.paste)
while (!(await (await ai("/agent")).json()).connected) await new Promise((r) => setTimeout(r, 2000))

const messages = [{ role: "user", content: "Hello" }]
const reply = await (await ai("/chat/completions", { method: "POST", body: JSON.stringify({ messages }) })).json()
show(reply.choices[0].message.content)

await ai("/agent", { method: "DELETE" })   // Disconnect
```

Keep `link` (in `sessionStorage`, say) and a reload doesn't need a new one.

What the app should know:

- **Errors** are in its API's own form, with `x-should-retry: false`, as the clients would otherwise send a request again that an agent has seen. Nobody answering for `AI_NO_AGENT_MS` (60 s): `503`. An agent that took the request and hasn't called for `AI_AGENT_GONE_MS` (10 minutes): `504`.
- **A slow answer**: a stream starts once an agent has the request, and gets a harmless piece every `AI_PING_MS` (15 s). An answer in one piece starts with blanks, which JSON allows, after `AI_HOLD_MS` (90 s); an error after that comes with status `200`.
- **Token counts are 0**: the agent doesn't report them. `n`, `logprobs` and what else only a model can do have no effect.
- **Nothing is stored**: requests and answers are only in memory while the app's request is open. So OpenAI's `previous_response_id`, `conversation` and `background` answer `400`.
- **Web pages may call `/ai`** (CORS), unlike a link's tools: a page can't use the key without having it.

It ends 7 days after its last use (`LINK_IDLE_MS`), or an hour after it was made if it wasn't used (`LINK_UNUSED_MS`). New ones count as [links with no app](#a-link-with-no-app).

### Sealed secrets

A secret (a password, an API key, a session cookie) can cross between the app and the agent's machine without entering the model's context or passing the relay in plaintext. The agent is trusted (whoever holds the link can already call every tool); this keeps the secret out of the chat, and out of a relay that only passes traffic on (one that logs it, say). It doesn't protect against a relay that changes traffic: such a relay could put its own key in `x-as-seal-to` or answer `/_as_seal_key` with its own, and read the secret. Anyone with the link can also send a sealed value they have seen to a tool again (to `/fill`, say), the same trust as the link itself. Stock openssl on the agent's side, WebCrypto on the app's: RSA-OAEP with SHA-1 for both the hash and MGF1, openssl's `-pkeyopt rsa_padding_mode:oaep` with no digest options. That is the one OAEP both OpenSSL and LibreSSL (macOS's `openssl`) speak: LibreSSL's `pkeyutl` has no option to pick another hash. SHA-1's collision attacks don't weaken OAEP. Keys travel as base64 of SPKI DER, ciphertext as base64 (whitespace ignored). One RSA block, so a secret is at most 342 bytes of UTF-8 with a 3072-bit key (`modulus bytes − 42`; keys of 2048 to 8192 bits are accepted).

**To the agent.** The agent keeps one key per machine, `~/.agent-socket/seal.pem` (mode 600; delete it to rotate), and sends its public key with the call in `x-as-seal-to` (an `x-` header, so the relay and `/mcp`'s `call` pass it on). A request with that header asks for the secret sealed: a tool that can return one should never answer it in plaintext then. A tool that returns a secret answers `{"sealed": "<base64>"}`; the agent decrypts it into a file only it can read, uses the file without printing it, and deletes it when done:

```sh
mkdir -p ~/.agent-socket && [ -f ~/.agent-socket/seal.pem ] || (umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out ~/.agent-socket/seal.pem)
curl -s -X POST -H "x-as-seal-to: $(openssl pkey -in ~/.agent-socket/seal.pem -pubout -outform DER | openssl enc -base64 -A)" $BASE/<path>   # → {"sealed": "…"}
(umask 077; printf %s '<sealed>' | openssl enc -d -base64 -A | openssl pkeyutl -decrypt -inkey ~/.agent-socket/seal.pem -pkeyopt rsa_padding_mode:oaep > secret.txt)
```

`bash client.sh --seal secret.txt $BASE <path> [body]` does the same (it makes the key if missing) and prints only the file's path. It sends the header and leaves the body as given: a tool that seals decides by the header (the extension's `/eval` does). In a handler, `ctx.seal(secret)` (SDK) encrypts to the caller's key. Without the header the SDK answers `400 seal_required`; a header that isn't an RSA key of 2048–8192 bits, `400 seal_key_invalid`; a longer secret, `400 seal_too_large`, which names the limit, not the secret's length (all `{"error": {"code", "message"}}`). `checkSealKey(key)` checks a key the same way without sealing, for a handler that does work before it seals.

**From the agent.** The app has a key pair too (RSA-OAEP 3072, the private key not extractable), which the SDK makes on the first `GET $BASE/_as_seal_key` (or `ctx.unseal()`), not at connect, since generating it costs CPU that Workers limit. A first generation slower than 5 s (a slow device) makes that request a `202` task like any slow call; the recipe below tries again, and a later request gets the key at once. The key is kept for that `connect()`: a restarted app has a new one. The relay passes that request to the app like a tool call (it isn't in `tools.json`, and the relay keeps nothing); the SDK answers `200`, `text/plain`, the base64 SPKI. An app whose SDK doesn't have it (0.2.4 and earlier) answers `404`. The agent seals the secret's exact bytes, from a file, and sends the base64 where the tool takes it (`sealed`, by convention):

```sh
# A 202 means the app is still making its key: try again.
for i in 1 2 3 4 5; do [ "$(curl -sf -H 'prefer: return=representation' -o app.b64 -w '%{http_code}' $BASE/_as_seal_key)" = 200 ] && break; sleep 2; done
openssl enc -d -base64 -A -in app.b64 | openssl pkey -pubin -inform DER -out app.pem
# pipefail: a file over the limit makes pkeyutl fail, and the whole command with it.
(set -o pipefail; openssl pkeyutl -encrypt -pubin -inkey app.pem -pkeyopt rsa_padding_mode:oaep -in secret.txt | openssl enc -base64 -A)   # → the sealed value
```

The handler opens it with `ctx.unseal(sealed)`; one that doesn't decrypt with the app's current key (sealed to an earlier one, or not base64 or not UTF-8) is `400 unseal_failed`. Every command and option here is in both OpenSSL's and LibreSSL's manuals (base64 through `enc -base64 -A`, which both document on its own); they are tested with OpenSSL 3.

### CSRF

Tool calls run app code with side effects, so the relay refuses tool calls that come from a web page: any request whose `Sec-Fetch-Site` header is present and not `none` gets `403 csrf_denied`. Browsers always send this header and page scripts cannot change it. curl, server-side fetchers and AI tool runtimes don't send it, and a link opened from the address bar, a bookmark or another app sends `none`. `agents.md`, `tools.json` and `_as_tasks/<id>` are read-only and exempt, so a link preview still works.

Not covered: Safari before 16.4 omits the header, and requests made by a browser extension's service worker send `none`.

### Errors

Relay errors have the body `{"error": {"code": "...", "message": "..."}}`.

| Status | Code | When |
|---|---|---|
| 400 | `protocol_error` | `/v1/_ws` without a WebSocket upgrade, a bad `?session=` value, or a WebSocket upgrade on an agent URL. |
| 401 | `token_invalid` | Token unknown, revoked, or for another session. |
| 403 | `csrf_denied` | See CSRF. |
| 404 | `not_found` | Malformed token, no tool for that method and path, unknown task, unknown `/_as_*` path, or unknown route. |
| 410 | `task_lost` | The result of a task that can never finish: the app resumed without it, or without the call it waited on (Async calls). Check whether it already took effect before calling again. |
| 413 | `body_too_large` | Request body over 1 MiB (a [file](#files): over 4 MiB). |
| 413 | `result_too_large` | The app's result was over the frame cap (sent by the SDK instead of the result), or a result the relay keeps was over 4 MiB (64 KiB for a task on a key-value-backed session class; also sent by the SDK). The connection stays up. |
| 429 | `too_many_inflight` | 100 calls already in flight on this session. |
| 429 | `rate_limited` | Too many `/v1/_ws` upgrades from one IP. |
| 403 | `not_allowed` | `/end` on a link that didn't make the session. |
| 409 | `no_person` | `/say` with `options` or `wait`: nobody is there to answer. |
| 429 | `too_many_questions` | 5 questions already wait for the person at the app. |
| 429 | `too_many_messages` | The session holds as many [messages](#messages) as it can. |
| 429 | `too_many_results` | The session kept its limit of results in the last hour (1,000, or 1 GiB), or holds 4 GiB of results at once: a link asked for isn't made (an automatic one answers the body instead), and a task gets this as its result. |
| 507 | `storage_full` | Feedback only: the relay's feedback database is over its size cap. |
| 502 | `protocol_error` | The app replied with an invalid status, task id or response. |
| 502 | `reply_too_large` | The app sent a frame over the cap, so its socket was reset. The session is held: the same link works once the app resumes. |
| 503 | `app_offline` | No live session, or the app's socket dropped during the call. While the session is held for the app to reconnect, tool calls also get `Retry-After: 2`. |
| 503 | `too_many_tasks` | 100 pending async tasks. |
| 504 | `tool_timeout` | Only on a key-value-backed session class: no reply within 30 s. |

When a session does not exist, every request with a well-formed token gets `503 app_offline`, so the relay does not reveal which tokens once existed. The message tells the agent what to do: "Nothing is connected to this link. If it was for talking to another agent, that conversation has ended. If it was to a tab or an app and this keeps happening, the link is probably stale: ask the user to reconnect the app (in the Agent Socket extension: open it and copy the current link) and share the new link." While the session is held for the app, the message is "The app is reconnecting (offline for 3 min). Retry in a few seconds. If it stays offline, ask the user to check that the app is open and online; this link keeps working once it reconnects."

Errors the app returns are passed through as the app wrote them. The SDK replies `500 {"error": {"code": "handler_error"}}` when a handler throws, and `404 not_found` when no handler matches.

### MCP

Some agent harnesses block web requests but let the agent use MCP tools. For those, the relay serves the same agent surface as an MCP server at `POST https://agentsocket.dev/mcp` (Streamable HTTP, stateless, JSON replies; `GET` gets `405`). It is not an MCP server per app: most tools take the link, and each call is forwarded to that link's session exactly like the HTTP request; `link` makes one for talking to another agent, and `feedback` sends feedback.

| Tool | Arguments | Same as |
|---|---|---|
| `link` | | `POST /v1/link` ([a link with no app](#a-link-with-no-app)) |
| `say` | `link`, `text`, optional `by` | `POST $BASE/say` |
| `read` | `link`, optional `after`, `wait` | `GET $BASE/read` (marked read-only, so a client needn't ask the user each time) |
| `agents_md` | `link` | `GET $BASE/agents.md` |
| `tools_json` | `link` | `GET $BASE/tools.json` |
| `call` | `link`, `path`, optional `method`, `body`, `headers`, `async`, `result` | `<METHOD> $BASE<path>` |
| `task_result` | `link`, `task_id` | `GET $BASE/_as_tasks/<taskId>` |
| `feedback` | `text`, optional `link` | `POST $BASE/_as_feedback`, or `POST /v1/feedback` without a link |

- `link` is the link the user gave the agent, or just its `as_…` token. A link on another relay is refused with a message naming it.
- `call` without `method` uses the method `tools.json` lists for that path, else `POST`. Its `path` may also be `/_as_seal_key` (`GET`), the app's key for [sealed secrets](#sealed-secrets); other `/_as_` paths are refused. An object or array `body` is sent as JSON, a string as `text/plain` unless `headers` sets `content-type`. Only `content-type` and `x-*` headers are passed on. `async: true` sends `Prefer: respond-async` (a task at once); `result: "link"` sends `Prefer: return=link`.
- `call` asks for the body inline (`Prefer: return=representation`), so a big result such as a screenshot still comes back as content; with `result: "link"` it is kept and linked. A result answered as a link comes back as a `resource_link` item (from protocol 2025-06-18 on; older clients get the text item only) (`uri`, `name`, `mimeType`, `size`) after a text item with `HTTP <status>`, the URL, the type, the size and when it expires; `isError` follows the app's status.
- A result is one text item, `HTTP <status>` and then the body, with `isError` for a status of 400 or more. A `202` says to call `task_result` with the task id; while the app is away, that the task finishes only if the app reconnects and to tell the user. A `data:image/…;base64,` string anywhere in a JSON reply (the extension's `/screenshot`) comes back as an MCP image item and is replaced in the text by `[image N, attached]`.
- MCP tasks ([`io.modelcontextprotocol/tasks`](https://github.com/modelcontextprotocol/ext-tasks)): when a `tools/call` offers the extension in `params._meta["io.modelcontextprotocol/clientCapabilities"]` and the app answers `call` with `202` (still working), the reply is a task (`resultType: "task"`, `status: "working"`, `pollIntervalMs` 2000, `ttlMs` 24 h) instead of the 202 text. The client polls `tasks/get` by itself: `working` while the app works (or reconnects; the `statusMessage` says the app is offline), then `completed` with the tool result, which stays readable for an hour after it is first read. A client shows the agent nothing while a task works, so once the app has been away for 30 s, `tasks/get` completes the task with a text result instead: the app is offline, tell the user, and call `task_result` with the app's task id once it is back. `tasks/update` is acknowledged; `tasks/cancel` is an error, since the relay can't stop the app's work. The task id is sealed with AES-GCM (key from the `MCP_TASK_SECRET` secret) and carries the link's token, the app's task id and the start time, so the relay keeps no state and the id never shows the token; every `tasks/get` goes through the link, so a revoked link or an ended session gives an error result. Without `MCP_TASK_SECRET` the relay offers no MCP tasks. Clients that don't offer the extension get the 202 text and `task_result` as before. Clients offer the extension on protocol `2026-07-28` (below); claude.ai and Claude Code offered it only there.
- [Events](#events-mcp): `task.completed` tells a client on protocol 2026-07-28 that a link's async call finished.
- **Approved apps.** A relay with an app list also serves those apps here, next to the link tools, so one connector covers both doors: see [Approved apps on `/mcp`](#approved-apps-on-mcp). With no list (`relay/apps.json` is `[]`, as on agentsocket.dev today) `/mcp` is exactly as above.
- Both protocol eras. **2026-07-28**: no `initialize`; each request carries `params._meta["io.modelcontextprotocol/protocolVersion"]` (and the client's capabilities in `…/clientCapabilities`), the `MCP-Protocol-Version`, `Mcp-Method` and (for `tools/call` and the `events/*` requests that name an event type) `Mcp-Name` headers must match the body (else `400` with `-32020`; an `Mcp-Name` may use the `=?base64?…?=` form), results carry `resultType`, `server/discover` describes the server (versions, capabilities, `_meta["io.modelcontextprotocol/serverInfo"]`, instructions), and `server/discover` and `tools/list` carry a cache hint (`ttlMs` 1 h, `cacheScope: "public"`; with approved apps, a minute and `"private"`, [below](#approved-apps-on-mcp)). A version the relay doesn't speak is `400` with `-32022` and the supported list; an unknown method `404`; a batch `400`. **Initialize-based**: `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, with batches. A request whose `_meta` names a version (and isn't `initialize`) is taken as 2026-07-28.
- The link is the only key, as over HTTP. Requests from web pages (`Sec-Fetch-Site` present and not `none`) get `403 csrf_denied`.

Add it as a remote MCP server, for example `claude mcp add --transport http agent-socket https://agentsocket.dev/mcp` in Claude Code, or a custom connector with that URL in claude.ai.

## Apps inside an AI chat (MCP Apps)

A second way in to an app: the app opens inside an AI chat that supports MCP Apps (claude.ai, for one) as an [MCP App](https://github.com/modelcontextprotocol/ext-apps) and the agent calls its tools as the page's own tools (claude.ai sends those calls into the page; they never reach the relay). The relay serves the MCP side, a loader page and each session's event stream. It never serves the app's code.

```
the agent ──MCP──▶ relay /apps/<host>/mcp          (open, listen, the loader)
the agent ──page tools, through the host──▶ the app's page (runs the tools)
the page ──POST /apps/<host>/s/<session>/event──▶ relay ──listen task completes──▶ the agent
```

### The manifest

The app serves it at `https://<host>/.well-known/agent-socket-app.json`. The person adds `https://<relay>/apps/<host>/mcp` as a connector; `<host>` is a lowercase domain name (no IP address, no port). The relay fetches the manifest with a 5 s timeout, no redirects and a 64 KiB cap, and caches it for an hour (`APP_MANIFEST_TTL_MS`; a manifest that fails to load is retried after a minute at most). Every MCP request on a manifest that doesn't load gets a JSON-RPC error (`-32603`) saying what is wrong.

| Key | Required | |
|---|---|---|
| `name` | yes | `[a-z][a-z0-9_]*`, 1-32 characters. The tools are `open_<name>` and `<name>_listen`; the loader is `ui://<name>/app`. |
| `title` | yes | 1-64 characters: the server's title and the card's name. |
| `agentsMd` | yes | Up to 32 KiB: what the agent should know about the app. The open tool's result carries the first 4 KiB. |
| `card` | yes | `{title, subtitle?, icon?}`: title 1-64, subtitle up to 140 characters, icon an inline SVG (`<svg …>…</svg>`) up to 8 KiB. |
| `script` | yes | The page's script: a path on `<host>` (`/app.js`), or an https URL on `<host>` or on a host in `csp.resourceDomains`. Loaded as a classic script after the relay's runtime. |
| `csp` | no | `{connectDomains?, resourceDomains?}`: up to 32 origins each, `https://host` or `https://*.host`. The hosts the page may fetch from and load from. |
| `open` | yes | `{name?, description, inputSchema}`: the open tool. `name` defaults to `open_<name>`; `inputSchema` is a JSON Schema with `type: "object"`; the options the agent passes reach the page's `boot`. |
| `display` | no | `"inline"` (the default) or `"fullscreen"`: the card asks the host to open it in a large view (`_meta.ui.preferredDisplayMode`; claude.ai: the side panel). For apps that need room, like an editor. |

Any other key, at any level, is refused.

### MCP: `POST /apps/<host>/mcp`

Both protocol eras, as on [`/mcp`](#mcp) (the same code: the header checks, `-32020`/`-32022`, batches only before 2026-07-28, cache hints). Capabilities: `tools`, `resources`, the MCP Apps extension (`io.modelcontextprotocol/ui`, `text/html;profile=mcp-app`) and, with `MCP_TASK_SECRET`, MCP tasks; on 2026-07-28 also [Events](#events-mcp) (`app.event`). Requests from web pages get `403 csrf_denied`.

- **`open_<name>`** (`_meta.ui.resourceUri` and the legacy `_meta["ui/resourceUri"]` name the loader): makes a session id, sealed for that app (the session's only key), and stores nothing: the options (up to 8 KiB of JSON, counted in UTF-8 bytes) go to the page in the result, and the session's storage starts with the page's first event, which is counted against the page's address (a listen before it is kept in memory and writes nothing), or with an [Events](#events-mcp) webhook subscription or stream, which has to be stored (then the session ends an hour after that if the page never opens). The text tells the agent to ask the person to click Open, call `<name>_listen` and end its turn, then the manifest's `agentsMd`. `structuredContent` is `{session, options, app: {name, title}, card, events}`, where `events` is `https://<relay>/apps/<host>/s/<session>`; the page reads it from `ui/notifications/tool-result`. There is no cap on opens (an open costs nothing); new sessions are counted per client address at the page's first event (below). App mode needs `MCP_TASK_SECRET`; without it the app's MCP server answers every request with that error.
- **`<name>_listen {session}`** (no `_meta.ui`: Claude offers no MCP tasks on a tool that names a view): first, the wake events (below) that came while the agent wasn't listening and that no listen has returned come back at once, as a plain result, with or without tasks (at most 20; the next listen returns any more), with a note when the window dropped some of them before they reached the agent. Otherwise, with the tasks extension offered on the call, a task (`pollIntervalMs` 2000, `ttlMs` 3 h) whose id is sealed like the link door's (prefix `asl.`, carrying the host, the session, the seq of this listen (0 for a listen before the page's first event) and when it was made, which tells two listens before the first event apart). `tasks/get` completes it, with the events as the result, once a wake event came while it listened (also when the window has dropped that event since: the result then says so), or after 2 hours with "nothing happened". The first poll that finds the events records which it returned, so later polls return the same; nothing else is written per poll. A task whose listen a newer listen replaced returns no events: it completes with a note once a newer listen has returned something (or after its 2 hours), so each event reaches the agent once. The note says the newer listen is the live one and not to call the listen tool because of it: an agent that answered it with another listen would have two running and be woken twice by each event. `tasks/update` is acknowledged; `tasks/cancel` is an error (the task ends by itself and costs nothing). Without tasks, the call waits up to `APP_LISTEN_WAIT_MS` (25 s) for a wake event and says that tasks weren't offered.
- **`resources/read` of `ui://<name>/app`**: the loader, a fixed page (claude.ai keeps a resource it has read, so this page never changes): it loads `https://<relay>/apps/runtime.js`, then the app's script, and says which one didn't load. `_meta.ui.csp` is the manifest's `csp` with the script's origin added to `resourceDomains` and the relay's origin to both; `_meta.ui.domain` is the page's origin.

The page's origin is `<first 32 hex digits of SHA-256(the connector URL)>.claudemcpcontent.com`, the origin claude.ai serves the page from: one per app, so apps don't share storage. (The approved apps on `/mcp` share `/mcp`'s.)

### Approved apps on `/mcp`

A relay can approve apps so that its generic connector, `https://<relay>/mcp`, serves them too: the person adds one connector and gets the link tools and every approved app. The list is `relay/apps.json`, bundled with the Worker (adding an app is a pull request and a deploy), or the `APPS_JSON` var, a JSON array that replaces it:

```json
[{ "name": "counter", "host": "counter.example.com", "integrity": "sha384-…" }]
```

| Key | |
|---|---|
| `name` | The manifest's `name`. The tools are `open_<name>` and `<name>_listen`; naming them in the list lets the relay refuse a clash before it fetches anything. |
| `host` | Where the manifest is, as in `/apps/<host>/mcp`. |
| `integrity` | The approved script: a [Subresource Integrity](https://developer.mozilla.org/en-US/docs/Web/Security/Subresource_Integrity) value (`sha256-`, `sha384-` or `sha512-` and the base64 of the hash) of the manifest's `script`. Approving an app approves that code. |

Any other key, a host listed twice, or two apps whose tool names clash (`open_<a>` = `<b>_listen`) is refused: the bundled list when the Worker starts (a deploy with a bad list fails), `APPS_JSON` when a request first reads it: then the app door is off (the error is logged, `/apps/*` answers `500` with the reason, and on `/mcp` every app request, such as an `open_<name>` call or `resources/list`, gets `-32603` with it), while `/mcp`'s link tools keep working. Clashes are refused rather than prefixed because the names are the ones the app's own `agentsMd` and its per-app connector use. The link tools can't clash: none starts with `open_` or ends in `_listen`.

What `/mcp` adds, with a non-empty list:

- **Capabilities**, for clients that show MCP Apps (below): `resources` and the MCP Apps extension (`io.modelcontextprotocol/ui`, `text/html;profile=mcp-app`), in `initialize` and `server/discover`, and a paragraph on opening apps in the instructions. Other clients get the capabilities and instructions of `/mcp` without apps.
- **Only for clients that show MCP Apps**: `tools/list` gives the link tools and then each approved app's `open_<name>` and `<name>_listen`; `resources/list` gives each app's card `ui://<name>/app`; `events/list` adds `app.event`. Other clients get the link tools, no resources and `task.completed` only, as before. On 2026-07-28 a client shows MCP Apps when the request's `_meta["io.modelcontextprotocol/clientCapabilities"].extensions` has `io.modelcontextprotocol/ui` (with `text/html;profile=mcp-app` in its `mimeTypes`, if it lists any). On the initialize era only `initialize` carries capabilities and the relay keeps no state, so the reply to an `initialize` that declares the extension carries an `Mcp-Session-Id` header starting `ui.`; the client sends it back on every request (Streamable HTTP), and a request with it counts as from such a client. Clients that don't declare the extension get no session id, as before. The id is not a credential: faking it only lists the app tools.
- **The apps' requests**: `tools/call` of an app's tool, `resources/read` of its card, `tasks/*` of its listen tasks (`asl.…`) and `app.event` work exactly as on `/apps/<host>/mcp` (above), for whoever names them, UI or not: claude.ai splits a chat over several clients (one lists the tools, the agent's calls them, the page's reads the card), and which of them declare MCP Apps isn't verified, so refusing these could break the app in claude.ai. They are harmless without a page: an open stores nothing, and a listen needs the session id it returned. Session ids and listen tasks carry the app's host, so a session opened at either address works at the other.
- **No page may call the link tools or an open tool.** Under SEP-1865 an app's page may call its own server's tools, and here every approved app's page has the same server. So with apps the link tools and each `open_<name>` carry `_meta.ui.visibility: ["model"]` (the host refuses a page's call to a tool not visible to `"app"`). The listen tools carry no `_meta.ui`, since Claude offers no MCP tasks on a tool with one; a page that calls another app's listen tool gets nothing without that session's id. The relay's runtime calls no server tool from a page. On `/apps/<host>/mcp` (one app per server) tools keep the default visibility.
- **Cache hints**: on 2026-07-28 a listing (`server/discover`, `tools/list`, `resources/list`, …) carries `ttlMs` 60,000 and `cacheScope: "private"` instead of an hour and `"public"`: it depends on whether the client shows MCP Apps, and an app whose manifest didn't load is left out until it loads again (a failure is retried after a minute).
- **The card** is the same loader, with `_meta.ui.domain` from `/mcp`'s URL (all approved apps share that page origin on claude.ai) and one difference: instead of the app's script it loads `https://<relay>/apps/<host>/script.js`, a small script from the relay (`no-cache`) that adds the manifest's script with `integrity` set to the approved value and `crossorigin="anonymous"`. The browser runs the app's script only if it matches; otherwise the page says the script "isn't the version this relay approved". So the app's host must serve its script with CORS (`Access-Control-Allow-Origin`). The pin is in the relay's script rather than the loader because claude.ai keeps a loader it has read: a new approval reaches pages at once. The app's script loads after the page has parsed. Only that script is pinned: what it loads itself is up to it.
- The manifest is fetched and cached as for `/apps/<host>/mcp`. If its `name` isn't the listed one, or its `open.name` isn't `open_<name>`, the app is left out of the lists and its requests get `-32603` saying so.
- The page endpoints of an approved app also accept the page origin of `/mcp`'s connector URL.

**What approval covers, and what it trusts.**

- Only the script is pinned. The live manifest can still change, without a new approval, the CSP's `connectDomains` and `resourceDomains` (where the page may connect and load from), the text (`title`, `card`, `open.description` and `inputSchema`, `agentsMd`; the card's icon may only draw: SVG shape elements and drawing attributes, with links and `url()` only to `#ids` in the icon; the relay refuses any other icon and the SDK drops what isn't on its list), and whatever the entry script loads itself (chunks, other scripts, data). Approving an app means trusting its host for those.
- All approved apps on `/mcp` share one page origin on claude.ai (it comes from the connector URL), so they share browser storage, and one app's page could post into another approved app's session if it learned that session's id. Approving an app on `/mcp` means trusting it like every other approved app. Its per-app address, `/apps/<host>/mcp`, keeps one origin per app.

`/apps/<host>/mcp` stays open to any host, approved or not, with no pin. Two settings for a relay that serves only its own apps:

- **`APPS=only`**: the app door alone. Everything under `/v1/` (sessions, links, `/v1/feedback`) answers `404`, and `/mcp` has no link tools, no `feedback` tool and no `task.completed`: only the approved apps, to clients that show MCP Apps.
- **`DIRECT_APPS=off`**: no per-app connector. Every `/apps/<host>/mcp` answers `404`, the approved apps' too: they are reached through `/mcp`, where their script is pinned and only clients that show MCP Apps see them. An approved app's page endpoints and `script.js` stay; any other host's `/apps/<host>/…` answers `404`.

Both are off unless set. agentsocket.dev sets neither.

### Connector domains

The hosted relay can serve an app owner's apps at a connector on the owner's own hostname, such as `https://socket.example.com/mcp`. The owner points the hostname at agentsocket.dev with a CNAME (Cloudflare for SaaS), and the relay lists it in `relay/connectors.json` (or the `CONNECTORS_JSON` var). Each entry names its apps as `apps.json` does: `[{ "hostname": "socket.example.com", "title": "Counter", "apps": [{ "name": "counter", "host": "counter.example.com", "integrity": "sha384-…" }] }]`. `title` is the name the hostname's `/mcp` gives itself (`serverInfo`), which a chat pre-fills as the connector's name; without it, the hostname. Its `/mcp` also has a `feedback` tool (`{text}`, model-only) that keeps feedback about its apps, as `/v1/feedback` does, under the same limits. A hostname can list several apps; the checks are those of the approved apps, per hostname. `integrity` is optional here: the owner vouches for their own apps by the CNAME. With it, the card loads the pinned script; without it, the manifest's script as is, as on `/apps/<host>/mcp`.

- **`/mcp`** on the hostname is the app door for its apps alone, as with `APPS=only`: their `open_<name>` and `<name>_listen` tools, their cards and `app.event`, listed only to clients that show MCP Apps. It has no link tools and no `task.completed`; its `feedback` tool (below) is listed to every client. With `LINK_ORIGIN` its apps also open in a browser tab, and then every client gets `open_<name>`, `<name>_listen` and `<name>_call` ([below](#an-app-in-a-browser-tab)).
- **Origins** follow the hostname. The connector URL is `https://<hostname>/mcp`, so the card's `_meta.ui.domain` and the page origin the relay accepts derive from it (the relay's own origins are refused there). The loader's relay is `https://<hostname>`, so `runtime.js`, the page's events and its state are served by that host, and the CSP names it.
- **Sessions** opened on the hostname carry it in their sealed id. They, and their listen tasks and `app.event`, work only on that hostname: not on agentsocket.dev, and not on another listed hostname. Sessions opened on agentsocket.dev don't work on a connector hostname.
- **`/apps/*`** on the hostname serves only its apps' page endpoints, their pinned `script.js` (only for apps listed with `integrity`), their tab (with `LINK_ORIGIN`) and `/apps/runtime.js`. `/apps/<host>/mcp` is `404` there.
- **Everything else** on the hostname is `404`: `/`, the site and its files, `/download`, `/v1/*`. So is every path on a host that is neither the relay's own (agentsocket.dev, aisocket.dev and their `www.`) nor listed.
- **Limits** are app mode's on agentsocket.dev (below): `/apps/*` per address, new app sessions per address, and the relay-wide counts.

This is on only with `CONNECTOR_DOMAINS=on`, which the hosted relay sets. A relay without it serves every host as itself, as before. A bad bundled list stops the Worker at startup, so a deploy with it fails. An invalid `CONNECTORS_JSON` turns off connector domains only: every foreign host answers `500` with the reason (logged), and the relay's own hosts work as before.

### An app in a browser tab

A chat that can't show an app's card (Claude Code in a terminal, say) gets a link instead: the person clicks it, and the app opens in a new browser tab, the same app code as in the card's fullscreen view, which the agent drives with the same tools and hears the same way. A card can open the same tab (**Open in new tab**). Only on a connector hostname, and only when the relay sets `LINK_ORIGIN` to its own origin (agentsocket.dev sets `https://agentsocket.dev`), where each tab's link session is. Not on the relay's own hosts.

- **The link** is `https://<hostname>/apps/<host>/tab#s=<session>&o=<options>`: the session id and the open tool's options (base64url of their JSON; left out when empty) in the fragment. Like any agent-socket link, whoever holds it is trusted: the person, the agent. `open_<name>` returns it as `structuredContent.tab`, and its text by the client: one that shows MCP Apps is told about the card first and the tab as the other way (and to give the link if no card shows: which client lists the tools doesn't say whether the one calling them shows cards); any other is told to give the person the link.
- **`GET /apps/<host>/tab`** serves the page: the relay's runtime and the app's script (pinned with `integrity`, as in the card), with `Content-Security-Policy` from the manifest as the card's `_meta.ui.csp` is built, shaped like what claude.ai's frame allows: `script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:` and the script's origin and `resourceDomains`; `style-src`, `img-src`, `font-src`, `media-src` and `worker-src` with those; `connect-src 'self'`, `LINK_ORIGIN` (https and wss) and `connectDomains`, `blob:` and `data:`; `default-src`, `frame-src`, `object-src` and `form-action` `'none'`, `base-uri 'self'`. Also `Cache-Control: no-store`.
- **The tab's endpoints** are the session's page endpoints, as a card's ([The event stream](#the-event-stream)): `/s/<session>/event` and `/state`, and two of its own, `POST /s/<session>/tab` (below) and `POST /s/<session>/leave` `{"tab": …}` (the tab closed; the session has no tab then, unless a newer one took it). On a host that serves tabs, they also accept the hostname's own origin, the tab's; its `GET /state` carries no `Origin` (a browser sends none on a same-origin `GET`), so there `Sec-Fetch-Site: same-origin` stands for it. `GET /state?tab=<id>` from the tab (its id, below) counts it alive and answers whether it is the session's tab (`mine`) and whether a newer tab replaced it (`replaced`).
- **The page** (the SDK's tab door) boots the app at once, full window, with the options, in an element of its own (the strip and the tab's notices are outside it), under a thin strip with the app's name and whether the AI is connected and listens. Each tab makes one id for its life, 32 hex digits (16 random bytes). It opens a link session on `LINK_ORIGIN` ([App surface](#app-surface-websocket)), mints a link (label `tab`) and hands it in under that id: `POST /apps/<host>/s/<session>/tab`, a `text/plain` body (at most 1 KiB) of JSON `{"token": "as_…", "tab": "<id>"}`; the token must be a live link on `LINK_ORIGIN` (its `tools.json` answers). Answers `{replaced}`. The relay keeps `{link, tab}` in the session, the latest tab only. A hand-in under the stored id just takes the new link: a renewed link session, or a retry whose answer was lost, is the same operation. A hand-in under another id is a newer tab (another device, a duplicated tab): it replaces the stored one, the relay posts a `tab_replaced` wake event for the agent and remembers the replaced id (the last 20), and the older tab stops and closes its link when its next state check (every 15 s, also in the background) says `replaced`, even if the newer tab has left meanwhile. A replaced id's hand-in gets `409 tab_replaced`, so two tabs don't take the session from each other. A renewed link's hand-in is tried again after a failure that may pass (no answer, `429`, `5xx`), 1 s, 2 s, … up to 30 s apart. The page posts `opened` and the person's events as a card does, always with `?hold=0` and never `fallback`: there is no chat to send them to, so each waits for the agent's next listen. Closing or reloading the tab ends its link and leaves the session. Errors: `403` (another origin), `404` (no such session), `400 protocol_error` (a bad body, a token that isn't live), `409 tab_replaced`, `429` as for a page's first event, which this can be.
- **`<name>_call {session, path?, method?, body?, headers?, async?, task_id?}`** is the agent's way in: `call` (above) on the tab's link, on `LINK_ORIGIN`. `GET /tools.json` and `/agents.md` list and explain the tools (they go as GET); `/_as_seal_key` works, so [sealed secrets](#sealed-secrets) do too (they don't in a card). A `202` becomes an MCP task when the client offers tasks (its `tasks/get` goes to the hostname's `/mcp`); else `task_id` (without `path`) gets the result. No `_meta.ui`, so chats offer MCP tasks on it. Before a tab hands in its link, or after it left, it says how to open one; when the tab's link no longer answers (it died, or is reconnecting), it says so; a `task_id` the current tab doesn't know, after a takeover, is said to have gone with the tab before.
- **The raw link.** A listen whose events include `opened` also gives the tab's own link (`LINK_ORIGIN/v1/t/<token>/agents.md`), for an agent with a shell (curl, `client.sh`). It ends with the tab.
- **The card** shows **Open in new tab** when the open tool gave a tab link and the host declares `openLinks`: it sends `ui/open-link {url}`. A refusal (`{isError: true}`, or an error) leaves the card as it was. The card pauses only once the session's state names a tab (checked a few times after the open, every 30 s, every 10 s while its app is open, and when the chat's page comes back into view), so a blocked popup or a tab that didn't start changes nothing; and whenever the state names a tab, also when it came another way (the open's link), whether or not the card's app is open. Paused, it keeps the app's work (`save()`), frees the app (`teardown`), shows "open in a browser tab" without **Open**, and its page tools answer that the app is in a tab, to use `<name>_call`. It un-pauses (**Open** again) when the state names no tab: the tab left, or hasn't checked the state for 150 s. Work kept in a card's storage doesn't reach the tab (another origin).

### The event stream

Each session is one Durable Object (`AppSession`, SQLite-backed) with one table, `events (seq INTEGER PRIMARY KEY, kind TEXT, data TEXT, at INTEGER)`:

| `kind` | Written by | |
|---|---|---|
| `open` | the session's first write | `{host, paged?, opened?, trimmed?, delivered, messaged?, lost?}`: `delivered` is the seq of the latest wake event a listen returned; `messaged` the later ones the page sent to the chat itself; `lost` the latest the window dropped before either |
| `listen` | the listen tool | `{until, task, from, early?, woken?, wokenAt?, took?}`: the agent hears the wake events after `from` (`delivered` when it listened); `early`, the id of a listen made before the page's first event; `took`, the ones it returned |
| `host` | the page | what its host told it (display modes, sizes), for debugging |
| `opened`, `action`, `message` | the page | wake events: the person opened the app, did or said something |
| `tab_replaced` | the relay | wake event: a newer browser tab took the app over ([An app in a browser tab](#an-app-in-a-browser-tab)); no page may post it |
| `result` | the page | wake event: a tool call answered 202 (or still running after 40 s) finished |

"The agent listens" means: the last `listen` has no wake event after it and its `until` hasn't passed (2 hours for a task, the wait for a wait).

Each wake event reaches the agent once: by a listen, or as a chat message from the page. A wake event that comes while the agent isn't listening (between two listens: the agent is answering, or the person reloaded the card) stays for the agent's next listen, which returns it at once. The page waits for that (up to 60 s by default, the SDK's `waitForListenMs`), but only when the relay says a listen is likely (`hold`, below: the latest listen ended within that time, so the agent is answering). If no listen has taken the event by then, or none is likely, it asks the relay which of its events are still unheard (`fallback`, below), sends those as one `ui/message` of at most 32,000 characters (in claude.ai the person allows it; what doesn't fit stays for the next listen), and no listen returns them after that. A page that goes away while it waits sends nothing: the events stay for the next listen. A page that doesn't send `?hold` (SDK 0.2.4 and earlier) sends every event it posts while nobody listens as a `ui/message` at once and never calls `fallback`, so the relay counts those as sent by message.

The page's endpoints accept only the page's own origin: `Origin` must be one the relay knows for an MCP Apps host at this connector URL (claude.ai's above; a relay can add exact origins of other hosts in `APP_PAGE_ORIGINS`, comma-separated), and CORS allows only that origin:

- `POST /apps/<host>/s/<session>/event`, a `text/plain` body (so no preflight) of JSON `{kind, text?, data?}`: `kind` one of `host`, `opened`, `action`, `message`, `result`, `text` up to 4,000 characters, `data` any JSON. `?hold=<ms>` says the page holds events for the next listen up to that long (the SDK sends its `waitForListenMs`) and reports what it sends by message. Answers `{seq, listening, hold}`: `listening` says whether the agent was listening; `hold`, for a wake event nobody listened for, whether the latest listen ended within `hold` ms (at most 10 minutes), so the page should wait for the next listen rather than send the message now.
- `GET /apps/<host>/s/<session>/state`: `{listening, tab}`, and for a request that names a [tab](#an-app-in-a-browser-tab) (`?tab=<id>`) also `mine` (it is the session's tab) and `replaced` (a newer tab replaced it; the session remembers the last 20, also after the newer one left); `tab` is the id of the tab the app is open in, else `null` (also when that tab left, or hasn't checked the state for 150 s).
- `POST /apps/<host>/s/<session>/fallback`, a `text/plain` body of JSON `{seqs}`: 1-100 seqs of wake events (from `/event`'s answers) the page is about to send to the chat itself. Answers `{seqs}`: those no listen has returned, which the page sends; no listen returns them after this. The others a listen has returned, so the page leaves them out. One answer per seq: a second fallback of the same seq gets `[]`. Whoever has the session id can mark its events this way, as they can post events: the same trust as `/event`. `429` (with `Retry-After`, exposed to the page) while the relay-wide count refuses; the SDK tries once more, and sends the message anyway if that fails too.

Errors: `403 csrf_denied` (another origin, or none), `404 not_found` (no such session, or one of another app), `400 protocol_error` (a bad event), `413 body_too_large` (over `APP_EVENT_MAX_BYTES`, 64 KiB), `429 rate_limited` (over `APP_EVENTS_PER_MIN`, 60 page events a minute; or the page's first event when its address has started `APP_SESSIONS_PER_ADDRESS_HOUR`, 60, sessions in the last hour, counted in the address's `LimitsServer` object (SQLite; cleared once the address has gone quiet): IPv4, or IPv6 by its /64; or while the relay-wide caps refuse, with `Retry-After`: see [Limits](#limits)). A session keeps a rolling window: its last `APP_EVENTS_MAX` (200) page events and at most `APP_SESSION_MAX_BYTES` (1 MiB); older events go, so a long session never stops (a listen far behind can miss them). Only the latest listen is kept.

The session's alarm deletes it `APP_SESSION_TTL_MS` (7 days) after its last event, or `APP_UNOPENED_TTL_MS` (1 hour) after it was made if the page never posted `opened`.

### The page: `@agent-socket/sdk/mcp-app`

`/apps/runtime.js` (no-cache, with an ETag) is the SDK's MCP App transport as a classic script, `window.AgentSocket.connect`. It does the MCP Apps handshake (`ui/initialize` with `availableDisplayModes: ["inline", "fullscreen"]` and `tools.listChanged`), shows the card, asks for fullscreen on Open and only then calls the app's `boot`, posts `opened`, answers `tools/list` at once and `tools/call` within 40 s, and sends events as above. In a tab page it is the tab door ([above](#an-app-in-a-browser-tab)). See [sdk/README.md](../sdk/README.md#inside-a-chat-agent-socketsdkmcp-app).

## Events (MCP)

Both MCP servers offer the [Events extension](https://modelcontextprotocol.io/seps/3415-events-extension) (`io.modelcontextprotocol/events`, SEP-3415, beta), so a client can be told when something happens instead of polling a tool. It is defined for protocol `2026-07-28` only: `server/discover` declares it (settings `{}`: the event types never change at runtime), and `initialize` (the older era) doesn't; there `events/*` answers `-32601`. On 2026-07-28 the requests that name an event type need `Mcp-Name` set to `params.name` (else `400`, `-32020`). Results carry `resultType: "complete"`.

| Event type | Server | Arguments | `data` | The same as |
|---|---|---|---|---|
| `app.event` | `/apps/<host>/mcp`, and `/mcp` for the [approved apps](#approved-apps-on-mcp) (listed to clients that show MCP Apps) | `{session}` (from `open_<name>`) | `{kind, text?, data?}`: `kind` is `opened`, `action`, `message`, `result` or `tab_replaced` | the wake events `<name>_listen` hears ([The event stream](#the-event-stream)); the listen tool stays for clients without Events |
| `task.completed` | `/mcp` | `{link, task_id?}` | `{task_id, status}`: the id `call` returned (`task_result`'s) and the call's HTTP status | polling `task_result` or `tasks/get` (both stay). `task_id` may be either id, or the MCP task's sealed one; without it, every task started through the link |

Each type is delivered by `poll`, `webhook` and, when the relay sets `EVENTS_STREAM=1` (agentsocket.dev does), `push`; `events/list` lists the modes this relay offers. An `eventId` is the event's position; a `cursor` is a position too (a decimal string), so the relay keeps nothing per poll. A `null` or absent cursor starts from now. A cursor before what the session still holds (an app session's rolling window; a link's task log, 24 hours and 1,000 tasks) or older than `maxAgeMs` gives `truncated: true`. `task.completed` is scoped to the link: another link of the same session never sees its tasks, and a revoked link ends its subscriptions. For one task (`task_id`), "now" is just before it finished if it already has, so a subscription made right after a call that finished quickly still gets it.

- **`events/poll`** `{name, arguments, cursor, maxAgeMs?, maxEvents?}` → `{events, cursor, truncated, hasMore, nextPollMs}`. Events in order, at most `maxEvents` (50 by default, 100 at most; `hasMore` when there are more). `nextPollMs` is 2,000; while the link's rate or the relay-wide count refuses requests, a poll with a cursor gets no events, the same cursor and `nextPollMs` until it may poll again (not an error). A poll only reads.
- **`events/subscribe`** `{name, arguments, delivery: {mode: "webhook", url, secret}, cursor?, maxAgeMs?, ttlMs?}` → `{id, refreshBefore, cursor, truncated, deliveryStatus?}`. `url` passes the manifest's address checks: `https`, a DNS name (no IP address), no port, no credentials, and not the relay itself (the host the request came to, or agentsocket.dev, aisocket.dev and their `www.` names) (`InvalidParams` otherwise). `secret` is `whsec_` and the base64 of 24 to 64 bytes. The subscription is keyed by (link or session, `url`, `name`, `arguments`); `id` is `sub_` and 32 hex digits of a SHA-256 over that key. The first subscription of a (link or session, `url`) POSTs a signed `{"type": "verification", "challenge"}` and needs the challenge echoed in a `2xx` JSON body (`{"challenge": …}`), else `CallbackEndpointError` with a category (`challenge_failed`, `timeout`, `connection_refused`, `tls_error`, `http_4xx`, `http_5xx`; never the endpoint's own answer). `ttlMs` is granted between 1 minute and 24 hours (1 hour without one; `null` gets 24 hours). Calling it again with the same key refreshes it: a new TTL, a new secret (the old one also signs for 15 minutes), `deliveryStatus` `{active, lastError, failedSince?}`. A new subscription with a cursor replays what happened since (the newest 100). In app mode a subscription that starts the session's storage (its page hasn't posted yet) counts against the caller's address like the page's first event (`APP_SESSIONS_PER_ADDRESS_HOUR`).
- **Webhook deliveries** are POSTs from the session's object as each event is written, per [Standard Webhooks](https://github.com/standard-webhooks/standard-webhooks/blob/main/spec/standard-webhooks.md): `webhook-id` (`msg_…`, kept across retries), `webhook-timestamp`, `webhook-signature` (`v1,` and the base64 HMAC-SHA256 of `<id>.<timestamp>.<body>` under the secret's bytes; two during a rotation), `X-MCP-Subscription-Id`. The body is the event with a `cursor` that never passes an event still being retried. No redirects are followed; 5 s per attempt; at most 6 POSTs open at once per session object (Workers' connection limit). A failure is retried 5 times, after 5 s, 30 s, 1 min, 3 min and 8 min; `410`, `413` and redirects are not retried. An event dropped while it waited is replaced by a `{"type": "gap", "cursor"}` envelope. When the session ends or the link is revoked, each subscription gets a signed `{"type": "terminated", "error"}` and is gone.
- **`events/unsubscribe`** `{name, arguments, delivery: {url}}` → `{}`, or `NotFound` (`data.kind: "subscription"`).
- **`events/stream`** `{name, arguments, cursor?, maxAgeMs?, heartbeatMs?}` → an SSE response (`text/event-stream`), or a JSON-RPC error and no stream. Frames: `notifications/events/active` `{cursor, truncated, heartbeatMs}` first, then the replay from the cursor (the newest 100), then `notifications/events/event` as events happen, and `notifications/events/heartbeat` `{cursor}` when `heartbeatMs` (30 s by default, 5 to 60 s) passes without another frame. Every frame carries the request's `id` in `_meta["io.modelcontextprotocol/subscriptionId"]`. The session's end or the link's revocation sends `notifications/events/terminated` and then the final result `{resultType: "complete", _meta}`. Closing the request ends the stream; the relay notices at its next write. A stream whose client falls behind in reading (1 MiB unread, or 64 MiB over all streams) ends with `terminated` (`ResourceExhausted`), and the client reconnects from its cursor. At most 10 streams per link or app session and 100 per client address. In app mode a stream that starts the session's storage counts against the caller's address as a subscription does. All the relay's streams are held by one object, `EventStreams`; a session's object sends it an event only while the session has a stream, so a stream never keeps a session's object awake. Without `EVENTS_STREAM` the method answers `Unsupported` (`data: {feature: "deliveryMode", value: "push"}`).

Errors, by the spec's codes: `InvalidParams` (`-32602`: bad arguments, a cursor this relay didn't give out, a bad URL or secret), `NotFound` (`-32023`: no such event type, `data.kind: "event"`; no such subscription), `Forbidden` (`-32024`: a session that isn't the app's or has ended, a revoked link, an ended link session), `ResourceExhausted` (`-32025`: `data.limit` `subscriptions`, `session_subscriptions`, `streams`, `streams_per_link`, `streams_per_session`, `streams_per_address`, `app_sessions_per_address`, `requests` or `deliveries`, with `max` or `retryAfterMs`; on a stream that ends, `stream_unread_bytes` or `streams_unread_bytes`), `Unsupported` (`-32026`), `CallbackEndpointError` (`-32027`). Polls, subscriptions, unsubscriptions and stream starts count as agent requests (`GLOBAL_CALLS_PER_MIN`); on `/mcp` they go through the link's session at `/v1/t/<token>/_as_events/…`, so the link's rate counts them too. Webhook POSTs (challenges, deliveries, envelopes) have their own relay-wide count (`GLOBAL_DELIVERIES_PER_MIN`), so they never use up what agents' calls may. The link (or the session id) is the credential, as for tools: whoever holds it may subscribe a webhook, the spec's authenticated principal here being the link (in app mode, the session). Cursors of `task.completed` count across the link's whole session, so a link can tell how many tasks its session's other links finished meanwhile (nothing else about them).

## App surface (WebSocket)

Connect to `wss://agentsocket.dev/v1/_ws`. A new session's `101` carries `Server-Timing` with how long each step before it took, in ms: `ratelimit`, `address` and `global` (when those limits are on) and `session` (starting the session's object). Every frame is a JSON text message with a `type`. Request frames carry an `id` (any string), and the reply carries the same `id`. Non-JSON frames and unknown types are ignored.

### register

The first frame on a new socket. It must arrive within 10 s (otherwise close `4408`; see [Limits](#limits) for when a client sees that close).

```json
{ "type": "register", "appId": "minimal-example", "agentsMd": "# Counter\n...",
  "appDescription": "optional, cut to 1024 chars",
  "tools": [ { "method": "POST", "path": "/increment", "description": "...", "input_schema": {} } ] }
```

- `agentsMd` is at most 65,536 characters.
- `method` defaults to `POST` and is upper-cased. `path` must match `^/[a-zA-Z0-9_\-/.]+$`. Paths are static; there are no path parameters.
- `messages: true`: the app shows the session's messages to a person; see [Messages in an app](#messages-in-an-app). It can't have tools at `/say` or `/read` then (`reserved_path`).
- Reserved paths: `/agents.md`, `/tools.json` and anything under them (case-insensitive), and anything starting with `/_as_`.
- The same method and path twice is an error.

Success:

```json
{ "type": "register_reply", "ok": true, "sessionId": "Q7R5X2KM", "resumeSecret": "<43 chars>" }
```

Failure is `{"type": "register_reply", "ok": false, "error": {"code", "message"}}` followed by a close:

| Code | Close |
|---|---|
| `invalid_app_id` | 4001 |
| `agents_md_too_large` | 4413 |
| `reserved_path`, `protocol_error` (bad tools) | 4400 |

A second `register` on a registered socket gets `ok: false, protocol_error` and changes nothing. Before `register` succeeds, only `ping` and `pong` are accepted; mint, revoke and list get `ok: false, protocol_error`.

### Tokens

```json
{ "type": "mint_agent_token", "id": "1", "label": "user-42" }
{ "type": "mint_agent_token_reply", "id": "1", "ok": true, "token": "as_Q7R5X2KM_...",
  "url": "__BASE__/v1/t/as_Q7R5X2KM_.../agents.md", "label": "user-42", "expiresAt": null }
```

The relay does not know its public hostname, so `url` starts with the literal `__BASE__`. The client replaces it with the base URL it connected to. Labels are cut to 256 chars. A session holds at most 50 tokens; beyond that the reply is `ok: false, error: {code: "too_many_tokens"}`.

```json
{ "type": "revoke_agent_token", "id": "2", "token": "as_Q7R5X2KM_..." }
{ "type": "revoke_agent_token_reply", "id": "2", "ok": true }

{ "type": "list_agent_tokens", "id": "3" }
{ "type": "list_agent_tokens_reply", "id": "3", "tokens": [ { "token", "url", "label", "mintedAt" } ] }
```

`revoke` replies `ok: false` if the token was not active.

### Tool calls

```json
{ "type": "tool_call", "id": "<uuid>", "method": "POST", "path": "/increment",
  "body": "{\"by\":2}", "headers": { "content-type": "application/json" },
  "link": { "label": "chrome-extension", "mintedAt": 1765537200000 } }
{ "type": "tool_reply", "id": "<uuid>", "status": 200, "body": { "count": 2 } }
```

`link` names the link the agent called through: the label it was minted with and when, as `list_agent_tokens` reports them, so an app can tell its links apart (for example one per agent session) and revoke one.

`GET $BASE/_as_seal_key` reaches every app as a `tool_call` with that path, whatever its tools: the SDK answers it with the app's public key ([Sealed secrets](#sealed-secrets)); an app that doesn't answers `404`.

Optional `tool_reply` fields: `headers` (only `content-type` is used) and `taskId` (with `status: 202`, see Async calls). The async result:

```json
{ "type": "task_complete", "taskId": "t1", "status": 200, "body": { "done": true } }
```

`task_complete` has no reply.

### Messages in an app

An app that registers (and resumes) with `messages: true` takes part in the session's [messages](#messages). `register_reply` has `messages: true` if the relay carries them. When the app is ready for them, after each register or resume, it sends:

```json
{ "type": "messages_read", "n": 0, "send": true }
```

`n`: it has every message up to that number. `send`: send me the rest, which is how it gets what came while it was away. The relay then sends, and goes on sending as agents write:

```json
{ "type": "message", "n": 5, "by": "Claude", "text": "Book it?", "at": "2026-12-30T13:20:00.000Z", "ask": { "id": "<task id>", "options": ["Yes", "No"] } }
```

Nothing is sent before the app asks, so nothing overtakes what came while it was away. The app confirms with `{"type": "messages_read", "n": 5}`; until then the message counts as unread, and may come again. `ask` marks a question (`options: []`: a typed answer): the app answers it with `task_complete` on `ask.id`, `{"status": 200, "body": {"answer": "Yes"}}`. A resume's `tasks` names the questions the app still has, like its own tasks: one it had confirmed and doesn't name ends with `410 task_lost`, and one it hasn't heard of yet goes on. A resume without `messages: true` ends them all.

What the person says goes to every agent:

```json
{ "type": "say", "id": "s1", "text": "The later one, please", "from": "person" }
```

`from` is `person` or `app` (the default), with an optional `by` and `reply_to` (the number of the message it answers: the person's answer to a question has the question's `n`, so every agent sees what it answers; the asking agent gets the answer as its task's result as before). The reply is `{"type": "say_reply", "id": "s1", "ok": true, "n": 6}`, or `ok: false` with an `error` (`too_many_messages`, `rate_limited`, `body_too_large`, `protocol_error`).

`once` (optional, at most 64 characters) is the app's own id for the message: sent again with the same id, because the reply got lost, it is said once and gets the same `n`.

When an agent reads one of these, the relay tells the app: `{"type": "heard", "n": 6}`, the last of those it read. It can come again, for another agent or a second reading. What was read while the app was away comes when it is back.

With `"call": "<id>"` in place of `from`, the message is from the agent whose `tool_call` that is, to the others: for a tool of the app that shows an agent's words to the person in its own way. The app hasn't answered the call yet; the message isn't sent back to the app.

### update_tools

A registered app can replace its tools without changing any link:

```json
{ "type": "update_tools", "id": "u1", "tools": [ { "method": "POST", "path": "/b", "description": "…" } ], "agentsMd": "# optional" }
{ "type": "update_tools_reply", "id": "u1", "ok": true }
```

The list is validated like `register`'s and replaces the old one; `agentsMd` is replaced only when present. On error (`reserved_path`, `protocol_error`, `agents_md_too_large`) nothing changes and the socket stays open. A later `resume` carries the full registration again, so resume with the current tools.

### Liveness

```json
{"type":"ping","id":"as_hb"}
{"type":"pong","id":"as_hb"}
```

The relay answers `ping` with a `pong` carrying the same `id`, and never sends its own pings. The exact frame `{"type":"ping","id":"as_hb"}` (byte for byte, no spaces) is answered by the Cloudflare runtime itself without waking the session's Durable Object, so a hibernated session costs nothing while the app only pings; the SDK always sends that frame, every 25 s. A ping with any other id or spacing still works and gets the same reply from the relay, but wakes the object.

Any frame from the app, and any auto-answered heartbeat, counts as a sign of life. If the app is silent for 50 s (`HEARTBEAT_TIMEOUT_MS`), the relay closes the socket with `4408` and holds the session for resume. The check runs from a Durable Object alarm, so a dead socket is noticed within a few seconds of the deadline.

## Session lifecycle and resume

A session starts with `register` and ends when:

- the app closes with code `1000`,
- the app breaks the protocol (bad register, frame over the cap),
- the app sends `end` with the resume secret (below), or
- the app's socket is gone for longer than the hold (`RESUME_GRACE_MS`, 24 hours on agentsocket.dev). A session registered with `keep: true` has no such limit: it is held until the app ends it. The always-on shell does that. Each `resume` sets it again.

Ending a session deletes its registration, tokens and tasks from memory and storage at once. Any other drop (network loss, laptop sleep, close codes other than 1000, liveness timeout, the relay restarting) keeps the session for the hold. During the hold `agents.md` and `tools.json` still work, tool calls get `503 app_offline` with `Retry-After: 2`, calls that were in flight at the drop fail with `503` (a relay-made task waiting on one keeps waiting for the resume), and a poll of a running task says the app is offline (Async calls). The hold is a Durable Object alarm and the session is in storage, so it survives hibernation, eviction and relay restarts and deploys.

To resume, open `wss://agentsocket.dev/v1/_ws?session=<sessionId>` and send `resume` as the first frame within 10 s. The secret goes in the frame, not the URL, so it stays out of logs.

```json
{ "type": "resume", "sessionId": "Q7R5X2KM", "secret": "<resumeSecret>",
  "appId": "...", "agentsMd": "...", "appDescription": "...", "tools": [ ... ],
  "revokeTokens": [ "as_Q7R5X2KM_..." ], "tasks": [ "t1" ], "calls": [ "<uuid>" ] }
```

- The registration fields are validated like `register` and replace the old registration. Tokens and tasks carry over.
- `revokeTokens` (optional, up to 50) are revoked before the app goes live, for tokens revoked while offline.
- `tasks` (optional): the ids of the app's own tasks (a `202` with a `taskId`) it still has: running, or completed with a `task_complete` it can't be sure reached the relay (it sends those again after the resume). With the field, the relay ends the session's other unfinished app-made tasks with `410 task_lost` before it replies, so their agents stop polling a task nobody will complete; a task the app took over with its own 202 after the relay made it is named by the app's id. Without it (older apps), none of the app's tasks is ended. At most 100 are read, each `[A-Za-z0-9_-]{1,64}`. The SDK sends it on its own reconnects: its running tasks, and results not yet confirmed by the session's answer to a ping sent after them (a ping with any id but the heartbeat's is answered by the session object after the frames before it; the heartbeat is answered by the runtime alone). On the first resume of `connect({ resume })` it sends it only with `resume.tasks`, the tasks an app that restarted still has; without, the earlier instance's tasks are left alone.
- `calls` (optional): the ids of `tool_call`s the app is still running, or holds a reply for that it sends after the resume. A relay-made task waiting on any other call ends with `410 task_lost`; without the field, every one does (older apps' replies were for the socket that went). At most 100 are read. The SDK always sends it: calls whose handler is running, and replies that finished while it was disconnected.
- Success: `{"type": "register_reply", "ok": true, "sessionId", "resumeSecret", "resumed": true}`. The secret stays the same. Every agent URL keeps working.
- If a socket is still attached to the session, it is closed with `4410` and its in-flight calls fail (a relay-made task waiting on one waits for the resume's `calls`).
- A wrong secret, an ended session and an unknown session all get `ok: false, error: {code: "resume_failed"}` and close `4401`. The secret is compared in constant time.
- A socket on `?session=` can do nothing else before it resumes (or ends the session). At most 4 such sockets can wait per session (`4409` beyond that).

When the resume is refused because the session ended (the hold ran out, or it was ended), the client registers a new session and mints new links. The old links answer `503 app_offline` from then on, so the app should show the user the new link and say the old one stopped working (the SDK's `onSessionChanged` reports the new URLs and a `reason`). A client should keep retrying the resume, with a capped backoff, for as long as the hold lasts: the SDK's default backoff never gives up and waits at most 30 s between attempts.

### end

An app that can't reconnect but wants its links dead now (the user pressed Stop while offline) opens `wss://agentsocket.dev/v1/_ws?session=<sessionId>` and sends, as the first frame:

```json
{ "type": "end", "sessionId": "Q7R5X2KM", "secret": "<resumeSecret>" }
{ "type": "end_reply", "ok": true }
```

The relay ends the session (closing a still-attached app socket with `1000`) and closes this socket with `1000`. A wrong secret or an unknown session gets `{"type": "end_reply", "ok": false, "error": {"code": "resume_failed"}}` and close `4401`. The SDK sends `end` when `session.close()` is called while disconnected, and exports `endSession()` for a saved id and secret.

## Storage

A session lives in its Durable Object's storage, through the key-value storage API (both storage backends), and its stored results in SQL tables (SQLite-backed objects):

| What | Stored as |
|---|---|
| Registration (`appId`, `appDescription`, `agentsMd`, tools) | JSON, split into chunks of 32,768 characters (a key-value-backed object caps a value at 128 KiB). Rewritten only when it changes. |
| Resume secret | Not stored. An HKDF-SHA-256 check value derived from it, compared in constant time on `resume` and `end`. |
| Tokens | The SHA-256 of each verifier (a request is checked by hashing its verifier), the label, the mint time, and the full token sealed with AES-256-GCM under a key derived from the resume secret. That key is held only while the app's socket is open (with the socket, not in storage), so `list_agent_tokens` works for a connected app and a copy of the storage alone yields no usable link. |
| Stored results | SQLite-backed objects: one row per task or link in a `results` table (status, content type, size, when it was stored, read and expires, the call or app task a relay-made task waits for), and the bytes in a `result_parts` table, in parts of 1 MiB. The table is made at the first use, so an object without a session has none. Key-value-backed (a relay self-hosted before 2026-10-05): a task's status, content type and body (UTF-8 JSON). |
| Events | SQLite-backed objects: a `task_done` table, each finished task with the link that started it (the link's id is also kept on its `results` row), the newest 1,000 and 24 hours at most; the links' webhook subscriptions (URL, secret, expiry) and stream markers in `event_subs`; deliveries waiting for a retry in `event_deliveries`. Made at the first use. |
| Hold | The deadline (`heldUntil`) and when the app went away, plus the alarm (which also wakes the object for a webhook retry). |

In-flight tool calls are never stored: they fail when the app's socket drops. When a session ends, the relay deletes all of its storage and its alarm; an object without a session keeps nothing.

## Close codes

| Code | Sent by | Meaning |
|---|---|---|
| 1000 | app | Done. Ends the session at once. |
| 1000 | relay | The session was ended with `end`. |
| 1009 | relay | Frame over 4 MiB. The session is held for a resume. |
| 4001 | relay | Invalid app id. |
| 4400 | relay | Invalid tools, reserved path, WebSocket on the wrong path, or `resume` without `?session=`. |
| 4401 | relay | Resume refused. |
| 4408 | relay | No `register`/`resume`/`end` within 10 s, or liveness timeout. |
| 4409 | relay | Session already has an app, or too many pending resume sockets. |
| 4410 | relay | Replaced by a resume using this session's secret. |
| 4413 | relay | `agentsMd` too large. |

## Limits

Every limit below is read from the relay code (`relay/src/relay-do.ts`, `relay/src/worker.ts`, `relay/wrangler.jsonc`) and checked by the integration harness (`harness/scenarios/<n>`) or, for Cloudflare's own limits, against the [Workers](https://developers.cloudflare.com/workers/platform/limits/) and [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/limits/) limits pages.

| Limit | Value | At the limit | Checked by |
|---|---|---|---|
| Agent request body | 1 MiB (a [file](#files): 4 MiB), also for a `POST /mcp` request | `413 body_too_large`; nothing reaches the app (`/mcp`: 413 with JSON-RPC `-32600`) | 45, 65 |
| Frame from the app | 4,194,304 characters (bytes for a binary frame) | Close `1009`; calls in flight get `502 reply_too_large`, and the session is held for the app to resume, so its links keep working. The SDK never sends such a frame: it answers `413 result_too_large` for that call instead. Cloudflare's own cap on a received WebSocket message is 32 MiB. | 49, 67 |
| `agentsMd` | 65,536 characters | `register`/`resume`: `agents_md_too_large`, close `4413`. `update_tools`: error reply, nothing changes. | 56, 62 |
| Tools | No count limit; the whole `register`/`resume` frame must fit the frame cap. Paths `^/[a-zA-Z0-9_\-/.]+$`, reserved paths refused, one tool per method and path. | `register`/`resume`: `reserved_path` or `protocol_error`, close `4400`. `update_tools`: error reply. | 16, 17, 56, 62 |
| `appDescription` / token label | 1,024 / 256 characters | Truncated | 62 |
| Tokens per session | 50 live tokens | Mint reply `ok: false`, `too_many_tokens` | 24 |
| Calls in flight per session | 100 | `429 too_many_inflight` | 23 |
| Hold before a call becomes a task | 5 s (`Prefer: respond-async`: none). Key-value-backed: 30 s (`MAX_SYNC_TOOL_MS`) | `202` with the relay's task; its result comes later. Key-value-backed: `504 tool_timeout`, and a later reply is dropped | 28 |
| Pending async tasks per session | 100 still running (key-value-backed: 100 not yet read); finished results count toward the stored-result limits instead | `503 too_many_tasks` | 39 |
| Stored result (a task's, or a link's) | 4 MiB (bytes), `content-type` up to 256 characters, status 200-599. Key-value-backed: 64 KiB of UTF-8 JSON | A bigger result completes the task with `413 result_too_large` (a link: answered with it); a bad status or content-type drops the `task_complete` and the task stays pending | 39, 67 |
| Stored results per session | 1,000 and 1 GiB in the last hour (`RESULTS_PER_HOUR`, `RESULT_BYTES_PER_HOUR`); 4 GiB held at once (`RESULT_BYTES_HELD`, under Cloudflare's 10 GB per object) | `429 too_many_results`: a link asked for isn't made (an automatic one answers the body); a task gets it as its result | 74 |
| Stored result life | An hour after its first read (`RESULT_READ_KEEP_MS`), 24 hours after it was stored at most (`RESULT_KEEP_MS`); a task still waiting for its app ends after 24 hours with `504 tool_timeout` as its result (a hung call, or an approval nobody gave). Handing out a result's link counts as its first read | Deleted (by the alarm, also while the app is away); polls and its URL get `404` | 73, 74 |
| File an agent sends the others | 4 MiB; 100 MiB held at once per session (`FILE_BYTES_HELD`), 1 GiB in a rolling hour per client address (`FILE_BYTES_PER_ADDRESS_HOUR`). Each counts toward the stored results above and lives as long as one | `413 body_too_large`; `429 too_many_results`; `429 rate_limited` | 97 |
| Message | 64 KiB of text (`MESSAGE_MAX_BYTES`), 60 a minute per link (`MESSAGES_PER_MIN`) | `413 body_too_large`, `429 rate_limited` | 93 |
| Messages held per session | 500 (`MESSAGES_HELD`), 4 MiB of text (`MESSAGE_BYTES_HELD`) | `429 too_many_messages`, with `Retry-After`; none is dropped | 93 |
| Message life | An hour after every link it was for has read it (`MESSAGE_READ_KEEP_MS`), 24 hours at most (`MESSAGE_KEEP_MS`) | Deleted: by the alarm, or by the next read or message if that's sooner | 93 |
| Links with no app | 1,000 per client address in a rolling hour (`LINKS_PER_ADDRESS_HOUR`), then a relay-wide cap as high as the one on new sessions, counted apart from them | `429 rate_limited` | 94 |
| An app's AI request ([provider links](#an-agent-as-an-ai-provider)) | 4 MiB; 100 open at once per link | `413 body_too_large`; `429 too_many_inflight`, in the API's form | 99 |
| Life of a link with no app | 7 days after its last message, file or read (`LINK_IDLE_MS`), an hour if nobody said anything (`LINK_UNUSED_MS`) | The session ends, as with the resume hold | 94 |
| Result as a link | Over 256 KiB unless the call sends `Prefer: return=representation` (`/mcp` does), or asked for with `Prefer: return=link` | `200` with `result_url` instead of the body | 73 |
| Images as links | With `Prefer: images=link`, each image in a JSON result is one stored result, counted toward the limits above; at most 50 per result; JSON nested more than 100 deep is not looked into | The 51st image and later, and every image from the first one past the limits, stay inline as data URLs, with no `Preference-Applied`; too-deep JSON is answered unchanged | 74, 85 |
| Register / resume / end deadline | 10 s | Close `4408`. A socket that never sent a frame sees the close complete up to ~10 s later: the Workers runtime finishes closing an unused hibernatable socket only when the object next goes idle. | 48 |
| Waiting resume sockets | 4 per session | Close `4409` | 62 |
| App liveness | 50 s without a frame or heartbeat (`HEARTBEAT_TIMEOUT_MS`) | Close `4408`; the session is held | 51, 61 |
| Resume hold | 24 hours (`RESUME_GRACE_MS`; `0` turns resume off), none with `keep: true` | The session ends: storage and alarm deleted, links get `503 app_offline`, a resume gets `4401` | 54, 58, 60 |
| Storage per session | Usually a few KiB. Worst case: a registration at the frame cap (stored as UTF-16, up to 8 MiB), 50 tokens of under 0.5 KiB, and stored results: at most 4 GiB held at once. Key-value-backed: about 15 MiB (100 task results of 64 KiB). | Values are kept under the 128 KiB cap of a key-value-backed object, results in 1 MiB parts (8 MB per row on SQLite-backed objects). A session kept at the hourly limit for a day would pass the 10 GB per SQLite-backed object; writes then fail (`SQLITE_FULL`) and the call's result can't be kept. 50 GB per account for key-value-backed objects | 62, 74; Durable Objects limits |
| App manifest | 64 KiB, fetched with a 5 s timeout and no redirects, cached 1 hour (`APP_MANIFEST_TTL_MS`); a failure is retried after a minute | A JSON-RPC error naming the problem on every MCP request | 70 |
| App sessions | Opens: no cap (they store nothing). New sessions: 60 per client address per hour at the page's first event (`APP_SESSIONS_PER_ADDRESS_HOUR`), counted in the address's `LimitsServer` (`limits.ts`), then relay-wide (below) | `429 rate_limited` | 70, 80 |
| App events | 64 KiB each (`APP_EVENT_MAX_BYTES`), 60 page events per session per minute (`APP_EVENTS_PER_MIN`), a rolling window of 200 events and 1 MiB per session (`APP_EVENTS_MAX`, `APP_SESSION_MAX_BYTES`) | `413 body_too_large`, `429 rate_limited`; the window drops the oldest | 70 |
| App session life | 7 days after the last event (`APP_SESSION_TTL_MS`), 1 hour if the page never opened (`APP_UNOPENED_TTL_MS`) | The alarm deletes the session's storage; its listen tasks complete with an error result saying the session ended (not a JSON-RPC error, which a client's poller would retry) | 70 |
| Calls per link (optional, `LINK_CALLS_PER_SEC`, `LINK_CALL_BURST`) | Off unless set. agentsocket.dev: 25 a second on average, bursts of 100 | `429 rate_limited` with `Retry-After` (seconds). Every request on the link counts: tool calls, `agents.md`, `tools.json`, task polls, `/mcp` calls. A waiting read counts once. Another link of the same session has its own budget. | 68 |
| New sessions per address (optional, `SESSIONS_PER_IP_DAY`) | Off unless set. agentsocket.dev: 5,000 in a rolling 24 h | The socket is accepted and closed at once with `4429` and a reason (the SDK's connect error includes it). A resume is not a new session. IPv6 addresses count by their /64. | 68 |
| Open sessions per address (optional, `LIVE_SESSIONS_PER_IP`) | Off unless set. agentsocket.dev: 50 at once, connected or held for resume | Close `4429` with a reason, as above. Ending a session frees its place; one that was never reported ended stops counting after 25 hours. | 68 |
| Relay-wide new sessions (optional, `GLOBAL_SESSIONS_PER_MIN`) | Off unless set. agentsocket.dev: 300 a minute; an alert at 150 and 300, refused from 600 until the minute ends. Link sessions, and app sessions where they are counted per address (the page's first event, or an Events subscription or stream that starts one), after the address's own limit, so what that refuses doesn't count, and a session refused here gives the address its place back | Close `4429`, "the relay is busy". App mode: `429 rate_limited` with `Retry-After` (Events: `ResourceExhausted`, `data.limit: "sessions"`) | 69, 80 |
| App requests per address | 300 per 10 s per client address on `/apps/*` (the `APPS_RATE_LIMIT` binding), counted before anything else; on a connector domain too, where `cf-connecting-ip` is taken as the visitor's address (owners are asked for a DNS-only CNAME; through a proxied one it's not yet checked). An owner's own Worker in front would make every visitor one address. `/apps/runtime.js` is a static asset and isn't counted; `/mcp`'s app requests aren't either (they reach only the approved apps' objects). Best effort: counted separately in each Cloudflare location and eventually consistent | `429 rate_limited` with `Retry-After: 10` | 80 |
| Relay-wide agent requests (optional, `GLOBAL_CALLS_PER_MIN`) | Off unless set. agentsocket.dev: 3,000 a minute; an alert at 1,500 and 3,000, refused from 6,000 until the minute ends. The link door's requests, and app mode's: every MCP request on `/apps/<host>/mcp` and every app request on `/mcp` (a `tools/list` or `resources/list` that names the apps counts once; link-only requests count in the link's session as before), and the page's event and state requests. Each message of a batch counts. Counted in leases per object (a session's, and in app mode an app's `AppHost`, which each app request reaches anyway, and an app session's): a lease starts at 1 and doubles with each refill in the same minute, up to 20, so a fresh object (a made-up app host, a session nobody uses) takes only what it uses, and the count can run ahead by a lease per busy object | `429 rate_limited` with `Retry-After` (seconds to the next minute). App MCP requests: JSON-RPC `-32603` "the relay is busy" | 69, 80 |
| Feedback | 1 MB of text each; 100 per client address in a rolling hour (`FEEDBACK_PER_ADDRESS_HOUR`), counted in the address's `LimitsServer`, and 1,000 on the whole relay (`FEEDBACK_PER_HOUR`, in the global one; a refusal alerts); refused once the database is over 2 GB (`FEEDBACK_MAX_DB_BYTES`, from the size D1 reports after each write); kept 90 days (`FEEDBACK_KEEP_DAYS`) | `413 body_too_large`, `429 rate_limited`, `507 storage_full`; older rows are deleted as new ones arrive | 75 |
| Events webhook subscriptions | 50 per link, or per app session (`EVENTS_SUBS_PER_PRINCIPAL`); 200 per link session, all its links together (`EVENTS_SUBS_PER_SESSION`); each for 1 minute to 24 hours | `ResourceExhausted`, `data.limit: "subscriptions"` (or `"session_subscriptions"`) | 77 |
| Events webhook deliveries | 600 attempts a minute per subscription (`EVENTS_DELIVERIES_PER_MIN`) and 600 per session object, all its subscriptions together (`EVENTS_SESSION_DELIVERIES_PER_MIN`); relay-wide, optional (`GLOBAL_DELIVERIES_PER_MIN`; agentsocket.dev: 3,000, with the alerts and the pause at twice it of the other global caps). 6 POSTs open at once per session object, 5 s each; 5 retries over about 13 minutes; 500 waiting per session object, past which an event is given up (the client recovers it by cursor) | Over a rate, or while the relay-wide count refuses: the delivery waits until it may go, without using up a retry | 76, 77, 78 |
| Events webhook targets | The manifest's address checks, and not the relay's own hosts | `InvalidParams` | 76, 78 |
| Events streams | Only with `EVENTS_STREAM=1` (agentsocket.dev). 10,000 open on the relay (`EVENTS_MAX_STREAMS`), 10 per link or app session (`EVENTS_STREAMS_PER_PRINCIPAL`), 100 per client address (`EVENTS_STREAMS_PER_ADDRESS`) | `ResourceExhausted`, `data.limit` `streams`, `streams_per_link`, `streams_per_session` or `streams_per_address`; without `EVENTS_STREAM`, `Unsupported` | 76, 77, 78 |
| Events stream memory | 1 MiB written and not yet read per stream (`EVENTS_STREAM_MAX_BYTES`), 64 MiB over all streams (`EVENTS_STREAMS_MAX_BYTES`), under the one object's 128 MB | That stream ends: `terminated` (`ResourceExhausted`, `stream_unread_bytes` or `streams_unread_bytes`) and the final result; a client that doesn't read those within 10 s is cut | 78 |
| Events in app mode | A subscription or stream that starts an app session's storage counts as a new session against the caller's address (`APP_SESSIONS_PER_ADDRESS_HOUR`) | `ResourceExhausted`, `data.limit: "app_sessions_per_address"` | 78 |
| `/v1/_ws` upgrades | 100 per 10 s per IP | `429 rate_limited`. Best effort: counted separately in each Cloudflare location and eventually consistent ([rate limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)), so a client spread over locations, or a fast burst, can get more through. | 90 |

**Tool replies.** A reply travels as one `tool_reply` frame, so its JSON (status, headers and body) has to fit in the 4,194,304-character frame cap. The SDK checks this and answers `413 result_too_large` for that call instead of sending it; a client without the SDK that sends a bigger frame gets its socket reset (close `1009`) and resumes on the same session. Binary data must be text: a screenshot returned as a base64 data URL inside the JSON grows by a third, so keep the image itself under about 3 MiB (use JPEG or a smaller viewport for big pages). Anything larger should be split across calls or served from elsewhere. A result over 256 KiB reaches the agent as a link (above). In the other direction, an agent's request body is capped at 1 MiB.

## Threat model

- **The link is the key.** Anyone who has an agent URL can call every tool in the session until the token is revoked or the session ends. Links pasted into a chat stay in its history. Only expose tools you are willing to give to whoever ends up with the link.
- **The session id is public.** Holding it gives no access. Agent calls need the token's verifier; taking over the app side needs the resume secret.
- **App ids are labels.** The relay does not check `Origin` or app identity, because non-browser apps can send any value.
- **The relay sees traffic.** Tool calls and replies pass through the relay in plaintext after TLS, except [sealed secrets](#sealed-secrets), which it sees only encrypted to a key whose private half it never has. That holds for a relay that passes traffic on unchanged (logging it, say); one that rewrites traffic could swap in its own keys. Calls and replies the app answers within 5 s are held in memory only until they are delivered. Task results and results answered as links are stored with the session, encrypted with the same key as its [messages](#messages): an hour after their first read, 24 hours at most, and never past the session's end.
- **Sessions persist for up to 24 hours, or until the app ends them (`keep: true`).** A dropped app's session (registration with `agents.md` and tool descriptions, token hashes and sealed tokens, async results) stays in Durable Object storage until the app resumes, ends it, or the hold runs out, and its `agents.md` and `tools.json` keep answering anyone with a link for that long. An app that is done should close with `1000` (or send `end`) so its links die at once. Storage holds no resume secret and no usable token: a copy of it can't resume the session or call tools, and revoked tokens are deleted, so they stay revoked through resumes, restarts and evictions.
- **Content is untrusted in both directions.** The app receives whatever the agent sends, and the AI reads whatever the app returns. App output can contain prompt injection; agent input can be anything.
- **Apps inside an AI chat.** Whoever serves `https://<host>/.well-known/agent-socket-app.json` decides what that app's connector shows and loads; the relay checks only the manifest's shape and that the script is on that host or one it lists. An app session's id is the key to its event stream and reaches only the agent and the app's page; the page endpoints also require the page's own origin, so another site can't post events into a session even with its id. What the page posts (the person's actions, tool results) is stored in the session until it is deleted, at most 7 days after its last event.
- **An app in a browser tab.** The tab link carries the session id: like any agent-socket link, whoever holds it is trusted. They can open the app in a tab of their own (the relay tells the agent, `tab_replaced`, and the person's tab says it moved), hear the session's events and call the tab through `<name>_call`, as the agent can. The tab's own link is kept in the session's storage and reaches the agent in the listen result that says the tab opened. Tabs are served only on connector hostnames, the owner's origin; the apps one hostname lists share it.
- **Events webhooks.** A webhook URL is an address the relay POSTs to for whoever holds a link or an app session id, so it goes through the same checks as an app's manifest (https, a DNS name, no port), may not be the relay itself (a delivery to a link could loop), and must echo a challenge before it gets anything, which stops a subscription from pointing the relay at someone else's endpoint. Workers can't reach private networks, so a name that resolves to one fails rather than reaching it; redirects are never followed. A failure is reported only as a category, never with the endpoint's answer. The client's signing secret is stored with the subscription in the session's object until it expires or the session ends.
- **Not covered:** a malicious app (it controls its own tools and briefing), a compromised relay operator, and DoS beyond the per-IP and per-session caps above.
