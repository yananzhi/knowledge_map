/**
 * 90-route-batch-negative-real.test.ts — M13 R4 选路负样本（batch）真机验收。
 *
 * M13 的 html-authoring manifest 明写反重叠：「一次要建很多页（全量建页/批量建页）也不要
 * 用它，那是 batch」。本用例锁这条边界：
 *   用户说「帮我建三个页面：光合作用、呼吸作用、蒸腾作用」（自然措辞的一次多页，未点名"批量任务"）
 *   ⇒ 必须激活 batch（或至少跑到 start_batch），且**不得**激活 html-authoring。
 *
 * 与 m6-trigger-batch 的区别：m6 的用户话术显式点名「批量任务/后台」（双条件命中的强信号）；
 * 本用例只给「一次要建三个页面」这一条语义线索，查的是 M13 新 manifest 的分流有没有把
 * 自然措辞的多页请求误吞进 html-authoring。
 *
 * 断言口径（模糊，禁固定工具序列）：
 *   ① activate_skill(args.skill === "batch") 出现过，**或** start_batch 被调用过；
 *   ② activate_skill 的 args.skill 里**没有** "html-authoring"（本轮的核心负样本）；
 *   ③ 落盘 ≥1 个后台批次，且 poll 到**终态**（completed/failed/interrupted）—— 只判"不吊死"，
 *      不判页面质量：本用例考的是选路，批次内页面的成败由 m6/41/42 号用例覆盖；
 *   ④ 全局单 done。
 *
 * 已知边界（照 m6 的记录）：录制只覆盖 run1/run2 路由段；后台 batch 的 planner/sub 走磁盘
 * `real-llm` 配置（`RunCaseOptions.skillBatch` 只有布尔槽位，无 planner/sub override 槽位），
 * 因此 only-cached 回放不是端到端 0 token。
 *
 * 录制/回放：runRealCase 默认 mixed-cache-test；only-cached 无录制时框架抛 SkipCaseError ⇒ t.skip。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRealCaseAndSaveOnPass, SkipCaseError } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import type { SSEEvent } from "../agents/agent-flow.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";

const CASE_ID = "90-route-batch-negative";

/** 3 页 batch 的真机预算：poll 90 次 × 10s = 15 分钟（同 m6-trigger-batch）。 */
const BATCH_POLL_MAX = 90;
const BATCH_POLL_INTERVAL_MS = 10_000;
/** 批次终态（非终态：planning/running/reviewing）。 */
const TERMINAL_BATCH_STATUSES = new Set(["completed", "failed", "interrupted"]);

/** activate_skill 的 args.skill 列表（读 tool_call_start 透传的 args）。 */
function activatedSkills(events: readonly SSEEvent[]): string[] {
  const skills: string[] = [];
  for (const e of events) {
    if (e.type !== "tool_call_start" || e.tool_name !== "activate_skill") continue;
    const skill = (e.args as { skill?: unknown } | undefined)?.skill;
    if (typeof skill === "string") skills.push(skill);
  }
  return skills;
}

/** SSE 上出现过的工具名（仅 non-silent 工具；activate_skill / start_batch 均非 silent）。 */
function startedToolNames(events: readonly SSEEvent[]): string[] {
  return events.filter((e) => e.type === "tool_call_start").map((e) => String(e.tool_name));
}

describe("90-route-batch-negative (real)", () => {
  it(
    "real: 「帮我建三个页面」→ 激活 batch（或 start_batch），不激活 html-authoring",
    { timeout: 1_800_000 },
    async (t) => {
      const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;

      try {
        await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

        const step = result.steps[0];
        const skills = activatedSkills(step.sseEvents);
        const tools = startedToolNames(step.sseEvents);
        console.log(`[90] (${realMode}) tools: ${tools.join(" → ") || "(无工具)"}`);
        console.log(`[90] activated skills: ${skills.join(",") || "(无)"}`);
        console.log(`[90] assistant text tail: ${step.aiText.slice(-200)}`);

        // ① 选路：batch 激活（或至少进了 batch 执行轮的 start_batch）
        assert.ok(
          skills.includes("batch") || tools.includes("start_batch"),
          `M13 R4：「一次建三个页面」应走 batch（激活 batch 或调 start_batch），` +
          `实际激活: ${skills.join(",") || "(无)"}；实际工具: ${tools.join(",") || "(无)"}`,
        );

        // ② 核心负样本：不得激活 html-authoring（M13 反重叠约定）
        assert.ok(
          !skills.includes("html-authoring"),
          `M13 R4：「一次要建很多页」是 batch 的活，不得激活 html-authoring，实际激活: ${skills.join(",")}`,
        );

        // ②b skill-author 负样本（2026-09-20 摘门 §6 第二项，零 token：沿用本用例已有录制）：
        // 批量建页是结构性工程活，不是"以后一直这么做"的习惯 ⇒ 不得激活 skill-author，更不得
        // 调它的三件套（list_skills / read_user_skill / save_user_skill）。
        assert.ok(
          !skills.includes("skill-author"),
          `skill-author 负样本：「一次建三个页面」不得激活 skill-author，实际激活: ${skills.join(",")}`,
        );
        for (const forbidden of ["list_skills", "read_user_skill", "save_user_skill"]) {
          assert.ok(
            !tools.includes(forbidden),
            `skill-author 负样本：「一次建三个页面」不得调 ${forbidden}，实际工具: ${tools.join(",") || "(无)"}`,
          );
        }

        // ③ 后台批次跑到终态（只判"不吊死"；不判页面质量）
        const batches = await new TaskBatchService(result.dataDir).listBatches(result.userId);
        assert.ok(batches.length >= 1, "M13 R4：start_batch 应落盘至少 1 个后台批次");
        if (batches.length > 1) {
          // 模糊口径：多批次不判红（含被拒后重试），只记下来供排查。
          console.warn(`[90] 后台批次 ${batches.length} 个（模糊口径不判红）：${batches.join(", ")}`);
        }
        const batchId = batches[batches.length - 1];
        let summary = await queryBatchJob(result.userId, result.dataDir, batchId);
        for (
          let i = 0;
          i < BATCH_POLL_MAX && !TERMINAL_BATCH_STATUSES.has(summary.status);
          i++
        ) {
          await new Promise((r) => setTimeout(r, BATCH_POLL_INTERVAL_MS));
          summary = await queryBatchJob(result.userId, result.dataDir, batchId);
        }
        console.log(
          `[90] batch ${batchId}: status=${summary.status} total=${summary.total} ` +
          `ok=${summary.completed} fail=${summary.failed} interrupted=${summary.interrupted}`,
        );
        assert.ok(
          TERMINAL_BATCH_STATUSES.has(summary.status),
          `M13 R4：后台批次应跑到终态（completed/failed/interrupted），实际 ${summary.status}（poll 上限 15 分钟）`,
        );

        // ④ 形状：全局单 done
        assert.equal(
          step.sseEvents.filter((e) => e.type === "done").length,
          1,
          "M13 R4：同一 turn 全局只有 1 个 done",
        );
        });
      } catch (err) {
        if (err instanceof SkipCaseError) {
          t.skip(err.message);
          return;
        }
        throw err;
      }
    },
  );
});
