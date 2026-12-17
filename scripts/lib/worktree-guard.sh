#!/usr/bin/env bash
# Cross-worktree safety helpers, sourced by start.sh / stop.sh.
#
# WHY THIS EXISTS (the 2026-09-30 :5173 incident):
# `dev` (main worktree, 3001/5173) and `devt` (temp worktree, 3002/5174) are two
# git worktrees of the SAME repo, and they are configured ONLY by <tree>/.env.
# start.sh frees its own configured ports before starting, so a tree whose ports
# are wrong does not merely fail: it KILLS the other tree's servers and then
# serves its own code on the other tree's URL. That is how kw_tmp code ended up
# on http://localhost:5173 — a missing/renamed .env used to fall back to
# BACKEND_PORT=3001 / FRONTEND_PORT=5173.
#
# Two guards:
#   guard_ports      abort if the ports are unusable, if a non-primary worktree
#                    claims the primary tree's ports (3001/5173), or if another
#                    worktree claims the exact same port pair
#   kill_tree_nodes  kill THIS worktree's dev-server node processes (tsx watch /
#                    vite / server) plus their descendants, so stale watchers
#                    cannot pile up and race the next generation for the port
#
# Usage (POSIX + bash 3.2 safe):
#   . "$(dirname "$0")/lib/worktree-guard.sh"
#   guard_ports "$ROOT" "$BACKEND_PORT" "$FRONTEND_PORT" || exit 1
#   kill_tree_nodes "$ROOT"
#
# kill_tree_nodes needs kill_tree() from lib/kill-port.sh — source that first.

# Ports owned by the primary (main) worktree. Every other worktree MUST pick a
# different pair; that is the entire contract behind `dev` vs `devt`.
PRIMARY_BACKEND_PORT=3001
PRIMARY_FRONTEND_PORT=5173

# All worktree roots of this repo, main worktree first (git prints it first).
worktree_roots() {
  git -C "$1" worktree list --porcelain 2>/dev/null \
    | awk '/^worktree /{ sub(/^worktree /, ""); print }'
}

# Read KEY=value from a .env file WITHOUT sourcing it (no side effects, and it
# stays quiet when the file is missing). Strips optional surrounding quotes.
env_value() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 0
  sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$file" 2>/dev/null \
    | tail -n1 | tr -d '\r' | sed -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//"
}

# Refuse an unsafe port configuration. Returns 1 after explaining why, so the
# caller can abort BEFORE anything gets killed.
guard_ports() {
  local root="$1" backend="$2" frontend="$3"
  local primary="" wt="" wt_env_b="" wt_env_f="" bad=""

  case "$backend" in ''|*[!0-9]*) bad="BACKEND_PORT='$backend'" ;; esac
  case "$frontend" in ''|*[!0-9]*) bad="$bad FRONTEND_PORT='$frontend'" ;; esac
  if [ -n "$bad" ]; then
    echo "ERROR: ports must be numeric — got $bad" >&2
    return 1
  fi

  primary=$(worktree_roots "$root" | head -n1)
  [ -n "$primary" ] || primary="$root"

  # (1) A non-primary worktree must never claim the primary tree's ports: it
  # would silently take over the main service, which is the whole failure mode.
  if [ "$root" != "$primary" ]; then
    if [ "$backend" = "$PRIMARY_BACKEND_PORT" ] || [ "$frontend" = "$PRIMARY_FRONTEND_PORT" ]; then
      echo "ERROR: $root is not the primary worktree but claims its port(s)." >&2
      echo "       primary worktree: $primary (${PRIMARY_BACKEND_PORT}/${PRIMARY_FRONTEND_PORT})" >&2
      echo "       this worktree   : $root (${backend}/${frontend})" >&2
      echo "       Fix .env so each worktree owns a distinct port pair." >&2
      return 1
    fi
  fi

  # (2) No two worktrees may declare the same pair. Only a .env declaring BOTH
  # ports counts as a service config — a docs-only worktree may carry a partial
  # .env (e.g. only FRONTEND_PORT) and is not a competitor.
  while IFS= read -r wt; do
    if [ -z "$wt" ] || [ "$wt" = "$root" ]; then
      continue
    fi
    wt_env_b=$(env_value "$wt/.env" BACKEND_PORT)
    wt_env_f=$(env_value "$wt/.env" FRONTEND_PORT)
    if [ -z "$wt_env_b" ] || [ -z "$wt_env_f" ]; then
      continue
    fi
    if [ "$wt_env_b" = "$backend" ] && [ "$wt_env_f" = "$frontend" ]; then
      # An identical pair is fatal against the PRIMARY tree: this tree would take
      # over the main service. Against any other worktree it stays a warning —
      # docs-only worktrees are routinely created by copying a .env and never run
      # a server, so they must not be able to block `dev` / `devt`.
      if [ "$wt" = "$primary" ]; then
        echo "ERROR: port pair ${backend}/${frontend} is also claimed by the primary worktree $wt/.env" >&2
        echo "       Starting here would kill the main service." >&2
        return 1
      fi
      echo "WARNING: port pair ${backend}/${frontend} is also claimed by $wt/.env" >&2
      echo "         Two service worktrees on one pair fight for the port — the last one started wins." >&2
      continue
    fi
    if [ "$wt_env_b" = "$backend" ]; then
      echo "WARNING: $wt/.env also declares BACKEND_PORT=$backend — do not run both at once." >&2
    fi
    if [ "$wt_env_f" = "$frontend" ]; then
      echo "WARNING: $wt/.env also declares FRONTEND_PORT=$frontend — do not run both at once." >&2
    fi
  done < <(worktree_roots "$root")
  return 0
}

# List the dev-server node pids belonging to this worktree.
# Identified by command line (tsx watch / vite / server-main) + this tree's own
# path — never by PID files (they go stale and PIDs get recycled) — and
# restricted to node.exe so a shell whose command line merely mentions the path
# can never be hit.
tree_node_pids() {
  local root="$1"
  local win_root=""
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      # $root is git's D:/... form; child command lines use D:\... too.
      win_root=$(printf '%s' "$root" | tr '/' '\\')
      powershell -NoLogo -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { \$_.CommandLine -and (\$_.CommandLine -like '*${win_root}*' -or \$_.CommandLine -like '*${root}*') -and \$_.CommandLine -match 'tsx|vite|server-main' } | ForEach-Object { \$_.ProcessId }" 2>/dev/null | tr -d '\r' || true
      ;;
    *)
      pgrep -f "$root.*(tsx|vite|server-main)" 2>/dev/null || true
      ;;
  esac
}

# Kill those pids and their descendants. The surrounding `npm run dev` /
# `cmd /c tsx watch` wrappers exit on their own once their child is gone, so
# this is what keeps the wrapper pile-up (and its port races) from growing.
kill_tree_nodes() {
  local root="$1"
  local pids="" pid=""
  if ! command -v kill_tree >/dev/null 2>&1; then
    return 0
  fi
  pids=$(tree_node_pids "$root")
  if [ -z "$pids" ]; then
    return 0
  fi
  for pid in $pids; do
    kill_tree "$pid"
  done
  echo "Tree: stopped stale dev-server pid(s) $(printf '%s' "$pids" | tr '\n' ' ')"
}
