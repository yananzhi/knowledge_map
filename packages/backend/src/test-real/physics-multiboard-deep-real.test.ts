import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { getUserDir, runRealCase, type RealMode } from "./_helpers.js";
import { TaskBatchService } from "../services/task-batch-service.js";

describe("多板块系统学习与精讲（真实 LLM）", () => {
  it("计划保留板块和知识点，后台逐知识点创建精讲纲要", { timeout: 1_500_000 }, async () => {
    const result = await runRealCase("physics-multiboard-deep", {
      realMode: (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode, deferSave: true,
    });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    assert.ok(calls.some((call) => call.tool_name === "activate_skill" && call.args.skill === "physics-station-teaching" && call.result === "success"));
    assert.ok(calls.some((call) => call.result === "success" && (call.tool_name === "confirm_plan_build"
      || (call.tool_name === "advance_learning_plan" && (call.args.action as { type?: string } | undefined)?.type === "prebuild"))));
    const userDir = getUserDir(result);
    const plans = await fse.readJson(path.join(userDir, "learning-plan.json")) as { plans: Array<{ concepts: Array<{ id: string; concept: string }> }> };
    const concepts = plans.plans.flatMap((plan) => plan.concepts);
    assert.ok(concepts.some((item) => /重力/.test(item.concept)), "力的基本认识应拆出重力知识点");
    assert.ok(concepts.some((item) => /液体压强/.test(item.concept)), "压强应拆出液体压强知识点");
    assert.ok(!concepts.some((item) => item.concept === "压强" || item.concept === "力的基本认识"), "板块不能直接代替知识点");
    const taskDir = path.join(userDir, "tasks");
    const batches = new TaskBatchService(result.dataDir);
    const deadline = Date.now() + 1_200_000;
    while (Date.now() < deadline) {
      const files = await fse.pathExists(taskDir) ? (await fse.readdir(taskDir)).filter((name) => name.endsWith(".prebuild.json")) : [];
      for (const file of files) {
        const sidecar = await fse.readJson(path.join(taskDir, file)) as {
          physics_deep_teaching?: boolean; physics_outlines?: Record<string, { children: unknown[] }>;
          physics_groups?: Record<string, { label: string }>; slots: Array<{ kind: string; concept_id?: string }>;
        };
        if (!sidecar.physics_deep_teaching) continue;
        const batch = await batches.readBatch(result.userId, file.slice(0, -".prebuild.json".length));
        assert.notEqual(batch.status, "failed", "精讲后台批次失败");
        if (!sidecar.slots.length) continue;
        for (const concept of concepts) {
          assert.ok(sidecar.physics_groups?.[concept.id]?.label, `缺少知识点 ${concept.concept} 的板块归属`);
          assert.ok((sidecar.physics_outlines?.[concept.id]?.children.length ?? 0) >= 2, `缺少知识点 ${concept.concept} 的精讲纲要`);
          assert.ok(sidecar.slots.filter((slot) => slot.kind === "physics-child" && slot.concept_id === concept.id).length >= 2);
        }
        await result.saveRecording?.();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 5000));
    }
    assert.fail("等待后台按知识点生成纲要和页面任务超时");
  });
});
