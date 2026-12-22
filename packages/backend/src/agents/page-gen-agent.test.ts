/**
 * page-gen-agent.test.ts — page-gen 薄壳端到端单测（S7d）。
 *
 * mock LLM 跑 plan→create→edit→self_check 流程，验证：
 * - 薄壳调 runSubAgent 驱动 page-gen spec
 * - create_node 真建节点 + HTML 文件
 * - edit_html 真改 HTML
 * - self_check（Playwright 不可用时 graceful skip 返回 passed）
 * - selfCheckMode 开关生效
 *
 * 不跑真实 LLM（那是 test-real 的事），用 createMockModel multiRound 模拟工具序列。
 */

import { describe, it, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "./mock-llm.js";
import { runPageGenAgent } from "./page-gen-agent.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { MapService } from "../services/map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { LLMConfig } from "../services/llm/llm.js";

// Legacy mock page-gen flow asserts compat HTML-observation behavior; domain
// observation is covered by real subagent replay (336) and subagent tests.
const previousConcurrencyMode = process.env.KW_CONCURRENCY_MODE;
before(() => {
  process.env.KW_CONCURRENCY_MODE = "compat";
});
after(() => {
  if (previousConcurrencyMode === undefined) delete process.env.KW_CONCURRENCY_MODE;
  else process.env.KW_CONCURRENCY_MODE = previousConcurrencyMode;
});

const TEST_DIR = path.join(process.cwd(), `data-test-pagegen-agent-${process.pid}-${Date.now()}`);
const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

/** 造父节点（root + math）让 create_node 能挂载 */
async function setupParent(userId: string): Promise<void> {
  const mapService = new MapService(TEST_DIR);
  await mapService.initUser(userId, [{ id: "math", label: "数学" }]);
}

describe("page-gen-agent (S7d 端到端)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("完整流程：plan→create→edit→self_check，建节点 + 改 HTML", async () => {
    await setupParent("u1");

    // mock LLM: get_node → create_node → edit_html → self_check → 完成
    const model = createMockModel({
      multiRound: [
        // plan: get_node 读父节点
        { toolCalls: [{ toolName: "get_node", args: { node_id: "math" } }] },
        // create: create_node 建节点 + 初始 HTML
        { toolCalls: [{ toolName: "create_node", args: {
          parent_id: "math", node_id: "math-fraction-intro", label: "分数介绍",
          node_type: "page:intro", html: "<div class='animation-container' id='anim-fraction'>占位</div><p>分数是...</p>",
        } }] },
        // edit: edit_html 精修
        { toolCalls: [{ toolName: "edit_html", args: {
          old_string: "分数是...", new_string: "分数是把一个整体分成若干等份的表示",
        } }] },
        // self_check（Playwright 不可用 → graceful skip passed）
        { toolCalls: [{ toolName: "self_check", args: {} }] },
        // 完成
        { text: "✅ 页面生成完成：分数介绍页已创建并自检通过" },
      ],
    });

    const result = await runPageGenAgent({
      userId: "u1", dataDir: TEST_DIR,
      parentId: "math", nodeId: "math-fraction-intro",
      task: "生成分数介绍页",
      model,
      selfCheckModeOverride: "auto",
    });

    assert.equal(result.success, true, `应成功，report: ${result.report}`);
    assert.equal(result.nodeId, "math-fraction-intro");
    // 节点真建了
    const nodeDir = path.join(TEST_DIR, "u1", "nodes", "math-fraction-intro");
    assert.ok(await fse.pathExists(nodeDir), "节点目录应存在");
    const htmlPath = path.join(nodeDir, "math-fraction-intro.html");
    const html = await fse.readFile(htmlPath, "utf-8");
    // edit 生效
    assert.ok(html.includes("分成若干等份"), `edit 应生效，实际 HTML 片段: ${html.slice(0, 200)}`);
    // 初始内容保留
    assert.ok(html.includes("animation-container"), "应含 animation-container");
  });

  it("selfCheckMode=off 时不调 self_check（spec 不注册该工具）", async () => {
    await setupParent("u2");
    // off 模式：LLM 不应调 self_check（工具不存在），直接 create 后完成
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "get_node", args: { node_id: "math" } }] },
        { toolCalls: [{ toolName: "create_node", args: {
          parent_id: "math", node_id: "intro-off", label: "介绍",
          node_type: "page:intro", html: "<p>内容</p>",
        } }] },
        { text: "页面生成完成（off 模式不自检）" },
      ],
    });

    const result = await runPageGenAgent({
      userId: "u2", dataDir: TEST_DIR,
      parentId: "math", nodeId: "intro-off",
      task: "生成介绍", model,
      selfCheckModeOverride: "off",
    });

    assert.equal(result.success, true);
    assert.equal(result.nodeId, "intro-off");
  });

  it("create_node 失败（父节点不存在）→ 子 agent 报告失败但流程继续", async () => {
    await setupParent("u3");
    // 父节点不存在
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "create_node", args: {
          parent_id: "nonexistent", node_id: "x", label: "x",
          node_type: "page:intro", html: "<p>x</p>",
        } }] },
        { text: "创建失败，报告问题" },
      ],
    });

    const result = await runPageGenAgent({
      userId: "u3", dataDir: TEST_DIR,
      parentId: "nonexistent", nodeId: "x",
      task: "生成", model,
      selfCheckModeOverride: "auto",
    });

    // 薄壳整体成功（子 agent 跑完），但 report 反映 create_node 失败
    assert.equal(result.success, true, "子 agent 跑完即 success（工具失败由 report 反映）");
    assert.ok(result.report);
  });

  it("model 抛错 → success=false + report 含失败信息", async () => {
    await setupParent("u4");
    const model = createMockModel({ error: { type: "provider_error", message: "boom" } });
    const result = await runPageGenAgent({
      userId: "u4", dataDir: TEST_DIR,
      parentId: "math", nodeId: "err-node",
      task: "生成", model,
      selfCheckModeOverride: "auto",
    });
    assert.equal(result.success, false);
    assert.ok(result.report.includes("子代理执行失败") || result.report.includes("boom"));
  });

  it("从 config 读 selfCheckMode（无 override 时）", async () => {
    await setupParent("u5");
    // 写 config 设 selfCheckMode=off
    const configService = new (await import("../services/config-service.js")).ConfigService(TEST_DIR);
    await configService.updateContentGen("u5", {
      intro_generation_mode: "simple", review_animation_mode: "auto",
      page_generation_style: "diagram", self_check_mode: "off",
    });

    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "create_node", args: {
          parent_id: "math", node_id: "cfg-off", label: "c",
          node_type: "page:intro", html: "<p>c</p>",
        } }] },
        { text: "完成" },
      ],
    });

    const result = await runPageGenAgent({
      userId: "u5", dataDir: TEST_DIR,
      parentId: "math", nodeId: "cfg-off",
      task: "生成", model,
      // 不传 selfCheckModeOverride，走 config
    });

    assert.equal(result.success, true);
    // config selfCheckMode=off 生效：LLM 没调 self_check（工具未注册）
    assert.equal(result.nodeId, "cfg-off");
  });

  it("F9: 传入 taskId 时派生的孙任务挂到该 taskId（不再指向不存在的 page-gen-<nodeId>）", async () => {
    // DEV 事故 batch-16580_8wi457：薄壳把 taskId 覆盖成 `page-gen-${nodeId}`，
    // 与批次里真实任务 id（如 gravity-and-weight-intro）不一致 → dispatch_child 派出的
    // 孙任务 parentId 指向**不存在的任务**（debug 页面 18 个孙任务全部「悬挂」），
    // 且 computeDepth 上溯第一跳就 break（嵌套深度永远算成 0，深度限制形同虚设）。
    await setupParent("u6");
    const REAL_TASK_ID = "gravity-and-weight-intro";
    const now = new Date().toISOString();
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch("u6", {
      _version: 1, batchId: "batch-f9", userRequest: "建页",
      parentSessionId: "s", status: "running", concurrency: 2, rootTaskId: "root-1",
      tasks: {
        "root-1": {
          id: "root-1", parentId: null, type: "explore",
          spec: { type: "explore", description: "r", acceptanceCriteria: [], inputs: {} },
          status: "running", childIds: [REAL_TASK_ID], attempt: 0, createdAt: now,
        },
        [REAL_TASK_ID]: {
          id: REAL_TASK_ID, parentId: "root-1", type: "page-gen",
          spec: {
            type: "page-gen", description: "生成重力页",
            acceptanceCriteria: [], inputs: { parentId: "math", nodeId: "tid-node" },
          },
          status: "running", childIds: [], attempt: 0, createdAt: now,
        },
      },
      createdAt: now, updatedAt: now, traceId: "t-f9",
    });

    const model = createMockModel({
      multiRound: [
        // 父调 dispatch_child → 派 animation-gen 子任务
        { toolCalls: [{ toolName: "dispatch_child", args: { childSpec: {
          type: "animation-gen", description: "生成动画", acceptanceCriteria: [],
          inputs: { nodeId: "tid-node", htmlFilename: "tid-node.html" },
        } } }] },
        { text: "动画完成" }, // child
        { text: "建页完成" }, // 父
      ],
    });

    await runPageGenAgent({
      userId: "u6", dataDir: TEST_DIR,
      parentId: "math", nodeId: "tid-node",
      task: "生成", model,
      taskId: REAL_TASK_ID, // 批次里的真实任务 id
      batchId: "batch-f9",
      selfCheckModeOverride: "off",
    });

    const batch = await svc.readBatch("u6", "batch-f9");
    const children = Object.values(batch.tasks).filter((t) => t.parentId === REAL_TASK_ID);
    assert.equal(children.length, 1, "孙任务应挂在真实 taskId 下");
    assert.ok(
      children[0].id.startsWith(`${REAL_TASK_ID}-child-`),
      `孙任务 id 应基于真实 taskId，实际: ${children[0].id}`,
    );
    // 反向：不得再指向不存在的 page-gen-<nodeId>
    const dangling = Object.values(batch.tasks).filter(
      (t) => t.parentId && t.parentId !== "root-1" && !batch.tasks[t.parentId],
    );
    assert.deepEqual(dangling.map((t) => t.id), [], "不得有悬挂任务（parentId 指向不存在的任务）");
  });
});
