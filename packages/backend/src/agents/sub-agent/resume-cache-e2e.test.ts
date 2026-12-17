/**
 * resume-cache-e2e.test.ts — resume 场景 spec-hash 缓存复用端到端（S10c）。
 *
 * 验证设计文档 §7.4 / §6.3：进程中断前 child 已完成（result 落盘），resume 重跑父时
 * 父再调 dispatch_child 同 spec → 命中缓存，child LLM 不被重算。
 *
 * 与 dispatch-child-tool.test.ts T2（同进程连续两次派）的区别：
 * T2 是"第一次派完立刻第二次派"——child 节点是本次执行刚建的。
 * T4 是"batch 里**预存** completed child（模拟中断前已完成），resume 后重派命中"——
 * 验证 dispatch_child 的缓存查找能找到**历史已落盘**的 child 节点，不重算。
 * 这是 S10 resume 幂等的真正核心：已完成 child 靠 spec-hash 缓存命中不重算。
 *
 * 场景：父 page-gen interrupted（派发中途崩了），child animation-gen completed
 * （崩之前 child 已跑完 result 落盘）。resume 后父重跑，dispatch_child 同 childSpec →
 * 缓存命中，child model doStream 不被调，父拿缓存 report。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createMockModel } from "../mock-llm.js";
import { buildDispatchChildTool, specHash } from "./dispatch-child-tool.js";
import { removeDirWithRetry } from "../../_test-utils.js";
// 触发 animation-gen spec 注册副作用（dispatch_child 派的 child 用 animation-gen type）
import "./animation-gen-spec.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
import type { SubAgentRunInput } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-resume-cache-${process.pid}-${Date.now()}`);
const USER_ID = "u1";
const BATCH_ID = "batch-resume-cache";
const PARENT_TASK_ID = "parent-page-gen";

/** 造 resume 态 batch：父 interrupted + child completed（有 result，模拟中断前 child 跑完）。 */
async function setupResumedBatch(childSpec: Record<string, unknown>): Promise<void> {
  const now = new Date().toISOString();
  const root: TaskNode = {
    id: "root-1", parentId: null, type: "page-gen",
    spec: { type: "page-gen", description: "root", acceptanceCriteria: [], inputs: {} },
    status: "completed", childIds: [PARENT_TASK_ID], attempt: 0,
    createdAt: now, startedAt: now, completedAt: now,
  };
  const parent: TaskNode = {
    id: PARENT_TASK_ID, parentId: "root-1", type: "page-gen",
    spec: {
      type: "page-gen", description: "生成分数页",
      acceptanceCriteria: ["含切饼动画"], inputs: { parentId: "math", nodeId: "math-fraction" },
    },
    status: "interrupted", // 模拟中断态：scanForResume 标的
    childIds: [], attempt: 1, createdAt: now, startedAt: now,
  };
  // child：中断前已跑完，result 落盘。spec 与父将派的一致（hash 匹配）。
  const childHash = specHash(childSpec);
  const childTaskId = `${PARENT_TASK_ID}-child-${childHash.slice(0, 8)}`;
  const child: TaskNode = {
    id: childTaskId, parentId: PARENT_TASK_ID, type: "animation-gen",
    spec: {
      type: "animation-gen",
      description: childSpec.description as string,
      acceptanceCriteria: childSpec.acceptanceCriteria as string[],
      inputs: childSpec.inputs as TaskNode["spec"]["inputs"],
    },
    status: "completed",
    childIds: [],
    attempt: 0,
    createdAt: now, startedAt: now, completedAt: now,
    result: {
      status: "completed",
      report: "中断前的动画报告：切饼动画已注入",
      artifacts: { updatedNodeIds: ["math-fraction"], files: ["math-fraction.html"] },
      metrics: { steps: 3, durationMs: 1500 },
    },
  };
  parent.childIds = [childTaskId];
  const batch: TaskBatch = {
    _version: 1, batchId: BATCH_ID, userRequest: "生成分数页",
    parentSessionId: "sess-1", status: "running", concurrency: 2,
    rootTaskId: "root-1", tasks: { "root-1": root, [PARENT_TASK_ID]: parent, [childTaskId]: child },
    createdAt: now, updatedAt: now, traceId: "trace-resume-cache",
  };
  const svc = new TaskBatchService(TEST_DIR);
  await svc.writeBatch(USER_ID, batch);
}

describe("resume spec-hash 缓存复用 (S10c T4)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T4：resume 后父重派 dispatch_child 同 spec → 命中缓存，child LLM 不重算", async () => {
    const childSpec = {
      type: "animation-gen",
      description: "生成分数切饼动画",
      acceptanceCriteria: ["动画体现分数=切饼"],
      inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
    };
    // 造 resume 态 batch：父 interrupted + child completed（中断前跑完，result 落盘）
    await setupResumedBatch(childSpec);

    // 父重派 dispatch_child：child model 若被调就计数（缓存命中应 = 0）
    let childCallCount = 0;
    const childModel = createMockModel({
      text: "不应被调用的报告",
      onCallOptions: () => { childCallCount++; },
    });
    const parentInput: SubAgentRunInput = {
      taskId: PARENT_TASK_ID,
      type: "page-gen",
      description: "生成分数页",
      inputs: { nodeId: "math-fraction" },
      ctx: { userId: USER_ID, dataDir: TEST_DIR, nodeId: "math-fraction" },
      batchId: BATCH_ID,
      model: childModel,
    };
    const tools = buildDispatchChildTool(parentInput);
    assert.ok(tools.dispatch_child, "dispatch_child 工具应已注册（batchId 存在）");

    // resume 后父重跑，调 dispatch_child 同 childSpec
    const result = await tools.dispatch_child!.execute({ childSpec });

    // 断言：缓存命中——child LLM 不被调
    assert.equal(childCallCount, 0, "缓存命中时 child LLM 不应被调（resume 不重算已完成 child）");
    // 返回缓存 report + 命中标记
    assert.ok(result.includes("命中缓存"), `应提示命中缓存，实际: ${result}`);
    assert.ok(
      result.includes("中断前的动画报告"),
      `应返回中断前落盘的 child report，实际: ${result}`,
    );

    // child 节点仍是 1 个（未重派建新节点）
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 1, "缓存命中不应建新 child 节点");
    // 原 child 仍是 completed + 原 result（未被覆盖）
    const childNode = batch.tasks[childIds[0]];
    assert.equal(childNode.status, "completed");
    assert.equal(childNode.result?.report, "中断前的动画报告：切饼动画已注入");
  });

  it("T4b：resume 后父派**不同 spec**的 child → 缓存未命中，child 重算", async () => {
    // 先造一个含 completed child 的 resume batch（spec A）
    const specA = {
      type: "animation-gen",
      description: "生成切饼动画",
      acceptanceCriteria: ["体现分数"],
      inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
    };
    await setupResumedBatch(specA);

    // 造节点的 HTML 文件（spec B 的 child 会真跑，animation-gen 自举 htmlPath 读它）
    const nodeDir = path.join(TEST_DIR, USER_ID, "nodes", "math-fraction");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(
      path.join(nodeDir, "math-fraction.html"),
      `<!DOCTYPE html><html><head><title>T</title></head>
<body><div class="animation-container" id="anim-frac">占位</div></body></html>`,
    );
    await fse.writeJson(path.join(nodeDir, "node.json"), {
      id: "math-fraction", label: "math-fraction", parent: "root", children: [],
      status: "need_review", node_type: "page", html_files: ["math-fraction.html"],
    });

    // 父派不同 spec B（description 不同 → hash 不同 → 缓存未命中）
    const specB = {
      type: "animation-gen",
      description: "生成不同的拖拽动画", // 不同 description → 不同 hash
      acceptanceCriteria: ["可拖动"],
      inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
    };
    let childCallCount = 0;
    const childModel = createMockModel({
      text: "新动画报告：拖拽动画已注入",
      onCallOptions: () => { childCallCount++; },
    });
    const parentInput: SubAgentRunInput = {
      taskId: PARENT_TASK_ID,
      type: "page-gen",
      description: "生成分数页",
      inputs: { nodeId: "math-fraction" },
      ctx: { userId: USER_ID, dataDir: TEST_DIR, nodeId: "math-fraction" },
      batchId: BATCH_ID,
      model: childModel,
    };
    const tools = buildDispatchChildTool(parentInput);
    const result = await tools.dispatch_child!.execute({ childSpec: specB });

    // 断言：缓存未命中——child LLM 被调（重算）
    assert.equal(childCallCount, 1, "不同 spec 缓存未命中，child LLM 应被调");
    assert.ok(!result.includes("命中缓存"), "不同 spec 不应命中缓存");
    assert.ok(result.includes("新动画报告"), `应返回新算的 child report，实际: ${result}`);

    // batch 里现在有 2 个 child 节点（specA 的 completed + specB 的新建）
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 2, "不同 spec 应建新 child 节点");
  });
});
