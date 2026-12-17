/**
 * m6-trigger-batch-real.test.ts — M6 真机哨 TC-M6-R（设计 §2 L-real / §6 TC-M6-R）。
 *
 * 输入取设计 §2 的 T-batch 原话（与 mock 门同一句，逐字锁在 case.json）：三主题 + 明确批量，
 * 双条件命中 batch，无计划上下文 learning 不抢。
 *
 * 装配：生产 OFF 形态（run1/run2 由 agent-flow 直注册的三 TS 常量 Skill 驱动），
 * `skillBatch` 走 runRealCase 默认 true——即 42-skill-batch-flow-real.test.ts 的同一条
 * 直调 `executeAgentFlow` + `skillBatch: true` 链路（见 _runner/run-case.ts 的 record/replay 分支）。
 * 走框架而非手写直调，是为了让录制/回放/跳过四态与 `recorded-responses.json` 写入
 * 完全由测试框架保证（`_record-all.ts` 亦按 `{caseId}-real.test.ts` + `case.json` 发现用例）。
 *
 * 断言（模糊口径，禁固定全工具序列，照 42 号）：
 *   activate_skill 出现过 / start_batch 出现过 / 全局只有 1 个 done / assistant 消息 2 条 /
 *   后台批次终态 completed（poll 上限 25 分钟 = 150 × 10s）。
 *
 * 录制/回放（realMode 四态；默认 only-cached——设计 §2「test-real 默认 only-cached」）：
 *   TEST_REAL_MODE=force-real-and-record → 真机；runCase 无抛错即写
 *                                          test-cases/m6-trigger-batch/recorded-responses.json
 *   force-real                            → 真机不录
 *   mixed-cache-test                      → 有录制回放；无录制真机 + 录
 *   only-cached（默认）                   → 有录制回放；无录制 → SkipCaseError → skip（0 token）
 *
 * 运行：
 *   录制：TEST_REAL_MODE=force-real-and-record node --import tsx --test src/test-real/m6-trigger-batch-real.test.ts
 *   回放：node --import tsx --test src/test-real/m6-trigger-batch-real.test.ts        （默认 only-cached，0 token）
 *
 * 已知边界（回放口径）：录制只覆盖 run1/run2 路由段；后台 batch 的 planner/sub 走磁盘
 * `real-llm` 配置（`RunCaseOptions.skillBatch` 只有布尔槽位，无 planner/sub override 槽位），
 * 因此 only-cached 回放不是端到端 0 token——修复需给 `_runner` 加 override 槽位（不在本用例范围）。
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { SSEEvent } from "../agents/agent-flow.js";
import { runRealCaseAndSaveOnPass, SkipCaseError, isBatchNotifyMessage } from "./_helpers.js";
import type { RealMode } from "./_helpers.js";
import type { CaseResult } from "../test-cases/_runner/run-case.js";
import { loadTestConfig } from "../test-cases/_runner/test-config.js";
import { ChatService } from "../services/chat-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";

const CASE_ID = "m6-trigger-batch";

/** 「真机跑完/60 分钟」足以覆盖 3 页 batch：poll 360 次 × 10s（2026-10-09：15 分钟不够；2026-10-10：27 分钟实测，25 分钟不够，S11 冒烟；用户定案：直接给 1 小时，计时方差另案，不归因快照）。 */
const BATCH_POLL_MAX = 360;
const BATCH_POLL_INTERVAL_MS = 10_000;

/** 设计 §2：max_tokens ≥ 4096（推理模型思考阶段不得吃光预算）。 */
const MIN_MAX_TOKENS = 4096;

/** 只取 SSE 事件名序列，用于诊断日志（不做固定序列断言）。 */
function toolStartsOf(events: SSEEvent[]): unknown[] {
  return events
    .filter((e) => e.type === "tool_call_start")
    .map((e) => (e as { tool_name?: unknown }).tool_name);
}

describe("M6 真机哨 TC-M6-R：T-batch 触发批量链路 (real)", () => {
  // 选项须在前（node:test 的 (name, options, fn) 形态才是有效签名）：
  // 60 分钟 batch poll + turn 本身耗时，留 70 分钟上限防真机无限重试挂死。
  it("real: T-batch 原话 → activate_skill + start_batch → 后台 completed（模糊断言）", { timeout: 4_200_000 }, async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "only-cached") as RealMode;

    try {
      await runRealCaseAndSaveOnPass(CASE_ID, { realMode }, async (result) => {

      // 设计 §2：真机跑才校验 max_tokens（回放无 LLM 调用）。
      if (realMode === "force-real" || realMode === "force-real-and-record") {
        const realLlm = (await loadTestConfig())?.real_llm;
        const direct = realLlm && typeof realLlm === "object" ? realLlm : null;
        const maxTokens = direct?.max_tokens;
        console.log(`[m6] real_llm model=${direct?.model ?? "?"} max_tokens=${maxTokens ?? "(未设→默认)"}`);
        assert.ok(
          maxTokens === undefined || maxTokens >= MIN_MAX_TOKENS,
          `设计 §2：max_tokens 应 ≥ ${MIN_MAX_TOKENS}，实际 ${String(maxTokens)}`,
        );
      }

      const step = result.steps[0];
      const events = step.sseEvents;
      const toolStarts = toolStartsOf(events);
      console.log(`[m6] (${realMode}) tool sequence: ${toolStarts.join(" → ") || "(无工具)"}`);
      console.log(`[m6] assistant text tail: ${step.aiText.slice(-300)}`);

      // ---- 分类断言：只看"出现过"，不锁全序列 ----
      assert.ok(toolStarts.includes("activate_skill"), "TC-M6-R：run1 应激活 Skill（activate_skill 出现过）");
      assert.ok(toolStarts.includes("start_batch"), "TC-M6-R：run2 应启动后台批量任务（start_batch 出现过）");

      // ---- 全局单 done ----
      assert.equal(
        events.filter((e) => e.type === "done").length,
        1,
        "TC-M6-R：全局只有 1 个 done",
      );

      // ---- assistant 消息 2 条（run1 接单 + run2 交接；M8 通知消息剔除）----
      const history = await new ChatService(result.dataDir).readHistory(result.userId);
      assert.equal(history.filter((m) => m.role === "user").length, 1);
      assert.equal(history.filter((m) => m.role === "assistant" && !isBatchNotifyMessage(m)).length, 2, "TC-M6-R：assistant 消息 2 条");

      // ---- 后台批次终态：completed（poll 上限 25 分钟）----
      const batches = await new TaskBatchService(result.dataDir).listBatches(result.userId);
      assert.ok(batches.length >= 1, "TC-M6-R：start_batch 应落盘至少 1 个后台批次");
      if (batches.length > 1) {
        // 模糊口径：多批次不判红（含被拒后重试），只记下来供排查。
        console.warn(`[m6] 后台批次 ${batches.length} 个（模糊口径不判红）：${batches.join(", ")}`);
      }
      const batchId = batches[batches.length - 1];

      let summary = await queryBatchJob(result.userId, result.dataDir, batchId);
      for (
        let i = 0;
        i < BATCH_POLL_MAX && summary.status !== "completed" && summary.status !== "failed";
        i++
      ) {
        await new Promise((r) => setTimeout(r, BATCH_POLL_INTERVAL_MS));
        summary = await queryBatchJob(result.userId, result.dataDir, batchId);
      }
      console.log(
        `[m6] batch ${batchId}: status=${summary.status} total=${summary.total} ` +
        `ok=${summary.completed} fail=${summary.failed} interrupted=${summary.interrupted}`,
      );
      assert.equal(summary.status, "completed", "TC-M6-R：后台批次终态应为 completed（poll 上限 25 分钟）");
      });
    } catch (err) {
      // only-cached（默认）：无录制或 prompt_hash 失配 → 框架抛 SkipCaseError，0 token 跳过。
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
