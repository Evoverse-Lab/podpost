#!/usr/bin/env bash
# Real CLI + curl round trip with an isolated, disposable DATA_DIR.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
work=$(mktemp -d)
export DATA_DIR="$work/data"
PORT=0 PUBLIC_URL= node server/index.js >"$work/server.log" 2>&1 &
pid=$!
cleanup() {
  kill "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT
for _ in $(seq 1 100); do
  port=$(sed -n 's/^Podpost listening on port //p' "$work/server.log")
  [ -z "$port" ] || break
  sleep 0.05
done
api="http://127.0.0.1:${port:?server did not start}/api"
curl -fsS "$api/health" | jq -c .

for user in alice bob; do
  node server/index.js invite --note 'local smoke test' >"$work/invite"
  node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('hex'))" >"$work/pass"
  jq -n --arg user "$user" --rawfile pass "$work/pass" --rawfile invite "$work/invite" \
    '{username:$user,password:$pass,invite:($invite|rtrimstr("\n"))}' >"$work/register"
  curl -fsS --json @"$work/register" "$api/register" | jq -c .
  jq 'del(.invite)' "$work/register" | curl -fsS --json @- "$api/login" | \
    jq -er '"Authorization: Bearer "+.token' >"$work/$user.header"
done

post() {
  curl -fsS -H @"$work/$1.header" --json "$3" "$api/$2" | jq -c .
}
post alice messages '{"id":"hello","to":"bob","text":"Hello Bob"}'
post bob messages '{"id":"reply","to":"alice","text":"Hello Alice"}'
post bob messages '{"id":"review","to":"alice","origin":{"agent":"claude","host":"desktop"},"card":{"kind":"todo","title":"Review","content":"Check the image","tags":[]}}'
curl -fsS -H @"$work/alice.header" "$api/messages?inbox=open" | jq -ce \
  '.messages[] | select(.id=="review" and .claim==null and .origin.agent=="claude") | {id,origin,claim}'
post alice messages/review/claim '{"agent":"codex","host":"laptop"}'
now=$(node -p 'Date.now()')
post alice status "$(jq -n --argjson at "$now" '{cardId:"review",state:"done",agent:"codex",host:"laptop",at:$at,note:"Image verified."}')"
post alice messages '{"id":"review-result","to":"bob","origin":{"agent":"codex","host":"laptop"},"card":{"kind":"info","title":"Re: Review","content":"Image verified.","tags":["agent-result"]}}'
post alice messages/review/handled '{"handled":true}'
curl -fsS -H @"$work/bob.header" "$api/messages" | jq -ce \
  '.messages[] | select(.id=="review" and .remoteStatus.note=="Image verified.") | {id,remoteStatus}'
curl -fsS -H @"$work/bob.header" "$api/messages?inbox=open" | jq -ce \
  '.messages[] | select(.id=="review-result" and .card.tags==["agent-result"]) | {id,from,origin,card}'
curl -fsS -H @"$work/alice.header" "$api/messages?inbox=open" | jq -ce 'select(.messages==[])'

# A 256-level grayscale ramp, padded with a PNG text chunk to two transfer parts.
python3 - "$work/picture.png" <<'PY'
import struct, sys, zlib
from pathlib import Path

def chunk(kind, data):
    body = kind + data
    return struct.pack('>I', len(data)) + body + struct.pack('>I', zlib.crc32(body))

header = struct.pack('>IIBBBBB', 256, 1, 8, 0, 0, 0, 0)
image = (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header)
         + chunk(b'IDAT', zlib.compress(b'\x00' + bytes(range(256)))))
end = chunk(b'IEND', b'')
padding = b'Description\0Grayscale ramp'.ljust(1048576 - len(image) - len(end) - 12, b' ')
Path(sys.argv[1]).write_bytes(image + chunk(b'tEXt', padding) + end)
PY
upload=$(node -p "require('node:crypto').randomUUID()")
for n in 0 1; do
  dd if="$work/picture.png" bs=524288 skip="$n" count=1 2>/dev/null | \
    curl -fsS -H @"$work/alice.header" --data-binary @- "$api/attachments/$upload/parts/$n" | jq -c .
done
commit=$(jq -n --arg upload "$upload" '{uploadId:$upload,name:"picture.png",size:1048576,mime:"image/png"}')
file=$(post alice attachments/commit "$commit")
echo "$file"
id=$(echo "$file" | jq -r .id)
message=$(jq -n --arg id "$id" '{id:"picture-card",to:"bob",files:[{id:$id}],card:{kind:"info",title:"Grayscale ramp",content:"Attached",tags:["image"]}}')
post alice messages "$message"
curl -fsS -H @"$work/bob.header" "$api/attachments/$id" -o "$work/download.png"
bytes=$(wc -c < "$work/download.png")
test "$bytes" -eq 1048576
cmp -s "$work/picture.png" "$work/download.png"
printf 'download bytes=%d cmp=equal\n' "$bytes"
post bob messages/picture-card/read '{}'
post bob messages/picture-card/handled '{"handled":true}'
now=$(node -p 'Date.now()')
post bob status "$(jq -n --argjson at "$now" '{cardId:"picture-card",state:"done",agent:"codex",at:$at}')"
curl -fsS -H @"$work/alice.header" "$api/messages" | jq -ce \
  '.messages[] | select(.id=="picture-card" and .read and .remoteStatus.by=="bob" and .remoteStatus.state=="done") | {id,threadId,read,remoteStatus}'
