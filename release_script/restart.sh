#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# ---------------------------------------------------------------------------
# Restart services in release mode (rebuild → stop → start)
# ---------------------------------------------------------------------------

echo "[restart] Building latest release..."
bash release_script/build_release.sh

echo "[restart] Stopping existing services..."
bash release_script/stop.sh

sleep 1

echo "[restart] Starting services..."
bash release_script/start.sh
