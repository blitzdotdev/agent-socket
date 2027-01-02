#!/usr/bin/env bash
# Copy the SDK's browser build of its MCP App transport (sdk/dist/runtime.js)
# to relay/public/apps/runtime.js, which the relay serves as /apps/runtime.js
# to apps inside an AI chat, and refresh relay/public/sdk/. Checked into git like the other vendored SDK copies;
# CI fails if it drifts. Run after `npm run build -w sdk` (or `npm run build`).

set -euo pipefail

HERE="$(cd "$(dirname "$0")/.." && pwd)"   # relay/
SRC="$HERE/../sdk/dist/runtime.js"
[ -f "$SRC" ] || { echo "vendor-runtime: $SRC missing: run 'npm run build -w sdk' first" >&2; exit 1; }
mkdir -p "$HERE/public/apps"
cp "$SRC" "$HERE/public/apps/runtime.js"
echo "vendor-runtime: copied runtime.js into $HERE/public/apps/"

# The SDK's own modules, which the relay serves under /sdk/: every file that is already there.
for f in "$HERE"/public/sdk/*.js; do
  cp "$HERE/../sdk/dist/$(basename "$f")" "$f"
done
echo "vendor-runtime: refreshed $HERE/public/sdk/"
