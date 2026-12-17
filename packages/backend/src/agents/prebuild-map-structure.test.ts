/**
 * prebuild-map-structure.test.ts — 学习计划预构建「地图结构与顺序」验收用例（L1 确定性层）。
 *
 * 目标（金标 = fixtures/physics-map/expected-tree.json，来自真实 dev 数据手工修正后的期望）：
 *   ① 力学归属：科学 → 物理 → 力学（现状错误：力学被挂在 数学 → 前置摸底测验页 下）
 *   ② 力学下 10 个概念节点按学习计划顺序（现状错误：按并发完成竞速的乱序）
 *   ③ 同概念的讲解页为父，测验为其子（现状错误：32 个节点全部平铺为兄弟）
 *
 * 2026-10-05 更新（预构建不再建练习页，只留 intro + quiz）：
 *  · spec 数 32 → 22（10 个概念各少一页练习）；金标树 expected-tree.json 已同步移除 exercise*。
 *  · 只带练习任务的两个概念（机械运动与运动的描述、液体压强），讲解页下不再有子节点。
 *
 * 本层走真实的：LearningPlanService.createPlan → startPrebuildBatch（含 resolvePlanParentId）
 * → prebuild-followup 接线（onProgress/onDone）→ MapService（addNode/addHtmlFile）。
 * 桩掉的只有「执行器」：按真实 dev 批次观察到的**创建乱序**（observed-creation-order.json）
 * 逐个建节点，复刻 page-gen 的落盘行为。Orchestrator 调度与 page-gen 真实 LLM 由 L2 真机层覆盖。
 *
 * 不入断言（各自另有归属，见 docs/架构/批量建页的位置与顺序-父子任务信息通道深度分析.md）：
 *   · 节点 label —— 子 agent 自拟（label 漂移）
 *   · node_type  —— 本层桩执行器直接读 spec 的 constraints.node_type，故天然正确；
 *     真机层的同款事故（模型漏传/传错 → 10 个练习页被建成 page:quiz）已在 page-gen 侧
 *     改为「由 spec 强制、不采信模型传值」，金标见 sub-agent/page-gen-node-type.test.ts
 *   · node.parent —— addNode 不写该字段（F8），只在 moveNode 时补齐
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TestContext } from "./test-context.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { startPrebuildBatch } from "../services/learning-prebuild-service.js";
import { createPrebuildFollowup } from "./prebuild-followup.js";
import { ChatService } from "../services/chat-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { getDirname } from "../test-cases/_runner/path-helpers.js";
import type { CreatePlanOptions } from "../services/learning-plan-service.js";
import type { PrebuildRunner } from "../services/learning-prebuild-service.js";
import type { SubTaskSpec } from "@knowledge-world/shared";

const __dirname = getDirname(import.meta.url);
const TEST_DIR = path.join(process.cwd(), `data-test-physics-map-${process.pid}`);
const FIXTURES = path.join(__dirname, "..", "test-real", "fixtures", "physics-map");
const USER = "u1";

/** 触发前的地图：6 个学科节点（真实 dev 状态） */
const SUBJECTS = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
  { id: "english", label: "英语" },
  { id: "science", label: "科学" },
  { id: "general", label: "通识" },
  { id: "profession", label: "专业知识" },
];

/** 触发时用户选中的节点：数学下的前置摸底测验页（真实 dev 状态，力学当年就挂在它下面） */
const PROBE_NODE_ID = "math-probe-pmut8kzno6e";
const PROBE_LABEL = "前置摸底：力的概念、机械运动与运动的描述等";

interface TreeNode {
  id: string;
  label?: string;
  children?: TreeNode[];
}

/** 计划 fixture（pre-prebuild 快照：node_id 全空、任务全 pending） */
async function loadPlanFixture(): Promise<CreatePlanOptions> {
  return (await fse.readJson(path.join(FIXTURES, "plan.json"))) as CreatePlanOptions;
}

/** 真实 dev 批次观察到的节点创建乱序（= 并发 2 + 依赖波次下的完成竞速序） */
async function loadObservedOrder(): Promise<string[]> {
  const j = (await fse.readJson(path.join(FIXTURES, "observed-creation-order.json"))) as { order: string[] };
  return j.order;
}

async function loadGolden(): Promise<{ root: TreeNode; unchanged: Array<{ id: string; parent: string }> }> {
  return (await fse.readJson(path.join(FIXTURES, "expected-tree.json"))) as {
    root: TreeNode;
    unchanged: Array<{ id: string; parent: string }>;
  };
}

/** 重建整棵地图树（只取 id + children；label 仅调试用） */
async function dumpAll(mapService: MapService): Promise<TreeNode> {
  const full = await mapService.readFullMap(USER);
  const build = (id: string): TreeNode => ({
    id,
    label: full.nodes[id]?.label,
    children: (full.nodes[id]?.children ?? []).map(build),
  });
  return { id: "root", children: full.children.map((c) => build(c.id)) };
}

/** 深度优先在树里找节点（力学挂在哪都能找到，便于一次报出全部三处错误） */
function findInTree(tree: TreeNode, id: string): TreeNode | null {
  if (tree.id === id) return tree;
  for (const c of tree.children ?? []) {
    const hit = findInTree(c, id);
    if (hit) return hit;
  }
  return null;
}

/** 结构差异：子节点集合或顺序不符时记一条（递归；错位/缺失/多余都能报出） */
function diffTree(actual: TreeNode | null, expected: TreeNode, trail: string): string[] {
  if (!actual) return [`✗ ${trail}/${expected.id} 不存在`];
  const out: string[] = [];
  const aIds = (actual.children ?? []).map((c) => c.id);
  const eIds = (expected.children ?? []).map((c) => c.id);
  if (aIds.join("|") !== eIds.join("|")) {
    out.push(`✗ ${trail}/${expected.id} 的子节点不符\n      期望: [${eIds.join(" ")}]\n      实际: [${aIds.join(" ")}]`);
  }
  for (const ec of expected.children ?? []) {
    out.push(...diffTree((actual.children ?? []).find((c) => c.id === ec.id) ?? null, ec, `${trail}/${expected.id}`));
  }
  return out;
}

/** 桩执行器：按真实乱序建节点 + 标完成 + 触发 followup 事件（生产同源形状） */
function makeStubRunner(deps: {
  mapService: MapService;
  taskService: TaskBatchService;
  followup: { onProgress: (e: unknown) => void; onDone: () => Promise<void> };
  observedOrder: string[];
}): { runner: PrebuildRunner; done: Promise<void> } {
  const { mapService, taskService, followup, observedOrder } = deps;
  let markDone: () => void = () => { /* 下面立即被覆盖 */ };
  const done = new Promise<void>((resolve) => {
    markDone = resolve;
  });
  const runner: PrebuildRunner = ({ batchId }) => {
    void (async () => {
      const batch = await taskService.readBatch(USER, batchId);
      const tasks = Object.values(batch.tasks).filter((t) => t.id !== batch.rootTaskId);
      const byNodeId = new Map(tasks.map((t) => [t.spec.inputs.nodeId ?? "", t]));
      // 先按观察到的乱序，再补任何未列出的（防御）
      const order = [
        ...observedOrder.filter((id) => byNodeId.has(id)),
        ...[...byNodeId.keys()].filter((id) => id && !observedOrder.includes(id)),
      ];
      for (const nodeId of order) {
        const task = byNodeId.get(nodeId);
        if (!task) continue;
        const spec: SubTaskSpec = task.spec;
        // 复刻 page-gen create_node 的落盘行为（label 由「子 agent」自拟，这里用 description 占位）
        await mapService.addNode(USER, spec.inputs.parentId ?? "root", {
          id: nodeId,
          label: spec.description,
          node_type: (spec.inputs.constraints?.node_type as never) ?? ("page:intro" as never),
          status: "need_review",
          html_files: [],
        });
        await mapService.addHtmlFile(USER, nodeId, `${nodeId}.html`, `<html><body>${spec.description}</body></html>`);
        await taskService.updateTaskStatus(USER, batchId, task.id, "completed", {
          result: {
            status: "completed",
            report: `桩：已建页 ${nodeId}`,
            artifacts: { updatedNodeIds: [nodeId], files: [] },
            metrics: { steps: 1, durationMs: 1 },
          },
        });
        followup.onProgress({ type: "subtask_end", taskId: task.id, status: "completed", reportSummary: "桩" });
      }
      await followup.onDone();
    })()
      .catch(() => {
        /* 后台路径永不抛错（生产同语义） */
      })
      .finally(() => markDone());
  };
  return { runner, done };
}

describe("预构建地图结构与顺序（L1 确定性层）", () => {
  let mapService: MapService;
  let plans: LearningPlanService;
  let taskService: TaskBatchService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, SUBJECTS);
    mapService = new MapService(TEST_DIR);
    plans = new LearningPlanService(mapService);
    taskService = new TaskBatchService(TEST_DIR);
    await mapService.addNode(USER, "math", {
      id: PROBE_NODE_ID,
      label: PROBE_LABEL,
      node_type: "page:quiz",
      status: "need_review",
      html_files: [],
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("批量建页后：力学归属物理、概念按计划序、讲解页为练习/测验之父", async () => {
    const planOpts = await loadPlanFixture();
    const observedOrder = await loadObservedOrder();
    const golden = await loadGolden();
    const plan = await plans.createPlan(USER, planOpts);

    // 生产同源接线：followup = createPrebuildFollowup（runBatchInBackground 里同一构造，含 mapService）
    const followup = createPrebuildFollowup(
      {
        dataDir: TEST_DIR,
        userId: USER,
        plans,
        taskService,
        chatService: new ChatService(TEST_DIR),
        sessionId: "sess-e2e-l1",
        mapService,
      },
      "prebuild-e2e-l1",
    );
    const stub = makeStubRunner({ mapService, taskService, followup, observedOrder });

    const started = await startPrebuildBatch(
      {
        dataDir: TEST_DIR,
        userId: USER,
        plans,
        mapService,
        taskService,
        sessionId: "sess-e2e-l1",
        selectedNodeId: PROBE_NODE_ID, // 触发时用户正看着数学下的摸底测验页
        idGen: () => "prebuild-e2e-l1",
        runner: stub.runner,
      },
      { planId: plan.id, scope: "full" },
    );
    assert.equal(started.task_count, 22, "10 概念 18 页 + 4 应用 = 22 个 spec（练习页已于 2026-10-05 取消）");
    await stub.done;

    // ---------- 断言：整体结构 = 金标 ----------
    const wholeMap = await dumpAll(mapService);
    const diffs: string[] = [];

    // ① 归属链（科学 → 物理 → 力学）；②③ 由递归 diff 覆盖
    const actualScience = findInTree(wholeMap, "science");
    if (!actualScience) diffs.push("✗ 地图里没有 science 节点");
    else diffs.push(...diffTree(actualScience, golden.root, ""));

    // 力学子树单独再比一次：无论它当前挂在哪，「概念顺序 + 讲解为父」这两处错误都一次报全
    const planParentAnywhere = findInTree(wholeMap, "plan-parent");
    const goldenPlanParent = findInTree(golden.root, "plan-parent");
    assert.ok(goldenPlanParent, "金标应含 plan-parent");
    if (planParentAnywhere) diffs.push(...diffTree(planParentAnywhere, goldenPlanParent, "(力学子树)"));
    else diffs.push("✗ 力学节点 plan-parent 不存在");

    // 摸底测验页不得再当力学的父（本用例只摘链，不动它自身的位置）
    const probe = (await mapService.readFullMap(USER)).nodes[PROBE_NODE_ID];
    if ((probe?.children ?? []).length > 0) {
      diffs.push(`✗ 摸底测验页 ${PROBE_NODE_ID} 不应有子节点，实际 [${(probe?.children ?? []).join(" ")}]`);
    }
    for (const u of golden.unchanged) {
      const parent = (await mapService.readFullMap(USER)).nodes[u.parent];
      if (!(parent?.children ?? []).includes(u.id)) {
        diffs.push(`✗ ${u.id} 应仍挂在 ${u.parent} 下（本用例不动它）`);
      }
    }

    assert.deepEqual(
      diffs,
      [],
      `地图结构与金标不符（${diffs.length} 处）：\n  ${diffs.join("\n  ")}\n\n金标: ${path.join(FIXTURES, "expected-tree.json")}`,
    );
  });
});
