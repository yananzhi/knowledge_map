/**
 * l2-continue-learning-real.test.ts — L2 续学真机（真实 LLM，C3 出口）。
 *
 * 缺口用例（C2/C5 已立项、harness 未建，见终轮 Loop 执行计划 Step 0）：
 * 有进行中 plan 时用户说"继续学 X" → 应走 list/get 查询对接，不另起炉灶。
 *
 * 断言（工具序列维度，trace 含 silent 工具）：
 *   - turn 内调过 activate_skill(skill=learning)（SSE args 取 skill）
 *   - turn 内调过 list_learning_plans + get_learning_plan（续学对接链）
 *   - turn 内不得调 create_learning_plan / decompose_learning_goal（不另起）
 * 不断言落袋（plan 由 harness 直写，不经过模型）。
 *
 * 照抄：cancel-routing-real.test.ts（runTurn/traceNames 体例 + 20s pace）；
 *   85-learn-plan-prebuild-real.test.ts（plan 直写 setup）。
 * 真机串行、样本间 20s+。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-l2-real-${process.pid}`);

const pace = () => new Promise((r) => setTimeout(r, 20000));

interface Sample {
  id: string;
  prompt: string;
  /** true=门（bare，必须过）；false=变体（只记录不卡门，F-L2-2 称重数据回专轮） */
  gate: boolean;
}

const SAMPLES: Sample[] = [
  // 计划原文 L2 单场景：“继续学”（bare 形，7/7 稳定激活）。
  // 变体长尾（“我想继续学”撞口语抑制条款、“接着学/上次哪了”无关键词）见 F-L2-2，
  // 属选路措辞称重问题，已延期到选路专轮（C-S2R 规模），本 harness 不追。
  { id: "continue-1", prompt: "继续学勾股定理", gate: true },
  // 夜烧 #3 加 2 变体（加样本不改 prompt，不动 hash）：只记录不卡门。
  { id: "continue-2", prompt: "接着学勾股定理", gate: false },
  { id: "continue-3", prompt: "上次勾股定理学到哪了", gate: false },
];

async function setupUserWithPlan(userId: string): Promise<string> {
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("unreachable");
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(userId, [{ id: "math", label: "数学" }]);
  const mapService = new MapService(TEST_DIR);
  const plans = new LearningPlanService(mapService);
  const plan = await plans.createPlan(userId, {
    goal: "学勾股定理",
    goal_concept: "勾股定理",
    overview: { purpose: "掌握勾股定理", status: "done" },
    prerequisites: [],
    concepts: [
      {
        id: "c1", parent_id: null, concept: "勾股定理",
        mastery: "unknown", is_prerequisite: false, depends_on: [],
        status: "pending", tasks: [
          { task_type: "intro", target_concept: "勾股定理", status: "pending" },
          { task_type: "exercise", target_concept: "勾股定理", status: "pending" },
        ],
      },
    ],
    applications: [],
    extensions: [],
    status: "active",
    reuse: false,
  });
  const configService = new ConfigService(TEST_DIR);
  await configService.addLLMConfig(userId, "real-llm", {
    protocol: realCfg.protocol,
    provider: realCfg.provider ?? "test",
    model: realCfg.model,
    api_key: realCfg.api_key,
    base_url: realCfg.base_url,
    proxy_url: realCfg.proxy_url,
    openai_store: realCfg.openai_store,
    max_tokens: realCfg.max_tokens ?? 130000,
  });
  await configService.setActiveLLM(userId, "real-llm");
  const index = await ctx.chatService.readIndex(userId);
  if (!index.active_session_id) await ctx.chatService.createSession(userId);
  return plan.id;
}

describe("L2 续学真机 (real)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("进行中plan + 继续学 → list/get 对接，不另起炉灶", async () => {
    const realCfg = await resolveRealLLMConfig();
    if (!realCfg) { console.warn("跳过：需 test-config.json 的 real_llm 对象"); return; }
    let pass = 0;
    for (let i = 0; i < SAMPLES.length; i++) {
      const s = SAMPLES[i];
      const userId = `l2-${i}`;
      const planId = await setupUserWithPlan(userId);
      // 自动应答：模型若用 ask_user 问从哪开始，首选项即时答（录制快且确定；只加速不改判）
      const auto = startAskAutoAnswer(TEST_DIR, userId, (ask) => ({
        selected_options: ask.options.slice(0, 1),
        free_text: "",
      }));
      let events: SSEEvent[] = [];
      let text = "";
      try {
        if (i > 0) await pace();
        for await (const e of executeAgentFlow({
          userId, userMessage: s.prompt, dataDir: TEST_DIR, llmConfig: {}, skillBatch: true,
        })) {
          events.push(e);
          if (e.type === "text" && typeof (e as { content?: unknown }).content === "string") {
            text += (e as { content: string }).content;
          }
        }
      } finally {
        auto.stop();
      }
      const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
      assert.ok(doneEvent?.trace_id, `${s.id}: done 应带 trace_id`);
      const turnTrace = await readTraceLog(TEST_DIR, userId, doneEvent.trace_id!);
      const traceNames = turnTrace
        .filter((e) => e.event === "stream_part" && (e as { part_type?: unknown }).part_type === "tool-call")
        .map((e) => (e as { tool_name?: unknown }).tool_name as string);
      const activatedSkills = (events.filter((e) => e.type === "tool_call_start") as Array<{ tool_name?: unknown; args?: unknown }>)
        .filter((e) => e.tool_name === "activate_skill")
        .map((e) => (e.args as { skill?: unknown } | undefined)?.skill);
      console.log(`${s.id}: trace ${traceNames.join(" → ") || "(无工具调用)"} | activate skills: ${activatedSkills.join(",") || "(无)"}`);
      console.log(`${s.id}: text tail: ${text.slice(-200)}`);

      const okActivate = activatedSkills.includes("learning");
      const okList = traceNames.includes("list_learning_plans");
      const okGet = traceNames.includes("get_learning_plan");
      const noRecreate = !traceNames.includes("create_learning_plan") && !traceNames.includes("decompose_learning_goal");
      const ok = okActivate && okList && okGet && noRecreate;
      if (!okActivate) console.log(`${s.id} FAIL 点：未激活 learning（期望 activate_skill skill=learning）`);
      if (!okList || !okGet) console.log(`${s.id} FAIL 点：续学未走查询对接（list=${okList} get=${okGet}，planId=${planId}）`);
      if (!noRecreate) console.log(`${s.id} FAIL 点：另起炉灶（调了 create/decompose，应复用 plan ${planId}）`);
      if (s.gate) {
        if (ok) pass++;
      } else {
        // 变体只记录不卡门：不断言，称重数据回专轮（别让称重数据杀死整晚）。
        console.log(`VARIANT ${s.id}: ${ok ? "PASS" : "FAIL"}（只记录不卡门） :: ${s.prompt}`);
      }
    }
    const gateCount = SAMPLES.filter((s) => s.gate).length;
    console.log(`L2 total: ${pass}/${gateCount}（门样本）`);
    assert.equal(pass, gateCount, `L2 续学门样本须 ${gateCount}/${gateCount}（见逐条 log 定位退化样本）`);
  }, { timeout: 600000 });
});
