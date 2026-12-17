import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { getUserDir, runRealCase, type RealMode } from "./_helpers.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";

describe("系统学习与物理精讲（真实 LLM）", () => {
  it("首批是一个知识点的完整精讲子树", { timeout: 1_800_000 }, async () => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    const result = await runRealCase(process.env.PHYSICS_FIRST_CASE ?? "physics-learning-first", { realMode, deferSave: true });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    assert.ok(calls.some((call) => call.tool_name === "activate_skill" && call.args.skill === "physics-station-teaching" && call.result === "success"), "应激活物理精讲");
    assert.ok(calls.some((call) => ["list_learning_plans", "create_learning_plan", "get_learning_plan"].includes(call.tool_name) && call.result === "success"), "应实际进入学习计划执行轮");
    assert.ok(calls.some((call) => call.result === "success" && (call.tool_name === "confirm_plan_build"
      || (call.tool_name === "advance_learning_plan" && (call.args.action as { type?: string } | undefined)?.type === "prebuild"))), "应通过计划启动后台预构建");
    const userDir = getUserDir(result);
    const stored = await fse.readJson(path.join(userDir, "learning-plan.json")) as { plans: Array<{ goal_concept: string; concepts: Array<{ concept: string }> }> };
    const concepts = stored.plans.flatMap((plan) => plan.concepts.map((concept) => concept.concept));
    assert.equal(concepts.length, 2, `计划应保留用户指定的两个知识点：${concepts.join("、")}`);
    assert.ok(concepts.some((concept) => /力的概念|认识力/.test(concept)) && concepts.includes("重力"), `计划中的知识点名称应可读：${concepts.join("、")}`);
    assert.ok(stored.plans.every((plan) => !plan.concepts.some((concept) => concept.concept === plan.goal_concept)), "并列知识点的共同主题不能是其中一个知识点");
    const maps = new MapService(result.dataDir);
    const batches = new TaskBatchService(result.dataDir);
    const deadline = Date.now() + 1_500_000;
    let found = false;
    while (Date.now() < deadline) {
      const map = await maps.readFullMap(result.userId);
      const taskDir = path.join(userDir, "tasks");
      const sidecars = await fse.pathExists(taskDir) ? (await fse.readdir(taskDir)).filter((name) => name.endsWith(".prebuild.json")) : [];
      for (const file of sidecars) {
        const batchId = file.slice(0, -".prebuild.json".length);
        const batch = await batches.readBatch(result.userId, batchId);
        assert.notEqual(batch.status, "failed", `后台批次失败：${Object.values(batch.tasks).filter((task) => task.status === "failed").map((task) => task.id).join("、")}`);
        if (batch.status !== "completed") continue;
        const sidecar = await fse.readJson(path.join(taskDir, file)) as { scope: string; slots: Array<{ node_id: string; kind: string; concept_id?: string; parent_node_id?: string; child_order?: number }> };
        if (sidecar.scope !== "first") continue;
        const children = sidecar.slots.filter((slot) => slot.kind === "physics-child").sort((a, b) => (a.child_order ?? 0) - (b.child_order ?? 0));
        if (children.length < 2 || !children[0].parent_node_id) continue;
        if (new Set(children.map((child) => child.concept_id)).size !== 1) continue;
        const parent = map.nodes[children[0].parent_node_id];
        if (!parent || !/力的概念|认识力/.test(parent.label)) continue;
        if (children.some((child) => child.parent_node_id !== children[0].parent_node_id || batch.tasks[child.node_id]?.status !== "completed")) continue;
        const actualOrder = parent.children.filter((id) => children.some((child) => child.node_id === id));
        if (actualOrder.join("\n") !== children.map((child) => child.node_id).join("\n")) continue;
        let pages = 0;
        for (const child of children) {
          const childId = child.node_id;
          const nodeFile = path.join(userDir, "nodes", childId, "node.json");
          if (!await fse.pathExists(nodeFile)) continue;
          const node = await fse.readJson(nodeFile) as { html_files?: string[] };
          if (node.html_files?.length && await fse.pathExists(path.join(userDir, "nodes", childId, node.html_files[0]))) pages++;
        }
        if (pages === children.length) { found = true; break; }
      }
      if (found) break;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    assert.ok(found, "批次应全部完成；首个知识点下的所有精讲子节点均有页面，且顺序与冻结纲要一致");
    await result.saveRecording?.();
  });
});
