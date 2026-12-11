#!/usr/bin/env bash
# Runs both roles locally: the relay in the background, a client node in front.
#
#   ./deploy/dev.sh            # relay :8899, client :8900
#   RELAY_PORT=9001 CLIENT_PORT=9002 ./deploy/dev.sh
#
# The browser opens the client port. Stop with Ctrl-C.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

PY=".venv/bin/python"
if [[ ! -x "$PY" ]]; then
  echo "error: $PY missing — run: npm run setup" >&2
  exit 1
fi

RELAY_PORT="${RELAY_PORT:-8899}"
CLIENT_PORT="${CLIENT_PORT:-8900}"
HOST="${HOST:-0.0.0.0}"
TOKEN="${ALLCHAT_CLIENT_TOKEN:-}"

relay_pid=""
cleanup() {
  if [[ -n "$relay_pid" ]] && kill -0 "$relay_pid" 2>/dev/null; then
    kill "$relay_pid" 2>/dev/null || true
    wait "$relay_pid" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

echo "[dev] relay on :${RELAY_PORT} (no web UI)"
PORT="$RELAY_PORT" HOST="$HOST" ALLCHAT_CLIENT_TOKEN="$TOKEN" "$PY" -m server &
relay_pid=$!

for _ in $(seq 1 60); do
  if curl -sf -o /dev/null \
      -H "x-allchat-client: ${TOKEN}" \
      "http://127.0.0.1:${RELAY_PORT}/api/health"; then
    break
  fi
  sleep 0.2
done

echo "[dev] client on :${CLIENT_PORT} — open http://<this-host>:${CLIENT_PORT}"
"$PY" -m client \
  --relay "http://127.0.0.1:${RELAY_PORT}" \
  --port "$CLIENT_PORT" \
  --host "$HOST" \
  ${TOKEN:+--token "$TOKEN"} \
  ${ALLCHAT_TLS_CERT:+--tls-cert "$ALLCHAT_TLS_CERT"} \
  ${ALLCHAT_TLS_KEY:+--tls-key "$ALLCHAT_TLS_KEY"} \
  ${ALLCHAT_TLS_PORT:+--tls-port "$ALLCHAT_TLS_PORT"}
