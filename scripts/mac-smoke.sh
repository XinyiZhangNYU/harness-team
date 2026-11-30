#!/bin/bash
# Starts a packaged macOS build with its own data, waits until its core answers /api/session with this package's
# version and serves the page at /, then ends it. On failure the app's output and newest log are printed.
# Usage: scripts/mac-smoke.sh "release/mac-arm64/Harness Team.app"
set -u
APP="${1:?path to Harness Team.app}"
EXE="$APP/Contents/MacOS/Harness Team"
WANT="$(node -p "require('./package.json').version")"
DATA="$(mktemp -d)"
USERDATA="$(mktemp -d)"
OUT="$(mktemp)"

HT_DATA_DIR="$DATA" "$EXE" --user-data-dir="$USERDATA" >"$OUT" 2>&1 &
PID=$!

finish() {
  kill "$PID" 2>/dev/null
  for _ in $(seq 1 20); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done
  kill -9 "$PID" 2>/dev/null
  rm -rf "$DATA" "$USERDATA" "$OUT"
}

fail() {
  echo "FAILED: $1"
  echo "--- app output"
  cat "$OUT"
  # With HT_DATA_DIR the log is in the data folder (never the one of the app in use on this Mac).
  LOG="$(find "$DATA/logs" -name '*.log' 2>/dev/null | head -1)"
  if [ -n "$LOG" ]; then
    echo "--- $LOG"
    tail -n 200 "$LOG"
  fi
  finish
  exit 1
}

PORT=""
VERSION=""
DEADLINE=$((SECONDS + 90))
while [ "$SECONDS" -lt "$DEADLINE" ]; do
  kill -0 "$PID" 2>/dev/null || fail "the app exited"
  PORT="$(grep -oE 'listening on http://127\.0\.0\.1:[0-9]+' "$DATA/logs/core.log" 2>/dev/null | tail -1 | grep -oE '[0-9]+$')"
  if [ -n "$PORT" ] && [ -s "$DATA/access-token" ]; then
    VERSION="$(curl -fsS -H "Authorization: Bearer $(cat "$DATA/access-token")" "http://127.0.0.1:$PORT/api/session" 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",(c)=>s+=c).on("end",()=>{try{console.log(JSON.parse(s).serverVersion??"")}catch{}})')"
    [ "$VERSION" = "$WANT" ] && break
  fi
  sleep 2
done
[ "$VERSION" = "$WANT" ] || fail "/api/session did not report serverVersion $WANT within 90 s (port: ${PORT:-none}, got: ${VERSION:-nothing})"
echo "core on 127.0.0.1:$PORT, serverVersion $VERSION"

PAGE="$(curl -sS -o /dev/null -w '%{http_code} %{content_type}' "http://127.0.0.1:$PORT/")"
echo "GET / -> $PAGE"
case "$PAGE" in
  "200 text/html"*) ;;
  *) fail "GET / answered $PAGE" ;;
esac

finish
echo "smoke test passed"
