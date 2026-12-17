#!/usr/bin/env bash
#
# verify-packaged-app.sh - End-to-end verification of a packaged macOS Electron app.
#
# This is an OCCASIONAL integration test (NOT part of `npm run test:all`).
# Run it after changing build/packaging code (build-bundle.ts, electron-builder.yml,
# server-main.ts static-serving, main.ts entry/preload paths) to
# catch regressions that unit tests cannot — things that only break inside an
# installed .app with a real Electron runtime:
#
#   - asar integrity / entry resolution (app silently exits before main.cjs runs)
#   - bare specifiers surviving into the bundle (ESM resolution fails in asar)
#   - frontend dist not reachable by the backend child process (browser 404)
#   - preload / backend bundle path resolution under asar
#
# Usage:
#   ./scripts/verify-packaged-app.sh                # use existing DMG, x64 arch
#   ./scripts/verify-packaged-app.sh --build        # rebuild DMG first (slow, ~1-6 min)
#   ./scripts/verify-packaged-app.sh universal      # verify the universal DMG
#   ./scripts/verify-packaged-app.sh universal --build
#
# Prerequisites:
#   - macOS (uses hdiutil, codesign, xattr)
#   - A built DMG in dist-electron/ (run `--build` or `scripts/build_exe.sh mac` first)
#   - Port 3001 free (the app's backend listens here during the test)
#
# Exit codes:
#   0 = all checks passed
#   1 = one or more checks failed (see FAIL lines in output)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
APP_NAME="KnowledgeWorld"
APP_PATH="/Applications/${APP_NAME}.app"
BINARY="${APP_PATH}/Contents/MacOS/${APP_NAME}"
RESOURCES="${APP_PATH}/Contents/Resources"
BACKEND_URL="http://127.0.0.1:3001"

# Default: x64 (Intel dev machine). Override with first arg: universal | x64 | arm64.
ARCH="${1:-x64}"
DO_BUILD=0
[[ "${2:-}" == "--build" ]] && DO_BUILD=1

PASS=0
FAIL=0
LOG_FILE="/tmp/kw-verify-app.log"
CRASH_FILE="/tmp/kw-crash.log"
APP_PID=""

green() { printf "\033[32m%s\033[0m\n" "$1"; }
red()   { printf "\033[31m%s\033[0m\n" "$1"; }
yellow() { printf "\033[33m%s\033[0m\n" "$1"; }

# check_struct NAME CONDITION_CMD
#   Prints PASS/FAIL. CONDITION_CMD is evaluated; non-zero exit = fail.
check_struct() {
  local name="$1"; shift
  if "$@" >/dev/null 2>&1; then
    green "  PASS: $name"
    PASS=$((PASS + 1))
  else
    red "  FAIL: $name"
    FAIL=$((FAIL + 1))
  fi
}

# check_http NAME URL EXPECTED_SUBSTRING
check_http() {
  local name="$1" url="$2" expected="$3"
  local body code
  body=$(curl -sf --max-time 5 "$url" 2>/dev/null); code=$?
  if [[ $code -ne 0 ]]; then
    red "  FAIL: $name (HTTP request failed, curl exit $code)"
    FAIL=$((FAIL + 1)); return
  fi
  if echo "$body" | grep -q "$expected"; then
    green "  PASS: $name"
    PASS=$((PASS + 1))
  else
    red "  FAIL: $name (expected '$expected' not in response)"
    FAIL=$((FAIL + 1))
  fi
}

cleanup() {
  if [[ -n "$APP_PID" ]] && kill -0 "$APP_PID" 2>/dev/null; then
    kill -9 "$APP_PID" 2>/dev/null
  fi
  # Also catch any stragglers by app path.
  pkill -9 -f "${APP_PATH}" 2>/dev/null || true
  # Unmount any DMG we mounted.
  for v in "/Volumes/${APP_NAME} ${ARCH}" "/Volumes/${APP_NAME} 1.0.1" "/Volumes/${APP_NAME} 1.0.1-${ARCH}"; do
    hdiutil detach "$v" -force 2>/dev/null || true
  done
}
trap cleanup EXIT

# ---------------------------------------------------------------------------
# 0. Resolve which DMG to use
# ---------------------------------------------------------------------------
DMG=""
case "$ARCH" in
  universal) DMG="${REPO_ROOT}/dist-electron/KnowledgeWorld-1.0.1-universal.dmg" ;;
  x64)       DMG="${REPO_ROOT}/dist-electron/KnowledgeWorld-1.0.1.dmg" ;;
  arm64)     DMG="${REPO_ROOT}/dist-electron/KnowledgeWorld-1.0.1-arm64.dmg" ;;
  *) echo "Unknown arch: $ARCH (use universal|x64|arm64)"; exit 1 ;;
esac

# Pick newest matching DMG if the versioned name doesn't exist.
if [[ ! -f "$DMG" ]]; then
  DMG=$(ls -t "${REPO_ROOT}"/dist-electron/KnowledgeWorld-*-${ARCH}.dmg 2>/dev/null | head -1)
  if [[ -z "$DMG" ]]; then
    red "No DMG found for arch=${ARCH}. Run with --build or scripts/build_exe.sh mac ${ARCH}."
    exit 1
  fi
  yellow "Using DMG: $DMG"
fi

# ---------------------------------------------------------------------------
# 1. Optional rebuild
# ---------------------------------------------------------------------------
if [[ $DO_BUILD -eq 1 ]]; then
  echo "Rebuilding electron bundle + DMG (${ARCH})..."
  (cd "$REPO_ROOT" && npm run build:bundle -w packages/electron >/dev/null 2>&1) || {
    red "electron bundle build failed"; exit 1; }
  (cd "$REPO_ROOT" && npx electron-builder --mac dmg --"$ARCH" \
      --config packages/electron/electron-builder.yml >/dev/null 2>&1) || {
    red "electron-builder packaging failed"; exit 1; }
  # Re-resolve DMG (timestamp refreshed).
  case "$ARCH" in
    universal) DMG=$(ls -t "${REPO_ROOT}"/dist-electron/KnowledgeWorld-*-universal.dmg | head -1) ;;
    *)         DMG=$(ls -t "${REPO_ROOT}"/dist-electron/KnowledgeWorld-*.dmg | grep -v universal | head -1) ;;
  esac
  green "Built: $DMG"
fi

echo "====================================="
echo "  Packaged app verification"
echo "  arch=${ARCH}  dmg=$(basename "$DMG")"
echo "====================================="

# ---------------------------------------------------------------------------
# 2. Install from DMG to /Applications
# ---------------------------------------------------------------------------
echo ""
echo "[1/4] Install from DMG..."
MOUNT="/Volumes/${APP_NAME} ${ARCH}"
hdiutil detach "$MOUNT" -force 2>/dev/null || true
hdiutil attach "$DMG" -nobrowse -quiet || { red "hdiutil attach failed"; exit 1; }

# The DMG volume name may differ (e.g. "KnowledgeWorld 1.0.1-universal"); find it.
MOUNT=$(ls -d /Volumes/"${APP_NAME}"* 2>/dev/null | head -1)
[[ -d "${MOUNT}/${APP_NAME}.app" ]] || { red "App bundle not found in mounted DMG"; exit 1; }

rm -rf "$APP_PATH"
cp -R "${MOUNT}/${APP_NAME}.app" "$APP_PATH" || { red "cp to /Applications failed"; exit 1; }
xattr -cr "$APP_PATH" 2>/dev/null || true
# Ad-hoc sign so Gatekeeper doesn't silently kill the unsigned bundle.
codesign --force --deep --sign - "$APP_PATH" >/dev/null 2>&1 || true
green "  Installed to ${APP_PATH}"

# ---------------------------------------------------------------------------
# 3. Structural checks (file layout that runtime depends on)
# ---------------------------------------------------------------------------
echo ""
echo "[2/4] Structural checks..."
check_struct "app.asar exists"          test -f "${RESOURCES}/app.asar"
check_struct "backend bundle (outside asar)" \
                                      test -f "${RESOURCES}/backend/backend.js"
check_struct "unpacked frontend dist (for backend static serving)" \
                                      test -f "${RESOURCES}/app.asar.unpacked/packages/frontend/dist/index.html"
check_struct "preload.js (resources root, fallback path)" \
                                      test -f "${RESOURCES}/preload.js"
check_struct "app-update.yml absent"   test ! -f "${RESOURCES}/app-update.yml"
check_struct "binary executable bit"  test -x "$BINARY"

# Binary architecture matches request.
BINARY_ARCH=$(file "$BINARY" 2>/dev/null)
case "$ARCH" in
  universal) echo "$BINARY_ARCH" | grep -q "universal binary" && { green "  PASS: binary is universal"; PASS=$((PASS+1)); } || { red "  FAIL: binary not universal"; FAIL=$((FAIL+1)); } ;;
  x64)       echo "$BINARY_ARCH" | grep -q "x86_64" && { green "  PASS: binary is x86_64"; PASS=$((PASS+1)); } || { red "  FAIL: binary not x86_64"; FAIL=$((FAIL+1)); } ;;
  arm64)     echo "$BINARY_ARCH" | grep -q "arm64" && { green "  PASS: binary is arm64"; PASS=$((PASS+1)); } || { red "  FAIL: binary not arm64"; FAIL=$((FAIL+1)); } ;;
esac

# main.cjs entry exists inside asar (Electron loads it via package.json main).
if npx --offline asar list "${RESOURCES}/app.asar" 2>/dev/null | grep -q "^/packages/electron/dist/main.cjs$"; then
  green "  PASS: main.cjs entry inside app.asar"
  PASS=$((PASS + 1))
else
  red "  FAIL: main.cjs entry not found inside app.asar"
  FAIL=$((FAIL + 1))
fi

# Security & size audit: source/docs/secrets leakage + devDeps bloat + frontend
# readability. This is the cross-platform script (works on macOS, Windows,
# Linux). It extracts app.asar to a temp dir (read-only) and reports findings.
# Exit 0 = clean, 1 = leaks/bloat found. See scripts/audit-packaged-app.mjs.
# Run it against the installed app's Resources dir (asar + node_modules + backend).
echo "  Running security & size audit (scripts/audit-packaged-app.mjs)..."
AUDIT_OUT=$(node "$REPO_ROOT/scripts/audit-packaged-app.mjs" "$RESOURCES" 2>&1)
AUDIT_RC=$?
# Echo the audit output so FAIL details are visible in the verify log.
echo "$AUDIT_OUT" | sed 's/^/    /'
if [[ $AUDIT_RC -eq 0 ]]; then
  green "  PASS: security & size audit clean (0 errors)"
  PASS=$((PASS + 1))
else
  red "  FAIL: security & size audit reported errors/leaks (see above)"
  FAIL=$((FAIL + 1))
fi

# node_modules whitelist consistency: compare the packages actually copied
# into the packaged resources/node_modules against the set the esbuild bundles
# leave as `external` (the only ones needed at runtime). Catches both dead
# weight (already-inlined deps still copied) and missing runtime deps
# (whitelist forgot a package → crash). Exit 0 = consistent, 1 = missing.
echo "  Running node_modules whitelist consistency (--packaged)..."
CONSISTENCY_OUT=$(node "$REPO_ROOT/scripts/check-node-modules-consistency.mjs" --packaged "$RESOURCES" 2>&1)
CONSISTENCY_RC=$?
echo "$CONSISTENCY_OUT" | sed 's/^/    /'
if [[ $CONSISTENCY_RC -eq 0 ]]; then
  green "  PASS: node_modules whitelist matches packaged output"
  PASS=$((PASS + 1))
else
  red "  FAIL: node_modules consistency check (missing packages — see above)"
  FAIL=$((FAIL + 1))
fi

# ---------------------------------------------------------------------------
# 4. Launch the app (ELECTRON_RUN_AS_NODE must be unset, else silent exit 0)
# ---------------------------------------------------------------------------
echo ""
echo "[3/4] Launch app..."
rm -f "$LOG_FILE" "$CRASH_FILE"
pkill -9 -f "${APP_PATH}" 2>/dev/null || true
sleep 1

# CRITICAL: env -u ELECTRON_RUN_AS_NODE. If this var is set in the environment,
# Electron runs as pure Node with no script and exits 0 silently — main.cjs is
# never evaluated, producing the exact same symptom as a broken build.
env -u ELECTRON_RUN_AS_NODE "$BINARY" > "$LOG_FILE" 2>&1 &
APP_PID=$!

# Wait for backend to come up (up to 30s).
READY=0
for i in $(seq 1 30); do
  if curl -sf --max-time 2 "${BACKEND_URL}/api/health" >/dev/null 2>&1; then
    READY=1; break
  fi
  sleep 1
done

if [[ $READY -eq 0 ]]; then
  red "  FAIL: backend did not become ready within 30s (port 3001)"
  FAIL=$((FAIL + 1))
  red "  ---- app log (last 20 lines) ----"
  tail -20 "$LOG_FILE" >&2
  exit 1
fi
green "  PASS: app launched, backend ready on :3001"

# ---------------------------------------------------------------------------
# 5. Runtime HTTP checks (browser/LAN access to the served frontend + API)
# ---------------------------------------------------------------------------
echo ""
echo "[4/4] Runtime checks..."
check_http "Health API returns ok"          "${BACKEND_URL}/api/health"        '"status":"ok"'
check_http "Root serves index.html"         "${BACKEND_URL}/"                  '<!DOCTYPE html>'
check_http "index.html reachable"           "${BACKEND_URL}/index.html"        '<!DOCTYPE html>'
check_http "SPA fallback for unknown route" "${BACKEND_URL}/__no_such_route__" '<!DOCTYPE html>'

# A frontend asset (JS bundle) must be served — proves the unpacked dist tree,
# not just index.html, is reachable by the backend child process.
ASSET=$(curl -sf --max-time 3 "${BACKEND_URL}/" 2>/dev/null | grep -o '/assets/index-[^"]*\.js' | head -1)
if [[ -n "$ASSET" ]] && curl -sf --max-time 3 "${BACKEND_URL}${ASSET}" >/dev/null 2>&1; then
  green "  PASS: frontend JS asset served (${ASSET})"
  PASS=$((PASS + 1))
else
  red "  FAIL: frontend JS asset not served"
  FAIL=$((FAIL + 1))
fi

# No uncaught fatal errors.
if [[ -f "$CRASH_FILE" ]]; then
  red "  FAIL: crash log written (${CRASH_FILE})"
  cat "$CRASH_FILE" >&2
  FAIL=$((FAIL + 1))
else
  green "  PASS: no fatal crash log"
  PASS=$((PASS + 1))
fi

# App still alive (didn't crash during the 35s window).
if kill -0 "$APP_PID" 2>/dev/null; then
  green "  PASS: app still alive after 35s"
  PASS=$((PASS + 1))
else
  red "  FAIL: app exited during verification"
  FAIL=$((FAIL + 1))
fi

# ---------------------------------------------------------------------------
# Summary
# ---------------------------------------------------------------------------
echo ""
echo "====================================="
if [[ "$FAIL" -eq 0 ]]; then
  green "ALL PASSED: $PASS/$((PASS + FAIL))"
else
  red "FAILED: $FAIL, passed: $PASS"
  echo ""
  yellow "App log tail (for debugging):"
  tail -25 "$LOG_FILE" 2>/dev/null
fi
echo "====================================="
[[ "$FAIL" -eq 0 ]]
