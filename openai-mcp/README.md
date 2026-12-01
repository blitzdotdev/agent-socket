# openai-mcp

A remote MCP server on one Cloudflare Worker that gives Claude (Claude Code, claude.ai, or any MCP client) OpenAI's image generation and models **over the API**. There's no ChatGPT tab to keep open and nothing that drops when a tab goes to the background.

| Tool | What it does |
|---|---|
| `generate_image` | Text → image with OpenAI's image model (default `gpt-image-2`). Size, quality, transparent background, 1–4 images. |
| `edit_image` | Edit, restyle or combine up to 16 reference images, with an optional mask and `input_fidelity: high` to keep faces and logos. |
| `ask_chatgpt` | Any OpenAI model through the Responses API, optionally with `web_search`, `image_generation`, `code_interpreter` and image inputs. Continue a thread with `previous_response_id`. |
| `get_response` | Poll or cancel a `background: true` job, such as deep research. |
| `list_models` | The models your key can use. |

Images come back inline, so Claude can see them, and as links (`/i/<random id>.webp`) stored in R2. The links outlive the chat, and you can feed them back into `edit_image` or `ask_chatgpt`.

> Billing: this uses an **OpenAI API key** (platform.openai.com, pay per use), not your ChatGPT Plus/Pro subscription. A Worker can't legitimately drive a ChatGPT web session: chatgpt.com sits behind bot checks, and scripting it breaks OpenAI's terms.

## Deploy (about 5 minutes)

```bash
cd openai-mcp
npm install
npx wrangler login
npx wrangler r2 bucket create openai-mcp-images          # optional, but gives you links + uploads
npx wrangler secret put OPENAI_API_KEY                   # sk-…
openssl rand -base64 24 | tr '+/' '-_' | tr -d '=' | tee /dev/stderr | npx wrangler secret put MCP_SECRET
npx wrangler deploy
```

Your MCP URL is `https://openai-mcp.<your-subdomain>.workers.dev/s/<MCP_SECRET>/mcp`. **The URL is the key** to your OpenAI spend, so treat it like a password. To revoke it, set a new `MCP_SECRET`.

Don't want R2? Delete the `r2_buckets` block in `wrangler.jsonc`. Images then come back inline only, and image inputs must be public URLs or `data:` URLs.

Expire old images: `npx wrangler r2 bucket lifecycle add openai-mcp-images expire --expire-days 30`.

## Connect

**Claude Code**

```bash
claude mcp add --transport http openai "https://openai-mcp.<sub>.workers.dev/s/<MCP_SECRET>/mcp"
# or keep the secret out of the URL:
claude mcp add --transport http openai https://openai-mcp.<sub>.workers.dev/mcp --header "Authorization: Bearer <MCP_SECRET>"
```

**claude.ai / Claude app**: Settings → Connectors → Add custom connector → paste the `/s/<MCP_SECRET>/mcp` URL.

## Using local files

`edit_image` takes URLs, so upload a local file first (Claude Code can do this itself; the server's instructions tell it how):

```bash
curl -sS -X PUT --data-binary @ring.png -H 'content-type: image/png' \
  "https://openai-mcp.<sub>.workers.dev/s/<MCP_SECRET>/upload"
# → {"url":"https://…/i/Xy….png", …}
```

## Config

`wrangler.jsonc` vars: `IMAGE_MODEL` (default `gpt-image-2`) and `CHAT_MODEL` (default `gpt-5`). Every call can also pass its own `model`. `OPENAI_BASE_URL` points it at a compatible endpoint, such as Azure OpenAI or a gateway.

## Develop

```bash
npm test          # Worker run in Node with OpenAI + R2 faked
npm run check     # tsc
printf 'MCP_SECRET=local-dev-secret-123456\nOPENAI_API_KEY=sk-…\n' > .dev.vars && npx wrangler dev
```
