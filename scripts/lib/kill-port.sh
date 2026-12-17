#!/usr/bin/env bash
# Cross-platform "free a TCP port" helper, sourced by start.sh / stop.sh.
#
# WHY THIS EXISTS: on Windows Git Bash, `lsof` cannot see Windows processes, so
# the old `lsof -ti:PORT | xargs kill || true` fallback silently did nothing.
# Combined with stop.sh killing only the `nohup npm run dev` WRAPPER pid (not
# the node/vite child), restarts appeared to succeed while the pre-restart
# server kept the port and kept serving stale modules to the browser. That cost
# hours of chasing phantom "my fix isn't taking effect" reports — hard refresh
# doesn't help if the server itself is the old one.
#
# Usage (POSIX + bash 3.2 safe):
#   . "$(dirname "$0")/lib/kill-port.sh"
#   kill_port 5173

# Kill whatever holds a LISTENING socket on the given TCP port.
kill_port() {
  local port="$1"
  local pids=""
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      # netstat -ano → "  TCP    0.0.0.0:5173  0.0.0.0:0  LISTENING  9552"
      pids=$(netstat -ano 2>/dev/null | grep -E "[:.]${port}[[:space:]].*LISTENING" | awk '{print $NF}' | sort -u || true)
      if [ -n "$pids" ]; then
        for pid in $pids; do
          # `//F //PID` — a single leading slash gets path-mangled by MSYS.
          taskkill //F //PID "$pid" >/dev/null 2>&1 || true
        done
        echo "Port $port: killed PID(s) $pids"
      fi
      ;;
    *)
      pids=$(lsof -ti:"$port" 2>/dev/null || true)
      if [ -n "$pids" ]; then
        # macOS xargs has no -r; feed via stdin only when non-empty (already checked).
        echo "$pids" | xargs kill -9 2>/dev/null || true
        echo "Port $port: killed PID(s) $pids"
      fi
      ;;
  esac
}

# Kill a process and its descendants (best-effort; PID files hold wrappers).
kill_tree() {
  local pid="$1"
  [ -n "$pid" ] || return 0
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      taskkill //F //T //PID "$pid" >/dev/null 2>&1 || true
      ;;
    *)
      # Kill children first so no orphan keeps the port.
      local child
      child=$(pgrep -P "$pid" 2>/dev/null || true)
      if [ -n "$child" ]; then
        for c in $child; do kill -9 "$c" 2>/dev/null || true; done
      fi
      kill -9 "$pid" 2>/dev/null || true
      ;;
  esac
}
