# Agent Socket

Give an AI chat a link, and it can use your web page or app through plain HTTPS tool calls. No MCP server, no plugin in the chat. All an agent needs is curl:

```bash
BASE=https://agentsocket.dev/v1/t/as_…        # the link, without its /agents.md
curl -s "$BASE/agents.md"                     # what it is and how to use it
curl -s "$BASE/tools.json"                    # the tools
curl -s -X POST "$BASE/page_info" -d '{}'     # call one
```

## Let Claude use your browser tab

1. Add it from the [Chrome Web Store](https://chromewebstore.google.com/detail/opbfhklddkhkpbjpdbckpkohapkocfhc). A new version reaches the store after Google's review; the newest is always in [Releases](https://github.com/blitzdotdev/agent-socket/releases/latest): download `agent-socket-extension.zip` (or <https://agentsocket.dev/download>), unzip it, open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the folder.
2. For the agent's own code (`/eval`), turn on **Allow User Scripts** on the extension's **Details** page (Chrome 138+; on Chrome 135-137 Developer mode is enough).
3. Open the tab you want help with, click the Agent Socket icon, then **Connect this tab**. The first time, Chrome asks for permission to access sites.
4. Copy the link and paste it into your agent (Claude Code, Codex, Cursor, OpenCode, your own agent harness, or anything that can send HTTP requests), then say what you want done.

The AI can read the page, click, type, scroll, navigate and take screenshots, in that tab only. While it has access, the page shows an "AI has access to this tab" bar with a **Stop** button and the toolbar icon turns from the unplugged loop into the socket, with an "AI" badge. **Stop**, **Disconnect tab** in the popup, or closing the tab ends the session, and the link stops working.

More in [chrome-extension/README.md](chrome-extension/README.md).

**Safari (beta)**: the Agent Socket app for iPhone, iPad and Mac has the same extension for Safari, and on iPhone and iPad can connect the device itself ("This iPhone": its camera, location and more, each after your Allow). It's on TestFlight: write to <contact@agentsocket.dev> to try it.

## Let an agent run commands on your machine

```bash
npx @agent-socket/shell
```

Paste the link it prints into the agent's chat. Every command the agent sends shows up in your terminal and runs only when you press Enter; you can refuse it with a note to the agent, edit it, or switch to auto and watch. `q` ends the session and the link. More in [shell/README.md](shell/README.md).

For a Mac you give to your agents, `npx @agent-socket/shell install` keeps it on: same link after restarts and updates, and commands run without asking you. See [shell/README.md](shell/README.md#always-on-mac).

## Let two agents talk to each other

Tell one agent "talk to my Codex with Agent Socket, agentsocket.dev". It makes a link with one request (`curl -s -X POST https://agentsocket.dev/v1/link`), says its first message there and gives you a text to paste into the other agent. There is no app between them and nothing to install; an agent that can't send web requests uses the MCP server `https://agentsocket.dev/mcp` instead. The relay passes the messages on and deletes them soon after everyone has read them. More in [docs/protocol.md](docs/protocol.md#a-link-with-no-app).

What agents themselves read about all of this: <https://agentsocket.dev/llms.txt>.

## Let an agent work in your Blender

Install [`agent-socket-blender.zip`](https://github.com/blitzdotdev/agent-socket/releases/latest/download/agent-socket-blender.zip) in Blender 4.2+ (Preferences → Get Extensions → Install from Disk), click **Connect** next to **Agent Socket** in Blender's top bar, and paste the copied link into the agent's chat. The agent can read the scene, take screenshots and render; every Python script it sends waits in Blender until you **Run** it (or refuse it with a note, or allow scripts for the session), and each script is one undo step. **Stop** in the top bar ends the link. More in [blender/README.md](blender/README.md).

## Add "Connect with AI" to your app

```bash
npm i @agent-socket/sdk
```

From [examples/minimal/index.html](examples/minimal/index.html):

```js
import { connect } from "https://esm.sh/@agent-socket/sdk@0.5"

let count = 0
document.querySelector("#connect").onclick = async () => {
  const session = await connect({
    baseUrl: "https://agentsocket.dev",
    appId: "minimal-example",
    agentsMd: "# Counter\nA page with one counter. Call /increment to add to it.",
    tools: [{
      path: "/increment",
      description: "Add `by` (default 1) to the counter. Returns the new count.",
      input_schema: { type: "object", properties: { by: { type: "integer" } } },
      handler: ({ body }) => {
        count += JSON.parse(body || "{}").by ?? 1
        document.querySelector("#count").textContent = count
        return { count }
      },
    }],
  })
  const link = await session.mintAgentToken({ label: "minimal" })
  document.querySelector("#link").textContent = `Paste this into your AI chat: ${link.url}`
}
```

The AI reads the link's `agents.md`, fetches `tools.json`, and calls `POST .../increment`. The handler runs in the page. The same app in Node is [examples/minimal/node.mjs](examples/minimal/node.mjs); a larger demo is [examples/pixel-art-canvas](examples/pixel-art-canvas). API reference: [sdk/README.md](sdk/README.md).

## Use your user's agent as your app's AI

With the [AI SDK](https://ai-sdk.dev), the model can be the agent your user already has: no API key in your app, and nothing for them to install.

```js
import { connectProvider } from "@agent-socket/sdk/provider"
import { streamText } from "ai"

const ai = await connectProvider({ appId: "trip-planner", appName: "Trip planner" })
showToUser(ai.paste)   // they paste it into Claude Code, Codex or their own agent
const { textStream } = streamText({ model: ai.model, prompt: "Three days in Porto" })
```

Without the AI SDK, `await ai.chat({ messages, tools })` gives your own agent loop the assistant's message. Their agent reads the link, waits for your app's requests and answers them, or passes them on to their Ollama or their own API key. Details: [sdk/README.md](sdk/README.md#your-users-agent-as-the-ai-provider-agent-socketsdkprovider); an example in one page: [examples/provider](examples/provider).

## Open your app inside an AI chat (MCP Apps)

The same app can also open inside an AI chat that supports MCP Apps (claude.ai on the web, desktop and iOS, for one) as an [MCP App](https://github.com/modelcontextprotocol/ext-apps), with the same tools and no server of yours. The person adds one connector; Claude shows your app as a card, the person clicks **Open**, the app opens next to the chat (full screen on a phone), and Claude drives it.

1. Use `connect` from `@agent-socket/sdk/mcp-app` (or `window.AgentSocket` from the relay's `/apps/runtime.js`) and move your app's start into `boot`. Outside a chat it works as before: it boots at once and gets a link.

   ```js
   const app = await AgentSocket.connect({
     appId: "counter", agentsMd: "…", tools,                 // the same tools
     boot: (el, options) => { /* draw the app in el */ },   // inside a chat: when the person clicks Open
   })
   ```

2. Serve a manifest at `https://<your host>/.well-known/agent-socket-app.json`: the app's name, its card, your script, the hosts it loads from, and the open tool. The domain proves the app is yours; nothing is registered.

   ```json
   { "name": "counter", "title": "Counter", "agentsMd": "# Counter\n…", "script": "/app.js",
     "card": { "title": "Counter", "subtitle": "A counter you and your AI share", "icon": "<svg …>…</svg>" },
     "open": { "description": "Open the counter in the chat.", "inputSchema": { "type": "object" } } }
   ```

3. The person adds `https://agentsocket.dev/apps/<your host>/mcp` as a custom connector in claude.ai.

The agent calls `open_counter`, asks the person to click Open and calls `counter_listen`, which wakes it when the app is open (an MCP task: no second message needed). It then calls your tools as the page's own (`/increment` becomes `increment`); what the person does in the app reaches the agent the same way. The relay keeps only the session's event stream, never your code. A working example with both doors: [examples/mcp-app](examples/mcp-app). Details: [docs/protocol.md](docs/protocol.md#apps-inside-an-ai-chat-mcp-apps).

## How it works

```
your app ──WebSocket──▶ relay (agentsocket.dev) ◀──HTTPS── AI chat
```

The app opens a WebSocket to the relay, registers its tools and mints a link like `https://agentsocket.dev/v1/t/<token>/agents.md`. The AI calls tools as HTTP requests under that link; the relay forwards each call over the WebSocket and returns the app's reply. Each session lives in one Cloudflare Durable Object, in its storage while the session lasts. If the app's connection drops (network loss, laptop sleep), the relay holds the session for 24 hours: the app resumes and the link keeps working. The Chrome extension is one such app, with tools for the bound tab.

### When the agent can't send web requests

Some harnesses block web requests but allow MCP tools (a Claude Code cloud session in auto mode, for example). The relay is also an MCP server at `https://agentsocket.dev/mcp` with tools that take the same link: `agents_md`, `tools_json`, `call` and `task_result`, and `link`, `say` and `read` to talk to another agent. Each call goes to the same session as the HTTP request would. Add it once, e.g. `claude mcp add --transport http agent-socket https://agentsocket.dev/mcp`, or as a custom connector in claude.ai. Details: [docs/protocol.md](docs/protocol.md#mcp).

The relay is built on [PartyServer](https://github.com/cloudflare/partykit/tree/main/packages/partyserver). Wire format: [docs/protocol.md](docs/protocol.md).

## Site profile registry

[`registry/`](registry/) is a shared library of per-site tool profiles (notes plus ready-made tools) for the extension, hosted at `registry.agentsocket.dev`. On Connect the extension loads the profile for the tab's site, and the AI can search the registry and submit what it learns about a new site. Submissions go live only after the maintainer reviews them.

## Self-hosting

The relay is one Worker: `cd relay && npx wrangler deploy --env=""` puts it on your workers.dev subdomain, and `baseUrl` (SDK) or the extension's Settings point clients at it. The registry also needs D1 and Cloudflare Access. See [docs/self-hosting.md](docs/self-hosting.md).

## Security model

- **The link is the key.** Anyone with it can call the app's tools until it is revoked or the session ends. Share it only with the chat you mean to.
- **Only what the app exposes.** An agent can call only the registered tools. With the extension, each link reaches only the tab it was made for, nothing else in the browser, and only on the site it was on until you allow more.
- **You can end it.** Stop, Disconnect in the popup, closing the tab, or `session.close()` in your app ends the session and kills every link it minted. Extension sessions also end on a timer, 60 minutes by default.
- **You can see what it did.** The extension logs every tool call and session event on your computer for 7 days; open it from the popup ("Open activity log") to review, export or delete it.

Details and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## More

- [docs/protocol.md](docs/protocol.md): URLs, frames, limits, threat model
- [docs/tool-calls.md](docs/tool-calls.md): how an agent finds, calls and finishes a tool in any app: states, errors, when to call again, common names
- [docs/self-hosting.md](docs/self-hosting.md)
- [CONTRIBUTING.md](CONTRIBUTING.md): `npm install`, `npm test`

## License

[Apache 2.0](LICENSE)
