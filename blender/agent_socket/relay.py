# The app side of the agent-socket protocol (docs/protocol.md), like the
# SDK's sdk/src/session.ts: register, mint one link, the exact heartbeat
# frame every 25 s, resume with the resume secret after a drop (capped
# backoff, never gives up), a fresh session and a new link when the resume
# is refused, and Stop that ends the session so the link dies at once.
#
# Everything here runs on one background thread and never touches bpy. Tool
# calls go to the main thread through `inbox`; the main thread answers them
# with `reply()`. A call that isn't answered within HOLD_S becomes an async
# task (202 + taskId) from this thread, so a busy Blender (a dialog waiting
# for the user, a render) never runs into the relay's 30 s sync timeout.

import json
import os
import queue
import random
import secrets
import threading
import time

from .ws import WebSocket, WsClosed, HandshakeError

HEARTBEAT = '{"type":"ping","id":"as_hb"}'  # byte for byte; see protocol.md "Liveness"
HEARTBEAT_ID = "as_hb"


def _env_s(name, default_s):
    v = os.environ.get(name)
    try:
        return float(v) / 1000.0 if v else default_s
    except ValueError:
        return default_s


# Tests against a local relay set shorter windows (harness/scenarios/66-blender.mjs).
HEARTBEAT_S = _env_s("AGENT_SOCKET_BLENDER_HEARTBEAT_MS", 25.0)
HOLD_S = _env_s("AGENT_SOCKET_BLENDER_HOLD_MS", 25.0)  # under the relay's 30 s sync limit
DEAD_S = max(2 * HEARTBEAT_S, 10.0)                     # no pong this long after a ping: reconnect

# Reply limits (protocol.md "Limits"): a tool_reply frame must stay under
# 4,194,304 characters or the relay ends the whole session; an async result
# is dropped above 64 KiB of UTF-8 JSON.
SYNC_LIMIT = 3 * 1024 * 1024
TASK_LIMIT = 60 * 1024

RESUME_REFUSED = 4401
REPLACED = 4410


def json_size(body):
    return len(json.dumps(body, ensure_ascii=False).encode("utf-8", "replace"))


class ResumeRefused(Exception):
    pass


class Call:
    """One tool call from the agent. `state`: pending (on its way to the main
    thread), replying (the main thread is building the answer), async (the
    agent got 202 + task_id), done, or dropped (the relay link dropped while
    the agent waited synchronously, or the session ended: nobody will read
    an answer, so nothing is done for it)."""

    def __init__(self, frame, gen):
        self.id = frame.get("id")
        self.method = str(frame.get("method") or "").upper()
        self.path = str(frame.get("path") or "")
        self.body = frame.get("body") if isinstance(frame.get("body"), str) else ""
        self.headers = frame.get("headers") if isinstance(frame.get("headers"), dict) else {}
        self.received = time.monotonic()
        self.gen = gen
        self.state = "pending"
        self.task_id = None
        self.acked = False      # the 202 that made it async went out on the socket


class Link:
    def __init__(self, base_url, app_id, agents_md, description, tools, label, version):
        self.base_url = base_url.rstrip("/")
        self.app_id = app_id
        self.agents_md = agents_md
        self.description = description
        self.tools = tools
        self.label = label
        self.version = version
        self.inbox = queue.Queue()          # Calls, for the main thread
        self._out = queue.Queue()           # frames to send, as JSON text
        self._lock = threading.Lock()
        self._calls = {}                    # id -> Call
        self._answered = []                 # (task_id, frame text), resent after a resume
        self._stop = threading.Event()
        self._thread = None
        self._ws = None
        self.gen = 0                        # +1 per live connection
        # Read by the main thread:
        self.state = "connecting"           # connecting | connected | reconnecting | stopped | failed
        self.session_id = None
        self.secret = None
        self.url = None
        self.url_changed = False            # a refused resume gave a new link
        self.error = None
        self.end_reason = None              # why the link died: stopped, ended
        self.stopped_cleanly = None         # the relay confirmed the end

    # ── main-thread API ──────────────────────────────────────────────
    def start(self):
        self._thread = threading.Thread(target=self._run, name="agent-socket-relay", daemon=True)
        self._thread.start()

    def stop(self):
        """End the session (the link dies at once). Returns immediately; the
        relay thread closes with 1000, or sends `end` if it is offline."""
        self.end_reason = self.end_reason or "stopped"
        self._stop.set()

    def join(self, timeout):
        if self._thread:
            self._thread.join(timeout)

    @property
    def alive(self):
        return self._thread is not None and self._thread.is_alive()

    def reply(self, call, build):
        """Answer a call. `build(limit_bytes)` returns (status, body, headers)
        with the body's JSON within `limit_bytes`: the sync frame cap, or the
        async task cap when the agent already got a 202. Returns False when
        the call was dropped (nobody waits for it)."""
        with self._lock:
            if call.state == "pending":
                call.state = "replying"
                limit = SYNC_LIMIT
            elif call.state == "async":
                limit = TASK_LIMIT
            else:
                return False
        try:
            status, body, headers = build(limit)
        except Exception as e:  # noqa: BLE001 - the agent must get an answer either way
            status, body, headers = 500, {"error": {"code": "handler_error", "message": f"{type(e).__name__}: {e}"[:2000]}}, None
        with self._lock:
            if call.state == "replying":
                frame = {"type": "tool_reply", "id": call.id, "status": status, "body": body}
                if headers:
                    frame["headers"] = headers
                call.state = "done"
                self._calls.pop(call.id, None)
                if call.gen == self.gen:
                    self._out.put(json.dumps(frame))
                return True
            if call.state == "async":
                if json_size(body) > TASK_LIMIT:
                    status, body = 500, {"error": {"code": "result_too_large", "message": "The result didn't fit the relay's 64 KiB limit for async results."}}
                frame = {"type": "task_complete", "taskId": call.task_id, "status": status, "body": body}
                if headers:
                    frame["headers"] = headers
                text = json.dumps(frame)
                call.state = "done"
                self._calls.pop(call.id, None)
                self._answered.append((call.task_id, text))
                del self._answered[:-100]
                # Offline: sent after the resume (see _resend_answers).
                if self.state == "connected":
                    self._out.put(text)
                return True
            return False

    def is_dropped(self, call):
        return call.state == "dropped"

    # ── the relay thread ─────────────────────────────────────────────
    def _ws_url(self, resume):
        base = self.base_url.replace("https://", "wss://", 1).replace("http://", "ws://", 1)
        return base + "/v1/_ws" + (f"?session={self.session_id}" if resume else "")

    def _registration(self):
        return {"appId": self.app_id, "agentsMd": self.agents_md, "appDescription": self.description, "tools": self.tools}

    def _run(self):
        attempt = 0
        ever_connected = False
        while not self._stop.is_set():
            try:
                self._connect()
                ever_connected = True
                attempt = 0
                self._serve()
            except ResumeRefused:
                continue  # register a fresh session right away
            except (OSError, WsClosed, HandshakeError, ValueError, RuntimeError) as e:
                if self._stop.is_set():
                    break
                if isinstance(e, WsClosed) and e.code == REPLACED:
                    # Another connection resumed this session with our secret,
                    # so it is theirs now: start a fresh one, like the SDK.
                    self._session_gone()
                self.error = str(e)
                if not ever_connected:
                    # The first Connect failed: tell the user, don't retry forever.
                    self.state = "failed"
                    return
            finally:
                self._drop_sync_calls()
            if self._stop.is_set():
                break
            self.state = "reconnecting"
            attempt += 1
            delay = min(30.0, 1.0 * 2 ** (attempt - 1))
            self._stop.wait(max(0.0, delay + random.uniform(-0.25, 0.25) * delay))
        self._finish()

    def _connect(self):
        resume = bool(self.session_id and self.secret)
        ws = WebSocket(self._ws_url(resume), user_agent=f"agent-socket-blender/{self.version}")
        try:
            reg = self._registration()
            frame = {"type": "resume", "sessionId": self.session_id, "secret": self.secret, **reg} if resume else {"type": "register", **reg}
            ws.send_text(json.dumps(frame))
            reply = self._await(ws, lambda m: m.get("type") == "register_reply", 10.0)
            if not reply.get("ok"):
                code = (reply.get("error") or {}).get("code", "unknown")
                if resume and code == "resume_failed":
                    raise ResumeRefused()
                raise RuntimeError(f"register failed: {code}")
            fresh = not resume
            self.session_id = reply.get("sessionId")
            self.secret = reply.get("resumeSecret") if isinstance(reply.get("resumeSecret"), str) else None
            if fresh:
                ws.send_text(json.dumps({"type": "mint_agent_token", "id": "mint", "label": self.label}))
                m = self._await(ws, lambda m: m.get("id") == "mint", 10.0)
                if not m.get("ok"):
                    raise RuntimeError(f"mint failed: {(m.get('error') or {}).get('code', 'unknown')}")
                url = str(m.get("url", "")).replace("__BASE__", self.base_url, 1)
                if self.url and url != self.url:
                    self.url_changed = True
                self.url = url
        except ResumeRefused:
            ws.close(4000, "resume refused")
            self._session_gone()
            raise
        except WsClosed as e:
            ws.close(4000, "handshake failed")
            if resume and e.code == RESUME_REFUSED:
                self._session_gone()
                raise ResumeRefused()
            raise
        except BaseException:
            # A fresh session that registered but couldn't mint has no link:
            # end it (1000) rather than leave it held for a resume.
            ws.close(1000 if not resume and self.session_id and self.url is None else 4000, "handshake failed")
            raise
        with self._lock:
            self.gen += 1
            self._ws = ws
            self.state = "connected"
            self.error = None
        if not fresh:
            self._resend_answers()

    def _await(self, ws, match, timeout):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            if self._stop.is_set():
                raise WsClosed(1000, "stopped")
            for text in ws.recv(0.1):
                try:
                    m = json.loads(text)
                except ValueError:
                    continue
                if isinstance(m, dict) and match(m):
                    return m
        raise WsClosed(1006, "no reply from the relay")

    def _session_gone(self):
        # The relay refused the resume: the session (and its tasks and link)
        # ended. Waiting async calls can't be answered any more.
        self.secret = None
        with self._lock:
            for c in list(self._calls.values()):
                c.state = "dropped"
            self._calls.clear()
            self._answered.clear()

    def _drop_sync_calls(self):
        # The agent's sync calls on the lost socket already failed with 503
        # (and were told to retry): drop them. Async ones survive a resume.
        with self._lock:
            self._ws = None
            if self.state == "connected":
                self.state = "reconnecting"
            for cid, c in list(self._calls.items()):
                # An async call whose 202 never left this socket is one the
                # agent was told to retry: keeping it would run it twice.
                if c.state in ("pending", "replying") or (c.state == "async" and not c.acked):
                    c.state = "dropped"
                    del self._calls[cid]
            # Frames queued for the dead socket: answers are resent from
            # _answered, sync replies have nobody to go to.
            while True:
                try:
                    self._out.get_nowait()
                except queue.Empty:
                    break

    def _resend_answers(self):
        with self._lock:
            for _, text in self._answered:
                self._out.put(text)

    def _serve(self):
        ws = self._ws
        next_ping = time.monotonic() + HEARTBEAT_S
        ping_sent_at = None
        while not self._stop.is_set():
            while True:
                try:
                    text = self._out.get_nowait()
                except queue.Empty:
                    break
                ws.send_text(text)
            now = time.monotonic()
            if now >= next_ping:
                ws.send_text(HEARTBEAT)
                next_ping = now + HEARTBEAT_S
                if ping_sent_at is None:
                    ping_sent_at = now
            if ping_sent_at is not None and now - ping_sent_at > DEAD_S:
                ws.close(4000, "dead heartbeat")
                raise WsClosed(1006, "no heartbeat answer from the relay")
            self._promote(ws, now)
            for text in ws.recv(0.05):
                try:
                    m = json.loads(text)
                except ValueError:
                    continue
                if not isinstance(m, dict):
                    continue
                t = m.get("type")
                if t == "tool_call" and isinstance(m.get("id"), str):
                    call = Call(m, self.gen)
                    with self._lock:
                        self._calls[call.id] = call
                    self.inbox.put(call)
                elif t == "ping":
                    ws.send_text(json.dumps({"type": "pong", "id": m.get("id")}))
                elif t == "pong" and m.get("id") == HEARTBEAT_ID:
                    ping_sent_at = None
        # Stop pressed while connected: close with 1000, which ends the
        # session at once, and wait for the relay to confirm.
        self.stopped_cleanly = ws.close(1000, "stopped", wait=2.0)
        self._ws = None

    def _promote(self, ws, now):
        # Calls not answered within HOLD_S: the agent gets 202 + a task id
        # now, and the answer later as task_complete. The 202 is sent here,
        # not queued, so `acked` says whether the agent really has the task.
        promoted = []
        with self._lock:
            for c in self._calls.values():
                if c.state == "pending" and now - c.received >= HOLD_S:
                    c.state = "async"
                    c.task_id = "bl_" + secrets.token_urlsafe(12)
                    promoted.append(c)
        for c in promoted:
            ws.send_text(json.dumps({"type": "tool_reply", "id": c.id, "status": 202, "taskId": c.task_id, "body": {"taskId": c.task_id}}))
            c.acked = True

    def _finish(self):
        # Always also send `end` with the secret: it ends a session held for
        # a resume (Stop while offline), and makes sure the link dies even if
        # the 1000 close didn't reach the relay as one. After a clean close the
        # relay just refuses it (the session is already gone). One manual UI
        # run saw the relay hold a session after Stop; this covers that.
        if self.session_id and self.secret:
            ended = end_session(self.base_url, self.session_id, self.secret, self.version)
            self.stopped_cleanly = bool(self.stopped_cleanly or ended)
        with self._lock:
            for c in self._calls.values():
                c.state = "dropped"
            self._calls.clear()
        self.secret = None
        self.state = "stopped"


def end_session(base_url, session_id, secret, version="0"):
    """Send `end` on a fresh ?session= socket. True when the relay confirmed."""
    base = base_url.rstrip("/").replace("https://", "wss://", 1).replace("http://", "ws://", 1)
    try:
        ws = WebSocket(f"{base}/v1/_ws?session={session_id}", timeout=10.0, user_agent=f"agent-socket-blender/{version}")
    except (OSError, HandshakeError, ValueError):
        return False
    ok = False
    try:
        ws.send_text(json.dumps({"type": "end", "sessionId": session_id, "secret": secret}))
        end = time.monotonic() + 10.0
        while time.monotonic() < end and not ok:
            for text in ws.recv(0.2):
                try:
                    ok = json.loads(text).get("ok") is True
                except (ValueError, AttributeError):
                    pass
                end = 0
    except (OSError, WsClosed):
        pass
    finally:
        ws.close(1000, "session ended")
    return ok
