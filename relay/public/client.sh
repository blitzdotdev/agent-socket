#!/usr/bin/env bash
# Agent Socket client: call a tool behind a link, wait if it goes async, and
# save any images it returns as files. Needs curl and python3. Read it before
# you run it; it only talks to the link you give it.
#
#   bash client.sh <link> <tool path> [body]
#
#   <link>   the Agent Socket link (…/v1/t/as_…/agents.md, or that URL without /agents.md)
#   <path>   the tool's path from tools.json, e.g. /page_info
#   [body]   JSON ('{"selector":"h1"}'), @file.json (a JSON file), or @file.js
#            (a JavaScript file, sent as {"code": "<the file>"}); none = {}
#
# Env: METHOD (default POST), OUT (where images go, default ./as-out),
#      WHY (sent as the x-why header, when a tool asks for one).
# Prints the result; each image in it becomes a URL (Prefer: images=link),
# is saved under $OUT, and its local path is printed.
set -euo pipefail

[ $# -ge 2 ] || { sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
base=${1%/agents.md}; base=${base%/}
path=$2
body=${3:-}
out=${OUT:-./as-out}

case "$body" in
  "") json='{}' ;;
  @*.js) json=$(python3 -c 'import json,sys;print(json.dumps({"code":open(sys.argv[1]).read()}))' "${body#@}") ;;
  @*) json=$(cat "${body#@}") ;;
  *) json=$body ;;
esac

headers=(-H 'content-type: application/json' -H 'prefer: images=link')
[ -n "${WHY:-}" ] && headers+=(-H "x-why: $WHY")

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
code=$(curl -sS -o "$tmp" -w '%{http_code}' -X "${METHOD:-POST}" "${headers[@]}" --data-binary "$json" "$base$path")

# A 202 with a taskId: poll until it answers something else.
while [ "$code" = "202" ]; do
  task=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("taskId",""))' "$tmp" 2>/dev/null || true)
  [ -n "$task" ] || break
  offline=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("message","") if d.get("app")=="offline" else "")' "$tmp" 2>/dev/null || true)
  [ -n "$offline" ] && echo "waiting: $offline" >&2
  sleep 2
  code=$(curl -sS -o "$tmp" -w '%{http_code}' -H 'prefer: images=link' "$base/_as_tasks/$task")
done

echo "HTTP $code"
cat "$tmp"; echo

# Save the image links (…/_as_results/<id>) found in a JSON result.
python3 - "$tmp" "$base" "$out" <<'PY'
import json, sys, os, re, urllib.request
path, base, out = sys.argv[1:4]
try:
    data = json.load(open(path))
except Exception:
    sys.exit(0)
urls = []
def walk(v):
    if isinstance(v, str) and v.startswith(base + "/_as_results/"):
        urls.append(v)
    elif isinstance(v, dict):
        for x in v.values(): walk(x)
    elif isinstance(v, list):
        for x in v: walk(x)
walk(data)
if not urls:
    sys.exit(0)
os.makedirs(out, exist_ok=True)
ext = {"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif"}
for i, url in enumerate(urls, 1):
    with urllib.request.urlopen(url) as r:
        name = os.path.join(out, f"image-{i}.{ext.get(r.headers.get_content_type(), 'bin')}")
        with open(name, "wb") as f:
            f.write(r.read())
    print(f"saved {name}")
PY
