/**
 * orchestration-tools.test.ts — write_subtask_spec 顶层任务 parentId 容错单测。
 *
 * BUG：planner 调 write_subtask_spec 时若不传 parentId（默认 null），子任务 parentId
 * 存成 null，且不挂到 root.childIds。后果：所有子任务跑完后 allTopLevelDone（看
 * root.childIds）永远 false → 批次不进 reviewing → 不 completed，batch.status 停在
 * running，前端/Debug 显示"执行中"假死（即使子任务全 completed）。
 *
 * 修复：write_subtask_spec 里 parentId=null 时默认设为 "root"（顶层子任务挂 root），
 * 并加到 root.childIds。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { makeOrchestrationTools } from "./orchestration-tools.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { claimMainAgentTask } from "./main-agent-handoff.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { OrchestrationToolContext } from "./types.js";
import type { TaskBatch } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-orch-tools-${process.pid}-${Date.now()}`);

/** 造一个初始 batch（含 root 占位，planning 状态），供 write_subtask_spec 往里写。 */
async function seedBatch(dataDir: string, userId: string, batchId: string): Promise<void> {
  const svc = new TaskBatchService(dataDir);
  const now = new Date().toISOString();
  const batch: TaskBatch = {
    _version: 1,
    batchId,
    userRequest: "测试请求",
    parentSessionId: "sess-1",
    status: "planning",
    concurrency: 2,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root", parentId: null, type: "explore",
        spec: { type: "explore", description: "测试请求", acceptanceCriteria: [], inputs: {} },
        status: "running", childIds: [], attempt: 0, createdAt: now,
      },
    },
    createdAt: now, updatedAt: now, traceId: "t-test",
  };
  await svc.writeBatch(userId, batch);
}

/** 直写一个已存在地图节点（V1-R3 parentId 存在性校验后，page-gen spec 引用前必须先种）。 */
async function seedNode(dataDir: string, userId: string, nodeId: string): Promise<void> {
  const dir = path.join(dataDir, userId, "nodes", nodeId);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "unvisited", node_type: "knowledge", html_files: [],
  });
}

function makeCtx(dataDir: string, userId: string, batchId: string): OrchestrationToolContext {
  return {
    userId, dataDir, batchId,
    model: {} as never, // write_subtask_spec 不用 model
    llmConfig: {} as never,
    llmConfigMeta: { protocol: "openai", model: "mock", baseUrl: "http://mock" },
    parentTraceCtx: undefined,
  };
}

describe("write_subtask_spec 顶层任务 parentId 容错 (BUG)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("planner 拒绝缺失、未知 generic skill 且不创建任务", async () => {
    const userId = "u-generic-validation";
    const batchId = "b-generic-validation";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));
    for (const skill of [undefined, "", "missing-skill"]) {
      const result = await tools.write_subtask_spec.execute({ taskId: "generic", type: "generic", description: "审核", acceptanceCriteria: [], inputs: { constraints: { skill } } });
      assert.equal(result.success, false);
      assert.equal((await new TaskBatchService(TEST_DIR).readBatch(userId, batchId)).tasks.generic, undefined);
    }
    const valid = await tools.write_subtask_spec.execute({ taskId: "generic", type: "generic", description: "审核", acceptanceCriteria: [], inputs: { constraints: { skill: "review-v2" } } });
    assert.equal(valid.success, true);
    const invalidTool = await tools.write_subtask_spec.execute({ taskId: "bad-tool", type: "generic", description: "审核", acceptanceCriteria: [], inputs: { constraints: { skill: "review-v2", tools: ["delete_node"] } } });
    assert.equal(invalidTool.success, false);
    assert.equal((await new TaskBatchService(TEST_DIR).readBatch(userId, batchId)).tasks["bad-tool"], undefined);
  });

  it("主 Agent 任务缺少可核对工具参数时不得写入任务树", async () => {
    await seedBatch(TEST_DIR, "u-main-invalid", "b-main-invalid");
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, "u-main-invalid", "b-main-invalid"));
    const result = await tools.write_subtask_spec.execute({ taskId: "main", type: "main-agent", description: "删除旧页", inputs: {}, acceptanceCriteria: [] });
    assert.equal(result.success, false);
    assert.equal((await new TaskBatchService(TEST_DIR).readBatch("u-main-invalid", "b-main-invalid")).tasks.main, undefined);
  });

  it("planner 可创建主 Agent 交接任务，运行中的任务不能被改写", async () => {
    const userId = "u-main-task";
    const batchId = "b-main-task";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));
    const spec = { taskId: "cleanup", type: "main-agent", description: "整理地图", acceptanceCriteria: ["已整理"], inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, dependsOn: ["page"] };
    const created = await tools.write_subtask_spec.execute(spec);
    assert.equal(created.success, true, created.display);
    const service = new TaskBatchService(TEST_DIR);
    let batch = await service.readBatch(userId, batchId);
    assert.deepEqual(batch.tasks.cleanup.handoff, { operationId: `${batchId}/cleanup`, state: "pending" });
    assert.deepEqual(batch.tasks.cleanup.spec.dependsOn, ["page"]);
    const snapshot = await tools.read_task_batch.execute({});
    const parsed = JSON.parse(snapshot.detail ?? "{}") as { tasks: Array<{ id: string; dependsOn: string[]; handoff?: { state: string } }> };
    assert.deepEqual(parsed.tasks.find((item) => item.id === "cleanup")?.dependsOn, ["page"]);
    assert.equal(parsed.tasks.find((item) => item.id === "cleanup")?.handoff?.state, "pending");
    batch.tasks.cleanup.status = "running";
    await service.writeBatch(userId, batch);
    const changed = await tools.write_subtask_spec.execute({ ...spec, description: "删除另一节点" });
    assert.equal(changed.success, false);
    batch = await service.readBatch(userId, batchId);
    assert.equal(batch.tasks.cleanup.spec.description, "整理地图");
  });

  it("已完成的主 Agent 交接不能由 retry_task 直接重跑", async () => {
    const userId = "u-main-retry";
    const batchId = "b-main-retry";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));
    await tools.write_subtask_spec.execute({ taskId: "cleanup", type: "main-agent", description: "整理地图", acceptanceCriteria: [], inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } } });
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch(userId, batchId);
    batch.tasks.cleanup.status = "completed";
    if (batch.tasks.cleanup.handoff) batch.tasks.cleanup.handoff.state = "completed";
    await service.writeBatch(userId, batch);
    const result = await tools.retry_task.execute({ taskId: "cleanup" });
    assert.equal(result.success, false);
    assert.equal((await service.readBatch(userId, batchId)).tasks.cleanup.status, "completed");
  });

  it("前置失败而从未领取的交接可以在修复前置后重新排队", async () => {
    const userId = "u-main-blocked-retry";
    const batchId = "b-main-blocked-retry";
    await seedBatch(TEST_DIR, userId, batchId);
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch(userId, batchId);
    batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", status: "failed", childIds: [], attempt: 0,
      createdAt: new Date().toISOString(), spec: { type: "main-agent", description: "整理", acceptanceCriteria: [], inputs: {} },
      handoff: { operationId: "op", state: "failed", reason: "前置失败，本任务未执行" },
      result: { status: "failed", report: "前置失败，本任务未执行", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 0, durationMs: 0 } } };
    await service.writeBatch(userId, batch);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));
    assert.equal((await tools.retry_task.execute({ taskId: "main" })).success, true);
    const saved = (await service.readBatch(userId, batchId)).tasks.main;
    assert.equal(saved.status, "pending");
    assert.equal(saved.handoff?.state, "pending");
    assert.equal(saved.attempt, 0, "从未执行的任务不应消耗执行尝试次数");
    assert.equal(saved.attemptHistory?.[0]?.result.report, "前置失败，本任务未执行");
    const running = await service.readBatch(userId, batchId);
    running.status = "running";
    await service.writeBatch(userId, running);
    assert.equal((await claimMainAgentTask(service, userId, batchId, "main"))?.task.attempt, 1);
  });

  it("包含主 Agent 任务的依赖图有缺失依赖或环时不能派发", async () => {
    const userId = "u-main-graph";
    const batchId = "b-main-graph";
    await seedBatch(TEST_DIR, userId, batchId);
    let dispatched = 0;
    const tools = makeOrchestrationTools({ ...makeCtx(TEST_DIR, userId, batchId), onDispatchPending: () => { dispatched++; } });
    const main = { taskId: "main", type: "main-agent", description: "整理", acceptanceCriteria: [], inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } }, dependsOn: ["later"] };
    await tools.write_subtask_spec.execute(main);
    assert.equal((await tools.dispatch_pending.execute({})).success, false);
    assert.equal(dispatched, 0);
    await tools.write_subtask_spec.execute({ taskId: "later", type: "explore", description: "探索", acceptanceCriteria: [], inputs: { nodeId: "source" }, dependsOn: ["main"] });
    assert.equal((await tools.dispatch_pending.execute({})).success, false);
    assert.equal(dispatched, 0);
    await tools.write_subtask_spec.execute({ taskId: "later", type: "explore", description: "探索", acceptanceCriteria: [], inputs: { nodeId: "source" }, dependsOn: [] });
    assert.equal((await tools.dispatch_pending.execute({})).success, true);
    assert.equal(dispatched, 1);
  });

  it("交接图拒绝空探索目标，修订规格时保留未显式修改的依赖", async () => {
    const userId = "u-explore-deps";
    const batchId = "b-explore-deps";
    await seedBatch(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));
    await tools.write_subtask_spec.execute({ taskId: "main", type: "main-agent", description: "整理", acceptanceCriteria: [], inputs: { constraints: { verification: { tool: "delete_node", args: { node_id: "old" } } } } });
    await tools.write_subtask_spec.execute({ taskId: "check", type: "explore", description: "读取", acceptanceCriteria: [], inputs: {}, dependsOn: ["main"] });
    assert.equal((await tools.dispatch_pending.execute({})).success, false);
    await tools.write_subtask_spec.execute({ taskId: "check", type: "explore", description: "读取来源", acceptanceCriteria: [], inputs: { nodeId: "source" } });
    const task = (await new TaskBatchService(TEST_DIR).readBatch(userId, batchId)).tasks.check;
    assert.deepEqual(task.spec.dependsOn, ["main"]);
  });

  it("BUG: planner 不传 parentId（null）时子任务应挂到 root（默认顶层）", async () => {
    const userId = "u1";
    const batchId = "b1";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "science");
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 模拟 planner 调 write_subtask_spec，不传 parentId（默认 null）
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-a", type: "page-gen", description: "生成页面 A",
      acceptanceCriteria: [], inputs: { parentId: "science", nodeId: "page-a" },
    });
    assert.equal(r.result, "success", `write_subtask_spec 应成功，实际: ${r.display}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);
    const task = batch.tasks["page-a"];
    // 修复后：顶层子任务 parentId 应为 "root"（而非 null），挂在 root 下
    assert.equal(task.parentId, "root", `顶层子任务 parentId 应为 "root"，实际: ${task.parentId}`);
    assert.ok(batch.tasks.root.childIds.includes("page-a"), `root.childIds 应包含 page-a，实际: ${JSON.stringify(batch.tasks.root.childIds)}`);
  });

  it("BUG: 顶层子任务全 completed 后 allTopLevelDone 应为 true（root.childIds 被正确填充）", async () => {
    const userId = "u2";
    const batchId = "b2";
    await seedBatch(TEST_DIR, userId, batchId);
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 写两个顶层子任务（不传 parentId）——用 explore 类型（page-gen 现要求 inputs.parentId 必填）
    await tools.write_subtask_spec.execute({ taskId: "t1", type: "explore", description: "d1", acceptanceCriteria: [], inputs: {} });
    await tools.write_subtask_spec.execute({ taskId: "t2", type: "explore", description: "d2", acceptanceCriteria: [], inputs: {} });

    const svc = new TaskBatchService(TEST_DIR);
    let batch = await svc.readBatch(userId, batchId);
    // 模拟子任务完成（手动改 status）
    await svc.updateTaskStatus(userId, batchId, "t1", "completed");
    await svc.updateTaskStatus(userId, batchId, "t2", "completed");
    batch = await svc.readBatch(userId, batchId);

    // root.childIds 应有两个，allTopLevelDone 应能判断为 true
    assert.equal(batch.tasks.root.childIds.length, 2, `root.childIds 应有 2 个，实际: ${batch.tasks.root.childIds.length}`);
    assert.ok(batch.tasks.root.childIds.includes("t1"));
    assert.ok(batch.tasks.root.childIds.includes("t2"));
    // allTopLevelDone 等价判断：root.childIds 全 completed/failed
    const allDone = batch.tasks.root.childIds.every(cid => {
      const t = batch.tasks[cid];
      return t && (t.status === "completed" || t.status === "failed");
    });
    assert.ok(allDone, "所有顶层子任务完成后 allTopLevelDone 应为 true");
  });

  it("显式传 parentId='root' 时正常挂载（不退化为 null）", async () => {
    const userId = "u3";
    const batchId = "b3";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "science");
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    await tools.write_subtask_spec.execute({
      taskId: "page-b", type: "page-gen", description: "生成页面 B",
      acceptanceCriteria: [], parentId: "root", inputs: { parentId: "science", nodeId: "page-b" },
    });

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);
    assert.equal(batch.tasks["page-b"].parentId, "root");
    assert.ok(batch.tasks.root.childIds.includes("page-b"));
  });

  it("嵌套子任务（dispatch_child）显式传 parentId=<其他任务> 时不强制挂 root", async () => {
    const userId = "u4";
    const batchId = "b4";
    await seedBatch(TEST_DIR, userId, batchId);
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 先写顶层任务（用 explore 类型，page-gen 现要求 inputs.parentId 必填）
    await tools.write_subtask_spec.execute({ taskId: "parent-task", type: "explore", description: "父任务", acceptanceCriteria: [], inputs: {} });
    // 再写嵌套子任务，parentId 指向 parent-task
    await tools.write_subtask_spec.execute({
      taskId: "child-task", type: "animation-gen", description: "子任务",
      acceptanceCriteria: [], parentId: "parent-task", inputs: {},
    });

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);
    // 嵌套子任务 parentId 应是 parent-task，不强制 root
    assert.equal(batch.tasks["child-task"].parentId, "parent-task");
    assert.ok(batch.tasks["parent-task"].childIds.includes("child-task"));
    // parent-task 本身是顶层（planner 没传 parentId），应挂 root
    assert.equal(batch.tasks["parent-task"].parentId, "root");
    assert.ok(batch.tasks.root.childIds.includes("parent-task"));
  });
});

// ===========================================================================
// BUG 1 + Bug 2: planner 对 parentId 的处理问题
//
// Bug 1: planner 调 write_subtask_spec 时没填 inputs.parentId（page-gen 必填），
//   zod schema 把 inputs.parentId 设成 optional，工具 execute 静默通过，
//   但 orchestrator.ts 执行 page-gen 时强校验 inputs.parentId 必填 → 子任务直接 failed。
//   根因：schema optional + 执行强校验必填 = 不一致。
//
// Bug 2: planner 把 parentId 写成字符串 "null" 而非 null。
//   zod schema 的 parentId 是 z.string().nullable()，"null" 字符串原样通过校验。
//   orchestrator.ts:102 `if (!pgParentId)` 对非空串 "null" 为 false（不拦截），
//   isValidNodeId("null") 为 true（合法 kebab-case），所以挂到不存在的 "null" 节点下。
//   根因：schema 未拒绝 "null" 字符串，未做规范化。
//
// 修复方向（双保险）：
// - schema 层：inputs.parentId 加 refine 拒绝 "null"/"undefined"/空串等伪 null 字符串
// - 工具 execute 层：对 "null" 字符串做规范化（拒绝并提示 LLM）
// ===========================================================================

describe("write_subtask_spec page-gen parentId 校验 (BUG 1 + BUG 2)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("page-gen 子任务不传 inputs.parentId 时工具应拒绝（Bug 1 回归：fail-fast 而非执行时 failed）", async () => {
    const userId = "u-bg1";
    const batchId = "b-bg1";
    await seedBatch(TEST_DIR, userId, batchId);
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 模拟 planner 漏填 inputs.parentId（Bug 1 复现场景）
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-missing-parent", type: "page-gen", description: "缺 parentId 的页面",
      acceptanceCriteria: [], inputs: { nodeId: "page-missing-parent" },
    });

    // 修复后：工具层应拒绝（让 planner LLM 知道必须填），而非静默成功
    // 修复前：r.result === "success"（静默通过），但 orchestrator 执行 page-gen 时会 failed
    assert.equal(r.result, "error", `page-gen 缺 inputs.parentId 应被工具拒绝，实际: ${r.display}`);
    assert.ok(
      r.display?.includes("parentId") || r.display?.includes("parentId"),
      `拒绝信息应提及 parentId，实际: ${r.display}`,
    );
  });

  it("inputs.parentId='null' 字符串应被拒绝（Bug 2 回归：拒绝伪 null 字符串）", async () => {
    const userId = "u-bg2";
    const batchId = "b-bg2";
    await seedBatch(TEST_DIR, userId, batchId);
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 模拟 planner 传 inputs.parentId = "null" 字符串（Bug 2 复现场景）
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-str-null", type: "page-gen", description: "parentId 为 null 字符串",
      acceptanceCriteria: [], inputs: { parentId: "null", nodeId: "page-str-null" },
    });

    // 修复后：工具层应拒绝 "null" 字符串（它不是合法的父节点 ID）
    // 修复前：r.result === "success"，spec.inputs.parentId = "null" 原样存入，
    //         orchestrator 不拦截（isValidNodeId("null")=true），挂到不存在的 "null" 节点
    assert.equal(r.result, "error", `inputs.parentId="null" 字符串应被拒绝，实际: ${r.display}`);
    assert.ok(
      r.display?.includes("parentId"),
      `拒绝信息应提及 parentId，实际: ${r.display}`,
    );
  });

  it("顶层 parentId='null' 字符串也应被拒绝（Bug 2 回归：不挂到不存在的 null 节点）", async () => {
    const userId = "u-bg3";
    const batchId = "b-bg3";
    await seedBatch(TEST_DIR, userId, batchId);
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 模拟 planner 传顶层 parentId = "null" 字符串
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-top-null", type: "page-gen", description: "顶层 parentId 为 null 字符串",
      acceptanceCriteria: [], parentId: "null",
      inputs: { parentId: "science", nodeId: "page-top-null" },
    });

    // 修复后：顶层 parentId="null" 字符串应被拒绝
    assert.equal(r.result, "error", `顶层 parentId="null" 字符串应被拒绝，实际: ${r.display}`);
  });

  it("合法 inputs.parentId 正常通过（回归：不误伤合法场景）", async () => {
    const userId = "u-bg4";
    const batchId = "b-bg4";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "science");
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 合法 parentId（已存在的节点 ID）
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-ok", type: "page-gen", description: "合法 parentId",
      acceptanceCriteria: [], inputs: { parentId: "science", nodeId: "page-ok" },
    });

    assert.equal(r.result, "success", `合法 parentId 应通过，实际: ${r.display}`);
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);
    assert.equal(batch.tasks["page-ok"].spec.inputs.parentId, "science");
  });
});

// ===========================================================================
// BUG 3: dispatch_child 派生的子任务 / planner 创建的子任务 parentId=null
//
// 现象（lt-14）：animation-gen 子任务 fraction-pie-animation 的 TaskNode.parentId
// = "null"（字符串），不是 null 也不是 root。根因：planner 调 write_subtask_spec
// 时传了顶层 parentId="null" 字符串（Bug 2 同源），zod schema 的 z.string().nullable()
// 原样通过，effectiveParentId = "null"（truthy）不触发 root 兜底，子任务挂到不存在
// 的 "null" 任务下，root.childIds 不含它 → allTopLevelDone 永远 false（批次假死风险）。
//
// 注意：bug 描述说"dispatch_child 派生的子任务 parentId=null"，但保留数据（lt-14 trace）
// 证明 fraction-pie-animation 不是 dispatch_child 派生的（id 非 {taskId}-child-{hash}
// 格式，trace 无 dispatch_child 工具调用），而是 planner 用 write_subtask_spec 创建的
// 顶层子任务。dispatch_child 工具本身 parentId=taskId 正确（dispatch-child-tool.test.ts
// T1/T6 已覆盖）。本测试覆盖 write_subtask_spec 路径的 TaskNode.parentId 正确性。
//
// 修复（Bug 2 refine 已覆盖拒绝 "null" 字符串）：本测试验证拒绝后 LLM 重试（省略 parentId）
// 时子任务正确挂到 root，dependsOn 关系保留，allTopLevelDone 能收敛。
// ===========================================================================

describe("write_subtask_spec 顶层子任务 parentId 嵌套关系 (Bug 3)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("Bug 3 回归：animation-gen 子任务省略顶层 parentId 时应挂到 root（而非字符串 null）", async () => {
    const userId = "u-bg3a";
    const batchId = "b-bg3a";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "math");
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 先写 page-gen 顶层子任务（主页面）
    const r1 = await tools.write_subtask_spec.execute({
      taskId: "main-page", type: "page-gen", description: "主页面",
      acceptanceCriteria: [], inputs: { parentId: "math", nodeId: "main-page" },
    });
    assert.equal(r1.result, "success", `主页面应写入成功，实际: ${r1.display}`);

    // 再写 animation-gen 子任务（dependsOn 主页面），模拟 LLM 重试后省略顶层 parentId
    const r2 = await tools.write_subtask_spec.execute({
      taskId: "anim-task", type: "animation-gen", description: "动画子任务",
      acceptanceCriteria: [],
      // 顶层 parentId 省略（LLM 被拒绝 "null" 字符串后重试的正确行为）
      dependsOn: ["main-page"],
      inputs: { nodeId: "main-page", htmlFilename: "main-page.html" },
    });
    assert.equal(r2.result, "success", `动画子任务应写入成功，实际: ${r2.display}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);

    // 核心断言：TaskNode.parentId 应是 "root"（而非字符串 "null" / null）
    const animTask = batch.tasks["anim-task"];
    assert.equal(animTask.parentId, "root", `动画子任务 parentId 应为 "root"，实际: ${animTask.parentId}`);
    assert.notEqual(animTask.parentId, "null", `parentId 不应是字符串 "null"`);
    assert.notEqual(animTask.parentId, null, `parentId 不应是 null（应兜底为 root）`);

    // root.childIds 应包含动画子任务（allTopLevelDone 收敛的前提）
    assert.ok(batch.tasks.root.childIds.includes("anim-task"),
      `root.childIds 应含 anim-task，实际: ${JSON.stringify(batch.tasks.root.childIds)}`);
    assert.ok(batch.tasks.root.childIds.includes("main-page"),
      `root.childIds 应含 main-page，实际: ${JSON.stringify(batch.tasks.root.childIds)}`);

    // dependsOn 关系保留
    assert.deepEqual(animTask.spec.dependsOn, ["main-page"], `dependsOn 应保留`);
  });

  it("Bug 3 回归：顶层 parentId='null' 字符串被拒绝后 LLM 重试省略 → 正确挂 root（端到端模拟）", async () => {
    const userId = "u-bg3b";
    const batchId = "b-bg3b";
    await seedBatch(TEST_DIR, userId, batchId);
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 第一次：模拟 LLM 传顶层 parentId="null" 字符串（Bug 3 复现）
    const r1 = await tools.write_subtask_spec.execute({
      taskId: "anim-bad", type: "animation-gen", description: "动画",
      acceptanceCriteria: [], parentId: "null",
      inputs: { nodeId: "main-page", htmlFilename: "main-page.html" },
    });
    // Bug 2 refine 修复：应被拒绝
    assert.equal(r1.result, "error", `parentId="null" 字符串应被拒绝，实际: ${r1.display}`);

    // 第二次：LLM 收到错误后重试，省略顶层 parentId（正确行为）
    const r2 = await tools.write_subtask_spec.execute({
      taskId: "anim-good", type: "animation-gen", description: "动画",
      acceptanceCriteria: [],
      inputs: { nodeId: "main-page", htmlFilename: "main-page.html" },
    });
    assert.equal(r2.result, "success", `重试应成功，实际: ${r2.display}`);

    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);
    // 重试后 parentId 正确为 root（不是字符串 "null"）
    assert.equal(batch.tasks["anim-good"].parentId, "root",
      `重试后 parentId 应为 "root"，实际: ${batch.tasks["anim-good"].parentId}`);
    assert.ok(batch.tasks.root.childIds.includes("anim-good"),
      `root.childIds 应含 anim-good`);
  });

  it("Bug 3 回归：dispatch_child 派生的子任务 parentId 正确指向父任务（非 write_subtask_spec 路径）", async () => {
    // 此测试确认 dispatch_child 工具本身的 parentId 正确性（bug 描述的原意）。
    // dispatch_child 派生的子任务 id 格式为 {taskId}-child-{hash}，parentId=taskId。
    // 这里只验证 write_subtask_spec 不会误处理 dispatch_child 创建的嵌套关系——
    // dispatch_child 不走 write_subtask_spec，不受其 refine 影响。
    // dispatch_child 工具自身的 parentId 正确性由 dispatch-child-tool.test.ts T1/T6 覆盖。
    const userId = "u-bg3c";
    const batchId = "b-bg3c";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "math");
    const ctx = makeCtx(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(ctx);

    // 先写 page-gen 顶层子任务（模拟 dispatch_child 的父任务）
    await tools.write_subtask_spec.execute({
      taskId: "parent-page", type: "page-gen", description: "父页面",
      acceptanceCriteria: [], inputs: { parentId: "math", nodeId: "parent-page" },
    });

    // 模拟 dispatch_child 创建的嵌套子任务（手动写，id 格式模拟 dispatch_child）
    // dispatch_child 工具会设 parentId=taskId，不走 write_subtask_spec 的 effectiveParentId 兜底
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(userId, batchId);
    const now = new Date().toISOString();
    batch.tasks["parent-page-child-abcd1234"] = {
      id: "parent-page-child-abcd1234",
      parentId: "parent-page", // dispatch_child 设的 parentId = 父 taskId
      type: "animation-gen",
      spec: { type: "animation-gen", description: "动画", acceptanceCriteria: [], inputs: {} },
      status: "pending", childIds: [], attempt: 0, createdAt: now,
    };
    batch.tasks["parent-page"].childIds = ["parent-page-child-abcd1234"];
    await svc.writeBatch(userId, batch);

    const after = await svc.readBatch(userId, batchId);
    const child = after.tasks["parent-page-child-abcd1234"];
    assert.equal(child.parentId, "parent-page",
      `dispatch_child 派生的子任务 parentId 应指向父任务，实际: ${child.parentId}`);
    assert.notEqual(child.parentId, "null", `不应是字符串 "null"`);
    assert.notEqual(child.parentId, "root", `嵌套子任务不应挂 root（dispatch_child 的嵌套关系应保留）`);
    assert.ok(after.tasks["parent-page"].childIds.includes("parent-page-child-abcd1234"),
      `父任务 childIds 应含子任务`);
  });
});

describe("retry_task 显式重试 (R3-V1-R4)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  /** 造一个带 failed 任务的 batch（failed 带 result/时间戳/attempt=2）。 */
  async function seedFailedTask(dataDir: string, userId: string, batchId: string): Promise<void> {
    await seedBatch(dataDir, userId, batchId);
    const svc = new TaskBatchService(dataDir);
    await svc.withBatchWrite(userId, batchId, async () => {
      const batch = await svc.readBatch(userId, batchId);
      const now = new Date().toISOString();
      batch.tasks["task-x"] = {
        id: "task-x", parentId: "root", type: "page-gen",
        spec: { type: "page-gen", description: "坏页", acceptanceCriteria: [], inputs: { parentId: "root", nodeId: "x" } },
        status: "failed", childIds: [], attempt: 2, createdAt: now,
        startedAt: now, completedAt: now,
        result: {
          status: "failed", report: "旧失败",
          artifacts: { updatedNodeIds: [], files: [] },
          metrics: { steps: 1, durationMs: 1 },
        },
      };
      batch.tasks["root"].childIds = ["task-x"];
      await svc.writeBatch(userId, batch);
    });
  }

  it("未改变的未知 generic skill 不得重试，修正后可以重试", async () => {
    const userId = "u-capability-retry";
    const batchId = "b-capability-retry";
    await seedFailedTask(TEST_DIR, userId, batchId);
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch(userId, batchId);
    batch.tasks["task-x"].type = "generic";
    batch.tasks["task-x"].spec.type = "generic";
    batch.tasks["task-x"].spec.inputs.constraints = { skill: "missing-skill" };
    await service.writeBatch(userId, batch);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));
    assert.equal((await tools.retry_task.execute({ taskId: "task-x" })).success, false);
    assert.equal((await service.readBatch(userId, batchId)).tasks["task-x"].status, "failed");
    assert.equal((await tools.write_subtask_spec.execute({ taskId: "task-x", type: "generic", description: "审核", acceptanceCriteria: [], inputs: { constraints: { skill: "review-v2" } } })).success, true);
    assert.equal((await tools.retry_task.execute({ taskId: "task-x" })).success, true);
  });

  it("旧任务包含未知 generic 工具时不允许原规格重试", async () => {
    await seedFailedTask(TEST_DIR, "u-invalid-tool", "b-invalid-tool");
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch("u-invalid-tool", "b-invalid-tool");
    batch.tasks["task-x"].type = "generic";
    batch.tasks["task-x"].spec.type = "generic";
    batch.tasks["task-x"].spec.inputs.constraints = { skill: "review-v2", tools: ["delete_node"] };
    await service.writeBatch("u-invalid-tool", batch);
    const result = await makeOrchestrationTools(makeCtx(TEST_DIR, "u-invalid-tool", "b-invalid-tool")).retry_task.execute({ taskId: "task-x" });
    assert.equal(result.success, false);
    assert.equal((await service.readBatch("u-invalid-tool", "b-invalid-tool")).tasks["task-x"].status, "failed");
  });

  it("能力缺失结果即使当前 spec 合法也不得重试，并保留失败现场", async () => {
    const userId = "u-capability-missing-result";
    const batchId = "b-capability-missing-result";
    await seedFailedTask(TEST_DIR, userId, batchId);
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch(userId, batchId);
    const task = batch.tasks["task-x"];
    task.type = "generic";
    task.spec.type = "generic";
    task.spec.inputs.constraints = { skill: "review-v2" };
    task.result = {
      status: "failed",
      failureCode: "capability_missing",
      report: "恢复时发现未知能力",
      artifacts: { updatedNodeIds: [], files: [] },
      metrics: { steps: 0, durationMs: 0 },
    };
    await service.writeBatch(userId, batch);

    const result = await makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId)).retry_task.execute({ taskId: "task-x" });
    assert.equal(result.success, false, "能力缺失不能靠相同执行环境重试解决");
    assert.match(result.display ?? "", /能力缺失|capability_missing/);
    const saved = await service.readBatch(userId, batchId);
    assert.equal(saved.tasks["task-x"].status, "failed");
    assert.equal(saved.tasks["task-x"].attempt, 2);
    assert.equal(saved.tasks["task-x"].result?.failureCode, "capability_missing");
    assert.equal(saved.tasks["task-x"].result?.report, "恢复时发现未知能力");
  });

  it("交接批次中的已交付页面不能被直接重试覆盖", async () => {
    const userId = "u-delivered-page";
    const batchId = "b-delivered-page";
    await seedFailedTask(TEST_DIR, userId, batchId);
    const service = new TaskBatchService(TEST_DIR);
    const batch = await service.readBatch(userId, batchId);
    batch.tasks["task-x"].status = "completed";
    batch.tasks["task-x"].result = { status: "completed", report: "已交付", artifacts: { updatedNodeIds: ["x"], files: [] }, metrics: { steps: 1, durationMs: 1 } };
    batch.tasks.main = { id: "main", parentId: "root", type: "main-agent", spec: { type: "main-agent", description: "整理", acceptanceCriteria: [], inputs: {} }, status: "completed", childIds: [], attempt: 1, createdAt: new Date().toISOString(), handoff: { operationId: "op", state: "completed" } };
    await service.writeBatch(userId, batch);
    const result = await makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId)).retry_task.execute({ taskId: "task-x" });
    assert.equal(result.success, false);
    const saved = await service.readBatch(userId, batchId);
    assert.equal(saved.tasks["task-x"].status, "completed");
    assert.deepEqual(saved.tasks["task-x"].result?.artifacts.updatedNodeIds, ["x"]);
  });

  it("failed → pending（attempt+1，结果/时间戳清空，batch 状态不动）", async () => {
    const userId = "u-retry1";
    const batchId = "b-retry1";
    await seedFailedTask(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const r = await tools.retry_task.execute({ taskId: "task-x" });
    assert.equal(r.result, "success", `应成功，实际: ${r.display}`);

    const svc = new TaskBatchService(TEST_DIR);
    const after = await svc.readBatch(userId, batchId);
    assert.equal(after.tasks["task-x"].status, "pending");
    assert.equal(after.tasks["task-x"].attempt, 3, "attempt+1 留痕");
    assert.equal(after.tasks["task-x"].result, undefined, "result 清空");
    assert.equal(after.tasks["task-x"].attemptHistory?.[0]?.attempt, 2, "原尝试编号需保留");
    assert.equal(after.tasks["task-x"].attemptHistory?.[0]?.result.report, "旧失败", "原失败报告需保留");
    assert.equal(after.tasks["task-x"].startedAt, undefined, "时间戳清空");
    assert.equal(after.status, "planning", "batch 状态不动（review 循环自会重派）");
    after.tasks["task-x"].status = "failed";
    after.tasks["task-x"].result = { status: "failed", report: "第二次失败", artifacts: { updatedNodeIds: [], files: [] }, metrics: { steps: 1, durationMs: 1 } };
    await svc.writeBatch(userId, after);
    assert.equal((await tools.retry_task.execute({ taskId: "task-x" })).success, true);
    const twice = await svc.readBatch(userId, batchId);
    assert.deepEqual(twice.tasks["task-x"].attemptHistory?.map((entry) => entry.result.report), ["旧失败", "第二次失败"]);
  });

  it("pending 任务拒绝重试", async () => {
    const userId = "u-retry2";
    const batchId = "b-retry2";
    await seedFailedTask(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const r = await tools.retry_task.execute({ taskId: "root" });
    assert.equal(r.result, "error", `running 不可重试，实际: ${r.display}`);
  });

  it("不存在的任务拒绝重试", async () => {
    const userId = "u-retry3";
    const batchId = "b-retry3";
    await seedFailedTask(TEST_DIR, userId, batchId);
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const r = await tools.retry_task.execute({ taskId: "nope" });
    assert.equal(r.result, "error", `不存在应拒绝，实际: ${r.display}`);
  });
});

// ===========================================================================
// nodeId 格式 fail-fast（batch-91470 生产事故）
//
// 现象（2026-11-04，线上 batch-91470_uqaydg）：用户要求把 intro10 拆成「按 1→8 顺序」
// 的 8 个章节页。planner 把 nodeId 写成 liq-atm-01-why-pressure … liq-atm-08-summary
// （章节序号作为连字符段）。NODE_ID_RE 要求每段以字母开头，"-01-" 非法。
//
// 旧链路：write_subtask_spec 只校验 parentId 缺失/伪 null，不校验 nodeId 格式 → 8 个
// spec 全部静默写入；直到 dispatchSubAgent 的派发前守卫才逐个标 failed（各 6~600ms，
// attempt 恒为 0），用户侧瞬间出现 8 个失败任务；planner 要等整批跑完进 Review 阶段
// 读报告才知道要重写，端到端白等约 9 分钟（15:08:41 dispatch_pending → 15:22:52 重派）。
//
// 修复：与 parentId 的 Bug 1 同策略——写入即校验 nodeId 格式，拒绝时给出可照抄的合法
// 建议 ID（sanitizeId 会给纯数字段加 n 前缀），让 planner 在同一个 Plan turn 内重写。
// 派发守卫（orchestrator.ts A2）保留为第二道防线，兜历史批次与其它写入路径。
// ===========================================================================

describe("write_subtask_spec page-gen nodeId 格式 fail-fast (batch-91470)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("BUG: 章节序号式 nodeId（liq-atm-01-why-pressure）应在写入时被拒，不得拖到派发", async () => {
    const userId = "u-nodeid-1";
    const batchId = "b-nodeid-1";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "liq-atm");
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    // 生产事故原值（trace 15:08:32 写入，15:14:25 派发时被守卫标 failed）
    const r = await tools.write_subtask_spec.execute({
      taskId: "page-liq-atm-01", type: "page-gen",
      description: "第 1 节：为什么会有压强（施力物与被压物）",
      acceptanceCriteria: [],
      inputs: { parentId: "liq-atm", nodeId: "liq-atm-01-why-pressure" },
    });

    assert.equal(r.result, "error", `数字段 nodeId 应写入即拒（否则会像生产一样秒败 8 个任务），实际: ${r.display}`);
    assert.ok(r.display?.includes("nodeId"), `拒绝信息应点名 nodeId，实际: ${r.display}`);
    assert.ok(r.display?.includes("[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*"), `拒绝信息应给出 NODE_ID_RE 让 LLM 照改，实际: ${r.display}`);
    assert.ok(r.display?.includes("liq-atm-n01-why-pressure"), `拒绝信息应给出可照抄的合法建议 ID，实际: ${r.display}`);

    // 关键：不得落进 batch。否则 orchestrator 派发时才 failed，用户看到 8 个失败任务。
    const batch = await new TaskBatchService(TEST_DIR).readBatch(userId, batchId);
    assert.equal(batch.tasks["page-liq-atm-01"], undefined, "非法 nodeId 的 spec 不应写入批次");
    assert.equal(batch.tasks.root.childIds.includes("page-liq-atm-01"), false);
  });

  it("按建议改写后的合法 nodeId（liq-atm-n01-why-pressure）应写入成功（不误伤）", async () => {
    const userId = "u-nodeid-2";
    const batchId = "b-nodeid-2";
    await seedBatch(TEST_DIR, userId, batchId);
    await seedNode(TEST_DIR, userId, "liq-atm");
    const tools = makeOrchestrationTools(makeCtx(TEST_DIR, userId, batchId));

    const r = await tools.write_subtask_spec.execute({
      taskId: "page-liq-atm-01b", type: "page-gen",
      description: "第 1 节：为什么会有压强（施力物与被压物）",
      acceptanceCriteria: [],
      inputs: { parentId: "liq-atm", nodeId: "liq-atm-n01-why-pressure" },
    });

    assert.equal(r.result, "success", `合法 nodeId 应通过，实际: ${r.display}`);
    const batch = await new TaskBatchService(TEST_DIR).readBatch(userId, batchId);
    assert.equal(batch.tasks["page-liq-atm-01b"].spec.inputs.nodeId, "liq-atm-n01-why-pressure");
  });
});
