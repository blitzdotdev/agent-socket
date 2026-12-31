#!/usr/bin/env bash
# Agent Socket client: call a tool behind a link, wait if it goes async, and
# save any images it returns as files. Needs bash and curl (and openssl for
# --seal). A shortcut: everything it does is plain HTTP, described in the link's
# agents.md. Read it before you run it; it only talks to the link you give it.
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
#      NOTE (sent as the x-note header: why you make the call, for the person;
#      in a browser tab, put "note" in the JSON body instead).
# Prints the result; each image in it becomes a URL (Prefer: images=link),
# is saved under $OUT, and its local path is printed.
set -euo pipefail

usage() { sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }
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
# The first string field of that name in the JSON reply: for the relay's own small replies, and "sealed".
field() { grep -o '"'"$1"'": *"[^"]*"' "$2" | head -n 1 | sed 's/^"[^"]*": *"//; s/"$//' || true; }
# A response header. The relay's own x-as-… ones tell its "still running" from a tool's own 202.
header() { awk -v h="$1:" 'tolower($1) == h { sub(/\r$/, "", $2); v = $2 } END { print v }' "$hdr"; }
# A text file as a JSON string, with its last line's newline if it has one.
json_string() {
  local tab cr
  tab=$(printf '\t'); cr=$(printf '\r')
  if [ "$(LC_ALL=C tr -d '\011\012\015\040-\377' < "$1" | wc -c)" -gt 0 ]; then
    echo "$1 has control characters: send it as JSON yourself (@file.json)" >&2; return 1
  fi
  printf '"'
  LC_ALL=C sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' -e "s/$tab/\\\\t/g" -e "s/$cr/\\\\r/g" "$1" | LC_ALL=C awk 'NR > 1 { printf "\\n" } { printf "%s", $0 }' || return 1
  if [ -s "$1" ] && [ -z "$(tail -c 1 "$1")" ]; then printf '\\n'; fi
  printf '"'
}

tmp=$(mktemp); req=$(mktemp); hdr=$(mktemp)
trap 'rm -f "$tmp" "$req" "$hdr"' EXIT
case "$body" in
  @*) [ -f "${body#@}" ] && [ -r "${body#@}" ] || { echo "can't read ${body#@}" >&2; exit 1; } ;;
esac
case "$body" in
  "") printf '{}' > "$req" ;;
  @*.js) code=$(json_string "${body#@}"); printf '{"code":%s}' "$code" > "$req" ;;
  @*) cat "${body#@}" > "$req" ;;
  *) printf '%s' "$body" > "$req" ;;
esac

headers=(-H 'content-type: application/json' -H 'prefer: images=link')
[ -n "${NOTE:-}" ] && headers+=(-H "x-note: $NOTE")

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

code=$(curl -sS -D "$hdr" -o "$tmp" -w '%{http_code}' -X "${METHOD:-POST}" "${headers[@]}" --data-binary @"$req" "$base$path")

# A 202 that started a task: poll until the relay says it is done.
task=
[ "$code" != "202" ] || task=$(header x-as-task)
while [ -n "$task" ]; do
  offline=
  [ "$(field app "$tmp")" = "offline" ] && offline=$(field message "$tmp")
  [ -n "$offline" ] && echo "waiting: $offline" >&2
  sleep 2
  code=$(curl -sS -D "$hdr" -o "$tmp" -w '%{http_code}' -H 'prefer: images=link' "$base/_as_tasks/$task")
  [ "$(header x-as-task-state)" = "pending" ] || break
done

if [ -n "$seal_out" ]; then
  # Only the sealed value is read; a reply without one is described, not printed.
  sealed=$(field sealed "$tmp")
  if [ "$code" != "200" ] || [ -z "$sealed" ]; then
    why=
    if [ "$code" != "200" ] && grep -q '"error": *{' "$tmp"; then why="$(field code "$tmp"): $(field message "$tmp")"; fi
    echo "HTTP $code: no sealed secret in the reply${why:+ ($why)}" >&2
    exit 1
  fi
  plain=$(mktemp "$(dirname "$seal_out")/.as-seal.XXXXXX")
  trap 'rm -f "$tmp" "$req" "$hdr" "$plain"' EXIT
  printf '%s' "$sealed" | openssl enc -d -base64 -A | openssl pkeyutl -decrypt -inkey "$key" -pkeyopt rsa_padding_mode:oaep > "$plain" 2>/dev/null \
    || { echo "couldn't decrypt the sealed reply with $key" >&2; exit 1; }
  chmod 600 "$plain"
  mv "$plain" "$seal_out"
  echo "$seal_out"
  exit 0
fi

echo "HTTP $code"
cat "$tmp"; echo

# Save the image links ("<link>/_as_results/<id>") found in the result.
urls=$(grep -oE '"[^"]*/_as_results/[A-Za-z0-9._-]+"' "$tmp" | tr -d '"' | while read -r u; do case "$u" in "$base/_as_results/"*) echo "$u" ;; esac; done || true)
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
