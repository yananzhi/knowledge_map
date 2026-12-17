import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { runRealCaseAndSaveOnPass, getUserDir, assertHasHtmlInTree } from "./_helpers.js";
import { SkipCaseError, type RealMode } from "./_helpers.js";
import { filterEvents } from "../agents/sse-helpers.js";
import { findEvent } from "../agents/sse-helpers.js";

/**
 * 24-learn-ecosystem（Skill 时代重写，终轮 R2 modernize）。
 *
 * 旧断言（run1 直调 decompose/create/probe）是引导式硬编码时代的，已删行为。
 * 现行为（C-S2R 口语条款）：“想了解生态系统”一句话口语 → 直接建页讲解，
 * 不激活 learning（规模未达建计划门槛），不进 batch（单主题）。
 * R1/R2 实证：create_node×2 + 讲解收尾，落点 science 下。
 */
describe("24-learn-ecosystem (real)", () => {
  it("real: 24-learn-ecosystem", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("24-learn-ecosystem", { realMode }, async (result) => {
      const userDir = getUserDir(result);
      const events = result.steps[0].sseEvents;
      const starts = filterEvents(events, "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>;
      const toolNames = starts.map((e) => e.tool_name ?? "");

      // 口语不激活：不得进 learning Skill，也不进 batch（单主题直建）
      const activatedSkills = starts
        .filter((e) => e.tool_name === "activate_skill")
        .map((e) => (e.args as { skill?: unknown } | undefined)?.skill);
      assert.ok(!activatedSkills.includes("learning"), `口语不得激活 learning，实际：${activatedSkills.join(",")}`);
      assert.ok(!toolNames.includes("start_batch"), `单主题不得起批量，实际：${toolNames.join(" → ")}`);

      // 直接页落袋：science 下有新页；页形态常为 hub（目录占位）+ 子页（HTML），
      // 以子树有 HTML 为准（R4 实证：hub 本体无 html，子页有）
      const science = await fse.readJson(path.join(userDir, "nodes", "science", "node.json"));
      const kids = (science.children ?? []) as string[];
      assert.ok(kids.length >= 1, `science 下应有新建页，实际 children=${JSON.stringify(kids)}`);
      for (const id of kids) {
        const found = await assertHasHtmlInTree(userDir, id);
        assert.ok(found.htmlFile, `节点 ${id} 子树应有 HTML`);
      }

      // 讲解收尾非空
      assert.ok((result.steps[0].aiText ?? "").trim().length > 0, "应有讲解回复");

      const doneEvent = findEvent(events, "done");
      assert.ok(doneEvent, "Should have done event");
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
