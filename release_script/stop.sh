#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# ---------------------------------------------------------------------------
# Stop release-mode services
# ---------------------------------------------------------------------------

# Load config from .env
# mac-compat: guard with [ -f .env ] before `source`. `source <missing-file>`
# aborts the script under `set -e` even with `|| true` (see build_release.sh
# for the full rationale). macOS has no .env by default → silent exit.
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi
: "${BACKEND_PORT:=3001}"
: "${FRONTEND_PORT:=5173}"

LOG_DIR="$PWD/data/logs"

echo "[stop] Stopping AI学习Agent..."

# --- kill by PID file -------------------------------------------------------
if [ -f "$LOG_DIR/backend.pid" ]; then
  PID=$(cat "$LOG_DIR/backend.pid")
  kill "$PID" 2>/dev/null && echo "[stop] Backend  (PID $PID) stopped" || echo "[stop] Backend  PID $PID not running"
  rm -f "$LOG_DIR/backend.pid"
fi

if [ -f "$LOG_DIR/frontend.pid" ]; then
  PID=$(cat "$LOG_DIR/frontend.pid")
  kill "$PID" 2>/dev/null && echo "[stop] Frontend (PID $PID) stopped" || echo "[stop] Frontend PID $PID not running"
  rm -f "$LOG_DIR/frontend.pid"
fi

# --- fallback: kill by port (cross-platform) ----------------------------------
# Windows Git Bash has no lsof, so reuse scripts/lib/kill-port.sh
# (netstat/taskkill). Linux/macOS keeps the original lsof behavior.
if [ -f "$PWD/scripts/lib/kill-port.sh" ]; then
  # shellcheck disable=SC1091
  . "$PWD/scripts/lib/kill-port.sh"
fi
if command -v kill_port >/dev/null 2>&1; then
  kill_port "$BACKEND_PORT" || true
  kill_port "$FRONTEND_PORT" || true
else
  lsof -ti:"$BACKEND_PORT"  2>/dev/null | xargs -r kill 2>/dev/null && echo "[stop] Port $BACKEND_PORT freed"  || true
  lsof -ti:"$FRONTEND_PORT" 2>/dev/null | xargs -r kill 2>/dev/null && echo "[stop] Port $FRONTEND_PORT freed" || true
fi

echo "[stop] Done."
