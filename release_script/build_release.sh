#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# Project Node guard: build with the same Node the packaged app runs.
if [ -f "$PWD/scripts/lib/node-version.sh" ]; then
  # shellcheck disable=SC1091
  . "$PWD/scripts/lib/node-version.sh"
  require_project_node "$0"
fi

# ---------------------------------------------------------------------------
# Build all packages for release
# 1. npm install (if node_modules missing)
# 2. Playwright browser runtime (project-local, pinned revision)
# 3. shared (required by backend at runtime)
# 4. frontend (vite build → dist/)
# ---------------------------------------------------------------------------

# Load ports from .env (needed by vite build for proxy config, not strictly
# required at build time but kept for consistency)
# mac-compat: guard with [ -f .env ] before `source`. `source <missing-file>`
# aborts the script under `set -e` even with `|| true` (the load failure is a
# script-level error, not a simple-command failure, so `||` can't catch it).
# On macOS there is no .env by default → build_release.sh died silently. Linux
# worked only because a .env happened to exist there.
if [ -f .env ]; then
  set -a
  source .env
  set +a
fi

echo "[build] Installing dependencies..."
npm install

echo "[build] 1/4  Playwright browser runtime (project-local)..."
"${KW_NODE_BIN:-node}" scripts/provision-playwright-runtime.mjs \
  --target vendor/ms-playwright --prune

echo "[build] 2/4  shared (tsc)..."
npm run build -w packages/shared

echo "[build] 3/4  frontend (vite build)..."
npm run build -w packages/frontend

echo "[build] 4/4  backend build-info.json..."
node --import tsx packages/backend/scripts/write-build-info.ts

echo "[build] Done."
