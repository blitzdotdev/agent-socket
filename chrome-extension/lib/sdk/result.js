/** A handler's return value as status, body, task id and headers (a bare value is a 200 body). */
export function normalizeResult(result) {
    const r = result;
    if (r && typeof r === "object" && typeof r.status === "number") {
        return { status: r.status, body: r.body, ...(typeof r.taskId === "string" ? { taskId: r.taskId } : {}), ...(r.headers ? { headers: r.headers } : {}) };
    }
    return { status: 200, body: result };
}
