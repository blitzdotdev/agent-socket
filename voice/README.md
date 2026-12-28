# Optional voice Worker

Deploy once for your own unpacked Chrome extension. This is a separate Worker with its own billing and access token. The public Agent Socket relay requires no change. Keep the token private. Anyone with it can use speech inference on your account.

1. Run `npm ci` at the repository root and sign in with `npx wrangler login`.
2. In `voice/`, choose a unique Worker name in `wrangler.jsonc` and run `npx wrangler deploy`. Without a secret, speech requests fail closed.
3. Generate a long, random, single-purpose token (for example, `openssl rand -hex 32`). Keep it in your password manager. Set it with `npx wrangler secret put VOICE_TOKEN`. Never use a Cloudflare key or tab link.
4. Load the unpacked extension, connect a tab and have the agent call `/page_info`. Open the microphone in the popup. Enter your Worker origin and voice token. Changing the origin clears the token.
5. Click **Dictate**, allow microphone access, then **Finish dictation**. Cloudflare Whisper Large V3 Turbo returns an editable draft. The window releases the microphone before uploading. Close it to discard the draft. Review which question is open before sending. A free message waits for the next agent action.

Audio goes only to the configured voice service. No speech route accepts the relay link as authentication. Use **Forget settings** on shared machines and rotate the Worker secret to revoke old copies. Test locally with a fake endpoint on loopback. Wrangler development with an AI binding can incur real inference charges.

## Live conversation

Redeploy the same Worker with the live routes. Start conversation in the extension window. Use headphones. This is a turn-based English voice interface to the current agent. It uses Workers AI directly without a second reasoning model.

- The extension opens `/live` over WSS and authenticates in the first frame. The Worker connects to Deepgram Flux with model improvement opted out, then the browser starts streaming mono 16 kHz PCM. Calls end after 15 minutes or when the connection ends. **End conversation** releases audio and leaves the tab connected. Stop the tab separately to end agent access.
- Partial words stay in the window. Review the transcript and send it, or explicitly enable automatic sending for completed turns in a private setting. Anyone audible can give instructions in automatic mode. Turn it off for sensitive work. Pending questions always need manual review. Auto-send resets after the call.
- Ask the agent to report progress and results with `POST /say`. Only new /say messages and questions are read aloud through Aura 2 English on `/speak`. Each replaces any previous playback. The mic sends silence during playback to avoid echo. **Interrupt** stops playback and returns the microphone to you. It does not cancel agent actions.
- A pasted link still needs an active listener or another tool call to pick up unsolicited messages. Live conversation does not launch an agent.

Streaming and playback incur separate Workers AI charges. Use the same private token for all three routes, and redeploy the Worker when updating the extension.
