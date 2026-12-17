#!/usr/bin/env bash
# Extract seed data from the current default user data directory.
# This creates a clean seed data set for first-run initialization.
#
# Usage: npm run extract-seed-data
#
# What is excluded:
#   - config.json (contains API keys)
#   - traces/ (large, no demo value)
#   - llm-raw-logs/ (no demo value)
#   - actions.jsonl, replay-log.jsonl (runtime logs)
#   - .git/ (the data/default directory may be git-versioned)
#   - _orphan.json (runtime detection result)
#   - Empty chat sessions (0 messages, not useful for demo)

set -euo pipefail
cd "$(dirname "$0")/.."

SOURCE="packages/backend/data/default"
DEST="packages/backend/seed"

if [ ! -f "$SOURCE/map.json" ]; then
  echo "ERROR: Source data not found at $SOURCE/map.json"
  echo "Make sure the default user data exists (start the app first)."
  exit 1
fi

# Clean destination
rm -rf "$DEST"
mkdir -p "$DEST"

echo "Extracting seed data from $SOURCE to $DEST ..."

# Copy map.json
cp "$SOURCE/map.json" "$DEST/map.json"
echo "  map.json"

# Copy nodes/ (excluding _orphan.json, .git)
mkdir -p "$DEST/nodes"
cp -r "$SOURCE/nodes/"* "$DEST/nodes/"
rm -f "$DEST/nodes/_orphan.json"
rm -rf "$DEST/nodes/.git"
node_count=$(find "$DEST/nodes" -mindepth 1 -maxdepth 1 -type d | wc -l)
echo "  nodes/ ($node_count directories)"

# Copy chat-sessions/ (excluding empty sessions)
mkdir -p "$DEST/chat-sessions"
cp -r "$SOURCE/chat-sessions/"* "$DEST/chat-sessions/"

# Remove empty sessions (0 messages)
removed=0
for f in "$DEST/chat-sessions/"s_*.json; do
  [ -f "$f" ] || continue
  msg_count=$(python3 -c "import json; d=json.load(open('$f')); print(len(d.get('messages',[])))" 2>/dev/null || echo "0")
  if [ "$msg_count" = "0" ]; then
    echo "  Removing empty session: $(basename "$f")"
    rm "$f"
    removed=$((removed + 1))
  fi
done

# Update _index.json to remove references to deleted sessions
python3 -c "
import json, os
idx_path = '$DEST/chat-sessions/_index.json'
with open(idx_path) as f:
    idx = json.load(f)
existing = {p for p in os.listdir('$DEST/chat-sessions/') if p.startswith('s_') and p.endswith('.json')}
original_count = len(idx['sessions'])
idx['sessions'] = [s for s in idx['sessions'] if s['id'] + '.json' in existing]
# Fix active_session_id if it was removed
if idx.get('active_session_id') and idx['active_session_id'] + '.json' not in existing:
    if idx['sessions']:
        idx['active_session_id'] = idx['sessions'][0]['id']
    else:
        idx.pop('active_session_id', None)
with open(idx_path, 'w') as f:
    json.dump(idx, f, indent=2, ensure_ascii=False)
print(f'  _index.json updated: {original_count} -> {len(idx[\"sessions\"])} sessions')
"

session_count=$(ls "$DEST/chat-sessions/"s_*.json 2>/dev/null | wc -l)
echo "  chat-sessions/ ($session_count sessions, $removed empty removed)"

# Verify no config.json leaked
if [ -f "$DEST/config.json" ]; then
  echo "WARNING: config.json found in seed data! Removing..."
  rm "$DEST/config.json"
fi

# Verify no traces/ leaked
if [ -d "$DEST/traces" ]; then
  echo "WARNING: traces/ found in seed data! Removing..."
  rm -rf "$DEST/traces"
fi

# Verify no llm-raw-logs/ leaked
if [ -d "$DEST/llm-raw-logs" ]; then
  echo "WARNING: llm-raw-logs/ found in seed data! Removing..."
  rm -rf "$DEST/llm-raw-logs"
fi

echo ""
echo "Seed data extracted successfully!"
du -sh "$DEST"
echo ""
echo "Contents:"
ls -la "$DEST/"
