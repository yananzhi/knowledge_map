#!/usr/bin/env bash
# chat-cli.sh — Send a prompt to the KnowledgeWorld Agent via HTTP API
# Usage:
#   ./scripts/chat-cli.sh "your prompt here"
#   ./scripts/chat-cli.sh "fix the animation" --node science-light-refraction-intro
#   ./scripts/chat-cli.sh "test" --user default --timeout 180
#
# Options:
#   --node NODE_ID    Set selected_node_id context (default: none)
#   --user USER_ID    Set user ID (default: default)
#   --timeout SECS    Set curl timeout in seconds (default: 300)
#   --session ID      Set session ID (default: auto)
#   --raw             Print raw SSE events (no parsing)
#   --summary         Print parsed summary only (default)

set -euo pipefail
cd "$(dirname "$0")/.."

# Defaults
USER_ID="default"
NODE_ID=""
TIMEOUT=300
SESSION_ID=""
RAW_MODE=false

# Parse arguments
PROMPT=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --node)   NODE_ID="$2"; shift 2 ;;
    --user)   USER_ID="$2"; shift 2 ;;
    --timeout) TIMEOUT="$2"; shift 2 ;;
    --session) SESSION_ID="$2"; shift 2 ;;
    --raw)    RAW_MODE=true; shift ;;
    --summary) RAW_MODE=false; shift ;;
    -*)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 \"prompt\" [--node NODE_ID] [--user USER_ID] [--timeout SECS] [--session ID] [--raw] [--summary]" >&2
      exit 1
      ;;
    *)
      PROMPT="$1"; shift ;;
  esac
done

if [[ -z "$PROMPT" ]]; then
  echo "Usage: $0 \"prompt\" [--node NODE_ID] [--user USER_ID] [--timeout SECS] [--raw]" >&2
  exit 1
fi

# Build request body
BODY="{\"message\": $(printf '%s' "$PROMPT" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))')"
if [[ -n "$NODE_ID" ]]; then
  BODY="${BODY}, \"selected_node_id\": $(printf '%s' "$NODE_ID" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))')"
fi
if [[ -n "$SESSION_ID" ]]; then
  BODY="${BODY}, \"session_id\": $(printf '%s' "$SESSION_ID" | python3 -c 'import sys,json; print(json.dumps(sys.stdin.read()))')"
fi
BODY="${BODY}}"

# Load backend port from .env
BACKEND_PORT=$(grep BACKEND_PORT .env 2>/dev/null | cut -d= -f2 || echo 3001)
URL="http://localhost:${BACKEND_PORT}/api/chat/${USER_ID}"

echo "=== Chat CLI ===" >&2
echo "URL: $URL" >&2
echo "Prompt: $PROMPT" >&2
[[ -n "$NODE_ID" ]] && echo "Node: $NODE_ID" >&2
echo "Timeout: ${TIMEOUT}s" >&2
echo "" >&2

if $RAW_MODE; then
  # Raw mode: just print SSE events
  curl -N -X POST "$URL" \
    -H "Content-Type: application/json" \
    -d "$BODY" \
    --max-time "$TIMEOUT" 2>/dev/null
  echo ""
  exit 0
fi

# Summary mode: parse SSE events and print structured output
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
curl -N -X POST "$URL" \
  -H "Content-Type: application/json" \
  -d "$BODY" \
  --max-time "$TIMEOUT" 2>/dev/null | python3 "$SCRIPT_DIR/chat-cli-parser.py"
