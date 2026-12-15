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

# Save the image links (…/_as_results/<id>) found in a JSON result, with curl
# (Cloudflare refuses Python's default HTTP client on agentsocket.dev).
urls=$(python3 - "$tmp" "$base" <<'PY'
import json, sys
path, base = sys.argv[1:3]
try:
    data = json.load(open(path))
except Exception:
    sys.exit(0)
def walk(v):
    if isinstance(v, str) and v.startswith(base + "/_as_results/"):
        print(v)
    elif isinstance(v, dict):
        for x in v.values(): walk(x)
    elif isinstance(v, list):
        for x in v: walk(x)
walk(data)
PY
)
[ -n "$urls" ] || exit 0
mkdir -p "$out"
i=0
while read -r url; do
  i=$((i + 1))
  type=$(curl -sS -o "$out/image-$i" -w '%{content_type}' "$url")
  case "${type%%;*}" in
    image/png) ext=png ;; image/jpeg) ext=jpg ;; image/webp) ext=webp ;; image/gif) ext=gif ;; *) ext=bin ;;
  esac
  mv "$out/image-$i" "$out/image-$i.$ext"
  echo "saved $out/image-$i.$ext"
done <<< "$urls"
