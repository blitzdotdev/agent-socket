# The fixed tools: read the scene, look at it, render it. They run on the
# main thread (called from core.tick) and only read; the agent passes
# parameters, never code. Outputs are bounded to fit the relay's limits.

import base64
import math
import os
import tempfile

import bpy

MAX_OBJECTS = 300        # /scene lists at most this many objects
MAX_NODES = 80           # per material in /object
MAX_LINKS = 120
MAX_PROPS = 120          # RNA properties per modifier / data block


class ToolError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code


# ── JSON helpers ────────────────────────────────────────────────────────
def _num(v):
    if isinstance(v, float):
        if math.isnan(v) or math.isinf(v):
            return None
        return round(v, 4)
    return v


def jsonable(v, depth=0):
    """bpy / mathutils values as plain JSON (ID datablocks by name)."""
    if v is None or isinstance(v, (bool, int, str)):
        return v[:500] if isinstance(v, str) else v
    if isinstance(v, float):
        return _num(v)
    if isinstance(v, bpy.types.ID):
        return v.name
    if depth > 3:
        return repr(v)[:200]
    if hasattr(v, "to_dict"):  # IDPropertyGroup
        try:
            return jsonable(v.to_dict(), depth + 1)
        except Exception:
            pass
    if isinstance(v, dict):
        return {str(k): jsonable(x, depth + 1) for k, x in list(v.items())[:100]}
    if hasattr(v, "to_list"):  # IDPropertyArray
        try:
            return [jsonable(x, depth + 1) for x in v.to_list()[:256]]
        except Exception:
            pass
    if isinstance(v, (set, frozenset)):
        return sorted(str(x) for x in v)
    try:
        seq = list(v)
    except TypeError:
        return repr(v)[:200]
    return [jsonable(x, depth + 1) for x in seq[:256]]


def vec(v):
    return [_num(float(x)) for x in v]


def rna_props(struct, skip=()):
    """The simple settings of an RNA struct (a modifier, a light, ...)."""
    out = {}
    if isinstance(struct, bpy.types.ID):
        # Datablock bookkeeping (name_full, users, session_uid, ...) isn't a setting.
        skip = set(skip) | {p.identifier for p in bpy.types.ID.bl_rna.properties}
    for p in struct.bl_rna.properties:
        k = p.identifier
        if k in ("rna_type", "name") or k in skip or len(out) >= MAX_PROPS:
            continue
        if p.type == "COLLECTION":
            continue
        try:
            v = getattr(struct, k)
        except Exception:
            continue
        if p.type == "POINTER":
            # Datablocks by name (a mirror modifier's object, a light's
            # node tree), unset ones as null; nested structs are skipped.
            if isinstance(v, bpy.types.ID):
                out[k] = v.name
            elif v is None:
                out[k] = None
            continue
        out[k] = jsonable(v)
    return out


# ── /info ───────────────────────────────────────────────────────────────
def info(extra):
    scene = bpy.context.scene
    obj = bpy.context.view_layer.objects.active if bpy.context.view_layer else None
    return {
        "blender": bpy.app.version_string,
        "file": bpy.data.filepath or None,
        "unsaved_changes": bool(bpy.data.is_dirty),
        "scene": scene.name if scene else None,
        "scenes": [s.name for s in bpy.data.scenes][:50],
        "mode": obj.mode if obj else "OBJECT",
        "active_object": obj.name if obj else None,
        "selected_objects": [o.name for o in (bpy.context.selected_objects or [])][:100],
        "render_engine": scene.render.engine if scene else None,
        "background_mode": bool(bpy.app.background),
        **extra,
    }


# ── /scene ──────────────────────────────────────────────────────────────
def _object_summary(o):
    d = {
        "name": o.name,
        "type": o.type,
        "data": o.data.name if o.data else None,
        "parent": o.parent.name if o.parent else None,
        "collections": [c.name for c in o.users_collection][:10],
        "location": vec(o.location),
        "rotation_euler": vec(o.rotation_euler),
        "rotation_mode": o.rotation_mode,
        "scale": vec(o.scale),
        "dimensions": vec(o.dimensions),
        "hidden": o.hide_get() if bpy.context.view_layer.objects.get(o.name) else True,
        "hide_render": o.hide_render,
    }
    if o.modifiers:
        d["modifiers"] = [{"name": m.name, "type": m.type} for m in o.modifiers][:30]
    mats = [s.material.name for s in o.material_slots if s.material]
    if mats:
        d["materials"] = mats[:30]
    return d


def scene():
    sc = bpy.context.scene
    objs = list(sc.objects)
    out = {
        "scene": sc.name,
        "frame": {"start": sc.frame_start, "end": sc.frame_end, "current": sc.frame_current, "fps": _num(sc.render.fps / sc.render.fps_base)},
        "render": {
            "engine": sc.render.engine,
            "resolution": [sc.render.resolution_x, sc.render.resolution_y],
            "resolution_percentage": sc.render.resolution_percentage,
            "camera": sc.camera.name if sc.camera else None,
        },
        "units": {"system": sc.unit_settings.system, "scale_length": _num(sc.unit_settings.scale_length), "length_unit": sc.unit_settings.length_unit},
        "world": sc.world.name if sc.world else None,
        "object_count": len(objs),
        "objects": [_object_summary(o) for o in objs[:MAX_OBJECTS]],
    }
    if len(objs) > MAX_OBJECTS:
        out["objects_truncated"] = f"listed {MAX_OBJECTS} of {len(objs)} objects; POST /object for any one by name"

    def coll(c, depth=0):
        d = {"name": c.name, "objects": len(c.objects)}
        if getattr(c, "hide_viewport", False):
            d["hide_viewport"] = True
        if c.children and depth < 8:
            d["children"] = [coll(x, depth + 1) for x in list(c.children)[:50]]
        return d

    out["collections"] = coll(sc.collection)
    out["cameras"] = [{"name": o.name, "lens": _num(o.data.lens), "type": o.data.type, "clip": [_num(o.data.clip_start), _num(o.data.clip_end)]}
                      for o in objs if o.type == "CAMERA"][:30]
    out["lights"] = [{"name": o.name, "type": o.data.type, "energy": _num(o.data.energy), "color": vec(o.data.color)}
                     for o in objs if o.type == "LIGHT"][:50]
    return out


# ── /object ─────────────────────────────────────────────────────────────
def _material(m):
    d = {"name": m.name}
    if not getattr(m, "node_tree", None):
        d["diffuse_color"] = vec(m.diffuse_color)
        return d
    nt = m.node_tree
    nodes = []
    for n in list(nt.nodes)[:MAX_NODES]:
        nd = {"name": n.name, "type": n.bl_idname}
        if n.label:
            nd["label"] = n.label
        inputs = {}
        for s in n.inputs:
            if s.is_linked or not hasattr(s, "default_value") or not s.enabled:
                continue
            inputs[s.name] = jsonable(s.default_value)
            if len(inputs) >= 30:
                break
        if inputs:
            nd["inputs"] = inputs
        if n.bl_idname == "ShaderNodeTexImage" and n.image:
            nd["image"] = n.image.name
        nodes.append(nd)
    d["nodes"] = nodes
    if len(nt.nodes) > MAX_NODES:
        d["nodes_truncated"] = f"{MAX_NODES} of {len(nt.nodes)}"
    d["links"] = [f"{l.from_node.name}.{l.from_socket.name} -> {l.to_node.name}.{l.to_socket.name}" for l in list(nt.links)[:MAX_LINKS]]
    return d


def object_detail(name):
    o = bpy.data.objects.get(name)
    if o is None:
        raise ToolError(404, "no_object", f"no object named {name!r}; GET /scene lists them")
    d = _object_summary(o)
    d["matrix_world"] = [vec(r) for r in o.matrix_world]
    d["children"] = [c.name for c in o.children][:100]
    corners = [o.matrix_world @ __import__("mathutils").Vector(c) for c in o.bound_box]
    d["bounds_world"] = {"min": vec([min(c[i] for c in corners) for i in range(3)]), "max": vec([max(c[i] for c in corners) for i in range(3)])}
    if o.type == "MESH" and o.data:
        me = o.data
        d["mesh"] = {
            "vertices": len(me.vertices), "edges": len(me.edges), "faces": len(me.polygons),
            "triangles": sum(len(p.vertices) - 2 for p in me.polygons) if len(me.polygons) < 2_000_000 else None,
            "uv_layers": [u.name for u in me.uv_layers][:10],
            "vertex_groups": [g.name for g in o.vertex_groups][:50],
            "shape_keys": [k.name for k in me.shape_keys.key_blocks][:50] if me.shape_keys else [],
        }
        if o.modifiers:
            try:
                ev = o.evaluated_get(bpy.context.evaluated_depsgraph_get())
                em = ev.to_mesh()
                d["mesh"]["evaluated"] = {"vertices": len(em.vertices), "faces": len(em.polygons)}
                ev.to_mesh_clear()
            except Exception:
                pass
    elif o.data is not None and o.type in ("CAMERA", "LIGHT", "CURVE", "FONT", "EMPTY", "LIGHT_PROBE", "META"):
        d["data_settings"] = rna_props(o.data, skip=("animation_data", "library", "override_library", "original", "users"))
    d["modifiers"] = [{"name": m.name, "type": m.type, "settings": rna_props(m, skip=("type",))} for m in o.modifiers][:30]
    d["constraints"] = [{"name": c.name, "type": c.type} for c in o.constraints][:30]
    d["materials"] = [_material(s.material) for s in o.material_slots if s.material][:10]
    props = {k: jsonable(o[k]) for k in o.keys() if not k.startswith("_")}
    if props:
        d["custom_properties"] = props
    if o.animation_data and o.animation_data.action:
        d["action"] = o.animation_data.action.name
    return d


# ── images ──────────────────────────────────────────────────────────────
def _windows():
    wm = bpy.context.window_manager
    return list(wm.windows) if wm else []


def view3d():
    """(window, area, region) of the largest 3D viewport, or None."""
    best = None
    for w in _windows():
        for a in w.screen.areas:
            if a.type == "VIEW_3D":
                r = next((r for r in a.regions if r.type == "WINDOW"), None)
                if r and (best is None or a.width * a.height > best[1].width * best[1].height):
                    best = (w, a, r)
    return best


def _tmp(ext):
    fd, path = tempfile.mkstemp(prefix="agent-socket-", suffix=ext)
    os.close(fd)
    return path


def _unlink(path):
    try:
        os.unlink(path)
    except OSError:
        pass


class Image:
    """A captured PNG on disk, encoded on demand as a JPEG data URL that fits
    a byte budget (smaller and lower quality until it fits)."""

    def __init__(self, png_path, max_size, extra):
        self.png = png_path
        self.max_size = max_size
        self.extra = extra

    def body(self, limit):
        img = bpy.data.images.load(self.png, check_existing=False)
        jpg = _tmp(".jpg")
        try:
            w0, h0 = img.size
            if not w0 or not h0:
                raise ToolError(500, "capture_failed", "the captured image is empty")
            side = min(self.max_size, max(w0, h0))
            quality = 85
            last = None
            for _ in range(12):
                scale = side / max(w0, h0)
                w, h = max(1, round(w0 * scale)), max(1, round(h0 * scale))
                if (w, h) != tuple(img.size):
                    img.reload()  # back to full size before each scale
                    img.scale(w, h)
                img.file_format = "JPEG"
                img.save(filepath=jpg, quality=quality)
                with open(jpg, "rb") as f:
                    data = base64.b64encode(f.read()).decode("ascii")
                url = "data:image/jpeg;base64," + data
                last = {"image": url, "width": w, "height": h, "format": "jpeg", **self.extra}
                if len(url) + 400 <= limit:
                    return last
                if quality > 60:
                    quality -= 15
                else:
                    side = max(64, int(side * 0.7))
            raise ToolError(500, "image_too_large", "couldn't make the image small enough for the reply")
        finally:
            bpy.data.images.remove(img)
            _unlink(jpg)
            _unlink(self.png)


def _max_size(v, default):
    if v is None:
        return default
    if not isinstance(v, int) or isinstance(v, bool) or not 64 <= v <= 4096:
        raise ToolError(400, "bad_request", "max_size must be an integer from 64 to 4096")
    return v


def screenshot(area, max_size):
    max_size = _max_size(max_size, 1280)
    if area not in (None, "viewport", "window"):
        raise ToolError(400, "bad_request", 'area must be "viewport" or "window"')
    if bpy.app.background or not _windows():
        raise ToolError(409, "no_window", "Blender is running without a window (background mode), so there is nothing to screenshot. POST /render with kind \"final\" still works.")
    png = _tmp(".png")
    win = _windows()[0]
    if area == "window":
        with bpy.context.temp_override(window=win, screen=win.screen):
            bpy.ops.screen.screenshot(filepath=png)
        extra = {"area": "window"}
    else:
        v = view3d()
        if not v:
            _unlink(png)
            raise ToolError(409, "no_viewport", "no 3D viewport is open; use area \"window\"")
        w, a, r = v
        with bpy.context.temp_override(window=w, screen=w.screen, area=a, region=r):
            bpy.ops.screen.screenshot_area(filepath=png)
        extra = {"area": "viewport"}
    if not os.path.getsize(png) or _all_black(png):
        _unlink(png)
        # Seen with software OpenGL on a virtual display, where Blender's own
        # Window > Save Screenshot is black too.
        raise ToolError(500, "blank_screenshot", "the screenshot came out black: this graphics setup can't read Blender's window back. POST /render with kind \"viewport\" shows the 3D view instead.")
    return Image(png, max_size, extra)


def _all_black(png):
    img = bpy.data.images.load(png, check_existing=False)
    try:
        w, h = img.size
        n = w * h * img.channels
        if not n:
            return True
        import array
        px = array.array("f", bytes(4 * n))
        img.pixels.foreach_get(px)
        ch = img.channels
        # Colour channels only (alpha is 1 in a black capture), sampled.
        step = max(1, (w * h) // 20000)
        return max(max(px[i * ch:i * ch + 3]) for i in range(0, w * h, step)) <= 0.0
    finally:
        bpy.data.images.remove(img)


def _save_render_result(png):
    rr = bpy.data.images.get("Render Result")
    if rr is None:
        raise ToolError(500, "render_failed", "the render produced no image")
    st = bpy.context.scene.render.image_settings
    keep = (st.file_format, st.color_mode, st.color_depth)
    try:
        st.file_format = "PNG"
        st.color_mode = "RGB"
        st.color_depth = "8"
        rr.save_render(filepath=png)
    finally:
        st.file_format, st.color_mode, st.color_depth = keep


def render(kind, max_size):
    if kind not in ("viewport", "final"):
        raise ToolError(400, "bad_request", 'kind must be "viewport" or "final"')
    sc = bpy.context.scene
    r = sc.render
    max_size = _max_size(max_size, 1024 if kind == "viewport" else 512)
    png = _tmp(".png")
    if kind == "viewport":
        if bpy.app.background:
            _unlink(png)
            raise ToolError(409, "no_window", "a viewport render needs Blender's window (this one runs in background mode); use kind \"final\"")
        v = view3d()
        if not v:
            _unlink(png)
            raise ToolError(409, "no_viewport", "no 3D viewport is open")
        w, a, rg = v
        with bpy.context.temp_override(window=w, screen=w.screen, area=a, region=rg):
            bpy.ops.render.opengl(write_still=False, view_context=True)
        _save_render_result(png)
        return Image(png, max_size, {"kind": "viewport", "engine": r.engine})
    if sc.camera is None:
        _unlink(png)
        raise ToolError(409, "no_camera", "the scene has no active camera; a final render needs one")
    # A small render: scale the resolution so the long side is at most
    # max_size, then put the user's settings back.
    keep = r.resolution_percentage
    long_side = max(r.resolution_x, r.resolution_y) or 1
    r.resolution_percentage = max(1, min(100, math.floor(100 * max_size / long_side)))
    try:
        bpy.ops.render.render(write_still=False)
    finally:
        r.resolution_percentage = keep
    _save_render_result(png)
    return Image(png, max_size, {"kind": "final", "engine": r.engine})
