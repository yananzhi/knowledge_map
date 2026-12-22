import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import {
  runCase,
  type CaseResult,
  type RunCaseOptions,
} from "../test-cases/_runner/run-case.js";
import { assertThenSave } from "../test-cases/_runner/deferred-save.js";
import { loadTestConfig, resolveActiveRealLLM, type RealLLMDirect } from "../test-cases/_runner/test-config.js";
import type { RealMode } from "../test-cases/_runner/recording-model.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";
import type { WorkspaceExpectation } from "../test-cases/_runner/workspace-expectation.js";
export { SkipCaseError } from "../test-cases/_runner/recording-model.js";
export type { RealMode } from "../test-cases/_runner/recording-model.js";
export type { WorkspaceExpectation };

/**
 * P1-7：workspace 终态声明（实现见 _runner/workspace-expectation.ts）。
 * 终态文件树完整比对：存在 + 不存在 + 关键文件 byte-identical，未声明的文件即红。
 */
export { assertFinalWorkspace } from "../test-cases/_runner/workspace-expectation.js";

// ---------------------------------------------------------------------------
// LLM config validation
// ---------------------------------------------------------------------------

export async function resolveRealLLMConfig(): Promise<RealLLMDirect | null> {
  const testConfig = await loadTestConfig();
  // 档案优先（TEST_REAL_LLM_PROFILE）：多模型对比时按名字取配置；未设档案时保持旧路径。
  const active = resolveActiveRealLLM(testConfig);
  if (active.model) return active.model;
  if (testConfig?.real_llm && typeof testConfig.real_llm === "object") {
    return testConfig.real_llm;
  }
  const apiKey = process.env.LLM_API_KEY;
  if (!apiKey || apiKey.length <= 10) {
    throw new Error(
      "Real LLM tests require configuration. " +
      "Create test-config.json with real_llm config, or set LLM_API_KEY in environment."
    );
  }
  return null;
}

// ---------------------------------------------------------------------------
// Directory helpers
// ---------------------------------------------------------------------------

export function getCaseDir(caseId: string): string {
  return path.join(
    getDirname(import.meta.url),
    "..",
    "test-cases",
    caseId,
  );
}

export function getUserDir(result: CaseResult): string {
  return path.join(result.dataDir, result.userId);
}

/**
 * 目录下任一文件含 needle 即 true（带 ENOENT 容忍的重扫）。
 *
 * 会话标题生成是异步真实 LLM 调用（回放模式下也不例外，见 P2-10 缺口），
 * 落盘后会把 `<sessionId>.log` rename 成 `<sessionId>-<slug>.log`。
 * 若 rename 恰好落在 readdir 与 readFile 之间就会 ENOENT——这不是产品 bug，
 * 是断言与后台改名的 TOCTOU，重扫即可（改名不改内容）。
 * 首用：mm-f07/mm-f08 的 llm-raw-logs 指纹断言。
 */
export async function dirContainsText(dir: string, needle: string): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const files = (await fse.pathExists(dir)) ? await fse.readdir(dir) : [];
    for (const file of files) {
      let content: string;
      try {
        content = await fse.readFile(path.join(dir, file), "utf-8");
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") continue;
        throw err;
      }
      if (content.includes(needle)) return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

// ---------------------------------------------------------------------------
// Run helper
// ---------------------------------------------------------------------------

export interface RealCaseEventHookOptions {
  readonly onEvent?: RunCaseOptions["onEvent"];
  readonly onToolExecuted?: RunCaseOptions["onToolExecuted"];
}

export async function runRealCase(
  caseId: string,
  options?: { realMode?: RealMode; introGenerationMode?: "simple" | "single-file"; reviewAnimationMode?: "off" | "auto" | "always"; deferSave?: boolean; strictToolResults?: boolean; visualReview?: boolean; visualReviewMode?: "off" | "auto" | "always" } & RealCaseEventHookOptions,
): Promise<CaseResult> {
  await resolveRealLLMConfig();
  const caseDir = getCaseDir(caseId);
  return runCase(caseDir, {
    forceMode: "real",
    realMode: options?.realMode ?? "mixed-cache-test",
    introGenerationMode: options?.introGenerationMode,
    reviewAnimationMode: options?.reviewAnimationMode,
    deferSave: options?.deferSave,
    strictToolResults: options?.strictToolResults,
    visualReview: options?.visualReview,
    visualReviewMode: options?.visualReviewMode,
    onEvent: options?.onEvent,
    onToolExecuted: options?.onToolExecuted,
  });
}

/**
 * P0-2：跑完 → 断言 → 全过才写盘。断言抛错则直接向上传播，
 * saveRecording 调不到，录制不被方差覆盖。
 *
 * 迁移范式（逐批切）：把用例文件里 runRealCase 之后的那段断言整个搬进
 * 下面的 assertions 回调，其余不动。SkipCaseError 照旧在回调外处理——
 * 本函数内跳过时不调断言、不写盘。
 */
export async function runRealCaseAndSaveOnPass(
  caseId: string,
  options: { realMode?: RealMode; introGenerationMode?: "simple" | "single-file"; reviewAnimationMode?: "off" | "auto" | "always"; strictToolResults?: boolean; visualReviewMode?: "off" | "auto" | "always" } & RealCaseEventHookOptions,
  assertions: (result: CaseResult) => Promise<void> | void,
): Promise<CaseResult> {
  const result = await runRealCase(caseId, { ...options, deferSave: true });
  await assertThenSave(result, assertions);
  return result;
}

// ---------------------------------------------------------------------------
// M8 通知消息判定（real 用例数 turn 消息时剔除）
// ---------------------------------------------------------------------------

/**
 * 是否 M8 后台通知消息（终态回推 M3 / 里程碑 M1/M2）。
 * real 用例断言"run1+run2 各一条 assistant"时，后台 batch 的通知可能已落盘
 * （force 模式下 turn 本身跑分钟级，planned 里程碑大概率抢先到达），必须剔除
 * 后再数，否则把通知通道的副作用算进 turn 行为。模板见 M8 §2.2.3/§2.4.3。
 */
export function isBatchNotifyMessage(m: { readonly role: string; readonly content: string }): boolean {
  if (m.role !== "assistant") return false;
  const c = m.content;
  return (
    c.startsWith("📋 批量任务已规划") ||
    c.startsWith("🔍 批量任务审核中") ||
    c.startsWith("后台批量任务已完成") ||
    c.startsWith("后台批量任务已结束")
  );
}

// ---------------------------------------------------------------------------
// Fuzzy assertion helpers (for real-LLM tests where node_id is unpredictable)
// ---------------------------------------------------------------------------

/** Assert that parentId has at least expectedMinChildren children.
 *  Returns the last child's nodeId (the newest one). */
export async function assertNewChildNode(
  baseDir: string, parentId: string, expectedMinChildren = 1,
): Promise<string> {
  const parentPath = path.join(baseDir, "nodes", parentId, "node.json");
  const parent = await fse.readJson(parentPath);
  assert.ok(
    parent.children.length >= expectedMinChildren,
    `Expected ${parentId} to have >= ${expectedMinChildren} children, got ${parent.children.length}`
  );
  return parent.children[parent.children.length - 1];
}

/** Assert that at least one .html file exists in a node directory.
 *  Returns the first HTML filename. */
export async function assertHasHtmlFile(
  baseDir: string, nodeId: string,
): Promise<string> {
  const nodeDir = path.join(baseDir, "nodes", nodeId);
  const files = await fse.readdir(nodeDir);
  const htmlFiles = files.filter(f => f.endsWith(".html"));
  assert.ok(
    htmlFiles.length >= 1,
    `Expected at least one .html file in nodes/${nodeId}, found: ${files.join(", ")}`
  );
  return htmlFiles[0];
}

/** Assert that a node or any of its descendants has at least one .html file.
 *  Real LLM often creates page child nodes instead of putting HTML on the target node.
 *  Returns { nodeId, htmlFile } where the HTML was found. */
export async function assertHasHtmlInTree(
  baseDir: string, nodeId: string,
): Promise<{ nodeId: string; htmlFile: string }> {
  // First check the node itself
  const nodeDir = path.join(baseDir, "nodes", nodeId);
  try {
    const files = await fse.readdir(nodeDir);
    const htmlFiles = files.filter(f => f.endsWith(".html"));
    if (htmlFiles.length >= 1) {
      return { nodeId, htmlFile: htmlFiles[0] };
    }
  } catch { /* node dir not found, continue */ }

  // Then check children recursively (BFS)
  const queue: string[] = [nodeId];
  while (queue.length > 0) {
    const currentId = queue.shift()!;
    const currentDir = path.join(baseDir, "nodes", currentId);
    try {
      const node = await fse.readJson(path.join(currentDir, "node.json"));
      // Check children for HTML
      for (const childId of (node.children || [])) {
        const childDir = path.join(baseDir, "nodes", childId);
        try {
          const childFiles = await fse.readdir(childDir);
          const childHtmlFiles = childFiles.filter(f => f.endsWith(".html"));
          if (childHtmlFiles.length >= 1) {
            return { nodeId: childId, htmlFile: childHtmlFiles[0] };
          }
          // Add to queue for deeper search
          queue.push(childId);
        } catch { /* skip */ }
      }
    } catch { /* skip */ }
  }

  assert.fail(`Expected at least one .html file in nodes/${nodeId} or its descendants, none found`);
}

/** Assert a new child node exists under parentId AND has at least one HTML file
 *  (in the child itself or its descendants — real LLM may put HTML on a grandchild page node) */
export async function assertNewChildWithHtml(
  baseDir: string, parentId: string,
): Promise<{ nodeId: string; htmlFile: string }> {
  const newChildId = await assertNewChildNode(baseDir, parentId);
  const { htmlFile } = await assertHasHtmlInTree(baseDir, newChildId);
  return { nodeId: newChildId, htmlFile };
}

/** Assert two nodes have a bidirectional relation to each other */
export async function assertNodesRelated(
  baseDir: string, nodeId1: string, nodeId2: string,
): Promise<void> {
  const node1 = await fse.readJson(
    path.join(baseDir, "nodes", nodeId1, "node.json")
  );
  assert.ok(
    node1.relations?.includes(nodeId2),
    `Expected ${nodeId1} to have relation to ${nodeId2}, relations: ${JSON.stringify(node1.relations)}`
  );
  const node2 = await fse.readJson(
    path.join(baseDir, "nodes", nodeId2, "node.json")
  );
  assert.ok(
    node2.relations?.includes(nodeId1),
    `Expected ${nodeId2} to have relation to ${nodeId1}, relations: ${JSON.stringify(node2.relations)}`
  );
}
