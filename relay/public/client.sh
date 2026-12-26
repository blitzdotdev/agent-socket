#!/usr/bin/env bash
# Agent Socket client: call a tool behind a link, wait if it goes async, and
# save any images it returns as files. Needs curl and python3 (and openssl for
# --seal). Read it before you run it; it only talks to the link you give it.
#
#   bash client.sh [--seal <file>] <link> <tool path> [body]
#
#   <link>   the Agent Socket link (…/v1/t/as_…/agents.md, or that URL without /agents.md)
#   <path>   the tool's path from tools.json, e.g. /page_info
#   [body]   JSON ('{"selector":"h1"}'), @file.json (a JSON file), or @file.js
#            (a JavaScript file, sent as {"code": "<the file>"}); none = {}
#   --seal <file>  for a tool that returns a secret: sends your machine's public
#            key (~/.agent-socket/seal.pem, made with openssl if missing) as
#            x-as-seal-to, decrypts the reply's "sealed" into <file> (mode 600)
#            and prints only the file's path, never the secret.
#
# Env: METHOD (default POST), OUT (where images go, default ./as-out),
#      WHY (sent as the x-why header, when a tool asks for one).
# Prints the result; each image in it becomes a URL (Prefer: images=link),
# is saved under $OUT, and its local path is printed.
set -euo pipefail

usage() { sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
seal_out=
if [ "${1:-}" = "--seal" ]; then
  [ $# -ge 2 ] || usage
  seal_out=$2; shift 2
fi
[ $# -ge 2 ] || usage
base=${1%/agents.md}; base=${base%/}
path=$2
body=${3:-}
out=${OUT:-./as-out}

# The body goes to curl as a file, never as an argument: a big one (files for /set_files) is over the system's limit.
tmp=$(mktemp); req=$(mktemp)
trap 'rm -f "$tmp" "$req"' EXIT
case "$body" in
  "") printf '{}' > "$req" ;;
  @*.js) python3 -c 'import json,sys;print(json.dumps({"code":open(sys.argv[1]).read()}))' "${body#@}" > "$req" ;;
  @*) cat "${body#@}" > "$req" ;;
  *) printf '%s' "$body" > "$req" ;;
esac

headers=(-H 'content-type: application/json' -H 'prefer: images=link')
[ -n "${WHY:-}" ] && headers+=(-H "x-why: $WHY")

# Sealed secrets: RSA-OAEP (SHA-1, the only OAEP LibreSSL has), one key per machine (delete it to rotate).
key=$HOME/.agent-socket/seal.pem
if [ -n "$seal_out" ]; then
  command -v openssl >/dev/null || { echo "--seal needs openssl" >&2; exit 1; }
  if [ ! -f "$key" ]; then
    mkdir -p "$(dirname "$key")"
    (umask 077 && openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$key" 2>/dev/null) \
      || { echo "couldn't make $key with openssl" >&2; exit 1; }
  fi
  headers+=(-H "x-as-seal-to: $(openssl pkey -in "$key" -pubout -outform DER | openssl enc -base64 -A)")
fi

code=$(curl -sS -o "$tmp" -w '%{http_code}' -X "${METHOD:-POST}" "${headers[@]}" --data-binary @"$req" "$base$path")

# A 202 with a taskId: poll until it answers something else.
while [ "$code" = "202" ]; do
  task=$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("taskId",""))' "$tmp" 2>/dev/null || true)
  [ -n "$task" ] || break
  offline=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("message","") if d.get("app")=="offline" else "")' "$tmp" 2>/dev/null || true)
  [ -n "$offline" ] && echo "waiting: $offline" >&2
  sleep 2
  code=$(curl -sS -o "$tmp" -w '%{http_code}' -H 'prefer: images=link' "$base/_as_tasks/$task")
done

if [ -n "$seal_out" ]; then
  # Only the sealed value is read; a reply without one is described, not printed.
  sealed=$(python3 -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d.get("sealed","") if isinstance(d,dict) and isinstance(d.get("sealed"),str) else "")' "$tmp" 2>/dev/null || true)
  if [ "$code" != "200" ] || [ -z "$sealed" ]; then
    why=$(python3 -c 'import json,sys;e=json.load(open(sys.argv[1])).get("error");print(str(e.get("code",""))+": "+str(e.get("message","")) if isinstance(e,dict) else "")' "$tmp" 2>/dev/null || true)
    echo "HTTP $code: no sealed secret in the reply${why:+ ($why)}" >&2
    exit 1
  fi
  plain=$(mktemp "$(dirname "$seal_out")/.as-seal.XXXXXX")
  trap 'rm -f "$tmp" "$req" "$plain"' EXIT
  printf '%s' "$sealed" | openssl enc -d -base64 -A | openssl pkeyutl -decrypt -inkey "$key" -pkeyopt rsa_padding_mode:oaep > "$plain" 2>/dev/null \
    || { echo "couldn't decrypt the sealed reply with $key" >&2; exit 1; }
  chmod 600 "$plain"
  mv "$plain" "$seal_out"
  echo "$seal_out"
  exit 0
fi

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
