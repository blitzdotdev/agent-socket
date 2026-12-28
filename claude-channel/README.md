# Talk to a running Claude Code session

This optional Node 22.12+ MCP server carries typed or dictated messages from one Chrome extension link into the Claude Code session that launched it. Claude replies through the tab’s existing `/say` tool. The channel starts no new model, opens no inbound port, and forwards no permission prompts. It works with the Chrome extension’s message box even without a voice Worker.

## Local setup

1. Install the extension from this change. Connect your own tab and copy its link. Use a trusted relay. Anyone with the link can operate the tab, and a malicious relay or app could inject instructions into your Claude session.
2. From this repository run `npm ci --prefix claude-channel`. From the project where you want the channel, register the server once with Claude Code. Substitute the absolute path on your machine.

   ```sh
   claude mcp add --transport stdio --scope local agent-socket -- node /absolute/path/to/agent-socket/claude-channel/channel.js
   ```

3. Supply only the URL ending in `/agents.md`, without the popup’s prompt. For example, in Bash read it without saving the URL in shell history and pass it to this launch only.

   ```bash
   read -rs -p "Private Agent Socket URL " tab_link
   AGENT_SOCKET_LINK="$tab_link" claude --dangerously-load-development-channels server:agent-socket
   unset tab_link
   ```

   This preview flag loads a custom channel outside the usual approved list. Review this checkout first. Use only in a trusted local project. Environment variables can be visible to child processes. Check [Anthropic’s channel requirements](https://code.claude.com/docs/en/channels) and your organization’s settings. To resume an existing conversation add `--continue` to the launch command. A running CLI launched without the channel needs a restart. This does not wake a claude.ai browser chat.

4. Once Claude Code is connected, send a message in the tab popup. Ask Claude to use the **reply** tool for short updates. For browser actions, give the same session your normal Agent Socket tool connection as well. The channel only listens and replies. If another tool returns a copy of a channel message as `person_says`, handle it once.
5. Stop the tab to revoke access. To pair a different link, repeat the launch step. Remove the registration with `claude mcp remove --scope local agent-socket`.

Test with `npm test --prefix claude-channel`. The test drives the actual stdio server against a loopback relay with a synthetic link. No Claude account or audio service is needed.

## Other clients

Call `POST /listen` with `{}` on the tab link. The first call waits for unsent messages. Subsequent calls send `{"after": 3}` using the cursor returned by the previous call. Each reply looks like `{"cursor": 4, "messages": [{"seq": 4, "text": "Warmer lights"}]}`. A quiet poll returns an empty array after 3.5 seconds. Reuse the cursor and handle a relay 202 as an ordinary async task. The cursor belongs to the current tab session only.

Delivery is best effort. The extension keeps its existing 30-message history, and the same one-minute window after first delivery applies to retries. A new listener skips previously delivered messages. A long outage, restarting after delivery or a lost first response can drop messages. Answers to open questions go only to their original tasks. The listener checks site access and the session again after waiting. Idle polls leave the activity history and the last agent message alone.
