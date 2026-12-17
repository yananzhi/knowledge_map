#!/usr/bin/env bash
#
# build_mac.sh - Build macOS Electron app (convenience wrapper)
#
# Usage:
#   ./scripts/build_mac.sh          # macOS x64 (Intel)
#   ./scripts/build_mac.sh arm64    # macOS ARM64 (Apple Silicon)
#
# This is a thin wrapper around build_exe.sh. See that script for full
# documentation on the build pipeline, environment variables, and output.
#

set -euo pipefail

cd "$(dirname "$0")/.."

exec scripts/build_exe.sh mac "$@"
