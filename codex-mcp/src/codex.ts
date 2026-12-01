// Calls to the Codex backend on chatgpt.com, the same endpoints the Codex CLI
// uses when signed in with ChatGPT (codex-rs/codex-api): usage counts against
// your ChatGPT plan's Codex limits, not API billing.

import { AccountError } from "./account.ts"

export const CODEX_BASE = "https://chatgpt.com/backend-api/codex"

/** What the tools need from the account Durable Object. */
export interface Account {
  token(force?: boolean): Promise<{ access_token: string; account_id?: string }>
}

export class BackendError extends Error {}

/** A request with the account's token; on a 401, refresh once and retry (as Codex does). */
export async function codexFetch(acct: Account, path: string, init: RequestInit = {}): Promise<Response> {
  const send = async (force: boolean) => {
    const t = await acct.token(force)
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${t.access_token}`)
    if (t.account_id) headers.set("chatgpt-account-id", t.account_id)
    return fetch(CODEX_BASE + path, { ...init, headers })
  }
  let res = await send(false)
  if (res.status === 401) res = await send(true)
  return res
}

export async function codexJson(acct: Account, path: string, init: RequestInit = {}): Promise<{ json: any; headers: Headers }> {
  const res = await codexFetch(acct, path, init)
  const text = await res.text()
  if (!res.ok) throw new BackendError(describeError(path, res.status, text))
  try {
    return { json: JSON.parse(text), headers: res.headers }
  } catch {
    throw new BackendError(`${path} returned non-JSON: ${text.slice(0, 200)}`)
  }
}

/** POST /responses (stream: true is required) and gather the stream into one result. */
export async function codexResponse(acct: Account, body: object): Promise<{ output: any[]; response: any; text: string; headers: Headers }> {
  const res = await codexFetch(acct, "/responses", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "text/event-stream" },
    body: JSON.stringify(body),
  })
  if (!res.ok) throw new BackendError(describeError("/responses", res.status, await res.text()))
  const output: any[] = []
  let response: any = null
  let deltas = ""
  for await (const ev of sse(res.body!)) {
    switch (ev.type) {
      case "response.output_text.delta": deltas += ev.delta ?? ""; break
      case "response.output_item.done": if (ev.item) output.push(ev.item); break
      case "response.completed":
      case "response.incomplete": response = ev.response; break
      case "response.failed": throw new BackendError(`the model failed: ${ev.response?.error?.message ?? JSON.stringify(ev.response?.error ?? ev).slice(0, 300)}`)
      case "error": throw new BackendError(`the model failed: ${ev.message ?? ev.error?.message ?? JSON.stringify(ev).slice(0, 300)}`)
    }
  }
  if (!output.length && Array.isArray(response?.output)) output.push(...response.output)
  return { output, response, text: deltas, headers: res.headers }
}

async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<any> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ""
  for (;;) {
    const { value, done } = await reader.read()
    if (value) buf += value
    let i: number
    while ((i = buf.search(/\r?\n\r?\n/)) >= 0) {
      const chunk = buf.slice(0, i)
      buf = buf.slice(i).replace(/^\r?\n\r?\n/, "")
      const data = chunk.split(/\r?\n/).filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n")
      if (!data || data === "[DONE]") continue
      try { yield JSON.parse(data) } catch { /* not JSON: skip */ }
    }
    if (done) return
  }
}

/** Plan usage the backend reports in x-codex-* headers, as one line (or ""). */
export function usageLine(h: Headers): string {
  const parts: string[] = []
  for (const w of ["primary", "secondary"]) {
    const pct = h.get(`x-codex-${w}-used-percent`)
    if (pct === null) continue
    const win = h.get(`x-codex-${w}-window-minutes`)
    const label = win ? (Number(win) >= 1440 ? `${Math.round(Number(win) / 1440)}d` : `${Math.round(Number(win) / 60)}h`) : w
    parts.push(`${label} window ${Math.round(Number(pct))}% used`)
  }
  return parts.length ? `plan usage: ${parts.join(", ")}` : ""
}

function describeError(path: string, status: number, text: string): string {
  let msg = text.slice(0, 500)
  try {
    const j = JSON.parse(text)
    msg = j?.error?.message ?? j?.detail?.message ?? j?.detail ?? j?.message ?? msg
    if (typeof msg !== "string") msg = JSON.stringify(msg)
  } catch { /* keep text */ }
  if (status === 429) return `your ChatGPT plan's Codex limit is used up for now (HTTP 429): ${msg}`
  return `Codex backend ${path} answered HTTP ${status}: ${msg}`
}

export { AccountError }
