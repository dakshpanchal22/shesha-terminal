#!/usr/bin/env bash
# One container, three processes: engine, seat gateway, desk.
#
# Why one container and not three services: the engine and the gateway bind
# loopback by design, so they must share a network namespace with the thing that
# proxies to them. Only the desk is exposed, and it is the only one that needs a
# public bind.
#
# Why a fresh seat every boot: the platform's disk is ephemeral on a free plan,
# so the seat store is empty on a cold start. Issuing a seat here means the desk
# always has a valid token without anyone touching a console.
set -uo pipefail

ENGINE_PORT="${ENGINE_PORT:-8090}"
GATEWAY_PORT="${GATEWAY_PORT:-8091}"
DESK_PORT="${PORT:-4173}"          # platforms hand the port in as $PORT
DATA_DIR="${DATA_DIR:-/app/data}"
TOKEN="${SHESHA_SEAT_FILE:-/tmp/shesha-seat.token}"
BIN="${SHESHA_ENGINE_BIN:-/usr/local/bin/shesha-engine}"
APP_DIR="${APP_DIR:-/app}"

mkdir -p "$DATA_DIR" /tmp/capture
cd "$APP_DIR"

echo "[boot] backfilling one-minute history from the venues"
# The read API does not backfill on its own; `capture` does, from real venue
# candles. On an ephemeral disk this is what makes a cold start cost a minute of
# history instead of the chart.
"$BIN" capture --out /tmp/capture --db "$DATA_DIR/shesha.db" || echo "[boot] capture failed, continuing"

echo "[boot] starting the read API on $ENGINE_PORT"
"$BIN" serve --port "$ENGINE_PORT" --db "$DATA_DIR/shesha.db" &
ENGINE_PID=$!

for _ in $(seq 1 40); do
  curl -sf "http://127.0.0.1:$ENGINE_PORT/v1/market" | grep -q '"kind":"market"' && break
  sleep 1
done

echo "[boot] issuing a seat for the desk"
rm -f "$TOKEN"
"$BIN" seat issue --label desk-web --tags public --out "$TOKEN" --db "$DATA_DIR/shesha.db"

echo "[boot] starting the gateway on $GATEWAY_PORT"
"$BIN" gateway --port "$GATEWAY_PORT" --engine "http://127.0.0.1:$ENGINE_PORT" --db "$DATA_DIR/shesha.db" &
GATEWAY_PID=$!

echo "[boot] starting the desk on 0.0.0.0:$DESK_PORT"
SHESHA_BIND=0.0.0.0 PORT="$DESK_PORT" SHESHA_SEAT_FILE="$TOKEN" \
  SHESHA_ENGINE="http://127.0.0.1:$GATEWAY_PORT" \
  ./node_modules/.bin/tsx "$APP_DIR/server/desk.ts" &
DESK_PID=$!

trap 'kill $DESK_PID $GATEWAY_PID $ENGINE_PID 2>/dev/null; exit 0' TERM INT
wait -n $ENGINE_PID $GATEWAY_PID $DESK_PID
echo "[boot] a process exited, shutting the container down"
kill $DESK_PID $GATEWAY_PID $ENGINE_PID 2>/dev/null
