#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install
fi

echo "Building packages..."

# 1. shared — 必须编译，backend 运行时依赖 shared/dist/index.js
echo "  [1/3] shared (tsc)..."
npm run build -w packages/shared

# 2. backend — 目前 tsc 有已知类型问题（AI SDK 版本差异），
#    开发模式用 tsx 运行不需要 tsc 编译，生产构建等清理完类型再启用
echo "  [2/3] backend (tsc — check only, non-blocking)..."
if npm run build -w packages/backend 2>/dev/null; then
  echo "         backend build OK"
else
  echo "         backend build has type errors (non-blocking for dev)"
fi

# 3. frontend — 同理，开发模式用 vite 不需要预编译
echo "  [3/3] frontend (tsc + vite build — non-blocking)..."
if npm run build -w packages/frontend 2>/dev/null; then
  echo "         frontend build OK"
else
  echo "         frontend build has errors (non-blocking for dev)"
fi

echo ""
echo "Build complete. (shared is always required; backend/frontend are best-effort)"
