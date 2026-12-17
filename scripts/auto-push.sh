#!/usr/bin/env bash
set -uo pipefail

REPO_DIR="/home/zaczh/workdir/knowledge_world"
BRANCH="dev"
PUSH_LOG="/home/zaczh/auto-push.log"

cd "$REPO_DIR"

log() {
  local level="$1"; shift
  local msg="$*"
  local ts
  ts=$(date '+%Y-%m-%d %H:%M:%S')
  local line="$ts [$level] $msg"
  echo "$line"
  echo "$line" >> "$PUSH_LOG"
}

die() {
  log "FAIL" "$*"
  exit 1
}

log "INFO" "=== auto-push start ==="

# Ensure we are on dev
current_branch=$(git rev-parse --abbrev-ref HEAD) || die "git rev-parse failed"
if [ "$current_branch" != "$BRANCH" ]; then
  git checkout "$BRANCH" || die "checkout $BRANCH failed"
fi

# Stash any uncommitted changes
stashed=false
if ! git diff --quiet 2>/dev/null || ! git diff --cached --quiet 2>/dev/null || [ -n "$(git ls-files --others --exclude-standard)" ]; then
  git stash push -m "auto-push-stash-$(date +%Y%m%d-%H%M%S)" --include-untracked || die "git stash failed"
  stashed=true
  log "INFO" "stashed uncommitted changes"
fi

# Pull --rebase
if ! git pull --rebase origin "$BRANCH" 2>&1; then
  log "WARN" "git pull --rebase failed, attempting push anyway"
fi

# Push
push_output=$(git push origin "$BRANCH" 2>&1) && push_rc=0 || push_rc=$?

last_commit=$(git log -1 --format='%h %s' 2>/dev/null) || last_commit="(unable to read commit)"

if [ "$push_rc" -eq 0 ]; then
  log "OK" "push succeeded | last commit: $last_commit"
else
  log "FAIL" "push failed (exit $push_rc) | last commit: $last_commit | reason: $push_output"
fi

# Restore stash if we made one
if [ "$stashed" = true ]; then
  if git stash pop; then
    log "INFO" "restored stashed changes"
  else
    log "WARN" "git stash pop failed"
  fi
fi

log "INFO" "=== auto-push end ==="
