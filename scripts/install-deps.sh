#!/usr/bin/env bash
# install-deps.sh — Knowledge World production dependency install script
# 适用于: Ubuntu 20.04+ / Debian 11+ (glibc >= 2.28)
# 用法:   bash install-deps.sh
# 可选环境变量:
#   NODE_VERSION=20  (默认 20)

set -euo pipefail

NODE_VERSION="${NODE_VERSION:-20}"

# ── 颜色输出 ──
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[INFO]${NC} $*"; }
warn()  { echo -e "${YELLOW}[WARN]${NC} $*"; }
error() { echo -e "${RED}[ERROR]${NC} $*"; exit 1; }

# ── 前置检查 ──
check_os() {
  if [[ ! -f /etc/os-release ]]; then
    error "无法识别操作系统，仅支持 Debian/Ubuntu 系列"
  fi
  source /etc/os-release
  info "操作系统: $PRETTY_NAME"
}

check_root() {
  if [[ $EUID -ne 0 ]]; then
    error "请使用 root 用户运行此脚本: sudo bash install-deps.sh"
  fi
}

# ── 1. 系统基础工具 ──
install_system_deps() {
  info "安装系统基础依赖..."
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    curl \
    git \
    ca-certificates \
    build-essential \
    python3
  info "系统依赖安装完成"
}

# ── 2. Node.js (via NodeSource) ──
install_node() {
  if command -v node &>/dev/null && [[ "$(node -v | cut -d. -f1 | tr -d v)" -ge 18 ]]; then
    info "Node.js $(node -v) 已安装，跳过"
    return
  fi

  info "安装 Node.js ${NODE_VERSION}.x LTS..."
  # NodeSource setup script
  curl -fsSL https://deb.nodesource.com/setup_${NODE_VERSION}.x | bash -
  apt-get install -y nodejs

  info "Node.js $(node -v) / npm $(npm -v) 安装完成"
}

# ── 3. Git ──
install_git() {
  if command -v git &>/dev/null; then
    info "Git $(git --version) 已安装，跳过"
    return
  fi
  info "安装 Git..."
  apt-get install -y git
  info "Git $(git --version) 安装完成"
}

# ── 4. Swap (2G 内存机器建议) ──
setup_swap() {
  local swapsize=1024  # 1G swap
  if swapon --show | grep -q "swapfile"; then
    info "Swap 已存在，跳过"
    return
  fi

  info "创建 ${swapsize}MB swap 文件..."
  fallocate -l ${swapsize}M /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile

  # 持久化: 写入 fstab
  if ! grep -q "/swapfile" /etc/fstab; then
    echo "/swapfile none swap sw 0 0" >> /etc/fstab
    info "Swap 已写入 /etc/fstab (重启后生效)"
  fi

  # 降低 swappiness，避免过度换页
  sysctl vm.swappiness=10 &>/dev/null || true
  if ! grep -q "vm.swappiness" /etc/sysctl.conf; then
    echo "vm.swappiness=10" >> /etc/sysctl.conf
  fi

  info "Swap 配置完成"
}

# ── 5. 验证 ──
verify() {
  echo ""
  echo "==========================================="
  echo "  依赖安装验证"
  echo "==========================================="

  local ok=true

  printf "%-15s " "Node.js"
  if command -v node &>/dev/null; then
    echo -e "${GREEN}$(node -v)${NC}"
  else
    echo -e "${RED}未安装${NC}"; ok=false
  fi

  printf "%-15s " "npm"
  if command -v npm &>/dev/null; then
    echo -e "${GREEN}$(npm -v)${NC}"
  else
    echo -e "${RED}未安装${NC}"; ok=false
  fi

  printf "%-15s " "Git"
  if command -v git &>/dev/null; then
    echo -e "${GREEN}$(git --version | awk '{print $3}')${NC}"
  else
    echo -e "${RED}未安装${NC}"; ok=false
  fi

  printf "%-15s " "Memory"
  local total_mem=$(free -m | awk '/Mem:/{print $2}')
  local swap_total=$(free -m | awk '/Swap:/{print $2}')
  echo -e "${GREEN}${total_mem}MB RAM + ${swap_total}MB Swap${NC}"

  echo "==========================================="

  if [[ "$ok" == true ]]; then
    echo ""
    info "✅ 所有依赖就绪！接下来运行:"
    echo ""
    echo "  git clone <your-repo-url> ~/project/knowledge-world"
    echo "  cd ~/project/knowledge-world"
    echo "  cp .env.example .env    # 编辑 LLM_API_KEY 等配置"
    echo "  npm install"
    echo "  npm run build"
    echo "  npm run start           # 或: node packages/backend/dist/index.js"
  else
    error "部分依赖缺失，请检查上方输出"
  fi
}

# ── 主流程 ──
main() {
  check_root
  check_os

  echo ""
  info "===== Knowledge World Environment Dependencies ====="
  echo ""

  install_system_deps
  install_node
  install_git
  setup_swap
  verify
}

main "$@"
