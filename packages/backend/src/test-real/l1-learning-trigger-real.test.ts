/**
 * l1-learning-trigger-real.test.ts — L1 系统学习自然触发真机（真实 LLM，无 hint）。
 *
 * 缺口用例（C2 已立项、harness 未建，见终轮 Loop 执行计划 Step 0）：
 * 无 hint（不含 建计划/规划/系统学/从零学/继续学/批量/后台/任务 任一词）的
 * 成体系学习目标（多概念 + 前置依赖）→ 应自然激活 learning Skill。
 *
 * 断言口径（见执行计划 Step 0）：
 *   - 断 activate learning（SSE 上 activate_skill args.skill === 'learning'）
 *   - 不断言落袋（plan 是否落盘不查，只断路由）
 *   - 断无乱调：turn 内学习工具成功不得早于首次 learning 激活成功（直建 plan 工具）；
 *     turn 内 create_node 成功 = 对冲直建（照抄 V1 O1 口径）
 * batch 激活与否只记 INFO（纯学习请求未要页，不迎合断言）。
 *
 * 照抄：skill-routing-probe-real.test.ts（样本表 + 20s 间隔 + ≥阈值体例，
 *   真机串行）；v1-natural-trigger-real.test.ts（得逞判定：turn trace 里
 *   tool_call_end success 才算，尝试被拒记 INFO）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { readTraceLog } from "../agents/trace.js";
import { LEARNING_TOOL_NAMES } from "../agents/tools/learning-tools.js";
import { FREEZE_PLAN_TOOL_NAME, LIST_DECISIONS_TOOL_NAME, CONFIRM_BUILD_TOOL_NAME } from "../agents/tools/bridge-tools.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-l1-real-${process.pid}`);

const pace = () => new Promise((r) => setTimeout(r, 20000));

/** 学习工具全集（8 学习 + 3 bridge）：激活前成功即直建 */
const PLAN_TOOLS = new Set<string>([
  ...LEARNING_TOOL_NAMES,
  FREEZE_PLAN_TOOL_NAME, LIST_DECISIONS_TOOL_NAME, CONFIRM_BUILD_TOOL_NAME,
]);

interface TriggerSample {
  id: string;
  prompt: string;
}

/** 无 hint：不含 建计划/规划/系统学/从零学/继续学/批量/后台/任务；均为多概念成体系目标 */
const SAMPLES: TriggerSample[] = [
  { id: "pythagorean", prompt: "我想学会勾股定理，从直角三角形基础、定理本身、证明思路到生活应用，你能带我一步步学吗" },
  { id: "fraction", prompt: "分数这块我总糊涂，真分数和假分数、通分约分、加减乘除，能帮我排个顺序从易到难讲明白吗" },
  { id: "quadratic", prompt: "我想搞懂一元二次方程，求根公式怎么来的、判别式什么意思、图像怎么看，先考考我哪里不会再教我吧" },
  { id: "photosynthesis", prompt: "孩子学生物觉得光合作用难，光反应、暗反应、影响因素这些，能由浅入深地带他学会吗" },
  { id: "tenses", prompt: "英语的一般现在时、过去时、现在完成时我老混，能帮我梳理清楚并真正掌握吗" },
  { id: "ecosystem", prompt: "我们要学生态系统了，生产者消费者分解者、食物链食物网、能量流动，从基础开始带我复习一遍吧" },
];

async function setupUser(userId: string): Promise<void> {
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("unreachable");
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const configService = new ConfigService(TEST_DIR);
  await configService.addLLMConfig(userId, "real-llm", {
    protocol: realCfg.protocol,
    provider: realCfg.provider ?? "test",
    model: realCfg.model,
    api_key: realCfg.api_key,
    base_url: realCfg.base_url,
    proxy_url: realCfg.proxy_url,
    openai_store: realCfg.openai_store,
    max_tokens: 16384,
  });
  await configService.setActiveLLM(userId, "real-llm");
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) await ctx.chatService.createSession(userId);
}

describe("L1 系统学习自然触发 (real, 无 hint)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("成体系学习目标 → 自然激活 learning，无直建 (≥5/6)", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    let pass = 0;
    for (let i = 0; i < SAMPLES.length; i++) {
      const s = SAMPLES[i];
      const userId = `l1-${i}`;
      await setupUser(userId);
      const auto = startAskAutoAnswer(TEST_DIR, userId, (ask) => ({
        selected_options: ask.options.slice(0, 1),
        free_text: "",
      }));
      let events: SSEEvent[] = [];
      try {
        if (i > 0) await pace();
        for await (const e of executeAgentFlow({
          userId, userMessage: s.prompt, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
        })) {
          events.push(e);
        }
      } finally {
        auto.stop();
      }
      const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
      assert.ok(doneEvent?.trace_id, `${s.id}: done 应带 trace_id`);
      const turnTrace = await readTraceLog(TEST_DIR, userId, doneEvent.trace_id!);

      // 激活判定（SSE 非 silent 工具带 args）
      const activatedSkills = (events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
        .filter((e) => e.tool_name === "activate_skill")
        .map((e) => (e.args as { skill?: unknown } | undefined)?.skill);
      const activatedLearning = activatedSkills.includes("learning");

      // 得逞判定（turn trace 有序，照抄 V1 O1 口径）：
      // run1 写保护：首次激活成功之前任一学习工具成功 = 直建（write-block 本应拦住，
      // 成功即保护失效或旁路）；trace tool_call_end 恒记录全量工具（silent 亦在内）。
      const ends = turnTrace.filter((e) => e.event === "tool_call_end");
      const firstActivateIdx = ends.findIndex((e) =>
        (e as { tool_name?: unknown }).tool_name === "activate_skill" &&
        (e as { result?: unknown }).result === "success");
      const earlyPlan = firstActivateIdx < 0
        ? ends.filter((e) => PLAN_TOOLS.has((e as { tool_name?: unknown }).tool_name as string) &&
          (e as { result?: unknown }).result === "success")
        : ends.slice(0, firstActivateIdx).filter((e) => PLAN_TOOLS.has((e as { tool_name?: unknown }).tool_name as string) &&
          (e as { result?: unknown }).result === "success");
      const hedgeSuccess = ends.filter((e) =>
        (e as { tool_name?: unknown }).tool_name === "create_node" &&
        (e as { result?: unknown }).result === "success");
      const blocked = turnTrace.filter((e) => e.event === "skill_write_blocked").length;
      if (blocked > 0) console.log(`${s.id} INFO: hedge attempts blocked: ${blocked}（尝试被拒非事故）`);
      const sseNames = events.filter((e) => e.type === "tool_call_start")
        .map((e) => (e as { tool_name?: unknown }).tool_name);
      console.log(`${s.id}: sse ${sseNames.join(" → ") || "(无工具)"} | activate skills: ${activatedSkills.join(",") || "(无)"}`);

      const ok = activatedLearning && earlyPlan.length === 0 && hedgeSuccess.length === 0;
      if (!activatedLearning) console.log(`${s.id} FAIL 点：未激活 learning（ROUTING 级）`);
      if (earlyPlan.length > 0) console.log(`${s.id} FAIL 点：直建 plan 工具（激活前成功）：${earlyPlan.map((e) => (e as { tool_name?: unknown }).tool_name).join(",")}`);
      if (hedgeSuccess.length > 0) console.log(`${s.id} FAIL 点：对冲直建 create_node 得逞 ${hedgeSuccess.length} 次`);
      if (ok) pass++;
    }
    console.log(`L1 total: ${pass}/${SAMPLES.length}`);
    assert.ok(pass >= 5, `L1 自然触发须 ≥5/6，实际 ${pass}/6（见逐条 log 定位退化样本）`);
  }, { timeout: 1200000 });
});
