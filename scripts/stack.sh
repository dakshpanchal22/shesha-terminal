#!/usr/bin/env bash
# Start the whole stack on loopback and leave it running until this script is
# killed: engine read API (8080), seat gateway (8081), desk server (4173).
#
#   ./scripts/stack.sh            start and wait
#   ./scripts/stack.sh --check    start, prove every hop, then stop
set -uo pipefail

ENGINE_REPO="${SHESHA_ENGINE_REPO:-/workspace/shesha-engine}"
TERMINAL_REPO="${SHESHA_TERMINAL_REPO:-/workspace/shesha-terminal}"
BIN="$ENGINE_REPO/target/release/shesha-engine"
ENGINE_PORT="${ENGINE_PORT:-8090}"
GATEWAY_PORT="${GATEWAY_PORT:-8091}"
DESK_PORT="${DESK_PORT:-4173}"
DB="$ENGINE_REPO/data/shesha.db"
TOKEN="${SHESHA_SEAT_FILE:-/tmp/shesha-seat.token}"

cd "$ENGINE_REPO" || exit 1
mkdir -p data

"$BIN" serve --port "$ENGINE_PORT" >/tmp/shesha-engine.log 2>&1 &
ENGINE_PID=$!

echo "waiting for the first composite..."
for _ in $(seq 1 40); do
  if curl -sf "http://127.0.0.1:$ENGINE_PORT/v1/market" | grep -q '"kind":"market"'; then break; fi
  sleep 1
done

if [ ! -s "$TOKEN" ]; then
  "$BIN" seat issue --label desk-1 --tags public --out "$TOKEN" --db "$DB" >>/tmp/shesha-engine.log 2>&1
  echo "seat issued: $(basename "$TOKEN")"
fi

"$BIN" gateway --port "$GATEWAY_PORT" --engine "http://127.0.0.1:$ENGINE_PORT" --db "$DB" >/tmp/shesha-gateway.log 2>&1 &
GATEWAY_PID=$!

cd "$TERMINAL_REPO" || exit 1
SHESHA_SEAT_FILE="$TOKEN" SHESHA_ENGINE="http://127.0.0.1:$GATEWAY_PORT" PORT="$DESK_PORT" \
  ./node_modules/.bin/tsx server/desk.ts >/tmp/shesha-desk.log 2>&1 &
DESK_PID=$!

cleanup() {
  kill "$DESK_PID" "$GATEWAY_PID" "$ENGINE_PID" 2>/dev/null
  wait 2>/dev/null
}
trap cleanup EXIT INT TERM

for _ in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:$DESK_PORT/v1/market" >/dev/null; then break; fi
  sleep 0.5
done

if [ "${1:-}" = "--check" ]; then
  echo "--- 401 without a seat (direct to gateway)"
  curl -s -o /dev/null -w '%{http_code}\n' "http://127.0.0.1:$GATEWAY_PORT/v1/market"
  echo "--- through the desk (seat injected server-side)"
  curl -s "http://127.0.0.1:$DESK_PORT/v1/market" | head -c 220; echo
  echo "--- health"
  curl -s "http://127.0.0.1:$DESK_PORT/v1/health"; echo
  exit 0
fi

echo "desk: http://127.0.0.1:$DESK_PORT  (engine $ENGINE_PORT, gateway $GATEWAY_PORT)"
wait
