// This is a client of one trusted extension link, supplied by the operator.
// Page content and model arguments must never select the destination.
export function linkBase(value) {
  const url = new URL(value)
  const local = ["127.0.0.1", "localhost"].includes(url.hostname)
  if (!(url.protocol === "https:" || (local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash ||
      !/^\/v1\/t\/as_[0-9A-HJKMNP-TV-Z]{8}_[A-Za-z0-9_-]{22}\/agents\.md$/.test(url.pathname)) {
    throw new Error("Expected a trusted Agent Socket tab link")
  }
  return url.origin + url.pathname.slice(0, -"/agents.md".length)
}

export async function invoke(base, path, body, signal) {
  const request = async (suffix, post) => {
    const response = await fetch(base + suffix, {
      ...(post ? { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } } : {}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: "error",
    })
    if (!response.ok) throw Object.assign(new Error("Agent Socket request failed"), { status: response.status })
    return { pending: response.status === 202, data: await response.json() }
  }
  let { pending, data } = await request(path, true)
  // The relay can promote slow tools to tasks. Poll that task rather than
  // replaying a reply or starting a second listener.
  if (pending) {
    const id = data.taskId
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id ?? "")) throw new Error("Missing task id")
    for (let i = 0; i < 20 && pending; i++) {
      await new Promise(resolve => setTimeout(resolve, 250))
      ;({ pending, data } = await request("/_as_tasks/" + id, false))
    }
    if (pending) throw new Error("Task timed out")
  }
  return data
}

export async function forward(batch, after, send) {
  if (!Array.isArray(batch?.messages) || !Number.isSafeInteger(batch.cursor) || batch.cursor < (after ?? 0)) {
    throw new Error("Invalid listener response")
  }
  for (const { seq, text } of batch.messages) {
    if (!Number.isSafeInteger(seq) || seq > batch.cursor || seq <= (after ?? 0) ||
        typeof text !== "string" || !text.trim() || [...text].length > 2000) continue
    await send({ method: "notifications/claude/channel", params: { content: text, meta: { seq: String(seq) } } })
    after = seq
  }
  return batch.cursor
}
