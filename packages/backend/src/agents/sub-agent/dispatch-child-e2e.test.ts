/**
 * dispatch-child-e2e.test.ts — page-gen 派 animation-gen 端到端 mock 单测（S9c）。
 *
 * 走薄壳 runPageGenAgent（带 batchId）→ page-gen spec 注册 dispatch_child →
 * 父 LLM 调 dispatch_child → execute 内部 runSubAgent 跑 animation-gen child →
 * 回填 + 父继续整合。验证整条嵌套链路。
 *
 * - T6 端到端：父 dispatch_child 派 animation-gen，child 跑完回填，父最终 success，
 *   batch 里 child 节点 completed
 * - T7 死锁防护：父在 dispatch_child await 期间 child 能正常完成（不死锁）——
 *   mock-llm 绕过 LLM Semaphore（modelOverride），activeCount 恒 0 测不出闸占用，
 *   改为直接验证 child 在父 await 期间完成（若死锁 child 永跑不完，测试超时）
 * - T8 深度边界：page-gen(depth=1) 派 animation-gen(depth=2) 允许通过；
 *   animation-gen allowNesting=false 不注册 dispatch_child，链止于 depth=2
 *
 * 注意：父 mock 必须用 multiRound（第一轮 dispatch_child 工具调用 + 第二轮文本总结），
 * 因为 streamText 工具调用后需要再一轮 LLM 拿最终文本。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runPageGenAgent } from "../page-gen-agent.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createMockModel } from "../mock-llm.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
// 触发 animation-gen spec 注册副作用（dispatch_child 派的 child 用 animation-gen type，
// page-gen-agent.ts 只 import page-gen-spec.js，不 import animation-gen-spec.js）
import "./animation-gen-spec.js";
// 同理：review child 需要 reviewSpec 注册
import "./review-spec.js";
// 同理：explore child 需要 exploreSpec 注册（buildRuntime 装配 bodyContent）
import "./explore-spec.js";

const TEST_DIR = path.join(process.cwd(), `data-test-dispatch-e2e-${process.pid}-${Date.now()}`);
const USER_ID = "u1";
const BATCH_ID = "batch-e2e-1";
const PARENT_TASK_ID = "page-gen-math-fraction"; // 薄壳造的 taskId

/** 造一个已存在 batch（page-gen 父任务 running，root completed）。 */
async function setupBatch(): Promise<void> {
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
      type: "page-gen", description: "生成分数介绍页",
      acceptanceCriteria: ["含切饼动画"], inputs: { parentId: "math", nodeId: "math-fraction" },
    },
    status: "running", childIds: [], attempt: 0, createdAt: now, startedAt: now,
  };
  const batch: TaskBatch = {
    _version: 1, batchId: BATCH_ID, userRequest: "生成分数页",
    parentSessionId: "sess-1", status: "running", concurrency: 2,
    rootTaskId: "root-1", tasks: { "root-1": root, [PARENT_TASK_ID]: parent },
    createdAt: now, updatedAt: now, traceId: "trace-e2e",
  };
  const svc = new TaskBatchService(TEST_DIR);
  await svc.writeBatch(USER_ID, batch);
}

/** 造父节点 + 新节点占位（page-gen create_node 会建节点，但 mock 不调工具，
 *  这里预造让 animation-gen 自举 htmlPath 时能读到文件）。 */
async function setupNodeHtml(): Promise<void> {
  const nodeDir = path.join(TEST_DIR, USER_ID, "nodes", "math-fraction");
  await fse.ensureDir(nodeDir);
  await fse.writeFile(
    path.join(nodeDir, "math-fraction.html"),
    `<!DOCTYPE html><html><head><title>分数</title></head>
<body><div class="animation-container" id="anim-frac">占位</div></body></html>`,
  );
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: "math-fraction", label: "分数", parent: "math", children: [],
    status: "need_review", node_type: "page", html_files: ["math-fraction.html"],
  });
  // 父节点 math 也得存在（page-gen get_node 可能读）
  const mathDir = path.join(TEST_DIR, USER_ID, "nodes", "math");
  await fse.ensureDir(mathDir);
  await fse.writeJson(path.join(mathDir, "node.json"), {
    id: "math", label: "数学", parent: "root", children: ["math-fraction"],
    status: "need_review", node_type: "knowledge", html_files: [],
  });
}

describe("dispatch_child 端到端 (S9c)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T6：page-gen 派 animation-gen 端到端 → child completed + 父 success", async () => {
    await setupBatch();
    await setupNodeHtml();

    // 父 mock：3 轮（父+child 共用同一 model 实例，callIndex 递增交叉）：
    // round 0: 父调 dispatch_child 工具 → round 1: child 拿文本"动画完成" →
    // round 2: 父拿文本总结"页面完成"
    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "animation-gen",
                description: "生成分数切饼动画",
                acceptanceCriteria: ["可交互拖动扇形"],
                inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
              },
            },
          }],
        },
        { text: "动画生成完成：切饼动画已注入" }, // child 拿这轮
        { text: "页面生成完成，动画已通过子任务注入" }, // 父第2轮拿这轮
      ],
    });

    const result = await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成分数介绍页",
      acceptanceCriteria: ["含切饼动画"],
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off", // 不跑 self_check（避免 Playwright）
    });

    assert.equal(result.success, true, `父应成功，report: ${result.report}`);
    assert.ok(result.report.includes("页面生成完成"), `父 report 应含总结，实际: ${result.report}`);

    // batch 里 child 节点 completed
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 1, "应建 1 个 child 节点");
    const childNode = batch.tasks[childIds[0]];
    assert.equal(childNode.type, "animation-gen", "child type 应是 animation-gen");
    assert.equal(childNode.status, "completed", "child 应标 completed");
    assert.equal(childNode.parentId, PARENT_TASK_ID, "child.parentId 指向父任务");
    assert.ok(childNode.result, "child 应有回填 result");
  });

  it("T7：父 dispatch_child await 期间 child 能完成（死锁防护）", async () => {
    await setupBatch();
    await setupNodeHtml();

    // 若死锁：父 doStream 卡在 dispatch_child execute（等 child），child 永跑不完
    // （被父占住某闸）→ 测试超时。不死锁则 child 正常完成，父拿到结果继续。
    // 3 轮：父 dispatch_child → child 文本 → 父文本总结
    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "animation-gen",
                description: "生成加法合并方块动画",
                acceptanceCriteria: [],
                inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
              },
            },
          }],
        },
        { text: "动画子任务完成" }, // child
        { text: "动画子任务完成，继续整合" }, // 父
      ],
    });

    const result = await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成加法页",
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off",
    });

    // 能走到这里本身就证明没死锁（若死锁测试会超时挂）
    assert.equal(result.success, true, `父应成功，report: ${result.report}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 1);
    assert.equal(batch.tasks[childIds[0]].status, "completed", "child 应完成");
  });

  it("T8：animation-gen allowNesting=false 不注册 dispatch_child（链止于 depth=2）", async () => {
    // animation-gen spec 的 buildTools 不含 dispatch_child（allowNesting=false）
    // → animation-gen 子任务无法再派孙，嵌套链止于 depth=2（page-gen→animation-gen）
    const { animationGenSpec } = await import("./animation-gen-spec.js");
    const { getSubAgentSpec } = await import("./registry.js");
    const spec = getSubAgentSpec("animation-gen");
    assert.ok(spec, "animation-gen 应已注册");
    assert.equal(spec!.allowNesting, false, "animation-gen allowNesting 应为 false");

    // 即使 input 带 batchId，buildTools 也不注册 dispatch_child
    const tools = spec!.buildTools({
      taskId: "anim-1",
      type: "animation-gen",
      description: "动画",
      inputs: { nodeId: "n", filename: "n.html" },
      ctx: { userId: "u", dataDir: TEST_DIR },
      batchId: "some-batch", // 有 batchId
      model: createMockModel({ text: "x" }),
      runtime: { selfCheckMode: "off", htmlPath: "/tmp/x.html" },
    });
    assert.ok(!tools.dispatch_child, "animation-gen 不应注册 dispatch_child（链止于 depth=2）");
  });

  it("T9：嵌套 page-gen 真跑过 create_node → child completed 且 artifacts 非空（runtime 缺失回落）", async () => {
    // R3-V1-R4 实证：dispatch_child 直调不填 runtime，page-gen 曾 100% 秒失败
    // （selfCheckMode missing）。回落 auto 后嵌套 page-gen 应能真跑完建页全流程。
    await setupBatch();
    await setupNodeHtml();

    // 父子共用同一 mock 实例（callIndex 递增交叉，T6 同模式）：
    // round 0: 父调 dispatch_child（childSpec type=page-gen）→ round 1: child 调
    // create_node 建页 → round 2: child 文本收尾 → round 3: 父文本总结
    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "page-gen",
                description: "生成分数练习页",
                acceptanceCriteria: ["含一道练习题"],
                inputs: { nodeId: "math-fraction-exercise", parentId: "math" },
              },
            },
          }],
        },
        {
          toolCalls: [{
            toolName: "create_node",
            args: {
              parent_id: "math",
              node_id: "math-fraction-exercise",
              label: "分数练习",
              node_type: "page:exercise",
              // 注：题页结构契约要求正文含 data-q-id（零题会被拒）；本用例测的是 dispatch 链路，给合规正文。
              html: "<div class='question' data-q-id='Q1'><p>练习题占位</p></div>",
            },
          }],
        },
        { text: "练习页已生成" }, // child 拿这轮
        { text: "页面生成完成，练习页已通过子任务注入" }, // 父拿这轮
      ],
    });

    const result = await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成分数介绍页（含练习子页）",
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off", // 不跑 self_check（避免 Playwright）
    });

    assert.equal(result.success, true, `父应成功，report: ${result.report}`);

    // batch 里 child 节点 completed + 真实上报非空
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 1, "应建 1 个 child 节点");
    const childNode = batch.tasks[childIds[0]];
    assert.equal(childNode.type, "page-gen", "child type 应是 page-gen");
    assert.equal(childNode.status, "completed", "child 应标 completed");
    assert.ok(childNode.result, "child 应有回填 result");
    const updated = childNode.result!.artifacts.updatedNodeIds;
    assert.ok(updated.length > 0, `child artifacts 不得为空，实际: ${JSON.stringify(updated)}`);
    assert.ok(updated.includes("math-fraction-exercise"), `artifacts 应含真实创建的节点，实际: ${JSON.stringify(updated)}`);

    // 节点真落盘且有 HTML（非纸面成功）
    const nodeJson = await fse.readJson(path.join(TEST_DIR, USER_ID, "nodes", "math-fraction-exercise", "node.json"));
    assert.equal(nodeJson.id, "math-fraction-exercise");
    assert.ok((nodeJson.html_files as string[]).length > 0, "应有 HTML 落盘");
  });

  it("T10：page-gen 派 review 端到端 → child 不得秒挂（runtime 需由 dispatch_child 补齐）", async () => {
    // DEV 事故（batch-16580_8wi457）：两个 review 孙任务 3ms/5ms 秒挂——
    //   子任务执行异常: review spec: htmlPath/nodeDir/reviewState missing in runtime
    // 根因：dispatch_child 直调 runSubAgent 跳过薄壳，不给 child 填 runtime。
    // animation-gen/page-gen 能从 inputs 自举，review 的路径类字段此前无法自举。
    // 本用例锁死「嵌套 review 必须真跑起来」这一步。
    await setupBatch();
    await setupNodeHtml();

    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "review",
                description: "审查分数页动画是否完整",
                acceptanceCriteria: [],
                inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
              },
            },
          }],
        },
        { text: "审核通过" }, // child 拿这轮（review 的报告文本）
        { text: "审查子任务完成" }, // 父拿这轮
      ],
    });

    const result = await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成分数介绍页（派 review 复核）",
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off",
    });

    assert.equal(result.success, true, `父应成功，report: ${result.report}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 1, "应建 1 个 child 节点");
    const childNode = batch.tasks[childIds[0]];
    assert.equal(childNode.type, "review", "child type 应是 review");
    assert.equal(
      childNode.status,
      "completed",
      `review child 不得秒挂，实际 report: ${childNode.result?.report ?? "(无)"}`,
    );
    assert.ok(
      !(childNode.result?.report ?? "").includes("review spec: htmlPath/nodeDir/reviewState missing in runtime"),
      "不得再出现 runtime 缺失异常",
    );
  });

  it("T11：review child 缺 nodeId/htmlFilename → 前置校验拦下，不建必死节点", async () => {
    // 与 animation-gen 前置校验同款：缺定位信息时不建节点，直接退回让父补参。
    await setupBatch();
    await setupNodeHtml();

    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "review",
                description: "审查页面",
                acceptanceCriteria: [],
                inputs: {}, // 故意什么都不给
              },
            },
          }],
        },
        { text: "父已收到补充参数提示" },
      ],
    });

    await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成分数介绍页",
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off",
    });

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 0, "缺定位信息时不得建 child 节点");
  });

  it("T12：page-gen 派 explore 端到端 → child 不得秒挂（bodyContent 由 buildRuntime 装配）", async () => {
    // explore 的 bodyContent 是预读正文，**推不出来**，必须由 spec.buildRuntime 读盘装配
    // （方向 A）。修前该路径必挂：explore spec: bodyContent missing in runtime。
    await setupBatch();
    await setupNodeHtml();

    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "explore",
                description: "定位 math-fraction.html 里的动画容器",
                acceptanceCriteria: [],
                inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
              },
            },
          }],
        },
        { text: "找到 #anim-frac 在第 2 行" }, // child 报告
        { text: "探索完成" }, // 父
      ],
    });

    const result = await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成分数介绍页（派 explore 定位）",
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off",
    });

    assert.equal(result.success, true, `父应成功，report: ${result.report}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 1, "应建 1 个 explore child 节点");
    const child = batch.tasks[childIds[0]];
    assert.equal(child.type, "explore");
    assert.equal(
      child.status,
      "completed",
      `explore child 不得秒挂，实际 report: ${child.result?.report ?? "(无)"}`,
    );
    assert.ok(
      !(child.result?.report ?? "").includes("bodyContent missing in runtime"),
      "不得再出现 bodyContent 缺失",
    );
  });

  it("T13：explore 目标 HTML 不存在 → 前置拦下，不建必死节点", async () => {
    // buildRuntime 读盘失败（文件不存在）应退回给父，而不是建一个必挂的 child。
    await setupBatch();
    await setupNodeHtml();

    const parentModel = createMockModel({
      multiRound: [
        {
          toolCalls: [{
            toolName: "dispatch_child",
            args: {
              childSpec: {
                type: "explore",
                description: "探索不存在的页面",
                acceptanceCriteria: [],
                inputs: { nodeId: "no-such-node", htmlFilename: "no-such-node.html" },
              },
            },
          }],
        },
        { text: "父收到文件不存在提示" },
      ],
    });

    await runPageGenAgent({
      userId: USER_ID,
      dataDir: TEST_DIR,
      parentId: "math",
      nodeId: "math-fraction",
      task: "生成分数介绍页",
      model: parentModel,
      batchId: BATCH_ID,
      selfCheckModeOverride: "off",
    });

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith(`${PARENT_TASK_ID}-child-`));
    assert.equal(childIds.length, 0, "读盘失败时不得建 child 节点");
  });
});
