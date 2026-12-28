# Optional voice Worker

Deploy once for your own unpacked Chrome extension. This is a separate Worker with its own billing and access token. The public Agent Socket relay requires no change. Keep the token private. Anyone with it can use speech inference on your account.

1. Run `npm ci` at the repository root and sign in with `npx wrangler login`.
2. In `voice/`, choose a unique Worker name in `wrangler.jsonc` and run `npx wrangler deploy`. Without a secret, speech requests fail closed.
3. Generate a long, random, single-purpose token (for example, `openssl rand -hex 32`). Keep it in your password manager. Set it with `npx wrangler secret put VOICE_TOKEN`. Never use a Cloudflare key or tab link.
4. Load the unpacked extension, connect a tab and have the agent call `/page_info`. Open the microphone in the popup. Enter your Worker origin and voice token. Changing the origin clears the token.
5. Click **Dictate**, allow microphone access, then **Finish dictation**. Cloudflare Whisper Large V3 Turbo returns an editable draft. The window releases the microphone before uploading. Close it to discard the draft. Review which question is open before sending. A free message waits for the next agent action.

Audio goes only to the configured voice service. No speech route accepts the relay link as authentication. Use **Forget settings** on shared machines and rotate the Worker secret to revoke old copies. Test locally with a fake endpoint on loopback. Wrangler development with an AI binding can incur real inference charges.
