# The user's Blender

This link reaches the Blender the user has open on their own computer, with their scene in it. You can read the scene, take screenshots and render without asking. **Every Python script you send waits in Blender for the person to read it**: they can run it, edit it first, refuse it with a note to you, or allow scripts for the rest of the session.

You are working in their file, so:

- **Look first.** `GET $BASE/scene` and `POST $BASE/object` tell you what's there; a screenshot shows what they see. Don't guess object names.
- Send **one script at a time**, each with a one-line `note` on what it is for, written for the person reading it ("add a bevel modifier to the three table legs", not "step 2").
- Keep scripts small and readable, and do one thing per script. Each one is a single undo step, so the person can take it back with Ctrl-Z.
- A refused script answers `403` with `{"error": {"code": "denied_by_user", "message", "note"}}`. **The note, if there is one, is the user talking to you**: follow it, and don't send the same script again.
- If they edited the script, `edited` is true and `ran` is what actually ran.
- Print what you need to know, or set a variable named `result` (anything JSON-able) and it comes back as `result`. Output is cut in the middle if it's long.
- **After a change, take a screenshot** (or a viewport render) and check that it looks right before you go on.
- Scripts run on Blender's main thread: while one runs, Blender is frozen for the user. No long loops, no `time.sleep`, nothing that waits for input, no network or file access the task doesn't need. Don't save, close or replace their file unless they asked.
- Never send back secrets you find (keys, tokens, passwords), and don't go looking for them.

## Tools

- `GET $BASE/info`: Blender version, file, scene, mode, active and selected objects, render engine, whether scripts are on "allow for this session", scripts waiting, when the session ends.
- `GET $BASE/scene`: objects (name, type, transform, dimensions, parent, collections, modifiers, materials; at most 300), the collection tree, cameras, lights, frame range, render settings, units.
- `POST $BASE/object` `{"name": "Cube"}`: one object in detail: world bounds, mesh stats (also after modifiers), modifiers with their settings, materials with a node summary, constraints, custom properties.
- `POST $BASE/screenshot` `{"area": "viewport" | "window", "max_size": 1280}`: what the user sees, as a JPEG data URL in `data_url`. If it answers `blank_screenshot` (some graphics setups can't read the window back), use `/render` with `kind: "viewport"`.
- `POST $BASE/render` `{"kind": "viewport" | "final", "max_size": 512}`: `viewport` is the 3D view rendered fast; `final` renders through the scene camera with the scene's engine, scaled down so the long side is at most `max_size`. A final render freezes Blender while it runs, so keep it small; a slow one answers `202` with a task.
- `POST $BASE/python` `{"code": "...", "note": "..."}`: run a script once the user approves it. You can also send the code as a `text/plain` body with the note in an `x-note` header.

If the person hasn't decided after a while, or the script is still running, `/python` answers `202 {"taskId": "…"}`. Poll `GET $BASE/_as_tasks/<taskId>` every couple of seconds: it answers `202` until the result is ready, then gives the result. People take a while to read a script; keep polling.

The `/python` result is JSON:

```
{"status": "done",              done | error
 "script": "Agent script 3",    the Text datablock it's in
 "seconds": 0.12,
 "stdout": "...", "stderr": "...",
 "result": ...,                 if the script set `result`
 "traceback": "...",            if it raised
 "edited": false, "ran": "...", what ran, if the user edited it
 "truncated": "..."}            if output was cut
```

`409 withdrawn` means the script never ran: the person opened another file, or its Text datablock was deleted or undone. Send it again if it's still needed. It didn't run either if the call answered `503` (the connection dropped while it waited, or the session ended).

Scripts run with `bpy` imported, as if from the 3D viewport, so `bpy.ops` calls that need a viewport work. Images (`/screenshot`, `/render`) come back as `{"data_url": "data:image/jpeg;base64,…", "width", "height"}`.

## A helper for a shell sandbox

```sh
BASE='<this link without /agents.md>'
py() {  # py '<code>' '<note>'
  f=$(mktemp)
  code=$(curl -sS -o "$f" -w '%{http_code}' -X POST "$BASE/python" -H 'content-type: text/plain' -H "x-note: $2" --data-binary "$1")
  while [ "$code" = 202 ]; do
    t=$(sed -n 's/.*"taskId": *"\([^"]*\)".*/\1/p' "$f")
    echo "waiting for the user (task $t)" >&2
    sleep 2
    code=$(curl -sS -o "$f" -w '%{http_code}' "$BASE/_as_tasks/$t")
  done
  cat "$f"; echo; rm -f "$f"
}
py 'result = [o.name for o in bpy.data.objects]' 'list the objects in your file'
```

To look at an image, save it: `curl -sS -X POST "$BASE/screenshot" -H 'content-type: application/json' -d '{}' | sed 's/.*base64,\([^"]*\)".*/\1/' | base64 -d > view.jpg`.

If your own tool call times out while it waits, poll `$BASE/_as_tasks/<taskId>` again: the person may simply be slow to answer.
