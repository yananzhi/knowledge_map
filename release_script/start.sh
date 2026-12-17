#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Project Node guard: tests/dev/Electron all use Node v20.19.1.
if [ -f "$PWD/scripts/lib/node-version.sh" ]; then
  # shellcheck disable=SC1091
  . "$PWD/scripts/lib/node-version.sh"
  require_project_node "$0"
fi

# Project-local browser runtime (never the per-user %LOCALAPPDATA% cache).
# Declare it even when missing so the backend can report the exact expected path.
# Git Bash on Windows needs a Windows path for the Node child; cygpath handles it.
BROWSER_DIR_POSIX="$PWD/vendor/ms-playwright"
BROWSER_DIR_NODE="$BROWSER_DIR_POSIX"
if command -v cygpath >/dev/null 2>&1; then
  BROWSER_DIR_NODE="$(cygpath -w "$BROWSER_DIR_POSIX")"
fi
export KW_PLAYWRIGHT_BROWSERS_PATH="$BROWSER_DIR_NODE"
export KW_DISTRIBUTION="source"
if [ ! -f "$BROWSER_DIR_POSIX/browser-runtime.json" ]; then
  echo "[start] WARNING: browser runtime not provisioned at $BROWSER_DIR_POSIX" >&2
  echo "[start]          run: npm run setup:browser" >&2
fi

# ---------------------------------------------------------------------------
# Start services in release mode
#   - backend : npx tsx (no watch)
#   - frontend: node serve-frontend.js (static dist/ + gzip + /api proxy)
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
mkdir -p "$LOG_DIR"

# --- kill stale processes (cross-platform) ----------------------------------
# Windows Git Bash has no lsof, so reuse scripts/lib/kill-port.sh
# (netstat/taskkill). Linux/macOS keeps the original lsof behavior.
# NOTE: this file already did `cd` to repo root, so $PWD is the root.
if [ -f "$PWD/scripts/lib/kill-port.sh" ]; then
  # shellcheck disable=SC1091
  . "$PWD/scripts/lib/kill-port.sh"
fi
if command -v kill_port >/dev/null 2>&1; then
  kill_port "$BACKEND_PORT" || true
  kill_port "$FRONTEND_PORT" || true
else
  lsof -ti:"$BACKEND_PORT"  2>/dev/null | xargs -r kill -9 2>/dev/null || true
  lsof -ti:"$FRONTEND_PORT" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
fi

# --- build if dist/ is missing ----------------------------------------------
if [ ! -d "packages/frontend/dist" ]; then
  echo "[start] Frontend dist/ not found — running build_release.sh..."
  bash release_script/build_release.sh
fi

# --- start backend ----------------------------------------------------------
# Use the selected Node + local tsx CLI directly (do not let npx pick another Node).
NODE_BIN="${KW_NODE_BIN:-node}"
# Relative paths avoid Git Bash MSYS path-conversion surprises on Windows.
TSX_CLI="node_modules/tsx/dist/cli.mjs"
nohup "$NODE_BIN" "$TSX_CLI" packages/backend/src/index.ts \
  > "$LOG_DIR/backend.log" 2>&1 &
BACKEND_PID=$!
echo "$BACKEND_PID" > "$LOG_DIR/backend.pid"
echo "[start] Backend  PID $BACKEND_PID  (port $BACKEND_PORT)"

# --- start frontend ---------------------------------------------------------
nohup node release_script/serve-frontend.js \
  > "$LOG_DIR/frontend.log" 2>&1 &
FRONTEND_PID=$!
echo "$FRONTEND_PID" > "$LOG_DIR/frontend.pid"
echo "[start] Frontend PID $FRONTEND_PID (port $FRONTEND_PORT)"

# --- wait for backend -------------------------------------------------------
echo -n "[start] Waiting for backend"
for i in $(seq 1 30); do
  if curl -sf "http://127.0.0.1:${BACKEND_PORT}/api/health" > /dev/null 2>&1; then
    echo " OK"
    break
  fi
  echo -n "."
  sleep 0.5
done

echo ""
echo "====================================="
echo "  AI学习Agent (release)"
echo "  后端: http://localhost:${BACKEND_PORT}"
echo "  前端: http://localhost:${FRONTEND_PORT}"
echo "====================================="
