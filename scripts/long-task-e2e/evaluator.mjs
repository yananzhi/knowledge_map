/**
 * evaluator.mjs — 四层评估。
 *
 * 层 1 硬错误：从 batchState（SSE）+ batch.json + trace.jsonl 检测任务级失败
 * 层 2 结构性：map.json / node.json / batch.json 的节点树一致性
 * 层 3 内容性：HTML 非空 + 关键词 + （可选）Playwright 校验
 * 层 4 质量性：不自动判定，标注人工评审
 *
 * 复用思路：path-guard 的 NODE_ID_RE、_helpers 的 assertHasHtmlInTree BFS、
 * matchers 的 assertHtmlFileContains。本框架独立实现（不 import backend 编译产物）。
 */

import fse from "fs-extra";
import path from "node:path";
import { isValidNodeId } from "./data-keeper.mjs";

// ---------------------------------------------------------------------------
// 读取 helpers
// ---------------------------------------------------------------------------

async function readJsonSafe(p) {
  try {
    return await fse.readJson(p);
  } catch {
    return null;
  }
}

async function readBatchJson(dataDir, userId, batchId) {
  if (!batchId) return null;
  return readJsonSafe(path.join(dataDir, userId, "tasks", `${batchId}.json`));
}

async function readTraceLog(dataDir, userId, traceId) {
  if (!traceId) return [];
  const p = path.join(dataDir, userId, "traces", `${traceId}.jsonl`);
  try {
    const content = await fse.readFile(p, "utf-8");
    return content
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// 层 1：硬错误
// ---------------------------------------------------------------------------

function evalHardErrors(batchState, batchJson, traceLog) {
  const checks = {
    batchStatus: batchState.batchDoneStatus ?? "(unknown)",
    batchFailed: batchState.batchDoneStatus === "failed",
    sseErrorCount: batchState.errors.length,
    sseErrors: batchState.errors,
    doneError: batchState.doneError,
    timedOut: batchState.timedOut,
    streamClosedNormally: batchState.streamClosed && !batchState.timedOut,
    plannerNoDispatch: false,
    stallBreak: false,
    reviewNonConverge: false,
    finishReasonOther: false,
    finishReasonLength: false,
  };

  // trace 检测
  for (const r of traceLog) {
    const ev = r.event;
    if (ev === "planner_turn_end") {
      // 只有 plan 阶段未 dispatch 才是问题；review 阶段 dispatchTriggered=false 正常（它该 finalize）
      if (r.phase === "plan" && r.dispatchTriggered === false) checks.plannerNoDispatch = true;
    }
    if (ev === "orchestrator_stall_break") checks.stallBreak = true;
    if (ev === "review_non_converge" || r.safety >= 5) checks.reviewNonConverge = true;
    if (ev === "step_finish") {
      if (r.finish_reason === "other") checks.finishReasonOther = true;
      if (r.finish_reason === "length") checks.finishReasonLength = true;
    }
  }

  // batch.json 检测（若拿到）
  if (batchJson) {
    if (batchJson.status === "failed") checks.batchFailed = true;
    if (batchJson.status === "interrupted") checks.batchInterrupted = true;
  }

  return checks;
}

// ---------------------------------------------------------------------------
// 层 2：结构性
// ---------------------------------------------------------------------------

/** 遍历 map.json 收集所有节点 id（含 root + 起始 + 生成的） */
function collectNodeIdsFromMap(mapJson) {
  const ids = new Set();
  function walk(node) {
    if (!node) return;
    if (node.id) ids.add(node.id);
    for (const c of node.children ?? []) walk(c);
  }
  walk(mapJson);
  return ids;
}

/** 从 nodes/ 目录读所有 node.json */
async function collectNodesFromDisk(dataDir, userId) {
  const nodesDir = path.join(dataDir, userId, "nodes");
  const result = []; // [{id, node}]
  if (!(await fse.pathExists(nodesDir))) return result;
  const entries = await fse.readdir(nodesDir);
  for (const id of entries) {
    const nodeJson = await readJsonSafe(path.join(nodesDir, id, "node.json"));
    if (nodeJson) result.push({ id, node: nodeJson });
  }
  return result;
}

function evalStructure(dataDir, userId, batchJson, expect) {
  const result = {
    nodeCount: 0,
    minNodeCountOk: false,
    nodeIdValid: true,
    invalidNodeIds: [],
    parentChildConsistent: true,
    parentChildInconsistencies: [],
    subtaskStatusDist: {},
    maxFailedSubtasksOk: false,
    styleSpecTransmitted: false,
  };

  return (async () => {
    // 读 map.json
    const mapJson = await readJsonSafe(path.join(dataDir, userId, "map.json"));
    const allNodes = await collectNodesFromDisk(dataDir, userId);
    result.nodeCount = allNodes.length;

    // minNodeCount
    result.minNodeCountOk = allNodes.length >= (expect.minNodeCount ?? 1);

    // nodeIdValid
    for (const { id, node } of allNodes) {
      if (!isValidNodeId(id)) {
        result.nodeIdValid = false;
        result.invalidNodeIds.push(id);
      }
      // parent-child 一致性：node.parent 指向的节点应存在且把本节点列入 children
      const parentId = node.parent;
      if (parentId && parentId !== "root") {
        const parent = allNodes.find((n) => n.id === parentId);
        if (!parent) {
          result.parentChildConsistent = false;
          result.parentChildInconsistencies.push(
            `${id}.parent=${parentId} 但父节点不存在`,
          );
        } else if (!Array.isArray(parent.node.children) || !parent.node.children.includes(id)) {
          result.parentChildConsistent = false;
          result.parentChildInconsistencies.push(
            `${id}.parent=${parentId} 但父节点 children 不含 ${id}`,
          );
        }
      }
    }
    // 反向：父的 children 应都存在
    for (const { id, node } of allNodes) {
      for (const childId of node.children ?? []) {
        if (!allNodes.find((n) => n.id === childId)) {
          result.parentChildConsistent = false;
          result.parentChildInconsistencies.push(
            `${id}.children 含 ${childId} 但该节点不存在`,
          );
        }
      }
    }

    // subtask status 分布（从 batch.json）
    if (batchJson) {
      const tasks = Object.values(batchJson.tasks ?? {}).filter((t) => t.id !== "root");
      const dist = {};
      for (const t of tasks) {
        dist[t.status] = (dist[t.status] ?? 0) + 1;
      }
      result.subtaskStatusDist = dist;
      const failedCount = dist.failed ?? 0;
      result.maxFailedSubtasksOk = failedCount <= (expect.maxFailedSubtasks ?? 0);
      // styleSpec 透传：至少一个 page-gen task 的 constraints.styleSpec 非空
      result.styleSpecTransmitted = tasks.some(
        (t) => t.spec?.inputs?.constraints?.styleSpec,
      );
    }

    return result;
  })();
}

// ---------------------------------------------------------------------------
// 层 3：内容性
// ---------------------------------------------------------------------------

/** BFS 收集子树所有 HTML 文件（node 自身 + 后代） */
async function collectAllHtml(dataDir, userId, allNodes) {
  const htmlFiles = []; // [{nodeId, filename, path, content}]
  for (const { id, node } of allNodes) {
    const nodeDir = path.join(dataDir, userId, "nodes", id);
    for (const fname of node.html_files ?? []) {
      if (!fname.endsWith(".html")) continue;
      const fp = path.join(nodeDir, fname);
      try {
        const content = await fse.readFile(fp, "utf-8");
        htmlFiles.push({ nodeId: id, filename: fname, path: fp, content });
      } catch {
        // 读不到跳过
      }
    }
  }
  return htmlFiles;
}

/** 检测 HTML 里的无效跨节点跳转（page-gen 禁止在页面内生成跳转按键）。
 *  页面在 iframe 沙箱渲染，宿主 PageViewer 只处理 open_help_page/navigate_back/submit_answers/evaluate_answers。
 *  LLM 自造的跳转函数（navigateTo/openNode/jumpTo 等）和自造的 postMessage navigate action 都是坏按钮。
 *  返回违规描述数组（空数组=无违规）。 */
function detectInvalidCrossNodeLinks(html) {
  const violations = [];
  // 1. 自造跳转函数调用：onclick="navigateTo('xxx')" / openNode('xxx') / jumpTo('xxx') / goToNode('xxx')
  //    匹配函数名后跟 ( 和字符串参数
  const selfMadeFnRegex = /\b(navigateTo|openNode|jumpTo|goToNode|switchTo|openPage|navigate)\s*\(/gi;
  let m;
  while ((m = selfMadeFnRegex.exec(html)) !== null) {
    // 排除：函数定义处（function navigateTo）只算一次违规，调用处才算
    // 但定义处也说明 LLM 自造了函数，一并标记
    const ctx = html.slice(Math.max(0, m.index - 30), m.index + 40).replace(/\s+/g, " ");
    violations.push(`自造跳转函数 ${m[1]}(...) → ${ctx}`);
  }
  // 2. 自造 postMessage navigate action：{type:'navigate'...} / {action:'navigate'...}
  //    宿主不处理这些 action，静默丢弃
  const selfMadePmRegex = /(type|action)\s*:\s*['"]navigate['"]/gi;
  while ((m = selfMadePmRegex.exec(html)) !== null) {
    const ctx = html.slice(Math.max(0, m.index - 30), m.index + 40).replace(/\s+/g, " ");
    violations.push(`自造 postMessage ${m[1]}:'navigate'（宿主不处理）→ ${ctx}`);
  }
  return violations;
}
async function evalContent(dataDir, userId, allNodes, expect) {
  const htmlFiles = await collectAllHtml(dataDir, userId, allNodes);
  const result = {
    htmlFileCount: htmlFiles.length,
    htmlNonEmpty: true,
    emptyHtmlFiles: [],
    contentKeywordsOk: true,
    missingKeywords: [],
    contentKeywords: expect.contentKeywords ?? [],
    playwrightValid: null, // 可选，默认不开
    invalidCrossNodeLinks: [], // 无效跨节点跳转（navigateTo/openNode 自造函数、自造 postMessage navigate）
  };

  for (const f of htmlFiles) {
    if (f.content.length < 100) {
      result.htmlNonEmpty = false;
      result.emptyHtmlFiles.push(`${f.nodeId}/${f.filename}`);
    }
    // 检测无效跨节点跳转：LLM 自造的跳转函数/postMessage action
    // （页面在 iframe 沙箱，宿主 PageViewer 只处理 open_help_page/navigate_back/submit_answers/evaluate_answers，
    //   任何 navigateTo/openNode 自造函数、自造 navigate postMessage 都是坏按钮）
    const violations = detectInvalidCrossNodeLinks(f.content);
    for (const v of violations) {
      result.invalidCrossNodeLinks.push(`${f.nodeId}/${f.filename}: ${v}`);
    }
  }

  // contentKeywords：至少一个 HTML 含全部关键词（放宽：每个关键词至少出现在某页）
  if (expect.contentKeywords && expect.contentKeywords.length > 0) {
    for (const kw of expect.contentKeywords) {
      const found = htmlFiles.some((f) => f.content.includes(kw));
      if (!found) {
        result.contentKeywordsOk = false;
        result.missingKeywords.push(kw);
      }
    }
  }

  // playwrightValid：可选，默认 false（不跑，慢）
  // 若 expect.playwrightValid === true，调用 backend 的 validateHtmlWithPlaywright
  // 首版从简：不接 Playwright（需 backend 编译产物 + 浏览器），标注为 skipped
  result.playwrightValid = expect.playwrightValid === true ? "skipped(需手动接 Playwright)" : null;

  return result;
}

// ---------------------------------------------------------------------------
// 层 4：质量性 → 人工评审
// ---------------------------------------------------------------------------

function evalQuality() {
  return { status: "manual-review-needed", note: "启动服务指向数据目录，人工看实际页面" };
}

// ---------------------------------------------------------------------------
// 聚合评估
// ---------------------------------------------------------------------------

/**
 * @param {string} dataDir - 原始 DATA_DIR
 * @param {object} caseDef
 * @param {object} batchState - sse-client 的结果
 * @param {object} expect - caseDef.expect
 */
export async function evaluate(dataDir, caseDef, batchState, expect) {
  const userId = caseDef.userId;

  // 读 batch.json（需 batchId）
  const batchJson = await readBatchJson(dataDir, userId, batchState.batchId);
  // 读 trace
  const traceLog = await readTraceLog(dataDir, userId, batchState.traceId);

  const hardErrors = evalHardErrors(batchState, batchJson, traceLog);
  const structure = await evalStructure(dataDir, userId, batchJson, expect);
  const allNodes = await collectNodesFromDisk(dataDir, userId);
  const content = await evalContent(dataDir, userId, allNodes, expect);
  const quality = evalQuality();

  // status 判定
  let status = "pass";
  const failReasons = [];

  // 层 1 硬错误 → fail
  if (hardErrors.batchFailed || hardErrors.doneError || hardErrors.timedOut ||
      hardErrors.plannerNoDispatch || hardErrors.stallBreak || hardErrors.sseErrorCount > 0) {
    status = "fail";
    if (hardErrors.timedOut) failReasons.push("timedOut");
    if (hardErrors.batchFailed) failReasons.push(`batchStatus=${hardErrors.batchStatus}`);
    if (hardErrors.doneError) failReasons.push("doneError");
    if (hardErrors.plannerNoDispatch) failReasons.push("plannerNoDispatch");
    if (hardErrors.stallBreak) failReasons.push("stallBreak");
    if (hardErrors.sseErrorCount > 0) failReasons.push(`sseErrors(${hardErrors.sseErrorCount})`);
  }

  // 层 2 结构性 → 任一断言失败 fail
  if (status !== "fail" && !structure.minNodeCountOk) {
    status = "fail"; failReasons.push(`nodeCount=${structure.nodeCount}<${expect.minNodeCount}`);
  }
  if (status !== "fail" && !structure.nodeIdValid) {
    status = "fail"; failReasons.push(`invalidNodeIds: ${structure.invalidNodeIds.join(",")}`);
  }
  if (status !== "fail" && !structure.parentChildConsistent) {
    status = "fail"; failReasons.push("parentChildInconsistent");
  }
  if (status !== "fail" && !structure.maxFailedSubtasksOk) {
    status = "fail"; failReasons.push(`failedSubtasks=${structure.subtaskStatusDist.failed ?? 0}`);
  }

  // 层 3 内容性
  if (status !== "fail" && expect.htmlNonEmpty && !content.htmlNonEmpty) {
    status = "fail"; failReasons.push(`emptyHtml: ${content.emptyHtmlFiles.join(",")}`);
  }
  if (status !== "fail" && expect.contentKeywords && !content.contentKeywordsOk) {
    status = "fail"; failReasons.push(`missingKeywords: ${content.missingKeywords.join(",")}`);
  }

  if (status === "fail") failReasons.length === 0 && failReasons.push("unknown");
  if (hardErrors.timedOut) status = "timeout";

  return {
    caseId: caseDef.id,
    title: caseDef.title,
    category: caseDef.category,
    userId,
    status,
    failReasons,
    durationSec: null, // runner 填
    layers: { hardErrors, structure, content, quality },
    batchId: batchState.batchId,
    traceId: batchState.traceId,
    taskCount: batchState.taskCount,
    subtaskSummary: batchState.subtasks.map((s) => ({
      taskId: s.taskId, type: s.type, status: s.status, label: s.label,
    })),
  };
}
