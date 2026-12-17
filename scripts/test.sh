#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

# ── Help ──────────────────────────────────────────────────────
show_help() {
  cat <<'EOF'
用法: bash scripts/test.sh [目标]

运行项目测试用例。不传参数则运行所有包的全部测试。

目标:
  shared       运行 shared 包测试 (schema 验证, 约54用例)
  backend      运行 backend 包全部测试 (约238用例)
  frontend     运行 frontend 包测试 (vitest, 约15用例)
  config       运行 config 相关测试 (配置CRUD, 掩码, 旧格式兼容)
  agents       运行 agents 相关测试 (意图识别, 工具调用, 守卫, 循环断路)
  services     运行 services 相关测试 (map-service, chat-service, llm)
  routes       运行 routes 相关测试 (config API, quiz API)

示例:
  bash scripts/test.sh              # 运行所有测试
  bash scripts/test.sh config        # 只跑配置相关测试
  bash scripts/test.sh shared        # 只跑 shared 包
EOF
  exit 0
}

if [[ "${1:-}" == "--help" || "${1:-}" == "-h" ]]; then
  show_help
fi

# ── Helpers ───────────────────────────────────────────────────
FAILED=0
PASSED_PKGS=()
FAILED_PKGS=()

run_and_report() {
  local label="$1"
  shift
  echo ""
  echo "━━━ $label ━━━"
  if "$@"; then
    PASSED_PKGS+=("$label")
  else
    FAILED_PKGS+=("$label")
    FAILED=1
  fi
}

# ── Build shared (required by backend tests) ──────────────────
ensure_shared_built() {
  if [[ ! -f packages/shared/dist/index.js ]]; then
    echo "Building shared package (required by backend tests)..."
    npm run build -w packages/shared
  fi
}

# ── Package runners ───────────────────────────────────────────
run_shared() {
  cd packages/shared
  node --import tsx --test src/**/*.test.ts
}

run_backend() {
  ensure_shared_built
  cd packages/backend
  local pattern="${1:-}"
  if [[ -n "$pattern" ]]; then
    # Expand glob and pass as individual arguments
    local files=(src/**/*.test.ts)
    local matched=()
    for f in "${files[@]}"; do
      if [[ "$f" == *"$pattern"* ]]; then
        matched+=("$f")
      fi
    done
    if [[ ${#matched[@]} -eq 0 ]]; then
      echo "没有匹配 '$pattern' 的测试文件"
      return 1
    fi
    node --import tsx --test "${matched[@]}"
  else
    node --import tsx --test src/**/*.test.ts
  fi
}

run_frontend() {
  cd packages/frontend
  npx vitest run
}

# ── Sub-category pattern mapping ──────────────────────────────
run_backend_category() {
  local category="$1"
  local pattern
  case "$category" in
    config)   pattern="config" ;;
    agents)   pattern="agents/" ;;
    services) pattern="services/" ;;
    routes)   pattern="routes/" ;;
    *)        echo "未知分类: $category"; exit 1 ;;
  esac
  echo "  (pattern: *$pattern*)"
  run_and_report "backend/$category" run_backend "$pattern"
}

# ── Main ──────────────────────────────────────────────────────
TARGET="${1:-all}"

case "$TARGET" in
  all)
    run_and_report "shared" run_shared
    run_and_report "backend" run_backend
    run_and_report "frontend" run_frontend
    ;;
  shared)
    run_and_report "shared" run_shared
    ;;
  backend)
    run_and_report "backend" run_backend
    ;;
  frontend)
    run_and_report "frontend" run_frontend
    ;;
  config|agents|services|routes)
    run_backend_category "$TARGET"
    ;;
  *)
    echo "未知目标: $TARGET"
    echo "运行 bash scripts/test.sh --help 查看帮助"
    exit 1
    ;;
esac

# ── Summary ───────────────────────────────────────────────────
echo ""
echo "====================================="
if [[ ${#PASSED_PKGS[@]} -gt 0 ]]; then
  echo "  通过: ${PASSED_PKGS[*]}"
fi
if [[ ${#FAILED_PKGS[@]} -gt 0 ]]; then
  echo "  失败: ${FAILED_PKGS[*]}"
fi
echo "====================================="

exit $FAILED
