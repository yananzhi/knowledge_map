#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
LIVE_ENV_DIR="$REPO_ROOT/.claude/worktrees/live_env"

if [ ! -d "$LIVE_ENV_DIR" ]; then
  echo "ERROR: live_env worktree not found at $LIVE_ENV_DIR"
  echo "Run: git worktree add .claude/worktrees/live_env -b live_env"
  exit 1
fi

echo "Rebasing live_env onto dev..."
git -C "$LIVE_ENV_DIR" rebase dev

if [ ! -f "$LIVE_ENV_DIR/scripts/restart.sh" ]; then
  echo "ERROR: restart.sh not found in live_env worktree"
  exit 1
fi

bash "$LIVE_ENV_DIR/scripts/restart.sh"
