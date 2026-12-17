#!/usr/bin/env bash
#
# build_exe.sh - Cross-compile Electron app for Windows / macOS / Linux
#
# Description:
#   Full build pipeline: install deps -> compile shared/backend/frontend/electron
#   -> package with electron-builder. Windows produces an NSIS installer,
#   macOS produces a DMG, and Linux produces a ZIP.
#
#   Uses China Electron mirrors by default (npmmirror.com) to avoid ECONNRESET in
#   mainland China. Override with environment variables if needed.
#
# Prerequisites:
#   - Node.js v20.19.1 (same as Electron's bundled Node)
#   - npm
#
# Usage:
#   ./scripts/build_exe.sh [PLATFORM] [ARCH]
#
# Arguments:
#   PLATFORM  Target platform (default: win)
#             win     - Windows (NSIS installer)
#             mac     - macOS (DMG, unsigned - see notes below)
#             linux   - Linux (.zip)
#             all     - Build all three platforms at once
#
#   ARCH      Target architecture (default: x64)
#             x64      - Intel/AMD 64-bit (most common)
#             arm64    - ARM 64-bit (Apple Silicon, Snapdragon laptops, etc.)
#             universal - Mac only: universal binary (x64 + arm64 in one app).
#                        Requires building natively on macOS. Produces a single
#                        .app / .dmg that runs on both Intel and Apple
#                        Silicon Macs. Package size is roughly 2x a single-arch
#                        build (~200-250 MB vs ~120 MB).
#
# Examples:
#   ./scripts/build_exe.sh              # Windows x64 (default)
#   ./scripts/build_exe.sh win arm64    # Windows ARM64
#   ./scripts/build_exe.sh mac          # macOS x64 (Intel)
#   ./scripts/build_exe.sh mac arm64    # macOS ARM64 (Apple Silicon)
#   ./scripts/build_exe.sh mac universal # macOS Universal (x64+arm64, recommended for distribution)
#   ./scripts/build_exe.sh linux        # Linux x64
#   ./scripts/build_exe.sh all          # All platforms x64
#
# Environment variables:
#   ELECTRON_MIRROR                    Electron binary download URL prefix
#                                      (default: https://npmmirror.com/mirrors/electron/)
#   ELECTRON_BUILDER_BINARIES_MIRROR   electron-builder binaries download URL prefix
#                                      (default: https://npmmirror.com/mirrors/electron-builder-binaries/)
#   OBFUSCATE_LEVEL                    Backend bundle obfuscation level
#                                      (none|light|medium|heavy, default: heavy)
#                                      Set to none/light/medium to debug with cleaner stacks.
#
# Output:
#   dist-electron/KnowledgeWorld-{version}-setup.exe  (Windows)
#   dist-electron/KnowledgeWorld-{version}.dmg        (macOS)
#   dist-electron/KnowledgeWorld-{version}-linux.zip  (Linux)
#   Plus unpacked directories for quick local testing.
#
# Notes:
#   - macOS builds from non-macOS hosts are UNSIGNED. Users must right-click ->
#     Open to bypass Gatekeeper on first launch. Code signing requires a Mac + Apple
#     Developer certificate.
#   - macOS DMG format is NOT supported for cross-compilation; build on macOS.
#   - The "all" platform builds sequentially; each platform downloads its own Electron
#     binary (~100-120 MB each), so total download size is ~300-360 MB.
#   - asar is DISABLED (asar: false in electron-builder.yml) because Node's ESM
#     resolver cannot find bare specifiers like @knowledge-world/backend from inside
#     an asar archive. The ZIP output still compresses everything, so download size
#     is similar to asar builds.
#

set -euo pipefail

cd "$(dirname "$0")/.."

# Project Node guard: v20.19.1 (same as Electron's bundled Node).
if [ -f "$PWD/scripts/lib/node-version.sh" ]; then
  # shellcheck disable=SC1091
  . "$PWD/scripts/lib/node-version.sh"
  require_project_node "$0"
fi

# ---- Configuration ----
APP_NAME="KnowledgeWorld"
VERSION=$(node -e "const p=require('./package.json');console.log(p.version)")
ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
ELECTRON_BUILDER_BINARIES_MIRROR="${ELECTRON_BUILDER_BINARIES_MIRROR:-https://npmmirror.com/mirrors/electron-builder-binaries/}"
CONFIG="packages/electron/electron-builder.yml"

export ELECTRON_MIRROR
export ELECTRON_BUILDER_BINARIES_MIRROR

# ---- Parse arguments ----
PLATFORM="${1:-win}"
ARCH="${2:-x64}"

START_TIME=$(date +%s)

echo "========================================"
echo "  ${APP_NAME} ${VERSION} - Build"
echo "  Platform: ${PLATFORM}  Arch: ${ARCH}"
echo "  Start: $(date '+%Y-%m-%d %H:%M:%S')"
echo "========================================"
echo ""

# ---- Step 0: Environment check ----
command -v node >/dev/null 2>&1 || { echo "[ERROR] Node.js is not installed"; exit 1; }
command -v npm >/dev/null 2>&1 || { echo "[ERROR] npm is not found"; exit 1; }

# ---- Step 1: Install dependencies ----
if [ ! -d "node_modules" ]; then
    echo "[1/7] Installing dependencies..."
    npm install
else
    echo "[1/7] Dependencies already installed, skipping npm install."
fi

# Ensure electron and electron-builder are available
if [ ! -d "node_modules/electron" ] || [ ! -d "node_modules/electron-builder" ]; then
    echo "[1/7] Installing Electron packages (using China mirror)..."
    npm install -w packages/electron
fi

# ---- Step 2: Build shared package (tsc + esbuild minify) ----
echo "[2/8] Building @knowledge-world/shared (tsc + esbuild minify)..."
npm run build:bundle -w packages/shared

# ---- Step 3: Build backend package ----
echo "[3/8] Building @knowledge-world/backend (tsc)..."
npm run build -w packages/backend

# ---- Step 4: Bundle backend for production ----
# esbuild bundles server-main.ts into a single minified file (dist-bundle/backend.js).
# This is required for Electron packaging — electron-builder copies dist-bundle/
# into the output. Without this step, the packaged app would use a stale or missing
# backend.js, causing 404 on "/" (no frontend static file serving).
# OBFUSCATE_LEVEL defaults to heavy (verified runnable on Windows Electron).
# Set OBFUSCATE_LEVEL=none|light|medium to debug with cleaner stacks.
export OBFUSCATE_LEVEL="${OBFUSCATE_LEVEL:-heavy}"
echo "[4/8] OBFUSCATE_LEVEL=${OBFUSCATE_LEVEL}"
echo "[4/8] Bundling @knowledge-world/backend (esbuild -> dist-bundle/backend.js)..."
npm run build:bundle -w packages/backend

# ---- Step 5: Build frontend package ----
echo "[5/8] Building @knowledge-world/frontend (vite build)..."
npm run build -w packages/frontend

# ---- Step 6: Build electron package (esbuild minify) ----
echo "[6/8] Building @knowledge-world/electron (esbuild minify)..."
npm run build:bundle -w packages/electron

# ---- Step 6.5: Check code obfuscation ----
echo "[6.5/8] Checking code obfuscation..."
node scripts/check-obfuscation.mjs

# ---- Step 6.6: Playwright browser runtime ----
# Ship the project-local Chromium headless shell; never use the build machine's
# ~/.cache/ms-playwright or %LOCALAPPDATA%\ms-playwright.
echo "[6.6/8] Provisioning Playwright browser runtime..."
"${KW_NODE_BIN:-node}" scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --prune

# ---- Step 7: Package ----
build_target() {
    local platform="$1"
    local arch="$2"

    echo "[7/8] Packaging ${platform} ${arch} (electron-builder)..."

    case "${platform}" in
        win)
            npx electron-builder --win nsis --"${arch}" --config "${CONFIG}"
            ;;
        mac)
            # DMG only works when building natively on macOS.
            npx electron-builder --mac dmg --"${arch}" --config "${CONFIG}"

            ;;
        linux)
            npx electron-builder --linux zip --"${arch}" --config "${CONFIG}"
            ;;
        all)
            npx electron-builder --win nsis --mac dmg --linux zip --"${arch}" --config "${CONFIG}"
            ;;
        *)
            echo "[ERROR] Unknown platform: ${platform}"
            echo "Usage: $0 [win|mac|linux|all] [x64|arm64]"
            exit 1
            ;;
    esac
}

build_target "${PLATFORM}" "${ARCH}"

# ---- Done ----
END_TIME=$(date +%s)
DURATION=$((END_TIME - START_TIME))
DURATION_MIN=$((DURATION / 60))
DURATION_SEC=$((DURATION % 60))

echo ""
echo "========================================"
echo "  Build complete!"
echo "  Output: dist-electron/"
echo "  End: $(date '+%Y-%m-%d %H:%M:%S')"
echo "  Total: ${DURATION_MIN}m ${DURATION_SEC}s"
echo "========================================"
echo ""

if [ -d "dist-electron" ]; then
    echo "Installers / archives:"
    ls -lh dist-electron/*.exe dist-electron/*.dmg dist-electron/*.zip 2>/dev/null || true
    echo ""
    echo "Unpacked directories (for quick testing):"
    if [ -d "dist-electron/win-unpacked" ]; then
        echo "  dist-electron/win-unpacked/KnowledgeWorld.exe"
    fi
    if [ -d "dist-electron/mac" ]; then
        echo "  dist-electron/mac/KnowledgeWorld.app"
    fi
    if [ -d "dist-electron/linux-unpacked" ]; then
        echo "  dist-electron/linux-unpacked/knowledge-world"
    fi
fi

echo ""
echo "Usage:"
echo "  Windows: Run the NSIS setup .exe"
echo "  macOS:   Open the .dmg and copy KnowledgeWorld.app to Applications"
echo "  Linux:   Extract .zip, run ./knowledge-world"
echo ""
