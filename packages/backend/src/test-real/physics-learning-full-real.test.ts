import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { getUserDir, runRealCase, type RealMode } from "./_helpers.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";

describe("多个物理知识点的全量精讲（真实 LLM）", () => {
  it("每个知识点各有有序子页面", { timeout: 2_400_000 }, async () => {
    const result = await runRealCase(process.env.PHYSICS_FULL_CASE ?? "physics-learning-full", { realMode: (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode, deferSave: true });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    assert.ok(calls.some((call) => call.tool_name === "activate_skill" && call.args.skill === "physics-station-teaching" && call.result === "success"), "应激活物理精讲");
    assert.ok(calls.some((call) => ["list_learning_plans", "create_learning_plan", "get_learning_plan"].includes(call.tool_name) && call.result === "success"), "应实际进入学习计划执行轮");
    assert.ok(calls.some((call) => call.result === "success" && (call.tool_name === "confirm_plan_build"
      || (call.tool_name === "advance_learning_plan" && (call.args.action as { type?: string } | undefined)?.type === "prebuild"))), "应通过计划启动全量预构建");
    const userDir = getUserDir(result);
    const stored = await fse.readJson(path.join(userDir, "learning-plan.json")) as { plans: Array<{ concepts: Array<{ concept: string }> }> };
    const concepts = stored.plans.flatMap((plan) => plan.concepts.map((concept) => concept.concept));
    assert.equal(concepts.length, 2, `计划应有两个知识点，内部小节不能提升为同级计划概念：${concepts.join("、")}`);
    assert.ok(concepts.some((concept) => /力的概念|认识力/.test(concept)) && concepts.includes("重力"), `计划概念应为力的概念与重力：${concepts.join("、")}`);
    const taskDir = path.join(userDir, "tasks");
    const maps = new MapService(result.dataDir);
    const batches = new TaskBatchService(result.dataDir);
    const deadline = Date.now() + 2_100_000;
    let found = false;
    while (Date.now() < deadline) {
      const files = await fse.pathExists(taskDir) ? (await fse.readdir(taskDir)).filter((name) => name.endsWith(".prebuild.json")) : [];
      for (const file of files) {
        const batch = await batches.readBatch(result.userId, file.slice(0, -".prebuild.json".length));
        assert.notEqual(batch.status, "failed", `后台批次失败：${Object.values(batch.tasks).filter((task) => task.status === "failed").map((task) => task.id).join("、")}`);
        if (batch.status !== "completed") continue;
        const sidecar = await fse.readJson(path.join(taskDir, file)) as { scope: string; slots: Array<{ node_id: string; kind: string; task_type?: string; concept_id?: string; parent_node_id?: string; child_order?: number }> };
        if (sidecar.scope !== "full") continue;
        const children = sidecar.slots.filter((slot) => slot.kind === "physics-child" && slot.concept_id && slot.parent_node_id);
        const conceptIds = [...new Set(children.map((slot) => slot.concept_id))];
        if (conceptIds.length < 2) continue;
        const map = await maps.readFullMap(result.userId);
        const parents = sidecar.slots.filter((slot) => slot.kind === "concept-task" && slot.task_type === "intro" && slot.parent_node_id);
        if (parents.length < 2 || new Set(parents.map((slot) => slot.parent_node_id)).size !== 1) continue;
        const sharedParent = map.nodes[parents[0].parent_node_id!];
        if (!sharedParent || concepts.includes(sharedParent.label)) continue;
        let valid = true;
        for (const id of conceptIds) {
          const group = children.filter((slot) => slot.concept_id === id).sort((a, b) => (a.child_order ?? 0) - (b.child_order ?? 0));
          const parentId = group[0].parent_node_id!;
          const parent = map.nodes[parentId];
          if (group.length < 2 || !parent || group.some((slot) => slot.parent_node_id !== parentId || batch.tasks[slot.node_id]?.status !== "completed")) { valid = false; break; }
          const order = parent.children.filter((childId) => group.some((slot) => slot.node_id === childId));
          if (order.join("\n") !== group.map((slot) => slot.node_id).join("\n")) { valid = false; break; }
          for (const child of group) {
            const node = map.nodes[child.node_id];
            if (!node?.html_files.length || !await fse.pathExists(path.join(userDir, "nodes", child.node_id, node.html_files[0]))) { valid = false; break; }
          }
        }
        if (valid) { found = true; break; }
      }
      if (found) break;
      await new Promise((resolve) => setTimeout(resolve, 10_000));
    }
    assert.ok(found, "全量批次完成后，至少两个知识点应各有多个按纲要排序且带页面的子节点");
    await result.saveRecording?.();
  });
});
