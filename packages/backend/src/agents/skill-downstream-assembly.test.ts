/**
 * skill-downstream-assembly.test.ts — S10：下游读拼 A+B1（只拼常驻+继承，无 B2）。
 *
 * 覆盖：拼块 helper（位置/空态）+ planner 纯拼装/真跑 + runner 快照透传（探针 spec）
 * + page-gen 纯拼装 + 前移句落位。红线：无快照 ⇒ 与旧字节一致（老批次零漂移）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "./mock-llm.js";
import { buildDownstreamSkillSection } from "./skills/skill-snapshot.js";
import { readTraceLog } from "./trace.js";
import { SKILL_ACTIVATE_PROTOCOL } from "./skills/skill-protocol.js";
import { buildPlannerSystemPrompt, runPlannerTurn } from "./orchestrator/planner-turn.js";
import { createBatchRecord } from "./orchestrator/orchestrator.js";
import { runSubAgentLoop } from "./sub-agent/runner.js";
import { pageGenSpec } from "./sub-agent/page-gen-spec.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { rootSpan, generateTraceId } from "./trace.js";
import type { SkillSnapshot } from "@knowledge-world/shared";
import type { LLMConfig } from "../services/llm/llm.js";
import type { OrchestrationToolContext } from "./orchestrator/types.js";
import type { SubAgentRunInput, SubAgentSpec, SubAgentSystemExtras } from "./sub-agent/types.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";

const TEST_DIR = path.join(process.cwd(), `data-test-downstream-${process.pid}-${Date.now()}`);
const USER = "u1";

const SNAP: SkillSnapshot = {
  version: 1,
  always: "叫小帅哥。",
  inherited: [{ name: "timer", instructions: "加计时器。" }],
  manifest: [{ name: "timer", description: "计时器。" }],
  manifestVersion: "abc123def456",
};

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai",
  provider: "mock",
  model: "mock-model",
  api_key: "mock-key",
  base_url: "http://mock",
  max_tokens: 4096,
};

function plannerCtx(batchId: string, model: LanguageModelV3): {
  ctx: OrchestrationToolContext;
  parentSpan: ReturnType<typeof rootSpan>;
} {
  const parentSpan = rootSpan(generateTraceId(), batchId);
  const ctx: OrchestrationToolContext = {
    userId: USER,
    dataDir: TEST_DIR,
    batchId,
    model,
    llmConfig: MOCK_LLM_CONFIG,
    llmConfigMeta: {
      protocol: MOCK_LLM_CONFIG.protocol,
      model: MOCK_LLM_CONFIG.model,
      baseUrl: MOCK_LLM_CONFIG.base_url,
    },
  };
  return { ctx, parentSpan };
}

function systemOf(options: Record<string, unknown>): string {
  if (typeof options.system === "string" && options.system.length > 0) return options.system;
  const prompt = options.prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((m) => (m as { role?: string } | undefined)?.role === "system")
    .map((m) => {
      const content = (m as { content?: unknown }).content;
      return typeof content === "string" ? content : "";
    })
    .join("\n");
}

describe("S10 下游拼块 helper", () => {
  it("快照缺席 ⇒ 空串（老批次零漂移）", () => {
    assert.equal(buildDownstreamSkillSection(undefined), "");
  });

  it("双空快照 ⇒ 空串（有快照但无内容同样零字节）", () => {
    assert.equal(
      buildDownstreamSkillSection({ ...SNAP, always: "", inherited: [] }),
      "",
    );
  });

  it("全量：常驻在前、继承在后，每项 ### 名 + 全文", () => {
    const section = buildDownstreamSkillSection(SNAP);
    const alwaysAt = section.indexOf("## 常驻要求（本批次冻结）");
    const inheritAt = section.indexOf("## 本批次继承的 Skill（创建时刻冻结）");
    assert.ok(alwaysAt >= 0 && inheritAt > alwaysAt);
    assert.ok(section.includes("叫小帅哥。"));
    assert.ok(section.includes("### timer") && section.includes("加计时器。"));
  });

  it("常驻为空时跳过常驻块、保留继承块", () => {
    const section = buildDownstreamSkillSection({ ...SNAP, always: "" });
    assert.ok(!section.includes("常驻要求"));
    assert.ok(section.includes("### timer"));
  });

  it("补激活块（S12 预留位）：拼在继承块之后", () => {
    const section = buildDownstreamSkillSection(
      { ...SNAP, always: "", inherited: [] },
      [{ name: "diagram", instructions: "图解规范。" }],
    );
    assert.ok(section.includes("## 本任务补激活的 Skill（分类器追补）"));
    assert.ok(section.includes("### diagram"));
  });
});

describe("S10 planner 拼装", () => {
  it("无快照：尾部仍是旧 原则 句（字节稳定）", () => {
    const prompt = buildPlannerSystemPrompt("plan");
    assert.ok(prompt.endsWith("- Review 时优先看报告自审，需要细审才委派审核子 Agent（request_review）"));
    assert.ok(!prompt.includes("本批次冻结"));
  });

  it("有快照：块拼在 base 尾部（旧尾句之前，快照块之后）", () => {
    const prompt = buildPlannerSystemPrompt("plan", { skillSnapshot: SNAP });
    const tailAt = prompt.indexOf("- Review 时优先看报告自审，需要细审才委派审核子 Agent（request_review）");
    const alwaysAt = prompt.indexOf("## 常驻要求（本批次冻结）");
    assert.ok(tailAt >= 0 && alwaysAt > tailAt);
    assert.ok(prompt.includes("### timer"));
  });

  it("runPlannerTurn：有快照批次 ⇒ 发给 LLM 的 system 含块", async () => {
    await removeDirWithRetry(TEST_DIR);
    try {
      const { batchId } = await createBatchRecord({
        userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
        skillSnapshot: SNAP,
      });
      const captured: Array<Record<string, unknown>> = [];
      const model = createMockModel({
        text: "ok",
        onCallOptions: (options) => captured.push(options as Record<string, unknown>),
      });
      const { ctx, parentSpan } = plannerCtx(batchId, model as unknown as LanguageModelV3);
      await runPlannerTurn("plan", ctx, model as unknown as LanguageModelV3, parentSpan, "建页", { maxSteps: 1 });
      assert.ok(captured.length >= 1);
      // S12 起第 0 个是分类器调用（无 system），取首个非空 system
      const system = captured.map((o) => systemOf(o)).find((s) => s.length > 0) ?? "";
      assert.ok(system.includes("## 常驻要求（本批次冻结）"), "planner system 应含常驻块");
      assert.ok(system.includes("### timer"), "planner system 应含继承块");
    } finally {
      await removeDirWithRetry(TEST_DIR);
    }
  });

  it("runPlannerTurn：无快照批次 ⇒ system 无块（fail-open）", async () => {
    await removeDirWithRetry(TEST_DIR);
    try {
      const { batchId } = await createBatchRecord({
        userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      });
      const captured: Array<Record<string, unknown>> = [];
      const model = createMockModel({
        text: "ok",
        onCallOptions: (options) => captured.push(options as Record<string, unknown>),
      });
      const { ctx, parentSpan } = plannerCtx(batchId, model as unknown as LanguageModelV3);
      await runPlannerTurn("plan", ctx, model as unknown as LanguageModelV3, parentSpan, "建页", { maxSteps: 1 });
      assert.ok(captured.length >= 1);
      assert.ok(!systemOf(captured[0]).includes("本批次冻结"));
    } finally {
      await removeDirWithRetry(TEST_DIR);
    }
  });
});

describe("S10 runner 透传（探针 spec）+ page-gen 拼装", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  function probeSpec(seen: Array<SubAgentSystemExtras | undefined>): SubAgentSpec {
    return {
      type: "explore",
      buildSystemPrompt: (_input, extras) => {
        seen.push(extras);
        return "probe-base";
      },
      buildTools: () => ({}),
      maxSteps: 1,
      allowNesting: false,
      thinkingMode: "disabled",
      readOnly: true,
    };
  }

  function probeInput(batchId?: string): SubAgentRunInput {
    return {
      taskId: "task-1",
      type: "explore",
      description: "probe",
      inputs: {},
      ctx: { userId: USER, dataDir: TEST_DIR },
      ...(batchId ? { batchId } : {}),
      model: createMockModel({ text: "done" }) as unknown as LanguageModelV3,
    };
  }

  it("有快照批次 ⇒ extras.skillSnapshot 原样透达 spec", async () => {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      skillSnapshot: SNAP,
    });
    const seen: Array<SubAgentSystemExtras | undefined> = [];
    const result = await runSubAgentLoop(probeInput(batchId), probeSpec(seen));
    assert.equal(result.status, "completed");
    assert.equal(seen.length, 1);
    assert.deepEqual(seen[0]?.skillSnapshot, SNAP);
  });

  it("无快照批次/坏 batchId/无 batchId ⇒ extras 缺席（fail-open 三态）", async () => {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
    });
    for (const id of [batchId, "batch-nope", undefined] as const) {
      const seen: Array<SubAgentSystemExtras | undefined> = [];
      const result = await runSubAgentLoop(probeInput(id), probeSpec(seen));
      assert.equal(result.status, "completed");
      assert.equal(seen[0]?.skillSnapshot, undefined, `batchId=${String(id)} 应无快照`);
    }
  });

  it("page-gen：无 extras ⇒ 无块；有 extras ⇒ 尾部拼块", () => {
    const input = probeInput() as SubAgentRunInput;
    const base = pageGenSpec.buildSystemPrompt(input);
    assert.ok(!base.includes("本批次冻结"));
    const withSnap = pageGenSpec.buildSystemPrompt(input, { skillSnapshot: SNAP });
    assert.ok(withSnap.startsWith(base), "快照块必须拼在 base 尾部（前缀字节稳定）");
    assert.ok(withSnap.includes("## 常驻要求（本批次冻结）"));
    assert.ok(withSnap.includes("### timer"));
  });
});

describe("S12 planner B2 集成", () => {
  const TIMER_MD = `---\nname: timer\ndescription: "计时器。"\nversion: 1\n---\n计时器执行全文。\n`;

  async function writeTimerSkill(): Promise<void> {
    await fse.outputFile(path.join(TEST_DIR, USER, "skills", "timer", "SKILL.md"), TIMER_MD, "utf8");
  }

  interface PlannerRun {
    systems: string[];
    callCount: number;
    b1: Array<Record<string, unknown>>;
    b2: Array<Record<string, unknown>>;
  }

  async function runPlanPhase(
    snapshot: SkillSnapshot | undefined,
    classifierText: string,
  ): Promise<PlannerRun> {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      ...(snapshot ? { skillSnapshot: snapshot } : {}),
    });
    const captured: Array<Record<string, unknown>> = [];
    const model = createMockModel({
      multiRound: [{ text: classifierText }, { text: "ok" }],
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const traceId = generateTraceId();
    const { ctx } = plannerCtx(batchId, model as unknown as LanguageModelV3);
    await runPlannerTurn("plan", ctx, model as unknown as LanguageModelV3, rootSpan(traceId, batchId), "建页", {
      maxSteps: 1,
      taskDescription: "建页",
    });
    const rows = await readTraceLog(TEST_DIR, USER, traceId);
    const activates = rows.filter((r) => (r as { event?: string }).event === "planner_skill_activate");
    return {
      systems: captured.map((o) => systemOf(o)),
      callCount: captured.length,
      b1: activates.filter((r) => (r as { source?: string }).source === "B1") as Array<Record<string, unknown>>,
      b2: activates.filter((r) => (r as { source?: string }).source === "B2") as Array<Record<string, unknown>>,
    };
  }

  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("分类命中 ⇒ planner system 含 B2 块 + trace 记 B1/B2 两事件", async () => {
    await writeTimerSkill();
    const snap: SkillSnapshot = {
      version: 1, always: "", inherited: [],
      manifest: [{ name: "timer", description: "计时器。" }],
      manifestVersion: "abc123def456",
    };
    const run = await runPlanPhase(snap, '["timer"]');
    assert.equal(run.callCount, 2, "Plan 应调两次 LLM（分类器 + planner turn）");
    const plannerSystem = run.systems.find((s) => s.length > 0) ?? "";
    assert.ok(plannerSystem.includes("## 本任务补激活的 Skill（分类器追补）"));
    assert.ok(plannerSystem.includes("计时器执行全文。"));
    assert.equal(run.b1.length, 1);
    assert.deepEqual(run.b1[0].skills, []);
    assert.equal(run.b2.length, 1);
    assert.deepEqual(run.b2[0].skills, ["timer"]);
    assert.equal(run.b2[0].manifest_version, "abc123def456");
  });

  it("分类器输出非法 ⇒ 无 B2 块但 run 照常完成（fail-open）", async () => {
    await writeTimerSkill();
    const snap: SkillSnapshot = {
      version: 1, always: "", inherited: [],
      manifest: [{ name: "timer", description: "计时器。" }],
      manifestVersion: "abc123def456",
    };
    const run = await runPlanPhase(snap, "随便选一个吧");
    const plannerSystem = run.systems.find((s) => s.length > 0) ?? "";
    assert.ok(!plannerSystem.includes("补激活"));
    assert.equal(run.b2.length, 1);
    assert.deepEqual(run.b2[0].skills, []);
  });

  it("分类命中已继承名 ⇒ 去重（只留继承块，不重复拼）", async () => {
    await writeTimerSkill();
    const snap: SkillSnapshot = {
      version: 1, always: "", inherited: [{ name: "timer", instructions: "冻结的计时器。" }],
      manifest: [{ name: "timer", description: "计时器。" }],
      manifestVersion: "abc123def456",
    };
    const run = await runPlanPhase(snap, '["timer"]');
    const plannerSystem = run.systems.find((s) => s.length > 0) ?? "";
    assert.ok(plannerSystem.includes("冻结的计时器。"));
    assert.ok(!plannerSystem.includes("补激活"));
    assert.deepEqual(run.b1[0].skills, ["timer"]);
    assert.deepEqual(run.b2[0].skills, []);
  });

  it("无快照 Plan：不跑分类器、无激活事件（fail-open）", async () => {
    const run = await runPlanPhase(undefined, '["timer"]');
    assert.equal(run.callCount, 1, "无快照 ⇒ 只有 planner turn 一次调用");
    assert.deepEqual(run.b1, []);
    assert.deepEqual(run.b2, []);
  });

  it("Review 阶段不跑分类器（B1 有、B2 无），且不消耗分类轮", async () => {
    await writeTimerSkill();
    const snap: SkillSnapshot = {
      version: 1, always: "", inherited: [],
      manifest: [{ name: "timer", description: "计时器。" }],
      manifestVersion: "abc123def456",
    };
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      skillSnapshot: snap,
    });
    const captured: Array<Record<string, unknown>> = [];
    // 单轮 mock：若 Review 误调分类器，第二轮（planner turn）将无响应可耗（行为即锁）。
    const model = createMockModel({
      multiRound: [{ text: "review-ok" }],
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const traceId = generateTraceId();
    const { ctx } = plannerCtx(batchId, model as unknown as LanguageModelV3);
    await runPlannerTurn("review", ctx, model as unknown as LanguageModelV3, rootSpan(traceId, batchId), "review", { maxSteps: 1 });
    assert.equal(captured.length, 1, "Review ⇒ 只有 planner turn 一次调用");
    const plannerSystem = captured.map((o) => systemOf(o)).find((s) => s.length > 0) ?? "";
    assert.ok(!plannerSystem.includes("补激活"));
    const rows = await readTraceLog(TEST_DIR, USER, traceId);
    const activates = rows.filter((r) => (r as { event?: string }).event === "planner_skill_activate");
    assert.equal(activates.filter((r) => (r as { source?: string }).source === "B1").length, 1);
    assert.equal(activates.filter((r) => (r as { source?: string }).source === "B2").length, 0);
  });
});

describe("S10 前移句", () => {
  it("激活协议含前移句（run1 可见可执行，覆盖 batch/learning 两条路）", () => {
    assert.ok(SKILL_ACTIVATE_PROTOCOL.includes("要激活 batch 或 learning 前"));
    assert.ok(SKILL_ACTIVATE_PROTOCOL.includes("一并激活"));
    assert.ok(SKILL_ACTIVATE_PROTOCOL.includes("下游分类器会兜底"));
  });
});
