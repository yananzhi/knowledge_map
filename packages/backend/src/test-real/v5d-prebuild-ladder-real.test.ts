/**
 * v5d-prebuild-ladder-real.test.ts — 预构建出题契约的**真机验证**（真实 LLM，不用 mock）。
 *
 * 验证本次两个修复在真实链路上确实生效（mock 层已锁，本次验的是「模型真的听话吗」）：
 *   Bug A  预构建只建 intro + quiz，exercise 任务被跳过；quiz 页走**页内四档梯度**。
 *   Bug B  page-gen 建页的 node_type 由框架从 spec 强制 —— 模型漏传/传错都应落成 page:quiz。
 *
 * 现场事故对照（DEV 2026-10-05）：
 *   · `prebuild-muv20vjl-zyuoaj` 4 个题页 → node_type 全是 page:intro（模型漏传）
 *   · `batch-16580_8wi457` 6 个 exercise 页 → node_type 全是 page:quiz（模型传错）
 *   · 练习页难度被钉死 intermediate，四档只覆盖两档
 *
 * 成本：单概念（intro + quiz，exercise 仅入计划不建页）→ 2 次 page-gen + 1 次 explore 子调用。
 *   不走 runCase 录制，每次都是真调。实现变更后才重跑。
 *
 * 运行：node --import tsx --test src/test-real/v5d-prebuild-ladder-real.test.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { TestContext } from "../agents/test-context.js";
import { MapService } from "../services/map-service.js";
import { TaskBatchService } from "../services/task-batch-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { startPrebuildBatch } from "../services/learning-prebuild-service.js";
import { runOrchestrator } from "../agents/orchestrator/orchestrator.js";
import { queryBatchJob } from "../agents/orchestrator/background-batch.js";
import { getBatchControl } from "../agents/orchestrator/batch-control.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { DIFFICULTY_TIERS, DEFAULT_MIN_QUESTIONS_PER_TIER } from "../agents/skills/quiz/difficulty.js";
import type { LLMConfig } from "../services/llm/llm.js";

const TEST_DIR = path.join(process.cwd(), `data-test-v5d-real-${process.pid}`);
const SLUGS: Record<string, string> = { "分数的意义": "fraction-meaning" };

/** HTML 里数一道题（题号锚点）。 */
function countQuestions(html: string): number {
  return (html.match(/data-q-id/g) ?? []).length;
}

/**
 * 按四档分册名把 HTML 切段，逐段数题。
 * 找不到某档 → 该档计数为 0（调用方据此判定，不静默放过）。
 */
function questionsPerTier(html: string): Record<string, number> {
  const positions = DIFFICULTY_TIERS
    .map((t) => ({ tier: t, at: html.indexOf(t.pageTitle) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at);
  const out: Record<string, number> = {};
  positions.forEach((p, i) => {
    const end = i + 1 < positions.length ? positions[i + 1]!.at : html.length;
    out[p.tier.pageTitle] = countQuestions(html.slice(p.at, end));
  });
  for (const t of DIFFICULTY_TIERS) out[t.pageTitle] ??= 0;
  return out;
}

describe("预构建出题契约真机验证 (real)", () => {
  it("real: 只建 intro+quiz、node_type 正确、quiz 页内四档每档≥N 题", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) {
      console.warn("跳过：需 test-cases/test-config.json 的 real_llm 对象");
      return;
    }
    const backendLlm: LLMConfig = {
      protocol: realCfg.protocol,
      provider: realCfg.provider ?? "test",
      model: realCfg.model,
      api_key: realCfg.api_key,
      base_url: realCfg.base_url,
      proxy_url: realCfg.proxy_url,
      max_tokens: realCfg.max_tokens ?? 130000,
      // 血泪：直调 runOrchestrator 必须带 openai_store:false，否则 SDK 发 item_reference，
      // 无状态中转必 400（84742af 旧案）。
      openai_store: false,
    };

    const ctx = new TestContext(TEST_DIR);
    let passed = false;
    try {
      await ctx.initUser("u1", [{ id: "math", label: "数学" }]);
      const mapService = new MapService(TEST_DIR);
      const plans = new LearningPlanService(mapService);
      const taskService = new TaskBatchService(TEST_DIR);

      // 故意在计划里保留 exercise 任务：证明它不再建页（产品决策 2026-10-05）
      const plan = await plans.createPlan("u1", {
        goal: "学分数的意义",
        goal_concept: "分数的意义",
        overview: { purpose: "理解分数表示平均分", status: "done" },
        prerequisites: [],
        concepts: [
          {
            id: "c1", parent_id: null, concept: "分数的意义",
            mastery: "unknown", is_prerequisite: false, depends_on: [],
            status: "pending",
            tasks: [
              { task_type: "intro", target_concept: "分数的意义", status: "pending" },
              { task_type: "exercise", target_concept: "分数的意义", status: "pending" },
              { task_type: "quiz", target_concept: "分数的意义", status: "pending" },
            ],
          },
        ],
        applications: [],
        extensions: [],
        status: "active",
        reuse: false,
      });

      const started = await startPrebuildBatch(
        {
          dataDir: TEST_DIR, userId: "u1", plans, mapService, taskService,
          sessionId: "sess-v5d",
          runner: ({ batchId, userRequest }) => {
            void runOrchestrator({
              userId: "u1", dataDir: TEST_DIR, userRequest,
              parentSessionId: "sess-v5d", llmConfig: backendLlm,
              concurrency: 2,
              resumeFrom: { batchId },
            });
          },
        },
        { planId: plan.id, scope: "full", slugs: SLUGS },
      );
      console.log(`[V5D] batch=${started.batch_id} task_count=${started.task_count}`);
      assert.equal(started.task_count, 2, "intro + quiz = 2 个 spec（exercise 应被跳过）");

      // spec 层：quiz 走 ladder，且没有任何 exercise 节点
      const batch0 = await taskService.readBatch("u1", started.batch_id);
      const nodeIds = Object.values(batch0.tasks)
        .filter((t) => t.id !== batch0.rootTaskId)
        .map((t) => t.spec.inputs.nodeId as string);
      console.log(`[V5D] spec nodes: ${nodeIds.join(", ")}`);
      assert.ok(!nodeIds.some((n) => n.includes("exercise")), `不应有 exercise 页: ${nodeIds.join(",")}`);
      const quizSpec = Object.values(batch0.tasks).find(
        (t) => t.id !== batch0.rootTaskId && (t.spec.inputs.constraints as { node_type?: string })?.node_type === "page:quiz",
      );
      assert.ok(quizSpec, "应有 page:quiz 的 spec");
      assert.equal(
        (quizSpec.spec.inputs.constraints as { difficulty?: string }).difficulty,
        "ladder",
        "quiz spec 的 difficulty 应为页内梯度模式",
      );

      let summary = await queryBatchJob("u1", TEST_DIR, started.batch_id);
      for (let i = 0; i < 180 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 10_000));
        summary = await queryBatchJob("u1", TEST_DIR, started.batch_id);
      }
      console.log(`[V5D] batch=${summary.status} completed=${summary.completed} failed=${summary.failed}`);
      assert.equal(summary.status, "completed", "批次应跑完");

      // F1 教训：等 control 注销再断言+清理（终态落盘先于尾巴）
      for (let i = 0; i < 300 && getBatchControl(started.batch_id) !== null; i++) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      assert.equal(summary.failed, 0, "不应有失败任务");

      // ---------- Bug B 真机证据：node_type 由框架强制 ----------
      const introNode = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", "fraction-meaning-intro", "node.json"));
      const quizNode = await fse.readJson(path.join(TEST_DIR, "u1", "nodes", "fraction-meaning-quiz", "node.json"));
      console.log(`[V5D] node_type: intro=${introNode.node_type} quiz=${quizNode.node_type}`);
      assert.equal(introNode.node_type, "page:intro", "讲解页体裁应为 page:intro");
      assert.equal(
        quizNode.node_type, "page:quiz",
        "测验页体裁必须是 page:quiz（Bug B：模型漏传/传错都应由框架纠正）",
      );

      // ---------- Bug A 真机证据：页内四档梯度 ----------
      const quizHtml = await fse.readFile(
        path.join(TEST_DIR, "u1", "nodes", "fraction-meaning-quiz", "fraction-meaning-quiz.html"), "utf-8");
      const perTier = questionsPerTier(quizHtml);
      const total = countQuestions(quizHtml);
      console.log(`[V5D] quiz 题量=${total} 每档=${JSON.stringify(perTier)} 期望每档≥${DEFAULT_MIN_QUESTIONS_PER_TIER}`);
      console.log(`[V5D] quiz 页大小=${(quizHtml.length / 1024).toFixed(1)}KB`);

      assert.ok(
        DIFFICULTY_TIERS.every((t) => (perTier[t.pageTitle] ?? 0) > 0),
        `四档分册标题都应出现在页面上，实际分段: ${JSON.stringify(perTier)}`,
      );
      const tooFew = DIFFICULTY_TIERS.filter((t) => (perTier[t.pageTitle] ?? 0) < DEFAULT_MIN_QUESTIONS_PER_TIER);
      assert.deepEqual(
        tooFew.map((t) => `${t.pageTitle}=${perTier[t.pageTitle]}`), [],
        `每档题量不足 ${DEFAULT_MIN_QUESTIONS_PER_TIER} 的档位（若模型确实撑不住，改 DEFAULT_MIN_QUESTIONS_PER_TIER）`,
      );

      passed = true;
    } finally {
      if (passed) await removeDirWithRetry(TEST_DIR);
      else console.log(`[V5D] 现场保留（失败取证）: ${TEST_DIR}`);
    }
  });
});
