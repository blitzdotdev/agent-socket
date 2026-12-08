# The counter, inside a chat and through a link

The counter from [../minimal](../minimal) as one app with two doors, using `connect` from `@agent-socket/sdk/mcp-app` (here `window.AgentSocket` from the relay's `/apps/runtime.js`):

- **Inside a chat**: the person adds `https://agentsocket.dev/apps/<your host>/mcp` as a custom connector in claude.ai and asks for the counter. Claude calls `open_counter`, the chat shows the counter's card, the person clicks **Open**, the counter opens next to the chat, and Claude calls its tools (`increment`, `count`, `increment_later`) as the page's own. Pressing **+** tells Claude.
- **Through a link**: `index.html` runs the same `app.js` in a plain page. It boots at once and shows a link to paste into any AI chat.

| File | |
|---|---|
| `.well-known/agent-socket-app.json` | The manifest the relay reads: name, card, script, open tool. |
| `app.js` | The app: three tools and `boot`. `increment_later` answers 202 and finishes with `completeTask`. |
| `index.html` | The link door: loads the runtime from the relay, then `app.js`. |

## Run it

Serve this folder at the root of a domain you own (any static host; on GitHub Pages add an empty `.nojekyll` so `.well-known` is published), then add `https://agentsocket.dev/apps/<that domain>/mcp` as a connector in claude.ai. The manifest's `script` is a path, so it loads `app.js` from the same host.

For the link door locally, run the relay (`npm run dev` at the repo root) and serve this folder:

```bash
npx serve examples/mcp-app      # then open http://localhost:3000/?relay=http://localhost:8787
```

The harness drives both doors in Chromium, inside a fake claude.ai chat: `npm run build && node harness/run.mjs 71` (`CHROMIUM_PATH` must point to Chrome or Chromium).
