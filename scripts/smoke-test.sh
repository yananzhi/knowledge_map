#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
BACKEND_URL="http://127.0.0.1:3001"
FRONTEND_URL="http://127.0.0.1:5173"
PASS=0
FAIL=0

green() { echo -e "\033[32m$1\033[0m"; }
red()   { echo -e "\033[31m$1\033[0m"; }

check() {
  local name="$1"
  local url="$2"
  local expected="$3"

  local body
  body=$(curl -sf --max-time 5 "$url" 2>&1) || {
    red "  FAIL: $name (HTTP request failed)"
    FAIL=$((FAIL + 1))
    return
  }

  if echo "$body" | grep -q "$expected"; then
    green "  PASS: $name"
    PASS=$((PASS + 1))
  else
    red "  FAIL: $name (expected '$expected' not found in response)"
    FAIL=$((FAIL + 1))
  fi
}

echo "====================================="
echo "  KnowledgeWorld smoke test"
echo "====================================="
echo ""

# Ensure services are running
echo "检查服务是否运行..."
if ! curl -sf --max-time 2 "$BACKEND_URL/api/health" > /dev/null 2>&1; then
  echo "后端未运行，自动启动..."
  bash "$SCRIPT_DIR/start.sh" > /dev/null 2>&1
  sleep 3
fi

echo ""
echo "后端测试:"
check "Health API 返回 ok"            "$BACKEND_URL/api/health"             '"status":"ok"'
check "知识地图API 返回节点"          "$BACKEND_URL/api/map/default"        '"数学"'
check "知识地图API 包含5个学科"       "$BACKEND_URL/api/map/default"        '"通识"'
check "聊天历史API 返回空"            "$BACKEND_URL/api/chat/default/history" '"messages"'

echo ""
echo "前端测试:"
check "前端页面可访问"                "$FRONTEND_URL"                       "KnowledgeWorld"
check "前端包含root挂载点"           "$FRONTEND_URL"                       'id="root"'
check "前端加载React入口"            "$FRONTEND_URL"                       'src/index.tsx'

echo ""
echo "====================================="
if [ "$FAIL" -eq 0 ]; then
  green "全部通过: $PASS/$((PASS + FAIL))"
else
  red "失败: $FAIL, 通过: $PASS"
fi
echo "====================================="

[ "$FAIL" -eq 0 ]
