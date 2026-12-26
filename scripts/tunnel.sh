#!/usr/bin/env bash
# One line to put the terminal on a public URL from this machine.
#
#   ./scripts/tunnel.sh
#
# It starts the stack if it is not already up, opens a Cloudflare Quick Tunnel to
# the desk server, waits for the URL and prints it. The URL is random and dies
# with the process: run this again and you get a new one.
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

DESK_PORT="${DESK_PORT:-4173}"
CLOUDFLARED="${CLOUDFLARED:-/workspace/bin/cloudflared}"
LOG="${TUNNEL_LOG:-/tmp/tunnel.log}"

if [ ! -x "$CLOUDFLARED" ]; then
  echo "cloudflared not found at $CLOUDFLARED" >&2
  echo "install: curl -sSL -o \"$CLOUDFLARED\" https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 && chmod +x \"$CLOUDFLARED\"" >&2
  exit 1
fi

if ! curl -sf "http://127.0.0.1:$DESK_PORT/v1/market" >/dev/null 2>&1; then
  echo "starting the stack (engine, gateway, desk)..." >&2
  setsid ./scripts/stack.sh >/tmp/stack.log 2>&1 &
  for _ in $(seq 1 60); do
    curl -sf "http://127.0.0.1:$DESK_PORT/v1/market" >/dev/null 2>&1 && break
    sleep 1
  done
fi

pkill -x cloudflared 2>/dev/null
sleep 2
: > "$LOG"
setsid "$CLOUDFLARED" tunnel --url "http://127.0.0.1:$DESK_PORT" --no-autoupdate >"$LOG" 2>&1 &

URL=""
for _ in $(seq 1 40); do
  URL="$(grep -o 'https://[a-z0-9-]*\.trycloudflare\.com' "$LOG" 2>/dev/null | head -1)"
  [ -n "$URL" ] && break
  sleep 1
done

if [ -z "$URL" ]; then
  echo "no URL after 40s; last lines of $LOG:" >&2
  tail -5 "$LOG" >&2
  exit 1
fi

# Prove the tunnel answers before handing the link over. A fresh tunnel needs a
# few seconds for DNS and the edge route, so wait for a real 200 rather than
# printing a link that 530s for the first half minute.
code="000"
for _ in $(seq 1 40); do
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$URL/v1/market")"
  [ "$code" = "200" ] && break
  sleep 3
done
echo "$URL"
echo "market over the tunnel: HTTP $code" >&2
echo "up until this process or the machine stops; no uptime guarantee (Cloudflare Quick Tunnel)" >&2
