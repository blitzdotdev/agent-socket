// Session — the live SDK state, owns a WebSocket and routes frames.
//
// Public API matches design doc §4.2.
import { normalizeResult } from "./result.js";
import { openWs, READY_STATE_OPEN } from "./transport.js";
import { exponentialBackoff } from "./backoff.js";
import { HEARTBEAT_ID, HEARTBEAT_PING } from "./heartbeat.js";
import { SEAL_KEY_PATH, SealError, SealKeyPair, sealKeyOf, sealTo } from "./seal.js";
const DEFAULT_BASE_URL = "https://agentsocket.dev";
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 50_000;
// A resume's `tasks` and `calls`: the relay reads at most this many of each.
const MAX_REPORTED = 100;
// How long a socket may take to open before the attempt counts as failed.
const WS_OPEN_TIMEOUT_MS = 15_000;
// The relay refused a resume: wrong secret, or the session already ended.
class ResumeRejected extends Error {
    closeCode;
    constructor(closeCode) {
        super("resume rejected");
        this.closeCode = closeCode;
    }
}
const RESUME_REJECTED_CLOSE = 4401;
// The relay closed this socket because a resume with our secret replaced it.
const REPLACED_CLOSE = 4410;
// Closing a socket whose handshake we abandoned. Not 1000, which tells the
// relay the app is done and ends the session.
const HANDSHAKE_ABORT_CLOSE = 4000;
// The relay's limits on what an app sends back: one WebSocket message of at
// most 4 MiB (a bigger one resets the app's connection), and async task
// results of at most 64 KiB of JSON. A result over either is replaced by a
// result_too_large error for that call, so the agent learns why and the
// connection stays up.
export const MAX_REPLY_CHARS = 4 * 1024 * 1024 - 1024;
export const MAX_TASK_BODY_BYTES = 64 * 1024;
function fitResult(frame, kind, text) {
    let size;
    let limit;
    if (kind === "reply") {
        size = text.length;
        limit = MAX_REPLY_CHARS;
    }
    else {
        // The body's UTF-8 JSON; skip the encode when even 3 bytes a character fits.
        if (text.length * 3 <= MAX_TASK_BODY_BYTES)
            return null;
        try {
            size = new TextEncoder().encode(JSON.stringify(frame.body ?? null)).byteLength;
        }
        catch {
            return null;
        }
        limit = MAX_TASK_BODY_BYTES;
    }
    if (size <= limit)
        return null;
    const mb = (n) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MiB` : `${Math.ceil(n / 1024)} KiB`);
    const what = kind === "reply" ? "a reply" : "an async (202) result";
    // A task_complete keeps its taskId (that's what it completes); a tool_reply
    // that was a 202 becomes a plain error, so its taskId goes.
    const { headers: _drop, ...rest } = frame;
    if (kind === "reply")
        delete rest.taskId;
    return {
        ...rest,
        status: 413,
        body: { error: { code: "result_too_large", message: `The result was ${mb(size)}; the relay takes at most ${mb(limit)} for ${what}. Ask for less at once: a smaller or JPEG screenshot, fewer fields, or the data in parts.` } },
    };
}
/** Open a session. Returns a Session object once register_reply { ok } is received. */
export async function connect(opts) {
    const session = new SessionImpl(opts);
    const { resumed } = await session._connectAndRegister();
    // Resumed from a saved secret: adopt the session's live tokens so a later
    // fallback to a fresh session can re-mint them.
    if (resumed)
        await session._adoptTokens().catch(() => { });
    // A refused `resume` option shows as a new sessionId; nothing to report.
    session._freshCause = null;
    setTimeout(() => session._letMessagesIn(), 0);
    return session;
}
/**
 * End a session the relay may be holding for a resume, given its id and
 * resume secret (e.g. saved for `connect({ resume })`): every agent URL of
 * the session stops working at once instead of when the relay's hold runs
 * out. Resolves true when the relay confirmed, false when it refused (wrong
 * secret, or the session had already ended) or couldn't be reached within
 * 10 s. `session.close()` does this itself when it is called while
 * disconnected.
 */
export function endSession(opts) {
    const base = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    return new Promise((resolve) => {
        let ws;
        try {
            ws = openWs(base.replace(/^http/, "ws") + `/v1/_ws?session=${encodeURIComponent(opts.sessionId)}`);
        }
        catch {
            return resolve(false);
        }
        let ok = false;
        const done = () => {
            clearTimeout(timer);
            try {
                ws.close(1000, "session ended");
            }
            catch { }
            resolve(ok);
        };
        const timer = setTimeout(done, 10_000);
        timer.unref?.();
        ws.addListener("open", () => {
            try {
                ws.send(JSON.stringify({ type: "end", sessionId: opts.sessionId, secret: opts.secret }));
            }
            catch {
                done();
            }
        });
        ws.addListener("message", (data) => {
            try {
                ok = JSON.parse(String(data))?.ok === true;
            }
            catch { }
            done();
        });
        ws.addListener("close", () => done());
        ws.addListener("error", () => { });
    });
}
class SessionImpl {
    baseUrl;
    appId;
    agentsMd;
    appDescription;
    keep;
    onMessage;
    onHeard;
    // Whether the relay has messages (register_reply).
    messages = false;
    // The last message the app took, and the messages still to give it, one at a time.
    _lastMessage = 0;
    // Not before connect() has returned: a handler uses the session it gives.
    _letMessagesIn;
    _messageChain = new Promise((resolve) => { this._letMessagesIn = resolve; });
    // Tools by `${METHOD} ${path}` for fast dispatch
    toolsByRoute = new Map();
    toolDefs;
    autoReconnect;
    onDisconnect;
    onSessionChanged;
    onReconnect;
    heartbeatIntervalMs;
    heartbeatTimeoutMs;
    ws = null;
    _sessionId = "";
    _resumeSecret = null;
    // Tokens revoked while disconnected; the resume frame carries them.
    pendingRevokes = new Set();
    registered = false;
    giveUpReconnect = false;
    // Why the next registration will be (or was) a fresh session rather than a
    // resume. Reported via onSessionChanged once the reconnect lands.
    _freshCause = null;
    // When the relay last sent us anything; measures how long we were offline.
    _lastSeenAt = 0;
    attempt = 0;
    pendingFrameReplies = new Map();
    // Tokens we've minted in *this* session (for autoReconnect remint)
    myTokens = new Map(); // keyed by full token string
    // The app's own tasks (a handler's 202 with a taskId), named in the resume
    // frame: the relay ends the session's other app-made tasks, which nobody
    // will complete. Running: no completeTask yet.
    runningTasks = new Set();
    // Completed: the task_complete frame, kept until the session object's own
    // answer to a ping sent after it shows the relay has it (completed while
    // disconnected: not sent yet). A socket can die without the SDK knowing
    // (half-open), so these are named in the resume too, and sent again on the
    // resumed socket.
    sentResults = new Map();
    _resultSeq = 0;
    // The confirming ping now waiting for its answer, and the last result sent before it.
    _confirmId = null;
    _confirmCovers = 0;
    // Tool calls whose handler is running, and replies that finished while
    // disconnected: named in the resume (a relay-made task may wait on them)
    // and, for the replies, sent after it.
    runningCalls = new Set();
    heldReplies = new Map();
    // Whether a resume names this app's tasks. Not on the first resume of
    // connect({ resume }) without resume.tasks: this instance doesn't know
    // which tasks the one before it still has.
    _reportTasks = true;
    // The app's key pair for secrets agents seal to it (GET $BASE/_as_seal_key), made on the
    // first of that request or ctx.unseal(), not at connect: RSA-3072 keygen costs CPU that
    // Workers limit. A first generation over the relay's 5 s answers 202, and the agent's retry
    // (in the recipe) gets the key from the same promise.
    sealKeys = new SealKeyPair();
    // updateTools calls run one at a time, in call order.
    toolsChain = Promise.resolve();
    // Callers waiting for the session to be (re)connected.
    connectedWaiters = [];
    // Heartbeat state
    heartbeatPingTimer = null;
    heartbeatTimeoutTimer = null;
    pendingPingId = null;
    constructor(opts) {
        this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
        this.appId = opts.appId;
        this.agentsMd = opts.agentsMd;
        this.appDescription = opts.appDescription ?? "";
        this.keep = opts.keep;
        this.onMessage = opts.onMessage;
        this.onHeard = opts.onHeard;
        this.toolDefs = opts.tools.map((t) => ({
            ...t,
            method: (t.method ?? "POST").toUpperCase(),
        }));
        for (const t of this.toolDefs) {
            this.toolsByRoute.set(`${t.method} ${t.path}`, t.handler);
        }
        this.autoReconnect = opts.autoReconnect ?? true;
        this.onDisconnect = opts.onDisconnect ?? (this.autoReconnect ? exponentialBackoff() : ({ giveUp }) => giveUp());
        this.onSessionChanged = opts.onSessionChanged;
        this.onReconnect = opts.onReconnect;
        if (opts.resume) {
            this._sessionId = opts.resume.sessionId;
            this._resumeSecret = opts.resume.secret;
            if (Array.isArray(opts.resume.tasks)) {
                for (const t of opts.resume.tasks)
                    if (typeof t === "string")
                        this.runningTasks.add(t);
            }
            else
                this._reportTasks = false;
        }
        this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
        this.heartbeatTimeoutMs = opts.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    }
    get sessionId() { return this._sessionId; }
    get resumeSecret() { return this._resumeSecret; }
    get connected() { return this.registered && this.ws !== null && this.ws.readyState === READY_STATE_OPEN; }
    // Resume the current session if we hold its secret; if the relay refuses
    // (4401: bad secret or session ended), fall back to a fresh one at once.
    // Other failures (network, timeout) throw so the caller backs off and the
    // next attempt tries the resume again.
    async _connectAndRegister() {
        if (this._resumeSecret && this._sessionId) {
            try {
                await this._handshake(true);
                return { resumed: true };
            }
            catch (e) {
                if (!(e instanceof ResumeRejected))
                    throw e;
                this._resumeSecret = null;
                this.pendingRevokes.clear(); // those tokens died with the session
                this._freshCause = { reason: "resume_refused", closeCode: e.closeCode };
            }
        }
        else if (this._sessionId && !this._freshCause) {
            this._freshCause = { reason: "no_resume_secret" };
        }
        await this._handshake(false);
        return { resumed: false };
    }
    async _handshake(resume) {
        const wsUrl = this.baseUrl.replace(/^http/, "ws") + "/v1/_ws"
            + (resume ? `?session=${encodeURIComponent(this._sessionId)}` : "");
        const ws = openWs(wsUrl);
        this.ws = ws;
        try {
            await this._waitOpen(ws);
            // Always the current tool set: after updateTools, a resume or a fresh
            // session registers the updated tools, not the ones passed to connect().
            const registration = {
                appId: this.appId,
                agentsMd: this.agentsMd,
                appDescription: this.appDescription,
                tools: wireTools(this.toolDefs),
                ...(this.keep ? { keep: true } : {}),
                ...(this.onMessage ? { messages: true } : {}),
            };
            // The secret goes in the first frame, not the URL, so it stays out of logs.
            this._sendFrame(resume
                ? {
                    type: "resume", sessionId: this._sessionId, secret: this._resumeSecret, ...registration, revokeTokens: [...this.pendingRevokes],
                    // The relay reads at most MAX_REPORTED of each: the newest.
                    calls: [...this.runningCalls, ...this.heldReplies.keys()].slice(-MAX_REPORTED),
                    // Running tasks last, so past MAX_REPORTED a cut drops unconfirmed results
                    // first. The relay then ends a dropped one as task_lost before its resent
                    // result arrives: fine for a result that reached the relay before the
                    // drop, lost for one finished while disconnected. Only past 100
                    // outstanding tasks; running tasks are never the ones cut.
                    ...(this._reportTasks ? { tasks: [...this.sentResults.keys(), ...this.runningTasks].slice(-MAX_REPORTED) } : {}),
                }
                : { type: "register", ...registration });
            const reply = await this._waitForRegisterReply(ws, 10_000);
            if (!reply.ok) {
                if (resume && reply.error?.code === "resume_failed")
                    throw new ResumeRejected(RESUME_REJECTED_CLOSE);
                throw new Error(`register failed: ${reply.error?.code ?? "unknown"}`);
            }
            if (this.giveUpReconnect)
                throw new Error("session closed");
            this._sessionId = reply.sessionId;
            this._resumeSecret = typeof reply.resumeSecret === "string" ? reply.resumeSecret : null;
            this.messages = reply.messages === true;
            if (resume)
                this.pendingRevokes.clear();
        }
        catch (e) {
            if (resume && e.closeCode === RESUME_REJECTED_CLOSE)
                e = new ResumeRejected(RESUME_REJECTED_CLOSE);
            // Handlers aren't installed yet, so this close can't trigger a reconnect.
            try {
                ws.close(this.giveUpReconnect ? 1000 : HANDSHAKE_ABORT_CLOSE, "handshake failed");
            }
            catch { }
            if (this.ws === ws)
                this.ws = null;
            throw e;
        }
        this._installHandlers(ws);
        this._lastSeenAt = Date.now();
        this.registered = true;
        this._reportTasks = true;
        if (resume) {
            // Results the old socket may have lost (the relay drops one it already
            // has), and replies that finished while disconnected.
            for (const r of this.sentResults.values()) {
                try {
                    ws.send(r.text);
                }
                catch { }
            }
            for (const text of this.heldReplies.values()) {
                try {
                    ws.send(text);
                }
                catch { }
            }
            this.heldReplies.clear();
            if (this.sentResults.size)
                this._confirmResults();
        }
        else {
            // A fresh session: the old one's tasks and calls ended with it.
            this.runningTasks.clear();
            this.sentResults.clear();
            this.runningCalls.clear();
            this.heldReplies.clear();
        }
        if (!resume)
            this._lastMessage = 0;
        if (this.messages)
            this._sendFrame({ type: "messages_read", n: this._lastMessage, send: true });
        this._scheduleNextPing();
        this._settleConnectedWaiters(null);
    }
    // Track the live session's tokens as ours (after resuming from a saved secret).
    async _adoptTokens() {
        for (const t of await this.listAgentTokens()) {
            if (!this.myTokens.has(t.token)) {
                this.myTokens.set(t.token, { token: t.token, url: t.url, label: t.label, mintedAt: t.mintedAt, sessionId: this._sessionId });
            }
        }
    }
    // ── Public methods ──────────────────────────────────────────────────
    async mintAgentToken(opts) {
        const id = this._uid();
        this._sendFrame({ type: "mint_agent_token", id, label: opts.label });
        const reply = await this._awaitReply(id, 10_000);
        if (!reply.ok) {
            const code = reply.error?.code ?? "unknown";
            throw new Error(`mint failed: ${code}`);
        }
        const token = reply.token;
        const url = this._rewriteUrl(reply.url);
        const info = {
            token,
            url,
            label: reply.label ?? opts.label,
            mintedAt: Date.now(),
            sessionId: this._sessionId,
        };
        this.myTokens.set(token, info);
        return { token, url, label: info.label, expiresAt: reply.expiresAt ?? null };
    }
    async revokeAgentToken(token) {
        // Forget it first so a reconnect can't re-mint it. While disconnected the
        // relay may be holding the session for a resume, so the resume frame
        // revokes it before the app goes live again.
        const known = this.myTokens.delete(token);
        if (!this.connected) {
            if (this._resumeSecret)
                this.pendingRevokes.add(token);
            return { ok: known };
        }
        const id = this._uid();
        this._sendFrame({ type: "revoke_agent_token", id, token });
        const reply = await this._awaitReply(id, 10_000);
        return { ok: !!reply.ok || known };
    }
    async listAgentTokens() {
        const id = this._uid();
        this._sendFrame({ type: "list_agent_tokens", id });
        const reply = await this._awaitReply(id, 10_000);
        const tokens = reply.tokens ?? [];
        return tokens.map((t) => ({
            token: t.token,
            url: this._rewriteUrl(t.url),
            label: t.label ?? "",
            expiresAt: null,
            mintedAt: t.mintedAt ?? 0,
        }));
    }
    updateTools(tools, agentsMd) {
        const run = () => this._updateTools(tools, agentsMd);
        const p = this.toolsChain.then(run, run);
        this.toolsChain = p.catch(() => { });
        return p;
    }
    async _updateTools(tools, agentsMd) {
        if (!Array.isArray(tools))
            throw new TypeError("updateTools: tools must be an array");
        if (agentsMd !== undefined && typeof agentsMd !== "string")
            throw new TypeError("updateTools: agentsMd must be a string");
        const defs = tools.map((t) => ({ ...t, method: (t.method ?? "POST").toUpperCase() }));
        for (const t of defs) {
            if (typeof t.handler !== "function")
                throw new TypeError(`updateTools: ${t.method} ${t.path} has no handler`);
        }
        for (;;) {
            if (this.giveUpReconnect)
                throw new Error("updateTools: session closed");
            // Disconnected: wait for the reconnect (whose resume re-sends the
            // current tools), then send the update on the new socket.
            if (!this.connected) {
                await this._waitConnected();
                continue;
            }
            const ws = this.ws;
            // Serve old and new handlers until the relay confirms, so a call routed
            // just after the relay switched still finds its handler.
            const prev = this.toolsByRoute;
            const during = new Map(prev);
            for (const t of defs)
                during.set(`${t.method} ${t.path}`, t.handler);
            this.toolsByRoute = during;
            const id = this._uid();
            this._sendFrame({ type: "update_tools", id, tools: wireTools(defs), ...(agentsMd !== undefined ? { agentsMd } : {}) });
            let reply;
            try {
                reply = await this._awaitReply(id, 10_000);
            }
            catch (e) {
                if (this.toolsByRoute === during)
                    this.toolsByRoute = prev;
                // The socket dropped before the reply. The relay may or may not have
                // applied it, but the resume replaces its tools with ours (the old
                // set), so just send the update again once reconnected.
                if (this.ws !== ws || !this.connected)
                    continue;
                throw e;
            }
            if (!reply.ok) {
                if (this.toolsByRoute === during)
                    this.toolsByRoute = prev;
                const code = reply.error?.code ?? "unknown";
                throw Object.assign(new Error(`update_tools failed: ${code}${reply.error?.message ? ` (${reply.error.message})` : ""}`), { code });
            }
            this.toolDefs = defs;
            this.toolsByRoute = new Map(defs.map((t) => [`${t.method} ${t.path}`, t.handler]));
            if (agentsMd !== undefined)
                this.agentsMd = agentsMd;
            return;
        }
    }
    _waitConnected() {
        if (this.connected)
            return Promise.resolve();
        return new Promise((resolve, reject) => this.connectedWaiters.push({ resolve, reject }));
    }
    _settleConnectedWaiters(err) {
        const waiters = this.connectedWaiters;
        this.connectedWaiters = [];
        for (const w of waiters)
            err ? w.reject(err) : w.resolve();
    }
    // In order, one at a time; read once the app's handler is done with it.
    _takeMessage({ n, by, text, at, ask, reply_to }) {
        const session = this._sessionId;
        this._messageChain = this._messageChain.then(async () => {
            if (session !== this._sessionId || n <= this._lastMessage)
                return;
            // Named in a resume, so the relay knows that this app still has the question.
            if (ask)
                this.runningTasks.add(ask.id);
            try {
                await this.onMessage?.({ n, by, text, at, ...(ask ? { ask } : {}), ...(reply_to ? { reply_to } : {}) });
            }
            catch (e) {
                console.error("[agent-socket] onMessage failed:", e);
            }
            if (session !== this._sessionId)
                return;
            this._lastMessage = n;
            if (this.connected)
                this._sendFrame({ type: "messages_read", n });
        });
    }
    /** `reply_to`: the number of the message this one answers (the person answering a question: the question's `n`). */
    say(text, opts = {}) {
        return this._say(text, { from: opts.from ?? "person", by: opts.by, ...(opts.once ? { once: opts.once } : {}), ...(opts.reply_to ? { reply_to: opts.reply_to } : {}) });
    }
    async _say(text, { by, ...as }) {
        if (!this.onMessage)
            throw new Error("say: connect with onMessage first");
        await this._waitConnected();
        if (!this.messages)
            throw Object.assign(new Error("say: this relay has no messages"), { code: "unsupported" });
        const id = this._uid();
        this._sendFrame({ type: "say", id, text, ...as, ...(by ? { by } : {}) });
        const reply = await this._awaitReply(id, 10_000);
        if (!reply.ok)
            throw Object.assign(new Error(`say failed: ${reply.error?.message ?? "unknown"}`), { code: reply.error?.code });
        return { n: reply.n };
    }
    completeTask(taskId, result) {
        if (typeof taskId !== "string" || taskId.length === 0) {
            throw new Error("completeTask: taskId must be a non-empty string");
        }
        if (this.giveUpReconnect) {
            throw new Error("completeTask: session closed");
        }
        const status = result?.status ?? 200;
        const frame = { type: "task_complete", taskId, status, body: result?.body };
        if (result?.headers && typeof result.headers === "object") {
            frame.headers = result.headers;
        }
        const text = this._frameText(frame);
        if (text === null)
            return;
        this.runningTasks.delete(taskId);
        // Kept until confirmed; while disconnected, sent after the resume.
        this.sentResults.set(taskId, { text, seq: ++this._resultSeq });
        if (!this.connected)
            return;
        try {
            this.ws.send(text);
        }
        catch { }
        this._confirmResults();
    }
    ping() {
        if (!this.connected)
            return;
        if (this.pendingPingId !== null)
            return;
        this._sendPing();
    }
    close() {
        // Not connected (offline, or mid-reconnect): the relay may be holding the
        // session for a resume, so its links still answer. Ask it to end now.
        const endHeld = !this.giveUpReconnect && !this.connected && !!this._resumeSecret && !!this._sessionId;
        this.giveUpReconnect = true;
        this.registered = false;
        this._teardownHeartbeat();
        this._failPending();
        this._settleConnectedWaiters(new Error("session closed"));
        try {
            this.ws?.close(1000, "client closed");
        }
        catch { }
        this.ws = null;
        if (endHeld)
            void endSession({ baseUrl: this.baseUrl, sessionId: this._sessionId, secret: this._resumeSecret });
        this._resumeSecret = null;
        this.pendingRevokes.clear();
    }
    // ── Internals ───────────────────────────────────────────────────────
    _uid() { return Math.random().toString(36).slice(2, 12); }
    _waitOpen(ws) {
        if (ws.readyState === READY_STATE_OPEN)
            return Promise.resolve();
        return new Promise((resolve, reject) => {
            const onOpen = () => { cleanup(); resolve(); };
            const onError = (e) => { cleanup(); reject(e instanceof Error ? e : new Error("ws failed to open")); };
            const onClose = () => onError(null);
            // iOS Safari can leave a socket opened after a suspension in CONNECTING for
            // good, with no event: without this the reconnect would never try again.
            const timer = setTimeout(() => onError(new Error(`ws open timeout after ${WS_OPEN_TIMEOUT_MS}ms`)), WS_OPEN_TIMEOUT_MS);
            const cleanup = () => {
                clearTimeout(timer);
                ws.removeListener("open", onOpen);
                ws.removeListener("error", onError);
                ws.removeListener("close", onClose);
            };
            ws.addListener("open", onOpen);
            ws.addListener("error", onError);
            ws.addListener("close", onClose);
        });
    }
    _installHandlers(ws) {
        ws.addListener("message", (data) => { if (ws === this.ws)
            this._onMessage(String(data)); });
        ws.addListener("close", (...args) => {
            if (ws === this.ws)
                this._onClose(args[0] ?? 1006, args[1] ?? "");
        });
        ws.addListener("error", (_e) => { });
    }
    _onMessage(data) {
        let msg;
        try {
            msg = JSON.parse(data);
        }
        catch {
            return;
        }
        this._lastSeenAt = Date.now();
        this._scheduleNextPing(); // any inbound traffic resets the idle timer
        switch (msg.type) {
            case "tool_call":
                void this._handleToolCall(msg);
                return;
            case "message":
                this._takeMessage(msg);
                return;
            case "heard":
                this._messageChain = this._messageChain.then(() => this.onHeard?.(msg.n)).catch((e) => { console.error("[agent-socket] onHeard failed:", e); });
                return;
            case "ping":
                this._sendFrame({ type: "pong", id: msg.id });
                return;
            case "pong":
                if (msg.id === this.pendingPingId) {
                    this.pendingPingId = null;
                    if (this.heartbeatTimeoutTimer) {
                        clearTimeout(this.heartbeatTimeoutTimer);
                        this.heartbeatTimeoutTimer = null;
                    }
                }
                else if (msg.id === this._confirmId) {
                    // The session object handles frames in order: it had every result sent before this ping.
                    this._confirmId = null;
                    for (const [id, r] of this.sentResults)
                        if (r.seq <= this._confirmCovers)
                            this.sentResults.delete(id);
                    if (this.sentResults.size)
                        this._confirmResults();
                }
                return;
            default: {
                if (typeof msg.id === "string") {
                    const p = this.pendingFrameReplies.get(msg.id);
                    if (p) {
                        this.pendingFrameReplies.delete(msg.id);
                        p.resolve(msg);
                        return;
                    }
                }
                // unmatched — ignore
            }
        }
    }
    async _handleToolCall(msg) {
        // Validate the frame BEFORE building the route. A malformed tool_call
        // (missing/non-string method or path) used to throw here on
        // `.toUpperCase()` — outside the try below — producing an unhandled
        // rejection (the call site is `void this._handleToolCall(msg)`) AND no
        // tool_reply, so the agent's HTTP request hung until the relay's
        // tool_timeout. Reply with an error instead so the agent gets a prompt
        // response for any frame carrying an id.
        if (typeof msg.method !== "string" || typeof msg.path !== "string") {
            if (typeof msg.id === "string") {
                this._sendFrame({
                    type: "tool_reply",
                    id: msg.id,
                    status: 400,
                    body: { error: { code: "bad_tool_call", message: "tool_call requires string method and path" } },
                });
            }
            return;
        }
        const route = `${msg.method.toUpperCase()} ${msg.path}`;
        const handler = route === `GET ${SEAL_KEY_PATH}` ? this._serveSealKey : this.toolsByRoute.get(route);
        if (!handler) {
            this._sendFrame({
                type: "tool_reply",
                id: msg.id,
                status: 404,
                body: { error: { code: "not_found", message: `no handler for ${route}` } },
            });
            return;
        }
        const headers = msg.headers ?? {};
        const ctx = {
            method: msg.method,
            path: msg.path,
            body: msg.body ?? "",
            headers,
            ...(msg.link && typeof msg.link === "object" ? { link: msg.link } : {}),
            say: (text, opts) => this._say(text, { call: msg.id, by: opts?.by }),
            seal: (secret) => sealTo(sealKeyOf(headers), secret),
            unseal: (sealed) => this.sealKeys.unseal(sealed),
        };
        const callId = typeof msg.id === "string" ? msg.id : "";
        if (callId)
            this.runningCalls.add(callId);
        try {
            const result = await handler(ctx);
            const { status, body, taskId, headers } = normalizeResult(result);
            const frame = { type: "tool_reply", id: msg.id, status, body };
            if (status === 202 && typeof taskId === "string" && taskId.length > 0) {
                frame.taskId = taskId;
            }
            if (headers && typeof headers === "object") {
                frame.headers = headers;
            }
            // Completed before its 202 went out (completeTask inside the handler): nothing left running.
            if (frame.taskId && !this.sentResults.has(taskId))
                this.runningTasks.add(taskId);
            this._reply(callId, frame);
        }
        catch (e) {
            if (e instanceof SealError) {
                this._reply(callId, { type: "tool_reply", id: msg.id, status: e.status, body: e.body });
                return;
            }
            // Prefer a duck-typed `.message` over String(e) — handlers that throw
            // plain objects like `{message, code}` (idiomatic in older JS without
            // Error subclasses) otherwise stringify to "[object Object]".
            const eMaybe = e;
            const message = typeof eMaybe?.message === "string"
                ? eMaybe.message
                : (e instanceof Error ? e.message : String(e));
            this._reply(callId, {
                type: "tool_reply",
                id: msg.id,
                status: 500,
                body: { error: { code: "handler_error", message } },
            });
        }
    }
    // GET $BASE/_as_seal_key, which the relay passes to every app: this app's public key.
    _serveSealKey = async () => ({
        status: 200,
        body: await this.sealKeys.publicKey(),
        headers: { "content-type": "text/plain; charset=utf-8" },
    });
    // A handler's reply: sent now, or, while disconnected, held for the resume
    // (a relay-made task may still be waiting on it).
    _reply(callId, frame) {
        this.runningCalls.delete(callId);
        const text = this._frameText(frame);
        if (text === null)
            return;
        if (this.connected) {
            try {
                this.ws.send(text);
            }
            catch { }
        }
        else if (!this.giveUpReconnect && callId)
            this.heldReplies.set(callId, text);
    }
    _onClose(code, reason) {
        this.registered = false;
        this._teardownHeartbeat();
        this._failPending();
        this.ws = null;
        // Another connection resumed this session with our secret, so it's theirs
        // now. Start a fresh session on reconnect rather than taking it back.
        if (code === REPLACED_CLOSE) {
            this._resumeSecret = null;
            this.pendingRevokes.clear();
            this._freshCause = { reason: "replaced", closeCode: REPLACED_CLOSE };
        }
        this._disconnected(reason || "ws closed", code);
    }
    // The single reconnect path: after a drop and after each failed attempt.
    _disconnected(reason, code) {
        if (this.giveUpReconnect)
            return;
        this.attempt += 1;
        let resolved = false;
        const reconnect = () => {
            if (resolved)
                return;
            resolved = true;
            // Re-check giveUpReconnect at fire-time. A consumer's onDisconnect can
            // schedule reconnect() via setTimeout (e.g. exponentialBackoff). If the
            // app calls session.close() during that delay, the timer still fires —
            // without this check it would open a brand-new WS on a closed session.
            if (this.giveUpReconnect)
                return;
            void this._reconnectAndRemint();
        };
        const giveUp = () => {
            if (resolved)
                return;
            resolved = true;
            this.giveUpReconnect = true;
            this._settleConnectedWaiters(new Error("session closed"));
        };
        void this.onDisconnect({ reason, ...(code !== undefined ? { code } : {}), attempt: this.attempt, reconnect, giveUp });
    }
    async _reconnectAndRemint() {
        const priorSessionId = this._sessionId;
        const lastSeenAt = this._lastSeenAt; // a successful handshake resets it
        let resumed;
        try {
            ({ resumed } = await this._connectAndRegister());
        }
        catch (e) {
            const code = e?.closeCode;
            this._disconnected(e instanceof Error ? e.message : "reconnect failed", typeof code === "number" ? code : undefined);
            return;
        }
        this.attempt = 0;
        const offlineMs = Math.max(0, Date.now() - lastSeenAt);
        const cause = this._freshCause;
        this._freshCause = null;
        // A resume keeps every token. A fresh session doesn't: re-mint the ones
        // still in myTokens (revoke removes them) under the new session-id. A
        // resume can still find stale ones when an earlier re-mint was cut short.
        const tokensRemapped = new Map();
        if (!resumed && !this.autoReconnect)
            this.myTokens.clear();
        for (const old of Array.from(this.myTokens.values())) {
            if (old.sessionId === this._sessionId || !this.myTokens.has(old.token))
                continue;
            let fresh;
            try {
                fresh = await this.mintAgentToken({ label: old.label });
            }
            catch {
                if (!this.connected)
                    break; // dropped again; the next reconnect retries the rest
                this.myTokens.delete(old.token);
                continue;
            }
            if (!this.myTokens.delete(old.token)) {
                void this.revokeAgentToken(fresh.token).catch(() => { }); // revoked while re-minting
                continue;
            }
            tokensRemapped.set(old.url, fresh.url);
        }
        if ((priorSessionId !== this._sessionId || tokensRemapped.size > 0) && this.onSessionChanged) {
            const sessionChanged = priorSessionId !== this._sessionId;
            void this.onSessionChanged({
                priorSessionId,
                sessionId: this._sessionId,
                tokensRemapped,
                reason: sessionChanged ? cause?.reason ?? "resume_refused" : "remint",
                ...(sessionChanged && cause?.closeCode !== undefined ? { closeCode: cause.closeCode } : {}),
                offlineMs,
            });
        }
        if (this.onReconnect)
            void this.onReconnect({ sessionId: this._sessionId, resumed });
    }
    _failPending() {
        for (const p of this.pendingFrameReplies.values())
            p.reject(new Error("ws closed"));
        this.pendingFrameReplies.clear();
    }
    _sendFrame(frame) {
        if (!this.ws)
            return;
        const text = this._frameText(frame);
        if (text !== null)
            try {
                this.ws.send(text);
            }
            catch { }
    }
    // A frame as sent, or null if it can't be serialized.
    _frameText(frame) {
        let text;
        try {
            text = JSON.stringify(frame);
        }
        catch {
            return null;
        }
        // Every reply and task result, success or error, fits the relay's limits
        // (see fitResult); serialized once, re-serialized only when replaced.
        const f = frame;
        if (f && (f.type === "tool_reply" || f.type === "task_complete")) {
            const fitted = fitResult(f, f.type === "tool_reply" ? "reply" : "task", text);
            if (fitted)
                text = JSON.stringify(fitted);
        }
        return text;
    }
    // A ping the session object answers itself (not the runtime's heartbeat
    // answer, which comes without it): it handles frames in order, so its pong
    // confirms every result sent before. Only after a result, so it rarely
    // wakes the object.
    _confirmResults() {
        if (this._confirmId !== null || !this.ws || this.ws.readyState !== READY_STATE_OPEN)
            return;
        this._confirmCovers = this._resultSeq;
        this._confirmId = `as_done_${this._resultSeq}`;
        try {
            this.ws.send(JSON.stringify({ type: "ping", id: this._confirmId }));
        }
        catch { }
    }
    _waitForRegisterReply(ws, timeoutMs) {
        return new Promise((resolve, reject) => {
            const done = (err, msg) => {
                clearTimeout(timer);
                ws.removeListener("message", onMessage);
                ws.removeListener("close", onClose);
                err ? reject(err) : resolve(msg);
            };
            const onMessage = (data) => {
                let msg;
                try {
                    msg = JSON.parse(String(data));
                }
                catch {
                    return;
                }
                if (msg.type === "register_reply")
                    done(null, msg);
            };
            const onClose = (...args) => {
                const closeCode = args[0] ?? 1006;
                // The relay's reason, e.g. "too many sessions: … per address" (close 4429).
                const reason = args[1] == null ? "" : String(args[1]);
                done(Object.assign(new Error(`ws closed before register_reply (${closeCode}${reason ? `: ${reason}` : ""})`), { closeCode }));
            };
            const timer = setTimeout(() => done(new Error(`register_reply timeout after ${timeoutMs}ms`)), timeoutMs);
            ws.addListener("message", onMessage);
            ws.addListener("close", onClose);
        });
    }
    _awaitReply(id, timeoutMs) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pendingFrameReplies.delete(id);
                reject(new Error(`awaitReply(${id}) timeout after ${timeoutMs}ms`));
            }, timeoutMs);
            this.pendingFrameReplies.set(id, {
                resolve: (v) => { clearTimeout(timer); resolve(v); },
                reject: (e) => { clearTimeout(timer); reject(e); },
            });
        });
    }
    _rewriteUrl(url) {
        return url.replace(/^__BASE__/, this.baseUrl);
    }
    _scheduleNextPing() {
        if (this.heartbeatPingTimer)
            clearTimeout(this.heartbeatPingTimer);
        this.heartbeatPingTimer = setTimeout(() => this._sendPing(), this.heartbeatIntervalMs);
    }
    _sendPing() {
        if (!this.ws || this.ws.readyState !== READY_STATE_OPEN)
            return;
        // A fixed frame, so the relay's runtime can answer it without waking a
        // hibernated session (see heartbeat.ts).
        this.pendingPingId = HEARTBEAT_ID;
        try {
            this.ws.send(HEARTBEAT_PING);
        }
        catch { }
        if (this.heartbeatTimeoutTimer)
            clearTimeout(this.heartbeatTimeoutTimer);
        this.heartbeatTimeoutTimer = setTimeout(() => {
            // No pong in window — close as dead.
            try {
                this.ws?.close(1011, "dead heartbeat");
            }
            catch { }
        }, this.heartbeatTimeoutMs);
    }
    _teardownHeartbeat() {
        if (this.heartbeatPingTimer) {
            clearTimeout(this.heartbeatPingTimer);
            this.heartbeatPingTimer = null;
        }
        if (this.heartbeatTimeoutTimer) {
            clearTimeout(this.heartbeatTimeoutTimer);
            this.heartbeatTimeoutTimer = null;
        }
        this.pendingPingId = null;
        this._confirmId = null;
    }
}
function wireTools(defs) {
    return defs.map((t) => ({
        method: t.method,
        path: t.path,
        description: t.description,
        ...(t.input_schema !== undefined ? { input_schema: t.input_schema } : {}),
    }));
}
