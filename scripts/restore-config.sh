#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
DATA_DIR="$(cd "$SCRIPT_DIR/../packages/backend/data/default" && pwd)"
TARGET="$DATA_DIR/config.json"

if [ "$#" -ne 1 ]; then
  echo "Usage: $0 <path-to-config.json>"
  exit 1
fi

BACKUP="$1"

if [ ! -f "$BACKUP" ]; then
  echo "Error: backup not found at $BACKUP"
  exit 1
fi

mkdir -p "$DATA_DIR"
cp "$BACKUP" "$TARGET"
echo "Restored config.json -> $TARGET"
