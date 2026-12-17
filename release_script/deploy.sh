#!/usr/bin/env bash
set -euo pipefail

# ---------------------------------------------------------------------------
# 本机部署（当前启用）：把 dev 分支部署到 D:/kw_install
#   1. 确保 D:/kw_install worktree 存在（kw_install 分支）
#   2. 把 worktree 同步到 dev 最新已提交 commit（未提交改动不会被部署）
#   3. 确保部署目录 .env 端口为 3003/5175（与 DEV 的 3001/5173 分开）
#   4. 在部署目录运行 restart.sh（build + stop + start）
#   5. 验证 5175 可访问
#
# 原云服务器部署方式已整体注释保留在本文件末尾，将来部署到其他服务器时恢复。
# ---------------------------------------------------------------------------

LOCAL_DEPLOY_DIR="D:/kw_install"
LOCAL_BRANCH="kw_install"
LOCAL_BACKEND_PORT="3003"
LOCAL_FRONTEND_PORT="5175"

cd "$(dirname "$0")/.."
MAIN_ROOT="$PWD"

# Project Node guard: provisioning/build must run on v20.19.1.
if [ -f "$PWD/scripts/lib/node-version.sh" ]; then
  # shellcheck disable=SC1091
  . "$PWD/scripts/lib/node-version.sh"
  require_project_node "$0"
fi

# --- Step 1: 确保 worktree 存在 --------------------------------------------

if ! git worktree list --porcelain 2>/dev/null | grep -q "^worktree ${LOCAL_DEPLOY_DIR}$"; then
  echo "[deploy-local] Worktree ${LOCAL_DEPLOY_DIR} 不存在，正在创建（分支 ${LOCAL_BRANCH} from dev）..."
  if [ -d "${LOCAL_DEPLOY_DIR}" ]; then
    if [ -z "$(ls -A "${LOCAL_DEPLOY_DIR}" 2>/dev/null)" ]; then
      rmdir "${LOCAL_DEPLOY_DIR}"
    else
      echo "[deploy-local] ERROR: ${LOCAL_DEPLOY_DIR} 已存在且非空，但不是已注册的 worktree。"
      echo "[deploy-local] 请手动检查后重试。"
      exit 1
    fi
  fi
  if git show-ref --verify --quiet "refs/heads/${LOCAL_BRANCH}"; then
    git worktree add "${LOCAL_DEPLOY_DIR}" "${LOCAL_BRANCH}"
  else
    git worktree add -b "${LOCAL_BRANCH}" "${LOCAL_DEPLOY_DIR}" dev
  fi
  echo "[deploy-local] Worktree 创建成功。"
else
  echo "[deploy-local] Worktree ${LOCAL_DEPLOY_DIR} 已存在。"
fi

# --- Step 2: 同步 worktree 到 dev HEAD ---------------------------------------
# 只部署已提交的内容。主树当前未提交的改动不会被部署，特此提醒。

if [ -n "$(git status --porcelain 2>/dev/null)" ]; then
  echo "[deploy-local] WARNING: 主树 ${MAIN_ROOT} 有未提交改动，本次部署不会包含它们。"
  echo "[deploy-local] WARNING: 只有已提交到 dev 的内容会被同步到 ${LOCAL_DEPLOY_DIR}。"
fi

DEV_SHA=$(git rev-parse dev)
echo "[deploy-local] 正在同步 ${LOCAL_BRANCH} 到 dev ${DEV_SHA} ..."
git -C "${LOCAL_DEPLOY_DIR}" reset --hard "${DEV_SHA}"
echo "[deploy-local] Worktree 已同步：$(git -C "${LOCAL_DEPLOY_DIR}" rev-parse --short HEAD) $(git -C "${LOCAL_DEPLOY_DIR}" log --oneline -1)"

# --- Step 3: 确保部署目录 .env 端口 ------------------------------------------

ENV_FILE="${LOCAL_DEPLOY_DIR}/.env"
if [ ! -f "${ENV_FILE}" ]; then
  echo "[deploy-local] ${ENV_FILE} 不存在，正在从主树复制..."
  if [ -f "${MAIN_ROOT}/.env" ]; then
    cp "${MAIN_ROOT}/.env" "${ENV_FILE}"
  else
    cp "${MAIN_ROOT}/.env.example" "${ENV_FILE}"
  fi
fi

TMP_ENV="${ENV_FILE}.tmp"
grep -v -E "^BACKEND_PORT=|^FRONTEND_PORT=|^VITE_INSTANCE_TITLE=" "${ENV_FILE}" > "${TMP_ENV}" || true
{
  printf '%s\n' ""
  printf '%s\n' "# 本机部署端口（deploy.sh 自动维护，与 DEV 的 3001/5173 分开）"
  printf '%s\n' "BACKEND_PORT=${LOCAL_BACKEND_PORT}"
  printf '%s\n' "FRONTEND_PORT=${LOCAL_FRONTEND_PORT}"
  printf '%s\n' "VITE_INSTANCE_TITLE=\"local-deploy :${LOCAL_FRONTEND_PORT}\""
} >> "${TMP_ENV}"
mv "${TMP_ENV}" "${ENV_FILE}"
echo "[deploy-local] .env 端口已确保：${LOCAL_BACKEND_PORT}/${LOCAL_FRONTEND_PORT}"

# --- Step 4: 在部署目录 restart（build + stop + start）-----------------------

echo "[deploy-local] 校验工程内浏览器运行时..."
if ! ( cd "${LOCAL_DEPLOY_DIR}" && "${KW_NODE_BIN:-node}" scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --check-only ); then
  echo "[deploy-local] 浏览器运行时缺失/不匹配，正在 provision..."
  ( cd "${LOCAL_DEPLOY_DIR}" && "${KW_NODE_BIN:-node}" scripts/provision-playwright-runtime.mjs --target vendor/ms-playwright --prune )
fi

echo "[deploy-local] 正在部署目录运行 restart（build + stop + start）..."
bash "${LOCAL_DEPLOY_DIR}/release_script/restart.sh"

# --- Step 5: 验证 5175 可访问 -------------------------------------------------

echo "[deploy-local] 正在验证前端 http://127.0.0.1:${LOCAL_FRONTEND_PORT}/ ..."
FRONT_OK=""
for i in $(seq 1 20); do
  if curl -sf "http://127.0.0.1:${LOCAL_FRONTEND_PORT}/" > /dev/null 2>&1; then
    FRONT_OK=1
    break
  fi
  sleep 0.5
done

if [ -n "${FRONT_OK}" ]; then
  echo "[deploy-local] 验证通过：前端 http://localhost:${LOCAL_FRONTEND_PORT} 可访问"
else
  echo "[deploy-local] ERROR: 前端 http://localhost:${LOCAL_FRONTEND_PORT} 不可访问，请查看 ${LOCAL_DEPLOY_DIR}/data/logs/frontend.log"
  exit 1
fi

if curl -sf "http://127.0.0.1:${LOCAL_BACKEND_PORT}/api/health" > /dev/null 2>&1; then
  echo "[deploy-local] 验证通过：后端 http://localhost:${LOCAL_BACKEND_PORT}/api/health 健康"
else
  echo "[deploy-local] WARNING: 后端 http://localhost:${LOCAL_BACKEND_PORT}/api/health 无响应（前端已就绪），请查看 ${LOCAL_DEPLOY_DIR}/data/logs/backend.log"
fi

echo "[deploy-local] All done — dev 已部署到本机 ${LOCAL_DEPLOY_DIR}（${LOCAL_BACKEND_PORT}/${LOCAL_FRONTEND_PORT}）。"

# ---------------------------------------------------------------------------
# 原云服务器部署方式（已注释保留，将来部署到其他服务器时恢复）。
# 下面是 deploy.sh 的原始内容，逐行注释，未做任何改动。
# ---------------------------------------------------------------------------
#
# # ---------------------------------------------------------------------------
# # Deploy dev branch to production server
# #   1. Push local dev branch to remote
# #   2. SSH to server, pull latest dev
# #   3. Run restart.sh (build + stop + start)
# #   4. Verify restart succeeded
# # ---------------------------------------------------------------------------
#
# # 国内服务器（已启用）
# REMOTE_HOST="root@180.76.60.240"
# # 国外服务器（已注释，保留备用）
# # REMOTE_HOST="root@43.128.68.89"
# REMOTE_PROJECT="/root/project/knowledge_map"
#
# # --- Step 1: Push local dev branch -----------------------------------------
#
# echo "[deploy] Pushing dev branch to remote..."
# git push origin dev
# if [ $? -ne 0 ]; then
#   echo "[deploy] ERROR: git push failed. Aborting."
#   exit 1
# fi
# echo "[deploy] Push succeeded."
#
# # --- Step 2 & 3: SSH — pull + restart -------------------------------------
#
# echo "[deploy] Connecting to ${REMOTE_HOST}..."
# ssh "${REMOTE_HOST}" bash -s <<REMOTE_SCRIPT
# set -euo pipefail
#
# echo "[deploy] Pulling latest dev on server..."
# cd "${REMOTE_PROJECT}"
# git pull origin dev
# if [ \$? -ne 0 ]; then
#   echo "[deploy] ERROR: git pull failed on server."
#   exit 1
# fi
# echo "[deploy] Pull succeeded."
#
# echo "[deploy] Running restart (build + stop + start)..."
# cd "${REMOTE_PROJECT}/release_script"
# bash restart.sh
# if [ \$? -ne 0 ]; then
#   echo "[deploy] ERROR: restart.sh failed. Services may be down."
#   exit 1
# fi
#
# echo "[deploy] Restart completed successfully."
# REMOTE_SCRIPT
#
# SSH_EXIT=$?
#
# if [ $SSH_EXIT -ne 0 ]; then
#   echo "[deploy] ERROR: Remote execution failed (exit code $SSH_EXIT)."
#   echo "[deploy] The server may need manual intervention."
#   exit $SSH_EXIT
# fi
#
# echo "[deploy] All done — dev deployed and services restarted on ${REMOTE_HOST}."
