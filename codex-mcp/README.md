# codex-mcp

A remote MCP server on one Cloudflare Worker that gives Claude (Claude Code, claude.ai, any MCP client) **your ChatGPT plan**: image generation and every model your plan has. It signs in to your ChatGPT account the way `codex login --device-auth` does and calls the same Codex backend the Codex CLI uses. Usage counts against your plan's Codex limits. There's no API key, no browser tab, and nothing that drops.

| Tool | What it does |
|---|---|
| `codex_login` | `start`: a code to enter at auth.openai.com/codex/device. `status`: who's signed in and the plan. `logout`. |
| `generate_image` | Prompt → images or a looping GIF with `gpt-image-2`, the model Codex's own image tool uses (`/backend-api/codex/images/generations`). Size, quality, transparent background, 1–4 images. |
| `edit_image` | Edit, restyle or combine up to 5 images (`/images/edits`). |
| `ask` | Any model on your plan (`/backend-api/codex/responses`), with optional web search and image inputs. Continue a thread with `conversation_id`. |
| `list_models` | The models your plan can use. |

Images come back inline, so Claude sees them, and as links (`/i/<random id>.png`) stored in R2 that you can feed back into `edit_image`. Each reply ends with your plan usage when the backend reports it.

## How it works

```
Claude ──MCP──▶ Worker ──▶ CodexAccount (Durable Object: tokens, refresh, chat history)
                  │                 │
                  │                 └─▶ auth.openai.com   device login, token refresh
                  └──────────────────▶ chatgpt.com/backend-api/codex   images, responses, models
```

- **Sign-in**: the same device-code flow as the Codex CLI (`codex-rs/login/src/device_code_auth.rs`). The DO polls on its alarm while you approve.
- **Tokens** live only in the Durable Object. Refresh tokens rotate (every refresh retires the old one), so a single DO does all refreshing: concurrent calls share one refresh, and a 401 triggers one refresh and retry, as Codex does.
- **Use its own sign-in.** Don't import the `auth.json` your laptop's Codex uses: whichever side refreshes first logs the other out (`refresh_token_reused`). Sign in here with `codex_login`, or import from a throwaway `CODEX_HOME` (below).

## Deploy

```bash
cd codex-mcp
npm install
npx wrangler login
npx wrangler r2 bucket create codex-mcp-images        # optional: image links + uploads
openssl rand -base64 24 | tr '+/' '-_' | tr -d '=' | tee /dev/stderr | npx wrangler secret put MCP_SECRET
npx wrangler deploy
```

Then open `https://codex-mcp.<sub>.workers.dev/s/<MCP_SECRET>/login` on your phone and approve the code. Or just ask Claude to call `codex_login`.

**The URL is the key** to your ChatGPT account's Codex usage, so treat it like a password. Rotate `MCP_SECRET` to revoke it, and `codex_login logout` to drop the tokens.

## Connect

```bash
claude mcp add --transport http codex "https://codex-mcp.<sub>.workers.dev/s/<MCP_SECRET>/mcp"
# or: claude mcp add --transport http codex https://codex-mcp.<sub>.workers.dev/mcp --header "Authorization: Bearer <MCP_SECRET>"
```

claude.ai / Claude app: Settings → Connectors → Add custom connector → the `/s/<MCP_SECRET>/mcp` URL.

## Other ways in

- **Local images**: `curl -X PUT --data-binary @ring.png -H 'content-type: image/png' https://…/s/<MCP_SECRET>/upload` gives `{"url": …}`.
- **Import a Codex login**: `CODEX_HOME=$(mktemp -d) codex login`, then `curl -X PUT --data-binary @$CODEX_HOME/auth.json https://…/s/<MCP_SECRET>/auth`. Delete that folder afterwards.

## Config

`wrangler.jsonc` vars: `IMAGE_MODEL` (default `gpt-image-2`) and `CHAT_MODEL` (empty means your plan's first listed model). Each call can also pass its own `model`.

## Caveats

- This is the Codex CLI's private backend, not a documented API, so it can change under you. The request shapes here follow the Codex source (`codex-rs/codex-api`, `codex-rs/ext/image-generation`).
- Image turns use your Codex allowance several times faster than chat turns, so use `quality: low` for drafts.

## Develop

```bash
npm test         # app + account run in Node, with auth.openai.com, the Codex backend and R2 faked
npm run check    # tsc
printf 'MCP_SECRET=local-dev-secret-123456\n' > .dev.vars && npx wrangler dev
```
