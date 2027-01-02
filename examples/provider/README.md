# Your agent as the AI provider

A page that asks an AI with the [AI SDK](https://ai-sdk.dev)'s `streamText`, and the answers come from your own agent: no API key and no AI provider in the page. One file, [index.html](index.html), using [`@agent-socket/sdk/provider`](../../sdk/README.md#your-users-agent-as-the-ai-provider-agent-socketsdkprovider).

1. Serve this folder (`npx serve .`, or `python3 -m http.server`) and open it.
2. Click **Connect your AI** and paste the text into Claude Code, Codex or your own agent.
3. Once the agent asks for requests, type something and click **Ask**. The answer appears while the agent writes it.

Tell the agent "use my Ollama" (or your OpenRouter key, or any OpenAI-compatible API) and it passes the requests on to that model instead. `?relay=http://localhost:8787` uses your own relay.
