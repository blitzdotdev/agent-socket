# The session as Blender sees it: Connect, Stop, and tick(), which runs on
# the main thread (from bpy.app.timers) and does every piece of bpy work the
# agent's calls need. The relay thread (relay.py) only queues calls.

import json
import os
import platform
import time
import traceback

import bpy

from . import relay, scripts, tools
from .ws import tls_context

APP_ID = "agent-socket-blender"
DESCRIPTION = "The user's open Blender: read the scene, take screenshots, render, and run Python scripts the user approves."
HERE = os.path.dirname(os.path.abspath(__file__))


def _read_version():
    try:
        import tomllib
        with open(os.path.join(HERE, "blender_manifest.toml"), "rb") as f:
            return tomllib.load(f)["version"]
    except Exception:
        return "0"


VERSION = _read_version()
with open(os.path.join(HERE, "agents.md"), encoding="utf-8") as _f:
    AGENTS_MD = _f.read()

_obj = {"type": "object"}
TOOLS = [
    {"method": "GET", "path": "/info",
     "description": "Runs without asking. Blender version, the open file, scene, mode, active and selected objects, render engine, whether scripts are on \"Allow for this session\", and when the session ends."},
    {"method": "GET", "path": "/scene",
     "description": "Runs without asking. The scene: objects (name, type, transform, dimensions, parent, collections, modifiers, materials; up to 300), the collection tree, cameras, lights, frame range, render settings and units."},
    {"method": "POST", "path": "/object",
     "description": "Runs without asking. One object in detail: transform and world bounds, mesh stats (also after modifiers), modifiers with their settings, materials with a node summary, constraints, custom properties.",
     "input_schema": {**_obj, "properties": {"name": {"type": "string"}}, "required": ["name"]}},
    {"method": "POST", "path": "/screenshot",
     "description": "Runs without asking. A screenshot of the 3D viewport (default) or the whole Blender window, as a JPEG data URL in `data_url`. Needs Blender's window (not background mode).",
     "input_schema": {**_obj, "properties": {"area": {"enum": ["viewport", "window"]}, "max_size": {"type": "integer", "minimum": 64, "maximum": 4096}}}},
    {"method": "POST", "path": "/render",
     "description": "Runs without asking. Render the scene as a JPEG data URL in `data_url`: kind \"viewport\" (fast, what the viewport shows) or \"final\" (the render engine through the scene camera, scaled so the long side is at most max_size, default 512). A slow final render answers 202 with a task.",
     "input_schema": {**_obj, "properties": {"kind": {"enum": ["viewport", "final"]}, "max_size": {"type": "integer", "minimum": 64, "maximum": 4096}}, "required": ["kind"]}},
    {"method": "POST", "path": "/python",
     "description": "Asks the person, then runs a Python script in Blender. JSON {code, note} (or the code as a text/plain body with the reason in an x-note header). Answers within ~25 s, else 202 with a taskId to poll. The result: status (done, error), stdout, stderr, result (if the script set `result`), traceback, and whether the user edited the script (then `ran` is what ran). A refusal is 403 denied_by_user, with the user's note; a script that never ran is 409 withdrawn.",
     "input_schema": {**_obj, "properties": {"code": {"type": "string"}, "note": {"type": "string"}}, "required": ["code", "note"]}},
]


class State:
    def __init__(self):
        self.link = None
        self.started = None
        self.ends_at = None
        self.last_action = None
        self.copied_url = None
        self.message = ""        # one line for the top bar (an error, "link copied")
        self.message_at = 0.0
        self.last_redraw = 0.0
        self.dialog_n = None     # the script the review dialog was opened for
        self.last_sig = None     # what the top bar showed last; a change redraws it at once
        self.review_n = None     # the script the review popup shows


state = State()
show_dialog = None  # set by __init__: show the review dialog for a script


def prefs():
    addon = bpy.context.preferences.addons.get(__package__)
    return addon.preferences if addon else None


def _say(msg):
    state.message = msg
    state.message_at = time.time()


def status():
    L = state.link
    if L is None:
        return {"state": "idle", "message": state.message}
    s = L.state
    if s in ("stopped",):
        s = "idle"
    return {
        "state": s,
        "url": L.url,
        "url_changed": L.url_changed,
        "error": L.error,
        "last_action_ago": None if state.last_action is None else int(time.time() - state.last_action),
        "waiting": [x.n for x in scripts.waiting()],
        "allow_session": scripts.allow_session,
        "ends_at": state.ends_at,
        "message": state.message,
    }


def connect(relay_url=None, minutes=None):
    """What the Connect button does. Returns False if a session is running
    or Blender's "Allow Online Access" is off (then the top bar says so)."""
    if state.link is not None and state.link.state not in ("stopped", "failed"):
        return False
    if not bpy.app.online_access:
        _say("Turn on Allow Online Access (Preferences → System → Network) to connect.")
        return False
    p = prefs()
    relay_url = (relay_url or (p.relay_url if p else "") or "https://agentsocket.dev").strip().rstrip("/")
    minutes = minutes if minutes is not None else (p.session_minutes if p else 60)
    scripts.reset()
    state.link = relay.Link(relay_url, APP_ID, AGENTS_MD, DESCRIPTION, TOOLS,
                            label=f"blender {platform.node()}"[:200], version=VERSION)
    state.started = time.time()
    state.ends_at = state.started + minutes * 60 if minutes and minutes > 0 else None
    state.last_action = None
    state.copied_url = None
    state.dialog_n = None
    _say("Connecting…")
    state.link.start()
    if not bpy.app.background and not bpy.app.timers.is_registered(tick):
        bpy.app.timers.register(tick, first_interval=0.05, persistent=True)
    return True


def stop(why="stopped"):
    """What the Stop button does: the link dies at once."""
    L = state.link
    if L is None or L.state in ("stopped", "failed"):
        return False
    for s in scripts.withdraw_all("The user ended the session."):
        s.replied = True  # the session is ending; nobody can read an answer
    L.stop()
    _say("Time's up: the session ended and the link no longer works." if why == "timer" else "Session ended. The link no longer works.")
    return True


def wait_stopped(timeout=5.0):
    if state.link:
        state.link.join(timeout)
        return not state.link.alive
    return True


# What is copied: a short prompt, then the link, as in the Chrome extension, the iPhone app and the shell. A chat
# that can't open the link still learns what it is and how to reach it.
def copy_text(url):
    return "Access my Blender through this link (curl or agentsocket.dev MCP) " + url


def copy_link():
    L = state.link
    if L and L.url:
        try:
            bpy.context.window_manager.clipboard = copy_text(L.url)
        except Exception:
            return False
        state.copied_url = L.url
        return True
    return False


# ── tool calls ──────────────────────────────────────────────────────────
def _error(status, code, message):
    return status, {"error": {"code": code, "message": message}}, None


def _json_body(call):
    if not call.body.strip():
        return {}
    try:
        v = json.loads(call.body)
    except ValueError:
        raise tools.ToolError(400, "bad_input", "the body is not valid JSON")
    if not isinstance(v, dict):
        raise tools.ToolError(400, "bad_input", "the JSON body must be an object")
    return v


def _reply_json(call, status, body):
    def build(limit):
        if relay.json_size(body) > limit:
            return _error(500, "result_too_large", f"the answer is over the relay's limit for this reply ({limit // 1024} KiB). This happens when Blender was busy and the call went async; call again.")
        return status, body, None
    state.link.reply(call, build)


def _reply_image(call, img):
    def build(limit):
        try:
            return 200, img.body(limit), None
        except tools.ToolError as e:
            return _error(e.status, e.code, str(e))
    if not state.link.reply(call, build):
        tools._unlink(img.png)


def _info_extra():
    return {
        "scripts": "allow for this session" if scripts.allow_session else "ask",
        "scripts_waiting": [s.n for s in scripts.waiting()],
        "session_ends_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(state.ends_at)) if state.ends_at else None,
        "client": f"agent-socket-blender {VERSION}",
    }


def handle(call):
    state.last_action = time.time()
    route = f"{call.method} {call.path}"
    try:
        if route == "GET /info":
            return _reply_json(call, 200, tools.info(_info_extra()))
        if route == "GET /scene":
            return _reply_json(call, 200, tools.scene())
        if route == "POST /object":
            name = _json_body(call).get("name")
            if not isinstance(name, str) or not name:
                raise tools.ToolError(400, "bad_input", 'send {"name": "<object name>"}')
            return _reply_json(call, 200, tools.object_detail(name))
        if route == "POST /screenshot":
            b = _json_body(call)
            return _reply_image(call, tools.screenshot(b.get("area"), b.get("max_size")))
        if route == "POST /render":
            b = _json_body(call)
            return _reply_image(call, tools.render(b.get("kind"), b.get("max_size")))
        if route == "POST /python":
            code, why, err = scripts.parse(call.body, call.headers)
            if err:
                raise tools.ToolError(400, "bad_input", err)
            scripts.submit(call, code, why)
            return  # answered when the user decides (tick)
        state.link.reply(call, lambda limit: _error(404, "not_found", f"no tool {route}; see tools.json"))
    except tools.ToolError as e:
        state.link.reply(call, lambda limit, e=e: _error(e.status, e.code, str(e)))
    except Exception as e:
        tb = traceback.format_exc(limit=4)[-2000:]
        print(f"agent-socket: {route} failed:\n{tb}")
        state.link.reply(call, lambda limit, e=e: _error(500, "handler_error", f"{type(e).__name__}: {e}"))


def _refusal(s, status, code, message):
    error = {"code": code, "message": message, "script": s.text_name}
    if s.state == "refused" and s.note:
        error["note"] = s.note
    return lambda limit: (status, {"error": error}, None)


def _answer_scripts():
    for s in scripts.withdraw_dropped():
        _say(f"{s.text_name} withdrawn: the AI's link dropped while it waited.")
    for s in scripts.to_answer():
        if s.state == "approved":
            if s.call.state == "dropped":
                s.state = "withdrawn"
                s.replied = True
                continue
            r = scripts.run(s)
            _say(f"{s.text_name}: {r['status'] if r else s.note}")
        if s.state == "refused":
            r = _refusal(s, 403, "denied_by_user", "The user refused this script, so it didn't run. Don't send it again" + ("; `note` has their words." if s.note else "."))
        elif s.state == "withdrawn":
            r = _refusal(s, 409, "withdrawn", f"The script didn't run: {s.note or 'the connection dropped while it waited'}. Send it again if it's still needed.")
        s.replied = True
        state.link.reply(s.call, r if callable(r) else lambda limit, r=r: (200, scripts.fit(r, min(limit, relay.TASK_LIMIT)), None))
        state.last_action = time.time()
    scripts.forget_old()


def tick():
    """One main-thread step; bpy.app.timers calls it every 0.1 s while a
    session runs (a background-mode test driver calls it in its loop)."""
    L = state.link
    if L is None:
        return None
    try:
        for _ in range(20):
            try:
                call = L.inbox.get_nowait()
            except Exception:
                break
            if call.state == "dropped":
                continue
            handle(call)
        _answer_scripts()
        # One dialog at a time: the oldest waiting script, and the next one
        # once it's decided. A dialog closed without an answer isn't shown
        # again; the top bar's "Review" button brings it back.
        waiting = scripts.waiting()
        if not waiting:
            state.dialog_n = None
        elif state.dialog_n not in [s.n for s in waiting]:
            state.dialog_n = waiting[0].n
            if show_dialog:
                show_dialog(waiting[0])
        if L.url and state.copied_url is None:
            if copy_link():
                _say("Link copied. Paste it into your AI's chat.")
        if L.url_changed and state.copied_url != L.url:
            copy_link()
            _say("The link changed (the old session ended). The new link is copied: paste it into the AI's chat.")
        if L.state == "failed":
            _say(f"Couldn't connect to {L.base_url}: {L.error}")
            state.link = None
            _redraw(force=True)
            return None
        if state.ends_at and time.time() >= state.ends_at and L.state not in ("stopped",):
            stop("timer")
        if L.state == "stopped" and not L.alive:
            state.link = None
            _redraw(force=True)
            return None
    except Exception:
        print("agent-socket: tick failed\n" + traceback.format_exc())
    st = status()
    sig = (st["state"], st.get("url"), tuple(st.get("waiting") or ()), st.get("allow_session"), st.get("url_changed"))
    _redraw(force=sig != state.last_sig)
    state.last_sig = sig
    return 0.1


# The top bar is one of a window's global areas, which aren't in
# screen.areas, so tag_redraw can't reach it that way. draw_topbar keeps the
# region it draws in here (the same approach as Blender's extensions add-on
# for its status bar notice), and _redraw tags it.
topbar_regions = set()  # (window, area, region)


def _region_exists(window, area, region):
    # A freed region must not be touched. A context override checks that the
    # window is open, the area is one of its areas (global ones included)
    # and the region is in that area. Without the area, the check looks only
    # in screen.areas, where the top bar never is.
    try:
        with bpy.context.temp_override(window=window, area=area, region=region):
            return True
    except (TypeError, ReferenceError):
        return False


def _redraw(force=False):
    now = time.time()
    if not force and now - state.last_redraw < 1.0:
        return
    state.last_redraw = now
    for entry in list(topbar_regions):
        if not _region_exists(*entry):
            topbar_regions.discard(entry)
            continue
        entry[2].tag_redraw()
    wm = bpy.context.window_manager
    for w in (wm.windows if wm else []):
        for a in w.screen.areas:
            if a.type == "TEXT_EDITOR":
                a.tag_redraw()


def on_file_loaded():
    # Another .blend replaced the scene (and the scripts' Text datablocks).
    for s in scripts.withdraw_all("the user opened another file in Blender"):
        pass


def tls_source():
    return tls_context()[1]
