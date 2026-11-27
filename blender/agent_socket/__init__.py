# Agent Socket for Blender: give an AI agent anywhere a link to the Blender
# you have open. The agent reads the scene, takes screenshots and renders;
# every Python script it sends waits here for you to run or refuse.
#
# Top bar: Connect → the link is copied → paste it into the agent's chat.
# While connected: "● AI connected · last action 8s ago", Copy link, Stop.

import re
import atexit
import time

import bpy
from bpy.app.handlers import persistent
from bpy.props import IntProperty, StringProperty, EnumProperty

from . import core, scripts


class AgentSocketPreferences(bpy.types.AddonPreferences):
    bl_idname = __package__

    relay_url: StringProperty(
        name="Relay URL",
        description="The agent-socket relay this Blender connects to",
        default="https://agentsocket.dev",
    )
    session_minutes: IntProperty(
        name="Session length (minutes)",
        description="The session and its link end this long after Connect (0: no limit)",
        default=60, min=0, max=24 * 60,
    )

    def draw(self, context):
        col = self.layout.column()
        col.prop(self, "relay_url")
        col.prop(self, "session_minutes")
        col.label(text=f"TLS certificates: {core.tls_source()} · add-on {core.VERSION}")


# ── operators ──────────────────────────────────────────────────────────
class AGENT_SOCKET_OT_connect(bpy.types.Operator):
    bl_idname = "agent_socket.connect"
    bl_label = "Connect"
    bl_description = "Give an AI agent a link to this Blender. The link is copied to the clipboard"

    def execute(self, context):
        if not core.connect():
            msg = core.state.message if not bpy.app.online_access else "Already connected"
            self.report({"WARNING"} if not bpy.app.online_access else {"INFO"}, msg)
        _redraw_topbar(context)
        return {"FINISHED"}


class AGENT_SOCKET_OT_stop(bpy.types.Operator):
    bl_idname = "agent_socket.stop"
    bl_label = "Stop"
    bl_description = "End the session: the AI's link stops working at once"

    def execute(self, context):
        core.stop()
        _redraw_topbar(context)
        return {"FINISHED"}


class AGENT_SOCKET_OT_copy_link(bpy.types.Operator):
    bl_idname = "agent_socket.copy_link"
    bl_label = "Copy link"
    bl_description = "Copy the link to paste into the AI's chat"

    def execute(self, context):
        if core.copy_link():
            self.report({"INFO"}, "Link copied")
        else:
            self.report({"WARNING"}, "No link yet")
        return {"FINISHED"}


class AGENT_SOCKET_OT_ask_scripts(bpy.types.Operator):
    bl_idname = "agent_socket.ask_scripts"
    bl_label = "Ask for scripts again"
    bl_description = "Scripts run without asking (you chose Allow for this session). Click to have each one wait for you again"

    def execute(self, context):
        scripts.ask_again()
        self.report({"INFO"}, "Scripts wait for you again")
        return {"FINISHED"}


class AGENT_SOCKET_OT_decide(bpy.types.Operator):
    bl_idname = "agent_socket.decide"
    bl_label = "Decide"
    bl_options = {"INTERNAL"}

    n: IntProperty(options={"HIDDEN", "SKIP_SAVE"})
    action: EnumProperty(items=[("run", "Run", ""), ("allow", "Allow for this session", "")],
                         options={"HIDDEN", "SKIP_SAVE"})

    @classmethod
    def description(cls, context, props):
        return {
            "run": "Run the script as it is now in its Text datablock (your edits included)",
            "allow": "Run this script and every later one in this session without asking",
        }.get(props.action, "")

    def execute(self, context):
        ok, msg = scripts.decide(self.n, self.action)
        self.report({"INFO"} if ok else {"WARNING"}, msg if not ok else f"Agent script {self.n}: {msg}")
        _redraw_topbar(context)
        return {"FINISHED"}


class AGENT_SOCKET_OT_refuse(bpy.types.Operator):
    bl_idname = "agent_socket.refuse"
    bl_label = "Refuse"
    bl_description = "Don't run it. You can tell the AI why, or what to do instead"
    bl_options = {"INTERNAL"}

    n: IntProperty(options={"HIDDEN", "SKIP_SAVE"})
    note: StringProperty(name="Note to the AI", description="Sent to the AI with the refusal: why, or what to do instead",
                         maxlen=2000, options={"SKIP_SAVE"})

    def invoke(self, context, event):
        # Its own small dialog, so typing the note doesn't close the review
        # popup. Refusing never runs anything, so confirming here is safe.
        return context.window_manager.invoke_props_dialog(self, width=520, title=f"Refuse Agent script {self.n}", confirm_text="Refuse")

    def draw(self, context):
        self.layout.prop(self, "note", text="Note to the AI")

    def execute(self, context):
        ok, msg = scripts.decide(self.n, "refuse", self.note)
        self.report({"INFO"} if ok else {"WARNING"}, msg if not ok else f"Agent script {self.n}: refused")
        _redraw_topbar(context)
        return {"FINISHED"}


class AGENT_SOCKET_OT_open_script(bpy.types.Operator):
    bl_idname = "agent_socket.open_script"
    bl_label = "Open full script"
    bl_description = "Show the whole script in a Text Editor window. You can edit it there before you run it"
    bl_options = {"INTERNAL"}

    n: IntProperty(options={"HIDDEN", "SKIP_SAVE"})

    def execute(self, context):
        s = scripts.get(self.n)
        text = bpy.data.texts.get(s.text_name) if s else None
        if text is None:
            self.report({"WARNING"}, "That script's text is gone")
            return {"CANCELLED"}
        # An open Text Editor shows it; otherwise a new window with one.
        for w in context.window_manager.windows:
            for a in w.screen.areas:
                if a.type == "TEXT_EDITOR":
                    a.spaces.active.text = text
                    a.spaces.active.top = 0
                    return {"FINISHED"}
        before = set(context.window_manager.windows[:])
        bpy.ops.wm.window_new()
        new = [w for w in context.window_manager.windows if w not in before]
        if new:
            area = max(new[0].screen.areas, key=lambda a: a.width * a.height)
            area.ui_type = "TEXT_EDITOR"
            area.spaces.active.text = text
            area.spaces.active.top = 0
        return {"FINISHED"}


_SPACES = re.compile(r"[ \t]{8,}")


def _preview(s, rows_max=18, width=96, wrap_max=4):
    """The script as popup rows. Long lines wrap (never cut silently) and runs
    of 8+ spaces show as a marker, so padding can't push code out of sight.
    Returns (rows, lines_not_shown, complete): complete is False when any part
    of the script isn't in the rows."""
    text = bpy.data.texts.get(s.text_name)
    code = text.as_string() if text else s.code
    lines = code.splitlines()
    out, complete, shown = [], True, 0
    for line in lines:
        if len(out) >= rows_max:
            break
        shown += 1
        line = _SPACES.sub(lambda m: f" ⟨{len(m.group(0))} spaces⟩ ", scripts.escape_hidden(line))
        parts = [line[i:i + width] for i in range(0, len(line), width)] or [""]
        if len(parts) > wrap_max:
            rest = sum(len(p) for p in parts[wrap_max:])
            parts = parts[:wrap_max]
            parts[-1] += f" … (+{rest} more characters on this line)"
            complete = False
        for i, part in enumerate(parts):
            if len(out) >= rows_max:
                complete = False
                break
            out.append(("↳ " if i else "") + part)
    more = len(lines) - shown
    return out, more, complete and more == 0


class AGENT_SOCKET_PT_review(bpy.types.Panel):
    """The review popup. Opened with wm.call_panel(keep_open=False), so it
    closes as soon as Run, Refuse or Allow is pressed. It has no default or
    confirm action: only those buttons decide."""
    bl_idname = "AGENT_SOCKET_PT_review"
    bl_label = "The AI wants to run a script"
    bl_space_type = "TOPBAR"
    bl_region_type = "HEADER"
    bl_ui_units_x = 34

    def draw(self, context):
        col = self.layout.column()
        s = scripts.get(core.state.review_n or 0)
        if s is None or s.state != "waiting":
            w = scripts.waiting()
            s = w[0] if w else None
        if s is None:
            col.label(text="No script is waiting.", icon="INFO")
            return
        col.label(text=f"The AI wants to run a script: {s.text_name}", icon="SCRIPT")
        why = scripts.escape_hidden(s.why) or "(no reason given)"
        for i in range(0, len(why), 90):
            col.label(text=("Why: " if i == 0 else "        ") + why[i:i + 90])
        if s.hidden_chars:
            col.label(text="This script or its reason contains hidden characters, shown as \\u{…}. Look carefully.", icon="ERROR")
        box = col.box().column(align=True)
        rows, more, complete = _preview(s)
        for r in rows:
            box.label(text=r or " ")
        if more > 0:
            box.label(text=f"… {more} more lines")
        if not complete:
            col.label(text="Not all of this script is shown above. Open the full script before you Run it.", icon="ERROR")
        text = bpy.data.texts.get(s.text_name)
        if text and text.as_string().rstrip() != s.code.rstrip():
            col.label(text="You edited this script. Run runs your version, and the AI is told.", icon="GREASEPENCIL")
        op = col.row().operator("agent_socket.open_script", icon="TEXT")
        op.n = s.n
        col.separator()
        row = col.row(align=True)
        row.scale_y = 1.3
        op = row.operator("agent_socket.decide", text="Run", icon="PLAY")
        op.n, op.action = s.n, "run"
        sub = row.row(align=True)
        sub.operator_context = "INVOKE_DEFAULT"  # popup buttons execute by default; this one opens its note dialog
        op = sub.operator("agent_socket.refuse", text="Refuse…", icon="CANCEL")
        op.n = s.n
        op = row.operator("agent_socket.decide", text="Allow for this session", icon="UNLOCKED")
        op.n, op.action = s.n, "allow"
        col.label(text="Run runs the Text's current content as one undo step. Esc closes this; Review in the top bar reopens it.")


class AGENT_SOCKET_OT_review(bpy.types.Operator):
    bl_idname = "agent_socket.review"
    bl_label = "Review script"
    bl_description = "Review the script the AI sent: run it, refuse it, or allow scripts for this session"
    bl_options = {"INTERNAL"}

    n: IntProperty(options={"HIDDEN", "SKIP_SAVE"})

    def execute(self, context):
        # Only opens the popup; never decides anything.
        core.state.review_n = self.n or None
        if not bpy.app.background:
            bpy.ops.wm.call_panel(name=AGENT_SOCKET_PT_review.bl_idname, keep_open=False)
        return {"FINISHED"}


def show_dialog(s):
    """Open the review dialog for a new script (from the tick timer)."""
    wm = bpy.context.window_manager
    if bpy.app.background or not wm or not wm.windows:
        return
    win = wm.windows[0]
    try:
        with bpy.context.temp_override(window=win, screen=win.screen):
            bpy.ops.agent_socket.review("INVOKE_DEFAULT", n=s.n)
    except Exception as e:
        print(f"agent-socket: couldn't open the review dialog: {e}")


# ── top bar ────────────────────────────────────────────────────────────
def _redraw_topbar(context):
    core._redraw(force=True)


def _ago(sec):
    if sec is None:
        return "no actions yet"
    if sec < 60:
        return f"last action {sec}s ago"
    if sec < 3600:
        return f"last action {sec // 60}m ago"
    return f"last action {sec // 3600}h ago"


def draw_topbar(self, context):
    if context.region.alignment != "RIGHT":
        return
    core.topbar_regions.add((context.window, context.area, context.region))  # so tick can redraw it (see core._redraw)
    st = core.status()
    layout = self.layout
    row = layout.row(align=True)
    if st["state"] == "idle":
        row.label(text="Agent Socket")
        row.operator("agent_socket.connect", text="Connect", icon="LINKED")
        if st["message"] and time.time() - core.state.message_at < 30:
            layout.label(text=st["message"])
        return
    if st["state"] == "connecting":
        row.label(text="Agent Socket: connecting…")
    elif st["state"] == "reconnecting":
        row.alert = True
        row.label(text="● AI link reconnecting…")
    else:
        row.label(text=f"● AI connected · {_ago(st['last_action_ago'])}")
    if st["waiting"]:
        sub = layout.row(align=True)
        sub.alert = True
        n = len(st["waiting"])
        op = sub.operator("agent_socket.review", text=f"Script waiting{f' ({n})' if n > 1 else ''}: Review", icon="SCRIPT")
        op.n = st["waiting"][0]
    if st["allow_session"]:
        layout.operator("agent_socket.ask_scripts", text="Scripts: allowed", icon="UNLOCKED")
    if st["url_changed"]:
        layout.label(text="New link", icon="ERROR")
    row = layout.row(align=True)
    row.operator("agent_socket.copy_link", text="Copy link", icon="COPYDOWN")
    row.operator("agent_socket.stop", text="Stop", icon="CANCEL")


# ── registration ───────────────────────────────────────────────────────
@persistent
def _load_post(*_):
    core.on_file_loaded()


def _at_exit():
    # Blender is quitting: end the session so the link dies now instead of
    # being held for a resume.
    if core.stop("quit"):
        core.wait_stopped(3.0)


classes = (
    AgentSocketPreferences,
    AGENT_SOCKET_OT_connect,
    AGENT_SOCKET_OT_stop,
    AGENT_SOCKET_OT_copy_link,
    AGENT_SOCKET_OT_ask_scripts,
    AGENT_SOCKET_OT_decide,
    AGENT_SOCKET_OT_refuse,
    AGENT_SOCKET_OT_open_script,
    AGENT_SOCKET_PT_review,
    AGENT_SOCKET_OT_review,
)


def register():
    for c in classes:
        bpy.utils.register_class(c)
    bpy.types.TOPBAR_HT_upper_bar.append(draw_topbar)
    bpy.app.handlers.load_post.append(_load_post)
    core.show_dialog = show_dialog
    atexit.register(_at_exit)


def unregister():
    core.stop("disabled")
    core.wait_stopped(3.0)
    atexit.unregister(_at_exit)
    core.show_dialog = None
    if bpy.app.timers.is_registered(core.tick):
        bpy.app.timers.unregister(core.tick)
    if _load_post in bpy.app.handlers.load_post:
        bpy.app.handlers.load_post.remove(_load_post)
    bpy.types.TOPBAR_HT_upper_bar.remove(draw_topbar)
    core.topbar_regions.clear()
    for c in reversed(classes):
        bpy.utils.unregister_class(c)
