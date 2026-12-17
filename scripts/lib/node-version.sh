#!/usr/bin/env bash
# Project Node version guard.
#
# The project must run on the same Node version as the packaged Electron app
# (v20.19.1). PATH may point at v22/v24 on developer machines; do not trust it.
#
# Usage (after cd to repo root):
#   . "$PWD/scripts/lib/node-version.sh"
#   require_project_node "$0"
#
# Resolution order:
#   1. KW_NODE_BIN (explicit override)
#   2. `node` on PATH, if it is already v20.19.1
#   3. common nvm install locations for v20.19.1
#   4. fail with instructions
#
# Overrides:
#   KW_NODE_BIN=<path to node>   use an explicit binary
#   KW_SKIP_NODE_CHECK=1         bypass the check (emergency only)

_project_node_version() {
  "$1" --version 2>/dev/null || true
}

_project_node_first_existing() {
  for candidate in "$@"; do
    [ -n "$candidate" ] || continue
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  return 1
}

require_project_node() {
  local script_name="${1:-$0}"
  local required="v20.19.1"

  if [ "${KW_SKIP_NODE_CHECK:-0}" = "1" ]; then
    echo "[node] WARNING: KW_SKIP_NODE_CHECK=1 — skipping Node version check" >&2
    return 0
  fi

  local node_bin="${KW_NODE_BIN:-}"
  local actual=""

  if [ -n "$node_bin" ]; then
    actual="$(_project_node_version "$node_bin")"
  else
    actual="$(_project_node_version node)"
    if [ "$actual" = "$required" ]; then
      node_bin="node"
    fi
  fi

  # PATH is not compliant (or empty): look for the project's nvm install.
  if [ -z "$node_bin" ] || [ "$actual" != "$required" ]; then
    local found=""
    found="$(_project_node_first_existing \
      "${LOCALAPPDATA:-}/nvm/v20.19.1/node.exe" \
      "${APPDATA:-}/nvm/v20.19.1/node.exe" \
      "${HOME:-}/.nvm/versions/node/v20.19.1/bin/node" \
      "/usr/local/nvm/versions/node/v20.19.1/bin/node" \
      "/opt/nvm/versions/node/v20.19.1/bin/node")" || true
    if [ -n "$found" ]; then
      node_bin="$found"
      actual="$(_project_node_version "$node_bin")"
      echo "[node] using $node_bin ($actual)"
    fi
  fi

  if [ -z "$node_bin" ] || [ "$actual" != "$required" ]; then
    echo "" >&2
    echo "[node] ERROR: Node $required is required, but '${node_bin:-node}' is ${actual:-not found}." >&2
    echo "[node]        The packaged app runs on Electron's bundled Node $required." >&2
    echo "[node]        Do not trust 'nvm use' output; point at the binary explicitly:" >&2
    echo "" >&2
    echo "  KW_NODE_BIN=\"\$(nvm root)/v20.19.1/node.exe\" bash ${script_name}" >&2
    echo "" >&2
    return 1
  fi

  export KW_NODE_BIN="$node_bin"

  # Put the selected Node's directory first so npm/npx resolve to the same version.
  case "$node_bin" in
    */*|*\\*)
      local node_dir
      node_dir="$(cd "$(dirname "$node_bin")" && pwd)"
      export PATH="${node_dir}${PATH:+:${PATH}}"
      ;;
  esac
}
