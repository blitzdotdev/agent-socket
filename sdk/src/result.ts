import type { ToolResult } from "./types.js"

/** A handler's return value as status, body, task id and headers (a bare value is a 200 body). */
export function normalizeResult(result: ToolResult): { status: number; body: unknown; taskId?: string; headers?: Record<string, string> } {
  const r = result as { status?: unknown; body?: unknown; taskId?: unknown; headers?: Record<string, string> } | null
  if (r && typeof r === "object" && typeof r.status === "number") {
    return { status: r.status, body: r.body, ...(typeof r.taskId === "string" ? { taskId: r.taskId } : {}), ...(r.headers ? { headers: r.headers } : {}) }
  }
  return { status: 200, body: result }
}
