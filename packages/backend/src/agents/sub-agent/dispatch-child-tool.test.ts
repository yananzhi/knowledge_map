/**
 * dispatch-child-tool.test.ts — dispatch_child 工具逻辑单测（S9b-1）。
 *
 * 直接调 buildDispatchChildTool(input) 拿 dispatch_child tool，再 execute，
 * 验证工具自身逻辑（不接 page-gen、不跑父 LLM 循环）：
 * - T1 派 child → child 节点写入 + result 回填 + 父 tool-result 含 child.report
 * - T2 spec-hash 缓存命中 → runSubAgent 不重派，返回缓存 report
 * - T3 深度超限 → 返回错误 tool-result，runSubAgent 不调
 * - T4 child 失败（mock 让 child 返回 failed status）→ child 标 failed，父 tool-result 是失败报告
 * - T5 batchId 缺失 → buildDispatchChildTool 返回 {}（不注册 dispatch_child）
 *
 * child 用 animation-gen type（当前唯一能无 runtime 自举的 spec：从 inputs.filename
 * 拼 htmlPath）。mock model 让 child 单步文本结束（不调 edit_html/self_check 工具，
 * 避免 Playwright/文件 IO 重负载）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { buildDispatchChildTool, specHash } from "./dispatch-child-tool.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { createMockModel } from "../mock-llm.js";
import type { SubAgentRunInput } from "./types.js";
import type { TaskBatch, TaskNode } from "@knowledge-world/shared";
import { removeDirWithRetry } from "../../_test-utils.js";
// 触发 animation-gen spec 注册副作用（dispatch_child 派的 child 用 animation-gen type）
import "./animation-gen-spec.js";
import "./generic-spec.js";
import "./page-gen-spec.js";

const TEST_DIR = path.join(process.cwd(), `data-test-dispatch-child-${process.pid}-${Date.now()}`);
const USER_ID = "u1";
const BATCH_ID = "batch-1";

/** 造一个已存在的 batch（含 root task + 1 个顶层 task 作为父）。 */
async function setupBatch(parentTaskId: string, rootTaskId: string): Promise<void> {
  const now = new Date().toISOString();
  const root: TaskNode = {
    id: rootTaskId,
    parentId: null,
    type: "page-gen",
    spec: { type: "page-gen", description: "root", acceptanceCriteria: [], inputs: {} },
    status: "completed",
    childIds: [parentTaskId],
    attempt: 0,
    createdAt: now,
    startedAt: now,
    completedAt: now,
  };
  const parent: TaskNode = {
    id: parentTaskId,
    parentId: rootTaskId,
    type: "page-gen",
    spec: { type: "page-gen", description: "父页面", acceptanceCriteria: [], inputs: { nodeId: "math-fraction" } },
    status: "running",
    childIds: [],
    attempt: 0,
    createdAt: now,
    startedAt: now,
  };
  const batch: TaskBatch = {
    _version: 1,
    batchId: BATCH_ID,
    userRequest: "测试",
    parentSessionId: "sess-1",
    status: "running",
    concurrency: 2,
    rootTaskId,
    tasks: { [rootTaskId]: root, [parentTaskId]: parent },
    createdAt: now,
    updatedAt: now,
    traceId: "trace-1",
  };
  const svc = new TaskBatchService(TEST_DIR);
  await svc.writeBatch(USER_ID, batch);
}

/** 造父 input（带 batchId，page-gen 父任务的 SubAgentRunInput）。 */
function buildParentInput(overrides?: Partial<SubAgentRunInput>): SubAgentRunInput {
  return {
    taskId: "parent-1",
    type: "page-gen",
    description: "父页面",
    inputs: { nodeId: "math-fraction" },
    ctx: { userId: USER_ID, dataDir: TEST_DIR, nodeId: "math-fraction" },
    batchId: BATCH_ID,
    model: createMockModel({ text: "(父不应被调)" }),
    ...overrides,
  };
}

/** 造 animation-gen childSpec（dispatch_child 的入参）。 */
function makeChildSpec(overrides?: Record<string, unknown>) {
  return {
    type: "animation-gen",
    description: "生成分数切饼动画",
    acceptanceCriteria: ["动画体现分数=切饼"],
    inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
    ...overrides,
  };
}

/** 造节点的 HTML 文件（animation-gen 自举 htmlPath 后读它）。 */
async function setupNodeHtml(nodeId: string, filename: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, USER_ID, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(
    path.join(nodeDir, filename),
    `<!DOCTYPE html><html><head><title>T</title></head>
<body><div class="animation-container" id="anim-frac">占位</div></body></html>`,
  );
  // node.json（get_node 工具读，虽然 mock 不调工具但建工具时 MapService 实例化不读）
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [filename],
  });
}

describe("dispatch_child 工具 (S9b-1)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("T1：派 child → child 节点写入 + result 回填 + 父 tool-result 含 child.report", async () => {
    await setupBatch("parent-1", "root-1");
    await setupNodeHtml("math-fraction", "math-fraction.html");

    // child mock：单步文本结束（不调工具），status=completed
    const childModel = createMockModel({ text: "动画生成完成：切饼动画已注入" });
    const input = buildParentInput({ model: childModel });

    const tools = buildDispatchChildTool(input);
    assert.ok(tools.dispatch_child, "batchId 存在时应注册 dispatch_child");
    const dispatchChild = tools.dispatch_child!;

    const result = await dispatchChild.execute({ childSpec: makeChildSpec() });

    // 父 tool-result 含 child.report
    assert.ok(result.includes("完成"), `应含完成标识，实际: ${result}`);
    assert.ok(result.includes("动画生成完成"), `应含 child.report，实际: ${result}`);

    // child 节点写入 batch
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith("parent-1-child-"));
    assert.equal(childIds.length, 1, "应建 1 个 child 节点");
    const childNode = batch.tasks[childIds[0]];
    assert.equal(childNode.status, "completed", "child 应标 completed");
    assert.equal(childNode.parentId, "parent-1", "child.parentId 应指向父");
    assert.ok(childNode.result, "child 应有回填 result");
    assert.ok(childNode.result!.report.includes("动画生成完成"), "回填 result.report 应含 child 文本");

    // 父 childIds 更新
    const parent = batch.tasks["parent-1"];
    assert.ok(parent.childIds.includes(childIds[0]), "父 childIds 应含 child");
  });

  it("T2：spec-hash 缓存命中 → runSubAgent 不重派，返回缓存 report", async () => {
    await setupBatch("parent-1", "root-1");
    await setupNodeHtml("math-fraction", "math-fraction.html");

    // 先派一次（写入 completed child + result）
    const firstModel = createMockModel({ text: "第一次的动画报告" });
    const firstInput = buildParentInput({ model: firstModel });
    let tools = buildDispatchChildTool(firstInput);
    const childSpec = makeChildSpec();
    await tools.dispatch_child!.execute({ childSpec });

    // 第二次派同 childSpec：应命中缓存，不调 runSubAgent
    let secondCallCount = 0;
    const secondModel = createMockModel({
      text: "不应被调用的报告",
      onCallOptions: () => { secondCallCount++; },
    });
    const secondInput = buildParentInput({ model: secondModel });
    tools = buildDispatchChildTool(secondInput);
    const result = await tools.dispatch_child!.execute({ childSpec });

    assert.equal(secondCallCount, 0, "缓存命中时 child LLM 不应被调");
    assert.ok(result.includes("命中缓存"), `应提示命中缓存，实际: ${result}`);
    assert.ok(result.includes("第一次的动画报告"), `应返回缓存 report，实际: ${result}`);

    // child 节点仍是 1 个（未重派建新节点）
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith("parent-1-child-"));
    assert.equal(childIds.length, 1, "缓存命中不应建新 child 节点");
  });

  it("T3：深度超限 → 返回错误 tool-result，runSubAgent 不调", async () => {
    // 造一个深度=3 的父链：root(0) → a(1) → b(2) → c(3, parent-1)
    // parent-1 深度=3，派 child → depth+1=4 > maxNestingDepth(3) 拒绝
    const now = new Date().toISOString();
    const mk = (id: string, parentId: string | null): TaskNode => ({
      id, parentId,
      type: "page-gen",
      spec: { type: "page-gen", description: id, acceptanceCriteria: [], inputs: {} },
      status: "running", childIds: [], attempt: 0, createdAt: now, startedAt: now,
    });
    const batch: TaskBatch = {
      _version: 1, batchId: BATCH_ID, userRequest: "t", parentSessionId: "s",
      status: "running", concurrency: 2, rootTaskId: "root-1",
      tasks: {
        "root-1": { ...mk("root-1", null), status: "completed" },
        "a": mk("a", "root-1"),
        "b": mk("b", "a"),
        "parent-1": mk("parent-1", "b"),
      },
      createdAt: now, updatedAt: now, traceId: "t",
    };
    const svc = new TaskBatchService(TEST_DIR);
    await svc.writeBatch(USER_ID, batch);

    let callCount = 0;
    const model = createMockModel({
      text: "不应被调",
      onCallOptions: () => { callCount++; },
    });
    const input = buildParentInput({ model });
    const tools = buildDispatchChildTool(input);
    const result = await tools.dispatch_child!.execute({ childSpec: makeChildSpec() });

    assert.equal(callCount, 0, "深度超限不应调 child LLM");
    assert.ok(result.includes("嵌套深度超限"), `应提示深度超限，实际: ${result}`);

    // 不应建 child 节点
    const after = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(after.tasks).filter(id => id.startsWith("parent-1-child-"));
    assert.equal(childIds.length, 0, "深度超限不应建 child 节点");
  });

  it("T4：child 失败（mock 返回 failed 信号）→ child 标 failed，父 tool-result 是失败报告", async () => {
    await setupBatch("parent-1", "root-1");
    await setupNodeHtml("math-fraction", "math-fraction.html");

    // 让 child 失败：mock model doStream 抛错，dispatch_child execute 的
    // try/catch runSubAgent 捕获后 childResult.status=failed
    const failingModel = createMockModel({ error: { type: "provider_error", message: "child LLM 崩了" } });
    const input = buildParentInput({ model: failingModel });
    const tools = buildDispatchChildTool(input);
    const result = await tools.dispatch_child!.execute({ childSpec: makeChildSpec() });

    assert.ok(result.includes("失败") || result.includes("异常"), `应含失败标识，实际: ${result}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(batch.tasks).filter(id => id.startsWith("parent-1-child-"));
    assert.equal(childIds.length, 1, "仍应建 child 节点");
    const childNode = batch.tasks[childIds[0]];
    assert.equal(childNode.status, "failed", "child 应标 failed");
    assert.ok(childNode.result, "failed child 也应有回填 result");
  });

  it("T5：batchId 缺失 → buildDispatchChildTool 返回 {}（不注册 dispatch_child）", () => {
    const input = buildParentInput({ batchId: undefined });
    const tools = buildDispatchChildTool(input);
    assert.equal(Object.keys(tools).length, 0, "无 batchId 时应返回空 ToolSet");
    assert.ok(!tools.dispatch_child, "无 batchId 不应注册 dispatch_child");
  });

  it("T6：animation-gen 缺 nodeId/htmlFilename → 当场拒绝，不建节点、不调 LLM（线上空 inputs 必死事故）", async () => {
    await setupBatch("parent-1", "root-1");
    let callCount = 0;
    const model = createMockModel({
      text: "不应被调",
      onCallOptions: () => { callCount++; },
    });
    const input = buildParentInput({ model });
    const tools = buildDispatchChildTool(input);
    const result = await tools.dispatch_child!.execute({
      childSpec: makeChildSpec({ inputs: {} }),
    });

    assert.equal(callCount, 0, "前置校验拒绝时 child LLM 不应被调");
    assert.ok(result.includes("nodeId"), `应提示缺 nodeId，实际: ${result}`);
    assert.ok(result.includes("htmlFilename"), `应提示缺 htmlFilename，实际: ${result}`);

    const svc = new TaskBatchService(TEST_DIR);
    const after = await svc.readBatch(USER_ID, BATCH_ID);
    const childIds = Object.keys(after.tasks).filter(id => id.startsWith("parent-1-child-"));
    assert.equal(childIds.length, 0, "前置校验拒绝时不应建 child 节点");
    assert.ok(!after.tasks["parent-1"].childIds.some(id => id.startsWith("parent-1-child-")), "父 childIds 不应被污染");
  });

  it("T6b：animation-gen 只缺其一（仅 nodeId）→ 同样拒绝", async () => {
    await setupBatch("parent-1", "root-1");
    const input = buildParentInput({ model: createMockModel({ text: "不应被调" }) });
    const tools = buildDispatchChildTool(input);
    const result = await tools.dispatch_child!.execute({
      childSpec: makeChildSpec({ inputs: { nodeId: "math-fraction" } }),
    });
    assert.ok(result.includes("htmlFilename"), `应提示缺 htmlFilename，实际: ${result}`);
    const svc = new TaskBatchService(TEST_DIR);
    const after = await svc.readBatch(USER_ID, BATCH_ID);
    assert.equal(Object.keys(after.tasks).filter(id => id.startsWith("parent-1-child-")).length, 0);
  });

  it("P2：generic 缺 constraints.skill → 前置拒绝，不建节点", async () => {
    await setupBatch("parent-1", "root-1");
    const input = buildParentInput({ model: createMockModel({ text: "不应被调" }) });
    const tools = buildDispatchChildTool(input);
    const result = await tools.dispatch_child!.execute({
      childSpec: {
        type: "generic",
        description: "审一下",
        acceptanceCriteria: [],
        inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
      },
    });
    assert.ok(String(result).includes("constraints.skill"), `应提示缺 skill，实际: ${result}`);
    const svc = new TaskBatchService(TEST_DIR);
    const after = await svc.readBatch(USER_ID, BATCH_ID);
    assert.equal(Object.keys(after.tasks).filter(id => id.startsWith("parent-1-child-")).length, 0);
  });

  it("generic 未知 skill 必须在写入任务树前拒绝", async () => {
    await setupBatch("parent-1", "root-1");
    await setupNodeHtml("math-fraction", "math-fraction.html");
    const tools = buildDispatchChildTool(buildParentInput());
    const result = await tools.dispatch_child!.execute({
      childSpec: {
        type: "generic", description: "整理节点", acceptanceCriteria: [],
        inputs: { nodeId: "math-fraction", constraints: { skill: "html-authoring" } },
      },
    });
    const batch = await new TaskBatchService(TEST_DIR).readBatch(USER_ID, BATCH_ID);
    assert.deepEqual(batch.tasks["parent-1"].childIds, [], "非法 skill 不得写入任务树");
    assert.ok(String(result).includes("review-v2"), `应列出可用 skill: ${result}`);
  });

  it("generic 请求未知工具时不创建子任务", async () => {
    await setupBatch("parent-1", "root-1");
    const tools = buildDispatchChildTool(buildParentInput());
    const result = await tools.dispatch_child!.execute({ childSpec: {
      type: "generic", description: "节点管理", acceptanceCriteria: [],
      inputs: { nodeId: "math-fraction", constraints: { skill: "review-v2", tools: ["delete_node"] } },
    } });
    assert.match(String(result), /工具清单无效/);
    const batch = await new TaskBatchService(TEST_DIR).readBatch(USER_ID, BATCH_ID);
    assert.deepEqual(batch.tasks["parent-1"].childIds, []);
  });

  it("generic 空 skill 应拒绝，合法 review-v2 应成功派发", async () => {
    await setupBatch("parent-1", "root-1");
    await setupNodeHtml("math-fraction", "math-fraction.html");
    const tools = buildDispatchChildTool(buildParentInput({ model: createMockModel({ text: "审查完成" }) }));
    const spec = {
      type: "generic", description: "审查页面", acceptanceCriteria: [],
      inputs: { nodeId: "math-fraction", constraints: { skill: "" } },
    };
    const rejected = await tools.dispatch_child!.execute({ childSpec: spec });
    assert.ok(String(rejected).includes("review-v2"));
    const service = new TaskBatchService(TEST_DIR);
    assert.deepEqual((await service.readBatch(USER_ID, BATCH_ID)).tasks["parent-1"].childIds, []);
    const accepted = await tools.dispatch_child!.execute({
      childSpec: { ...spec, inputs: { ...spec.inputs, constraints: { skill: "review-v2" } } },
    });
    assert.ok(String(accepted).includes("审查完成"), String(accepted));
    assert.equal((await service.readBatch(USER_ID, BATCH_ID)).tasks["parent-1"].childIds.length, 1);
  });

  it("page-gen 缺少 parentId/nodeId 时拒绝派发且不写入任务树", async () => {
    await setupBatch("parent-1", "root-1");
    const tools = buildDispatchChildTool(buildParentInput({ model: createMockModel({ text: "不应被调" }) }));
    const result = await tools.dispatch_child!.execute({ childSpec: {
      type: "page-gen", description: "生成子页面", acceptanceCriteria: [], inputs: {},
    } });
    assert.match(String(result), /parentId/);
    assert.match(String(result), /nodeId/);
    const batch = await new TaskBatchService(TEST_DIR).readBatch(USER_ID, BATCH_ID);
    assert.deepEqual(batch.tasks["parent-1"].childIds, []);
  });

  it("page-gen 伪 null parentId 或非法 nodeId 时拒绝派发且不写入任务树", async () => {
    await setupBatch("parent-1", "root-1");
    const tools = buildDispatchChildTool(buildParentInput({ model: createMockModel({ text: "不应被调" }) }));
    for (const inputs of [
      { parentId: "null", nodeId: "child-page" },
      { parentId: "math", nodeId: "child--page" },
    ]) {
      const result = await tools.dispatch_child!.execute({ childSpec: {
        type: "page-gen", description: "生成子页面", acceptanceCriteria: [], inputs,
      } });
      assert.match(String(result), /格式非法/);
      assert.deepEqual((await new TaskBatchService(TEST_DIR).readBatch(USER_ID, BATCH_ID)).tasks["parent-1"].childIds, []);
    }
  });

  it("老 review 类型已下线：派 type:\"review\" 不得建出必死节点，须指引改走 generic+review-v2", async () => {
    await setupBatch("parent-1", "root-1");
    const input = buildParentInput({ model: createMockModel({ text: "不应被调" }) });
    const tools = buildDispatchChildTool(input);

    // 复现（真机 9 页用例 1!==0 的根因）：review-spec 只在 review-animation-agent.ts
    // 被 import 时副作用注册；批量链路没这条 import → 注册表查不到 "review"。
    // 修前：工具静默放行建出 child 节点 → 子任务 3ms 秒挂
    //   "SubAgentRunner: type \"review\" not registered" → 批次被记成失败。
    const result = await tools.dispatch_child!.execute({
      childSpec: {
        type: "review",
        description: "审 page-6 的动画",
        acceptanceCriteria: ["无致命问题"],
        inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
      },
    });

    assert.ok(String(result).includes("❌"), `应返回错误 tool-result，实际: ${result}`);
    assert.ok(String(result).includes("review-v2"), `应指引到 review-v2 新链路，实际: ${result}`);

    const svc = new TaskBatchService(TEST_DIR);
    const after = await svc.readBatch(USER_ID, BATCH_ID);
    assert.equal(
      Object.keys(after.tasks).filter(id => id.startsWith("parent-1-child-")).length,
      0,
      "未注册类型不应建出必死子节点",
    );
  });

  it("specHash：相同 childSpec 相同 hash，不同 childSpec 不同 hash", () => {
    const a = makeChildSpec({ description: "动画 A" });
    const b = makeChildSpec({ description: "动画 A" });
    const c = makeChildSpec({ description: "动画 B" });
    assert.equal(specHash(a), specHash(b), "相同内容应相同 hash");
    assert.notEqual(specHash(a), specHash(c), "不同内容应不同 hash");
  });

  it("specHash：字段顺序无关（stable stringify）", () => {
    const a = { type: "animation-gen", description: "x", acceptanceCriteria: [] };
    const b = { description: "x", type: "animation-gen", acceptanceCriteria: [] };
    assert.equal(specHash(a), specHash(b), "字段顺序不同应相同 hash");
  });
});
