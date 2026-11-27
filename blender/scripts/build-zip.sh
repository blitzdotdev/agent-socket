#!/usr/bin/env bash
# Build the Blender extension at blender/dist/agent-socket-blender.zip (fixed
# name, for release links). With Blender 4.2+ available (`blender` on PATH, or
# BLENDER=/path/to/blender) it validates the manifest and builds with
# `blender --command extension build`; otherwise it zips the add-on folder the
# same way (manifest at the top of the zip), which Blender installs the same.

set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"   # blender/
SRC="$HERE/agent_socket"
OUT="$HERE/dist/agent-socket-blender.zip"
BLENDER="${BLENDER:-blender}"
TMP="$(mktemp -d)"

mkdir -p "$HERE/dist"
if command -v "$BLENDER" >/dev/null 2>&1 && "$BLENDER" --command extension validate "$SRC" >/dev/null 2>&1; then
  "$BLENDER" --command extension build --source-dir "$SRC" --output-filepath "$TMP/out.zip" >/dev/null
  echo "build-zip: built with $("$BLENDER" --version 2>/dev/null | head -1)"
else
  echo "build-zip: no Blender 4.2+ found (set BLENDER=...), zipping the folder instead"
  python3 - "$SRC" "$TMP/out.zip" <<'EOF'
import os, sys, zipfile
src, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(src):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for f in files:
            if not f.endswith(".pyc") and f != ".DS_Store":
                p = os.path.join(root, f)
                z.write(p, os.path.relpath(p, src))
EOF
fi
mv -f "$TMP/out.zip" "$OUT"
rmdir "$TMP"
echo "build-zip: $(unzip -Z1 "$OUT" | wc -l | tr -d ' ') files → $OUT"
