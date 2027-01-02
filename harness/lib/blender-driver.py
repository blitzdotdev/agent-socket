# Test driver for harness/scenarios/66-blender.mjs, run inside a real
# Blender in background mode:  blender -b --python blender-driver.py
#
# It stands in for the person at the keyboard. In background mode Blender
# has no event loop, so bpy.app.timers never fire: this loop calls the
# add-on's core.tick() (what the timer calls) and, when told to, the same
# functions the buttons call: core.connect / core.stop (Connect / Stop) and
# scripts.decide (Run / Refuse / Allow for this session). The agent can't
# reach any of this; it only talks to the relay.
#
# Commands arrive as JSON lines on stdin; events go out on stdout as lines
# starting with "@@AS ". stdin closing quits Blender.

import json
import os
import queue
import sys
import threading
import time

import bpy

A = __import__("bl_ext.user_default.agent_socket", fromlist=["core", "scripts"])
core, scripts = A.core, A.scripts


def emit(event, **kw):
    sys.stdout.write("@@AS " + json.dumps({"event": event, **kw}) + "\n")
    sys.stdout.flush()


cmds = queue.Queue()


def read_stdin():
    for line in sys.stdin:
        line = line.strip()
        if line:
            try:
                cmds.put(json.loads(line))
            except ValueError:
                emit("bad_command", line=line)
    cmds.put({"op": "quit"})


threading.Thread(target=read_stdin, daemon=True).start()

# The Relay URL preference, as a user would set it in Preferences.
core.prefs().relay_url = os.environ["AGENT_SOCKET_TEST_RELAY"]
emit("ready", version=core.VERSION, blender=bpy.app.version_string, tls=core.tls_source())

seen = set()
last = None
while True:
    core.tick()
    st = core.status()
    view = {k: st.get(k) for k in ("state", "url", "url_changed", "error", "allow_session", "message")}
    if view != last:
        emit("status", **view)
        last = view
    for s in scripts.waiting():
        if s.n not in seen:
            seen.add(s.n)
            emit("waiting", n=s.n, why=s.why, text=s.text_name, code=s.code)
    try:
        c = cmds.get(timeout=0.03)
    except queue.Empty:
        continue
    op = c.get("op")
    if op == "quit":
        break
    if op == "connect":
        emit("connect", ok=core.connect(minutes=c.get("minutes")))
    elif op == "stop":
        ok = core.stop()
        # Keep ticking while the relay thread ends the session.
        end = time.time() + 5
        while core.state.link is not None and time.time() < end:
            core.tick()
            time.sleep(0.02)
        emit("stopped", ok=ok, clean=core.state.link is None)
    elif op == "decide":
        ok, msg = scripts.decide(c["n"], c["action"], c.get("note", ""))
        emit("decided", n=c["n"], ok=ok, message=msg)
    elif op == "allow_online":
        # Preferences → System → Network → Allow Online Access.
        bpy.context.preferences.system.use_online_access = True
        emit("online", online=bpy.app.online_access)
    elif op == "ask_again":
        scripts.ask_again()  # the "Scripts: allowed" button
        emit("asked_again")
    elif op == "edit":
        # The person edits the script in the Text Editor before Run.
        s = scripts.get(c["n"])
        bpy.data.texts[s.text_name].from_string(c["code"])
        emit("edited", n=c["n"])
    elif op == "delete_text":
        # The script's Text datablock is deleted (or its arrival undone).
        s = scripts.get(c["n"])
        bpy.data.texts.remove(bpy.data.texts[s.text_name])
        emit("deleted", n=c["n"])
    elif op == "preview":
        # What the review popup would show for script n (it isn't drawn in
        # background mode): its rows, lines left out, and whether it's all there.
        rows, more, complete = A._preview(scripts.get(c["n"]))
        emit("preview", n=c["n"], rows=rows, more=more, complete=complete)
    elif op == "objects":
        emit("objects", names=sorted(o.name for o in bpy.data.objects))
    else:
        emit("bad_command", op=op)

if core.stop("quit"):
    core.wait_stopped(3.0)
emit("bye")
