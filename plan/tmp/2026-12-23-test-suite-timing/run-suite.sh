#!/usr/bin/env bash
# usage: run-suite.sh <label> <target>
# 日志写入 gitignored 的 data/logs/test-suite-timing/（大体积原始输出不进版本库）
set -u
cd "$(dirname "$0")/../../.."
N20="$LOCALAPPDATA/nvm/v20.19.1/node.exe"
LABEL="$1"; TARGET="$2"
LOGDIR="data/logs/test-suite-timing"
mkdir -p "$LOGDIR"
LOG="$LOGDIR/${LABEL}.log"
START=$(date +%s)
CODEBUDDY_SAFE_DELETE_ENABLED=0 "$N20" scripts/test.mjs "$TARGET" > "$LOG" 2>&1
CODE=$?
END=$(date +%s)
echo "exit=$CODE elapsed_sec=$((END-START)) log=$LOG"
