#!/usr/bin/env bash
set -euo pipefail

# Resolve this script's own directory BEFORE cd'ing: `$(dirname "$0")` would
# otherwise be evaluated against the new cwd and the lib paths below would
# silently miss (see start.sh for the full story — that bug is why `devt` could
# never free its own port).
SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
cd "$SCRIPT_DIR/.."

# Which git worktree am I? Ask git (same path format as `git worktree list`),
# never $PWD — see start.sh.
ROOT=$(git rev-parse --show-toplevel 2>/dev/null || pwd)

# Ports come from .env, but stop.sh must NOT hard-fail without it: stopping has
# to stay possible, and guessing 3001/5173 here could kill the OTHER worktree.
# The tree-scoped cleanup below is path-based, so it is always safe to run.
#
# NOTE: guard with [ -f .env ] before `source`. `source <missing-file>` aborts
# the script under `set -e` even with `|| true` (the load failure is treated as
# a script-level error, not a simple-command failure, so the `||` can't catch
# it). This bit us on macOS where no .env exists — restart.sh died silently
# right at stop.sh with no error printed. Linux worked only because a .env
# happened to exist there.
BACKEND_PORT=""
FRONTEND_PORT=""
if [ -f .env ]; then
  set -a
  source .env
  set +a
else
  echo "WARNING: $ROOT/.env is missing — skipping the port-based cleanup" >&2
  echo "         (guessing 3001/5173 could kill the other worktree)." >&2
fi

echo "Stopping KnowledgeWorld ($ROOT)..."

LOG_DIR="$PWD/data/logs"

# Cross-platform helpers (see lib/kill-port.sh and lib/worktree-guard.sh for the
# rationale: PID files hold wrapper pids, `lsof` is blind on Windows Git Bash,
# and a port-based kill only reaches the server child — restarts used to leave
# the old server, running the old code, holding the port).
# A missing lib is a warning here, not a fatal error: stopping must stay
# possible even from a damaged checkout.
if [ ! -f "$SCRIPT_DIR/lib/kill-port.sh" ] || [ ! -f "$SCRIPT_DIR/lib/worktree-guard.sh" ]; then
  echo "WARNING: $SCRIPT_DIR/lib/{kill-port.sh,worktree-guard.sh} missing —" >&2
  echo "         falling back to PID-file + lsof cleanup (unreliable on Windows)." >&2
else
  . "$SCRIPT_DIR/lib/kill-port.sh"
  . "$SCRIPT_DIR/lib/worktree-guard.sh"
fi

# 1) This tree's dev-server node processes (tsx watch / vite / server) and their
#    descendants. Their `npm run dev` wrappers exit on their own afterwards.
#    Without this step the watchers from every earlier generation survive, pile
#    up, and race the next one for the port (EADDRINUSE, 2026-09-30).
if command -v kill_tree_nodes >/dev/null 2>&1; then
  kill_tree_nodes "$ROOT"
fi

# 2) Kill by PID files (the wrapper pids recorded by start.sh)
if [ -f "$LOG_DIR/backend.pid" ]; then
  PID=$(cat "$LOG_DIR/backend.pid")
  if command -v kill_tree >/dev/null 2>&1; then
    kill_tree "$PID" && echo "Backend (PID $PID + children) stopped" || echo "Backend PID $PID not running"
  else
    kill "$PID" 2>/dev/null && echo "Backend (PID $PID) stopped" || echo "Backend PID $PID not running"
  fi
  rm -f "$LOG_DIR/backend.pid"
fi

if [ -f "$LOG_DIR/frontend.pid" ]; then
  PID=$(cat "$LOG_DIR/frontend.pid")
  if command -v kill_tree >/dev/null 2>&1; then
    kill_tree "$PID" && echo "Frontend (PID $PID + children) stopped" || echo "Frontend PID $PID not running"
  else
    kill "$PID" 2>/dev/null && echo "Frontend (PID $PID) stopped" || echo "Frontend PID $PID not running"
  fi
  rm -f "$LOG_DIR/frontend.pid"
fi

# 3) Authoritative fallback: free the ports — but only the ones we actually know
#    from .env. Never guess: a wrong guess frees (kills) the other worktree.
if [ -n "$BACKEND_PORT" ] || [ -n "$FRONTEND_PORT" ]; then
  if command -v kill_port >/dev/null 2>&1; then
    if [ -n "$BACKEND_PORT" ]; then
      kill_port "$BACKEND_PORT"
    fi
    if [ -n "$FRONTEND_PORT" ]; then
      kill_port "$FRONTEND_PORT"
    fi
  else
    if [ -n "$BACKEND_PORT" ]; then
      lsof -ti:"$BACKEND_PORT" 2>/dev/null | xargs -r kill 2>/dev/null || true
    fi
    if [ -n "$FRONTEND_PORT" ]; then
      lsof -ti:"$FRONTEND_PORT" 2>/dev/null | xargs -r kill 2>/dev/null || true
    fi
  fi
fi

# Clean up old /tmp files if they exist
rm -f /tmp/study-ai-backend.log /tmp/study-ai-frontend.log /tmp/study-ai-backend.pid /tmp/study-ai-frontend.pid

echo "Done."
