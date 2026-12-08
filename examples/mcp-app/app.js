// The counter from examples/minimal as one app with two doors. Inside an AI chat
// that supports MCP Apps (the relay's loader page: https://agentsocket.dev/apps/<host>/mcp) it
// shows a card, boots when the person clicks Open, and the agent calls its tools
// as the page's own. Anywhere else (index.html) it boots at once and gets a
// link, as before. Both doors run this file after the relay's runtime
// (window.AgentSocket, the browser build of @agent-socket/sdk/mcp-app).
;(async () => {
  const relay = new URLSearchParams(location.search).get("relay") || "https://agentsocket.dev"
  let count = 0
  let view = null
  let app = null

  const draw = () => {
    if (view) view.querySelector(".count").textContent = String(count)
    // What the agent reads on its next turn, inside a chat.
    app?.updateModelContext(`The counter shows ${count}.`)
  }

  const tools = [
    {
      path: "/increment",
      description: "Add `by` (default 1) to the counter. Returns the new count.",
      input_schema: { type: "object", properties: { by: { type: "integer" } } },
      handler: ({ body }) => { count += JSON.parse(body || "{}").by ?? 1; draw(); return { count } },
    },
    {
      method: "GET",
      path: "/count",
      description: "The counter's value.",
      handler: () => ({ count }),
    },
    {
      path: "/increment_later",
      description: "Add `by` (default 1) after `seconds` (default 3). Answers at once with a task id; the new count comes when it's done.",
      input_schema: { type: "object", properties: { by: { type: "integer" }, seconds: { type: "number" } } },
      handler: ({ body }) => {
        const { by = 1, seconds = 3 } = JSON.parse(body || "{}")
        const taskId = "later-" + Math.random().toString(36).slice(2, 10)
        setTimeout(() => { count += by; draw(); app.completeTask(taskId, { status: 200, body: { count } }) }, Math.min(seconds, 60) * 1000)
        return { status: 202, taskId }
      },
    },
  ]

  app = await AgentSocket.connect({
    baseUrl: relay,
    appId: "claude-app-example",
    agentsMd: "# Counter\nA page with one counter. Call /increment to add to it, GET /count to read it.",
    tools,
    card: { subtitle: (opts) => (opts.start !== undefined ? `Starts at ${opts.start}` : "A counter you and your AI share") },
    boot: (el, opts) => {
      count = Number.isInteger(opts.start) ? opts.start : 0
      view = document.createElement("div")
      view.className = "counter"
      view.style.cssText = "display:flex;align-items:center;justify-content:center;gap:16px;height:100%;min-height:160px;font:600 48px system-ui,sans-serif"
      view.innerHTML = '<span class="count"></span><button class="plus" type="button" style="font:inherit;width:72px;height:72px;border-radius:16px;cursor:pointer">+</button>'
      el.appendChild(view)
      view.querySelector(".plus").onclick = () => {
        count += 1
        draw()
        app.tell("action", `The person pressed + (the counter is at ${count}).`, { count })
      }
      draw()
    },
  })

  if (app.door === "link") {
    const link = await app.session.mintAgentToken({ label: "claude-app" })
    const p = document.createElement("p")
    p.className = "link"
    p.textContent = `Paste this into your AI chat: ${link.url}`
    document.body.appendChild(p)
  }
})()
