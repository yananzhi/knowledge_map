#!/usr/bin/env bash
set -euo pipefail

# Resolve this script's own directory BEFORE cd'ing, and use that absolute path
# from here on. `$(dirname "$0")` is evaluated against the NEW cwd after the cd
# below, so `[ -f "$(dirname "$0")/lib/kill-port.sh" ]` was silently FALSE
# whenever the script was invoked with a bare filename — `cd scripts && bash
# start.sh`, which is exactly how the `devt` alias invokes it. Result: kill_port
# / kill_tree_nodes were never defined, the Windows `lsof` fallback matched
# nothing, the old server kept the port, and the new one died on strictPort
# while the banner claimed success. The main tree's `dev` alias goes through
# restart.sh, which calls `bash scripts/start.sh` (correct `scripts/` prefix), so
# only the temp worktree suffered the stale-server / port fights.
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR/.."

# Which git worktree am I? Ask git, never $PWD: under Git Bash $PWD is
# MSYS-style (/d/work_dir/x) while `git worktree list` prints D:/work_dir/x, and
# comparing the two formats makes every tree look "non-primary" to the port
# guard below (= the guard would never fire).
ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)

# Ports come from .env and ONLY from .env — the old `: "${BACKEND_PORT:=3001}"`
# fallback is gone on purpose. A temp worktree whose .env was missing/renamed
# silently fell back to the main tree's ports, and because this script frees its
# own ports before starting, it KILLED the main tree's servers and then served
# the temp tree's code on the main tree's URL (the 2026-09-30 :5173 incident).
#
# NOTE: guard with [ -f .env ] before `source`. `source <missing-file>` aborts
# the script under `set -e` even with `|| true` (a source failure is a
# script-level error, not a simple-command failure; see stop.sh for the history).
if [ ! -f .env ]; then
  echo "ERROR: $ROOT/.env is missing — refusing to start." >&2
  echo "       This script will not guess ports: guessing 3001/5173 here would" >&2
  echo "       kill the main worktree's servers and serve THIS tree on its URL." >&2
  echo "       Copy .env.example to .env and set a pair that no other worktree uses:" >&2
  echo "         BACKEND_PORT=<port>" >&2
  echo "         FRONTEND_PORT=<port>" >&2
  exit 1
fi
set -a
source .env
set +a

if [ -z "${BACKEND_PORT:-}" ] || [ -z "${FRONTEND_PORT:-}" ]; then
  echo "ERROR: BACKEND_PORT and FRONTEND_PORT must both be set in $ROOT/.env" >&2
  exit 1
fi

# Cross-platform helpers:
#   lib/kill-port.sh      — free a TCP port (Windows taskkill / lsof)
#   lib/worktree-guard.sh — refuse unsafe port configs, drop stale dev watchers
# Missing libs are a hard error on purpose: without them the port cleanup is a
# silent no-op on Windows, which is how stale servers kept winning the port.
if [ ! -f "$SCRIPT_DIR/lib/kill-port.sh" ] || [ ! -f "$SCRIPT_DIR/lib/worktree-guard.sh" ]; then
  echo "ERROR: $SCRIPT_DIR/lib/{kill-port.sh,worktree-guard.sh} must exist next to start.sh." >&2
  echo "       Without them the pre-start port cleanup silently does nothing." >&2
  exit 1
fi
. "$SCRIPT_DIR/lib/kill-port.sh"
. "$SCRIPT_DIR/lib/worktree-guard.sh"

# Refuse to start on a configuration that would steal another worktree's ports.
# MUST run before anything is killed.
if command -v guard_ports >/dev/null 2>&1; then
  guard_ports "$ROOT" "$BACKEND_PORT" "$FRONTEND_PORT" || exit 1
fi

# Drop this tree's own dev-server node processes (tsx watch / vite / server) and
# then anything still holding our two ports. The port kill alone is not enough:
# it reaches only the server CHILD, so the `npm run dev` / `tsx watch` wrappers
# survive, pile up, and race the next generation for the port — the EADDRINUSE
# storm visible in data/logs/backend.log on 2026-09-30. On Windows Git Bash
# `lsof` also sees nothing at all (see lib/kill-port.sh). Also drop stale pid
# files so stop.sh can't target a dead wrapper later.
if command -v kill_tree_nodes >/dev/null 2>&1; then
  kill_tree_nodes "$ROOT"
fi
if command -v kill_port >/dev/null 2>&1; then
  kill_port "$BACKEND_PORT"
  kill_port "$FRONTEND_PORT"
else
  lsof -ti:"$BACKEND_PORT" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
  lsof -ti:"$FRONTEND_PORT" 2>/dev/null | xargs -r kill -9 2>/dev/null || true
fi

# Print the PIDs currently holding a port's LISTENING socket (cross-platform).
port_holder() {
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      netstat -ano 2>/dev/null | grep -E "[:.]$1[[:space:]].*LISTENING" | awk '{print $NF}' | sort -u | tr -d '\r' || true
      ;;
    *)
      lsof -ti:"$1" 2>/dev/null | tr -d '\r' || true
      ;;
  esac
}

# Verify the ports are actually free. A missed kill used to leave the old
# server (old code) holding the port while the new one crashed on strictPort —
# and the banner still claimed success. Retry briefly, then fail loudly
# instead of starting into a conflict.
for port in "$BACKEND_PORT" "$FRONTEND_PORT"; do
  tries=0
  holder=$(port_holder "$port")
  while [ -n "$holder" ] && [ "$tries" -lt 5 ]; do
    tries=$((tries + 1))
    sleep 1
    if command -v kill_port >/dev/null 2>&1; then
      kill_port "$port" >/dev/null 2>&1 || true
    fi
    holder=$(port_holder "$port")
  done
  if [ -n "$holder" ]; then
    echo "ERROR: 端口 $port 仍被 PID $holder 占用，无法启动。请手动结束该进程后重试。"
    exit 1
  fi
done
rm -f "$PWD/data/logs/backend.pid" "$PWD/data/logs/frontend.pid"

if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install
fi

# Build shared first — backend tsx watch imports shared/dist/index.js
echo "Building shared package..."
npm run build -w packages/shared

# Log directory (per-worktree isolation)
LOG_DIR="$PWD/data/logs"
mkdir -p "$LOG_DIR"

# Rotate a log before appending: the previous generation is preserved as
# <file>.prev so a crash's evidence survives the next restart (a plain `>`
# used to destroy it — that cost us the mid-message death trace on 2026-09-24).
# Single backup keeps disk bounded; plain `mv -f` is POSIX + bash 3.2 safe.
roll_log() {
  if [ -f "$1" ]; then
    mv -f "$1" "$1.prev"
  fi
}

# Start backend (npm workspaces: use -w to target the package explicitly —
# `npm run dev:backend` only works if the ROOT package.json defines that script,
# which it doesn't. -w resolves to the package's own `dev` script regardless of
# what the root defines, so this is correct on both Linux and macOS.)
roll_log "$LOG_DIR/backend.log"
nohup npm run dev -w packages/backend >> "$LOG_DIR/backend.log" 2>&1 &
BACKEND_PID=$!
echo "Backend started (PID $BACKEND_PID, log: $LOG_DIR/backend.log, prev: $LOG_DIR/backend.log.prev)"

# Start frontend
roll_log "$LOG_DIR/frontend.log"
nohup npm run dev -w packages/frontend >> "$LOG_DIR/frontend.log" 2>&1 &
FRONTEND_PID=$!
echo "Frontend started (PID $FRONTEND_PID, log: $LOG_DIR/frontend.log)"

# Save PIDs
echo "$BACKEND_PID" > "$LOG_DIR/backend.pid"
echo "$FRONTEND_PID" > "$LOG_DIR/frontend.pid"

# Wait for backend to be ready
echo -n "Waiting for backend"
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${BACKEND_PORT}/api/health" > /dev/null 2>&1; then
    echo " OK"
    break
  fi
  echo -n "."
  sleep 0.5
done

# Wait for vite to print its Local: line (cold start transforms ~1000 modules
# and can take 10-20s). The old parse-once raced this: on a slow start the log
# had no Local: line yet, the parse came back empty and the banner fell back to
# a wrong hardcoded port. Poll instead, and grep for "Local" (not "Local:")
# because vite colorizes it as ESC[1mLocal ESC[22m: in the log file.
# Vite colorizes the URL too (ESC[1m around the port), so strip ANSI SGR
# sequences before parsing. printf '\033' is POSIX (bash 3.2 safe).
ESC_SEQ=$(printf '\033')
VITE_LOCAL_LINE=""
for i in $(seq 1 60); do
  VITE_LOCAL_LINE=$(sed -e "s/${ESC_SEQ}\[[0-9;]*m//g" "$LOG_DIR/frontend.log" 2>/dev/null | grep -a "Local" | head -n1 || true)
  [ -n "$VITE_LOCAL_LINE" ] && break
  sleep 0.5
done
PARSED_PORT=$(printf '%s' "$VITE_LOCAL_LINE" | sed -nE 's/.*Local:[[:space:]]+https?:\/\/[^\/]*:([0-9]+).*/\1/p' | head -n1)
# vite was launched with $FRONTEND_PORT from .env (+ strictPort), so the env
# value is the correct fallback — never hardcode 5173 here.
[ -n "$PARSED_PORT" ] && FRONTEND_PORT="$PARSED_PORT"

# Frontend health check: a crashed vite (e.g. strictPort conflict with a
# stale server) must not be reported as success — that exact silent failure
# (banner claimed 5173 while vite had died) happened on 2026-09-30.
FRONTEND_OK=""
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${FRONTEND_PORT}/" > /dev/null 2>&1; then
    FRONTEND_OK=1
    break
  fi
  sleep 0.5
done

echo ""
echo "====================================="
echo "  KnowledgeWorld started"
echo "  工作树: $ROOT"
if [ -n "${VITE_INSTANCE_TITLE:-}" ]; then
  echo "  标识  : $VITE_INSTANCE_TITLE"
fi
echo "  后端: http://localhost:${BACKEND_PORT}"
if [ -n "$FRONTEND_OK" ]; then
  echo "  前端: http://localhost:${FRONTEND_PORT}"
else
  echo "  前端: 启动失败！请查看 $LOG_DIR/frontend.log（常见原因：旧进程占着端口）"
fi
echo "====================================="
[ -n "$FRONTEND_OK" ] || exit 1
