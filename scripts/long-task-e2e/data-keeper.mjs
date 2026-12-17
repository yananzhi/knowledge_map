/**
 * data-keeper.mjs — 数据目录管理：造初始数据 + 保留结果。
 *
 * 职责：
 * 1. 为每个用例造干净的初始数据目录（map.json + 起始节点 node.json + config.json）
 * 2. 跑完后把 DATA_DIR/{userId}/ 整个保留到 results/lt-NN/{userId}/（不删除）
 * 3. 从 test-config.json 读 real_llm 配置，转换写入用户 config.json
 */

import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..", "..");
const TEST_CONFIG_PATH = path.join(
  ROOT, "packages", "backend", "src", "test-cases", "test-config.json",
);

// node-id 正则，镜像自 packages/backend/src/agents/path-guard.ts
export const NODE_ID_RE = /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/;
export function isValidNodeId(id) {
  return typeof id === "string" && NODE_ID_RE.test(id);
}

/**
 * 读 test-config.json 的 real_llm 配置。
 * @returns {Promise<object|null>} real_llm 配置对象，或 null（走 env）
 */
export async function resolveRealLlm() {
  const cfg = await fse.readJson(TEST_CONFIG_PATH);
  if (cfg?.real_llm && typeof cfg.real_llm === "object") {
    return cfg.real_llm;
  }
  throw new Error(
    "test-config.json 无 real_llm 配置对象。请在 packages/backend/src/test-cases/test-config.json 配置 real_llm。",
  );
}

/**
 * 造初始数据目录。
 * @param {string} dataDir - DATA_DIR 根
 * @param {object} caseDef - 用例定义
 * @param {object} realLlm - real_llm 配置对象
 */
export async function seedInitialData(dataDir, caseDef, realLlm) {
  const userId = caseDef.userId;
  const userDir = path.join(dataDir, userId);

  // 1. config.json：llms + active_llm + content_gen（Phase6：batch_mode 已删，不再 seeding）
  const config = {
    _version: 1,
    llms: { real_llm: realLlm },
    active_llm: "real_llm",
    content_gen: {
      intro_generation_mode: "single-file",
      review_animation_mode: "auto",
      page_generation_style: "diagram",
      self_check_mode: "auto",
    },
    privacyPolicyAccepted: true,
    language: "zh-CN",
  };
  await fse.ensureDir(userDir);
  await fse.writeJson(path.join(userDir, "config.json"), config, { spaces: 2 });

  // 2. map.json + 起始节点 node.json
  const initialNodes = caseDef.initialMap?.nodes ?? [];
  // 校验起始节点 ID 合法
  for (const n of initialNodes) {
    if (!isValidNodeId(n.id)) {
      throw new Error(`用例 ${caseDef.id} 起始节点 ID 非法: ${n.id}`);
    }
  }

  // map.json 结构（对齐 41 号测试 + MapService.readFullMap）：
  // { _version:1, id:"root", label:"知识地图", children:[{id,label,ref}] }
  const rootChildren = initialNodes.map((n) => ({
    id: n.id,
    label: n.label,
    ref: `nodes/${n.id}/node.json`,
  }));
  const mapJson = {
    _version: 1,
    id: "root",
    label: "知识地图",
    children: rootChildren,
  };
  await fse.writeJson(path.join(userDir, "map.json"), mapJson, { spaces: 2 });

  // 各起始节点 node.json
  for (const n of initialNodes) {
    const nodeDir = path.join(userDir, "nodes", n.id);
    await fse.ensureDir(nodeDir);
    const nodeJson = {
      id: n.id,
      label: n.label,
      parent: n.parent, // "root" 或某父节点
      children: [],
      status: "unvisited",
      node_type: "knowledge",
      html_files: [],
    };
    await fse.writeJson(path.join(nodeDir, "node.json"), nodeJson, { spaces: 2 });
  }
}

/**
 * 把跑完的用户数据目录保留到 results/lt-NN/{userId}/（不删除原始 DATA_DIR）。
 * @param {string} dataDir - 原始 DATA_DIR
 * @param {object} caseDef
 * @param {string} resultsRoot - scripts/long-task-e2e/results
 */
export async function preserveResult(dataDir, caseDef, resultsRoot) {
  const srcUserDir = path.join(dataDir, caseDef.userId);
  const destCaseDir = path.join(resultsRoot, caseDef.id);
  const destUserDir = path.join(destCaseDir, caseDef.userId);

  await fse.ensureDir(destCaseDir);
  // 若已存在先清掉（重跑同一用例覆盖）
  await fse.remove(destUserDir);
  if (await fse.pathExists(srcUserDir)) {
    await fse.copy(srcUserDir, destUserDir);
  }
  return destUserDir;
}

/**
 * 计算本框架 results 目录路径。
 */
export function getResultsRoot() {
  return path.join(__dirname, "results");
}

// ---------------------------------------------------------------------------
// SSE 断连兜底：从文件系统找最新 batch + 轮询状态
// ---------------------------------------------------------------------------

/** 从 data/{userId}/tasks/ 找最新 batch.json（按 mtime），返回 {batchId, batchJson|null} */
export async function findLatestBatch(dataDir, userId) {
  const tasksDir = path.join(dataDir, userId, "tasks");
  if (!(await fse.pathExists(tasksDir))) return { batchId: null, batchJson: null };
  const files = (await fse.readdir(tasksDir)).filter((f) => f.endsWith(".json"));
  if (files.length === 0) return { batchId: null, batchJson: null };
  // 按 mtime 取最新
  let latest = null;
  let latestMtime = 0;
  for (const f of files) {
    const fp = path.join(tasksDir, f);
    const st = await fse.stat(fp);
    if (st.mtimeMs > latestMtime) {
      latestMtime = st.mtimeMs;
      latest = f;
    }
  }
  const batchId = latest.replace(/\.json$/, "");
  const batchJson = await fse.readJson(path.join(tasksDir, latest)).catch(() => null);
  return { batchId, batchJson };
}

/**
 * SSE 断连后轮询兜底：每 pollIntervalMs 轮询 batch.json 状态，
 * 直到 status === completed/failed/interrupted 或总超时 totalTimeoutMs。
 * @returns {Promise<{batchId, batchJson, traceId, timedOut}>}
 */
export async function pollBatchUntilDone(dataDir, userId, opts = {}) {
  const pollIntervalMs = opts.pollIntervalMs ?? 3000;
  const totalTimeoutMs = opts.totalTimeoutMs ?? 1800000;
  const deadline = Date.now() + totalTimeoutMs;
  let lastBatchId = null;
  let lastBatchJson = null;

  while (Date.now() < deadline) {
    const { batchId, batchJson } = await findLatestBatch(dataDir, userId);
    if (batchJson) {
      lastBatchId = batchId;
      lastBatchJson = batchJson;
      const status = batchJson.status;
      if (status === "completed" || status === "failed" || status === "interrupted") {
        return {
          batchId,
          batchJson,
          traceId: batchJson.traceId ?? null,
          timedOut: false,
        };
      }
    }
    await sleep(pollIntervalMs);
  }
  return { batchId: lastBatchId, batchJson: lastBatchJson, traceId: lastBatchJson?.traceId ?? null, timedOut: true };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
