#!/usr/bin/env bash
# Local demo: ffmpeg -> mock "Stream" origin -> relay Durable Object (Miniflare)
# -> local R2 -> edge Worker -> hls.js player at http://localhost:8787/dev/player
#
# Requires: ffmpeg, pnpm install. Nothing touches Cloudflare.
set -euo pipefail
cd "$(dirname "$0")/.."

WORKER_PORT="${WORKER_PORT:-8787}"
ORIGIN_PORT="${ORIGIN_PORT:-8788}"
INPUT_ID="${INPUT_ID:-demo-input}"
WEBHOOK_SECRET="demo-webhook-secret"

command -v ffmpeg >/dev/null || { echo "ffmpeg not found"; exit 1; }
mkdir -p demo/.out

cleanup() {
  trap - EXIT INT TERM
  # The origin sends live_input.disconnected on SIGINT; give the relay a moment.
  [[ -n "${ORIGIN_PID:-}" ]] && kill -INT "$ORIGIN_PID" 2>/dev/null && sleep 2
  # wrangler shuts down workerd cleanly on SIGINT (it ignores SIGTERM).
  [[ -n "${WORKER_PID:-}" ]] && kill -INT "$WORKER_PID" 2>/dev/null
  wait 2>/dev/null || true
}
trap cleanup EXIT INT TERM

echo "[demo] starting relay Worker on :$WORKER_PORT (wrangler dev, local only)"
node_modules/.bin/wrangler dev --port "$WORKER_PORT" --persist-to demo/.out/state \
  --var "STREAM_ORIGIN_BASE:http://localhost:$ORIGIN_PORT" \
  --var "DEV_MODE:true" \
  --var "STREAM_WEBHOOK_SECRET:$WEBHOOK_SECRET" \
  --var "VIEWER_TOKEN_SECRET:demo-viewer-secret" \
  --var "KEY_ENCRYPTION_SECRET:demo-kek-secret" \
  --var "WINDOW_SEGMENTS:6" \
  --var "DISCONNECT_GRACE_MS:5000" \
  > demo/.out/worker.log 2>&1 &
WORKER_PID=$!

for _ in $(seq 1 60); do
  curl -fsS "http://localhost:$WORKER_PORT/dev/player" >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS "http://localhost:$WORKER_PORT/dev/player" >/dev/null || { echo "worker did not start; see demo/.out/worker.log"; exit 1; }

echo "[demo] starting mock Stream origin on :$ORIGIN_PORT"
node demo/mock-stream-origin.mjs --port "$ORIGIN_PORT" --input "$INPUT_ID" \
  --worker "http://localhost:$WORKER_PORT" --secret "$WEBHOOK_SECRET" "$@" &
ORIGIN_PID=$!

cat <<MSG

[demo] Player:  http://localhost:$WORKER_PORT/dev/player   (stream ID: $INPUT_ID)
[demo] Status:  http://localhost:$WORKER_PORT/status/$INPUT_ID
[demo] Worker log: demo/.out/worker.log
[demo] Ctrl-C stops ffmpeg, sends live_input.disconnected, and shuts down.

MSG
wait "$ORIGIN_PID"
