import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { getUserDir, runRealCase, type RealMode } from "./_helpers.js";

describe("内置物理精讲（真实 LLM）", () => {
  it("自然语言激活内置 Skill，实际交付物理页面", { timeout: 1_800_000 }, async () => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    const caseId = "physics-station-builtin";
    const auto = startAskAutoAnswer(path.join(process.cwd(), "data-test", caseId), `case-${caseId}`,
      () => ({ free_text: "请按原要求完成浮力精讲，完成后直接结束。" }));
    try {
    const result = await runRealCase("physics-station-builtin", { realMode, deferSave: true });
    const calls = result.steps.flatMap((step) => step.toolCalls);
    assert.ok(calls.some((call) => call.tool_name === "activate_skill"
      && call.args.skill === "physics-station-teaching" && call.result === "success"), "应激活内置物理精讲 Skill");
    const userDir = getUserDir(result);
    const background = calls.some((call) => ["start_batch", "advance_learning_plan", "confirm_plan_build"].includes(call.tool_name)
      && call.result === "success");
    const deadline = Date.now() + (background ? 1_500_000 : 1);
    const maps = new MapService(result.dataDir);
    let found = false;
    do {
      const map = await maps.readFullMap(result.userId);
      const parents = Object.values(map.nodes).filter((node) => node.label.includes("浮力") && node.parent === "physics" && node.children.length >= 2);
      for (const parent of parents) {
        let pages = 0;
        for (const childId of parent.children) {
          const nodeFile = path.join(userDir, "nodes", childId, "node.json");
          if (!await fse.pathExists(nodeFile)) continue;
          const node = await fse.readJson(nodeFile) as { html_files?: string[] };
          if (node.html_files?.length && await fse.pathExists(path.join(userDir, "nodes", childId, node.html_files[0]))) pages++;
        }
        if (pages >= 2) { found = true; break; }
      }
      if (found) break;
      if (background) await new Promise((resolve) => setTimeout(resolve, 10_000));
    } while (Date.now() < deadline);
    assert.ok(found, "浮力知识点下面应有至少两个各自具备真实页面的子节点");
    if (background) {
      const batches = new TaskBatchService(result.dataDir);
      let complete = false;
      while (Date.now() < deadline) {
        const records = await batches.listBatches(result.userId);
        assert.ok(!records.some((batch) => batch.status === "failed"), "后台批次不能失败");
        if (records.length > 0 && records.every((batch) => batch.status === "completed")) { complete = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 10_000));
      }
      assert.ok(complete, "后台批次必须实际结束，不能把已有两页当成全部完成");
    }
    await result.saveRecording?.();
    } finally {
      auto.stop();
    }
  });
});
