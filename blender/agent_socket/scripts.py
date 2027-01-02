# /python: an agent's script waits in Blender for the user. It goes into a
# Text datablock ("Agent script 3"); the user runs it, refuses it with a
# note, or allows scripts for the rest of the session. Run executes the
# Text's current content, so the user can edit it first (reported back).
#
# The only way a script gets approved is decide(), called by the Run /
# Refuse / Allow buttons (and, in background-mode tests, by a driver script
# running inside Blender). No tool reaches it: nothing the agent sends runs
# before a person says so.

import io
import json
import linecache
import re
import sys
import time
import traceback

import bpy

MAX_CODE = 200_000
OUT_HEAD = OUT_TAIL = 20 * 1024
# Shown in the dialog as \u{...}: control, bidi and zero-width characters
# could make what you read differ from what runs.
HIDDEN = re.compile("[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏ -‮⁠-⁯﻿]")


def escape_hidden(s):
    return HIDDEN.sub(lambda m: "\\u{%x}" % ord(m.group(0)), s)


class Script:
    def __init__(self, n, call, code, why):
        self.n = n
        self.call = call
        self.code = code
        self.why = why
        self.text_name = f"Agent script {n}"
        self.state = "waiting"      # waiting | approved | done | refused | withdrawn
        self.note = ""
        self.hidden_chars = bool(HIDDEN.search(code) or HIDDEN.search(why))
        self.received = time.time()
        self.replied = False        # its answer went to the agent (or nobody waits)


_scripts = {}          # n -> Script, waiting or approved
_count = 0
allow_session = False  # "Allow for this session": scripts run without asking


def reset():
    global _count, allow_session
    _scripts.clear()
    _count = 0
    allow_session = False


def waiting():
    return [s for s in _scripts.values() if s.state == "waiting"]


def get(n):
    return _scripts.get(n)


def to_answer():
    """Scripts with a decision whose answer hasn't gone out, in order."""
    return [s for _, s in sorted(_scripts.items()) if s.state in ("approved", "refused", "withdrawn") and not s.replied]


def forget_old():
    done = [n for n, s in sorted(_scripts.items()) if s.replied]
    for n in done[:-200]:
        del _scripts[n]


def header_text(v):
    """A header arrives as the bytes the agent sent, one character per byte:
    back to text when they are UTF-8."""
    try:
        return v.encode("latin-1").decode("utf-8")
    except (AttributeError, UnicodeError):
        return v


def parse(body, headers):
    """The /python request: JSON {code, note}, or the code as a plain-text
    body with the reason in an x-note header. Returns (code, reason) or an error."""
    ctype = str(headers.get("content-type", ""))
    if ctype.lower().startswith("application/json"):
        try:
            req = json.loads(body or "{}")
        except ValueError:
            return None, None, "the body is not valid JSON"
        if not isinstance(req, dict):
            return None, None, "the JSON body must be an object"
        code, why = req.get("code"), req.get("note", header_text(headers.get("x-note", "")))
    else:
        code, why = body, header_text(headers.get("x-note", ""))
    if not isinstance(code, str) or not code.strip():
        return None, None, 'no code: send {"code": "...", "note": "..."}'
    if len(code) > MAX_CODE:
        return None, None, f"the script is over {MAX_CODE:,} characters"
    if not isinstance(why, str):
        why = ""
    return code.rstrip() + "\n", " ".join(why.split())[:500], None


def submit(call, code, why):
    """A new script from the agent: into a Text datablock, then wait."""
    global _count
    _count += 1
    s = Script(_count, call, code, why)
    text = bpy.data.texts.new(s.text_name)
    text.from_string(code)
    text.cursor_set(0)  # a Text Editor shows it from the first line
    s.text_name = text.name  # Blender adds .001 if the name was taken
    _scripts[s.n] = s
    if allow_session:
        s.state = "approved"
    return s


def decide(n, action, note=""):
    """The user's answer to script n: "run", "refuse" or "allow" (run this
    one and every later one this session). Returns (ok, message)."""
    global allow_session
    s = _scripts.get(n)
    if s is None:
        return False, "no such script"
    if s.state != "waiting":
        return False, f"script {n} is {s.state}"
    if s.call.state == "dropped":
        s.state = "withdrawn"
        return False, f"script {n} was withdrawn: the AI's link dropped while it waited"
    if action == "refuse":
        s.state = "refused"
        s.note = (note or "").strip()[:2000]
        return True, "refused"
    if action == "allow":
        # Like the shell's auto mode: this one, the ones queued behind it and
        # every later one run without asking.
        allow_session = True
        for other in waiting():
            if other.call.state != "dropped":
                other.state = "approved"
    elif action != "run":
        return False, f"unknown action {action!r}"
    s.state = "approved"
    return True, "approved"


def ask_again():
    """Back from "Allow for this session": each script waits for the user."""
    global allow_session
    allow_session = False


def withdraw_dropped():
    """Scripts whose agent call is gone (the relay link dropped while they
    waited, or the session ended) can't be run any more."""
    changed = []
    for s in waiting():
        if s.call.state == "dropped":
            s.state = "withdrawn"
            changed.append(s)
    return changed


def withdraw_all(reason):
    out = []
    for s in [s for s in _scripts.values() if s.state in ("waiting", "approved") and not s.replied]:
        s.state = "withdrawn"
        s.note = reason
        out.append(s)
    return out


class _Capture(io.TextIOBase):
    """Keeps the head and tail of what a script prints, and passes it on."""

    def __init__(self, through):
        self.through = through
        self.head = []
        self.head_len = 0
        self.tail = []
        self.tail_len = 0
        self.total = 0

    def write(self, s):
        if not isinstance(s, str):
            s = str(s)
        n = len(s)
        try:
            self.through.write(s)
        except Exception:
            pass
        self.total += len(s)
        if self.head_len < OUT_HEAD:
            part = s[:OUT_HEAD - self.head_len]
            self.head.append(part)
            self.head_len += len(part)
            s = s[len(part):]
        if s:
            self.tail.append(s)
            self.tail_len += len(s)
            while self.tail and self.tail_len - len(self.tail[0]) >= OUT_TAIL:
                self.tail_len -= len(self.tail.pop(0))
        return n

    def flush(self):
        try:
            self.through.flush()
        except Exception:
            pass

    def text(self):
        head = "".join(self.head)
        tail = "".join(self.tail)
        dropped = self.total - len(head) - len(tail)
        if dropped > 0:
            tail = tail[-OUT_TAIL:]
            dropped = self.total - len(head) - len(tail)
            return head + f"\n[… {dropped} characters cut …]\n" + tail, f"kept the first {len(head)} and last {len(tail)} of {self.total} characters"
        return head + tail, None


def _override():
    """Run like a script from the 3D viewport, so bpy.ops calls find a context."""
    wm = bpy.context.window_manager
    for w in (wm.windows if wm else []):
        for a in w.screen.areas:
            if a.type == "VIEW_3D":
                r = next((r for r in a.regions if r.type == "WINDOW"), None)
                return {"window": w, "screen": w.screen, "area": a, "region": r}
        return {"window": w, "screen": w.screen}
    return {}


def run(s):
    """Run an approved script: the Text's current content, one undo step,
    stdout/stderr captured, the `result` variable and any traceback kept.
    None if the Text is gone: nothing ran."""
    text = bpy.data.texts.get(s.text_name)
    if text is None:
        s.state = "withdrawn"
        s.note = f"its Text datablock {s.text_name!r} was deleted or undone"
        return None
    code = text.as_string()
    edited = code.rstrip() != s.code.rstrip()
    filename = s.text_name
    linecache.cache[filename] = (len(code), None, code.splitlines(True), filename)
    ns = {"__name__": "__main__", "__file__": filename, "bpy": bpy}
    out, err = _Capture(sys.stdout), _Capture(sys.stderr)
    old = sys.stdout, sys.stderr
    status, tb = "done", None
    t0 = time.monotonic()
    ov = _override()
    sys.stdout, sys.stderr = out, err
    try:
        with bpy.context.temp_override(**ov):
            exec(compile(code, filename, "exec"), ns)
    except BaseException:  # SystemExit too: a script must not quit Blender
        status = "error"
        tb = traceback.format_exc()
    finally:
        sys.stdout, sys.stderr = old
    seconds = round(time.monotonic() - t0, 2)
    # One undo step for the whole script.
    undo = False
    if ov.get("window"):
        try:
            with bpy.context.temp_override(**ov):
                bpy.ops.ed.undo_push(message=s.text_name)
            undo = True
        except Exception:
            pass
    s.state = "done"
    stdout, cut_out = out.text()
    stderr, cut_err = err.text()
    r = {"status": status, "script": s.text_name, "seconds": seconds, "edited": edited}
    if edited:
        r["ran"] = code
    if stdout:
        r["stdout"] = stdout
    if stderr:
        r["stderr"] = stderr
    if cut_out or cut_err:
        r["truncated"] = "; ".join(x for x in (cut_out and "stdout " + cut_out, cut_err and "stderr " + cut_err) if x)
    if "result" in ns:
        r["result"] = _result_value(ns["result"])
    if tb:
        r["traceback"] = tb
    r["undo_step"] = undo
    return r


def _result_value(v):
    try:
        json.dumps(v)
        return v
    except (TypeError, ValueError):
        return repr(v)


def fit(r, limit):
    """Cut a script result's long fields until its JSON fits `limit` bytes."""
    def size(x):
        return len(json.dumps(x, ensure_ascii=False).encode("utf-8", "replace"))

    if size(r) <= limit:
        return r
    r = dict(r)
    for key in ("ran", "traceback"):
        if isinstance(r.get(key), str) and len(r[key]) > 8000:
            r[key] = r[key][:4000] + f"\n[… {len(r[key]) - 8000} characters cut …]\n" + r[key][-4000:]
    if "result" in r and size(r["result"]) > 16000:
        s = r["result"] if isinstance(r["result"], str) else json.dumps(r["result"], ensure_ascii=False)
        r["result"] = s[:16000] + f"[… {len(s) - 16000} more characters; result was cut and is now a string]"
    for key in ("stdout", "stderr"):
        while size(r) > limit and isinstance(r.get(key), str) and len(r[key]) > 400:
            v = r[key]
            keep = int(len(v) * 0.8 / 2)
            r[key] = v[:keep] + f"\n[… {len(v) - 2 * keep} characters cut …]\n" + v[-keep:]
            r["truncated"] = r.get("truncated") or f"{key} cut in the middle to fit"
    if size(r) > limit:
        r = {k: v for k, v in r.items() if k not in ("stdout", "stderr", "result", "ran")}
        r["truncated"] = "output dropped to fit the relay's limit"
    return r
