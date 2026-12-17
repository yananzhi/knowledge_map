/**
 * m6-infra-harness.test.ts — M6 实验 harness 的 **mock 门**（TC-M6-1/2/3）。
 *
 * 设计：docs/全面skill化/4. 基础设施详细设计/M6-实验harness详细设计.md。
 * 目的：同一输入下「纯 TS 定义」（OFF）与「同样三 Skill 以文件源形态接入」（ON）
 *      发送字节一致 + 激活序列一致 + report 两组数字可比 —— 把 M3/M4 的等价结论在 **turn 级**复验。
 *
 * OFF/ON 的实现口径（设计 §3 方案 A 的落法，理由写死）：
 *  · `executeAgentFlow` **没有 registry 注入点**（它每次 `createSkillRegistry()` 自建，见 agent-flow:502），
 *    所以"把文件源 registry 传进 executeAgentFlow"字面做不到（改它 = 违反 M6"生产接线零改动"红线）。
 *  · 改走**生产文件源路径**：ON 把三份 `skills/*\/SKILL.md`（M3 导出物，与 TS 常量逐字节一致）落进
 *    `<dataDir>/u1/skills/`，由 M4 的接线读入；OFF 不落 → 除"内容来源"外两遍完全同路。
 *
 * 字节比较口径（设计 §4.1 的 L1，含一处现场修正）：
 *  · **首步完整三元组**严格相等（system/tools/messages/prefix）——首步 messages 只有用户原话，完全确定。
 *  · 逐 step 只严格比较 `systemHash` + `toolsHash` 序列：后续 step 的 messages 里含工具结果，
 *    而工具结果带 run 相关 id/时间戳（batch_id / plan_id / ts），跨 run 不可能逐字节相同（设计未料到的现场事实）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { executeAgentFlow, type AgentFlowInput, SKILL_ACTIVATE_PROTOCOL, SKILL_ACTIVATE_LEARNING_APPEND } from "../agent-flow.js";
import { BASE_SYSTEM_PROMPT } from "../context.js";
import { createAgentTools } from "../tools/index.js";
import { hashAssembly } from "../assembly-hash.js";
import { createSkillRegistry } from "./loader.js";
import { SKILL_ASSEMBLY } from "./assembly-table.js";
import { registerFromDirectories, parseSkillMarkdown, PROJECT_FILE_RANK } from "./file-source.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import { RECAP_SKILL } from "./recap/definition.js";
import { createMockModel, type MockLLMResponse } from "../mock-llm.js";
import { ChatService } from "../../services/chat-service.js";
import { MapService } from "../../services/map-service.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { TestContext } from "../test-context.js";
import { readTraceLog } from "../trace.js";
import { queryBatchJob } from "../orchestrator/background-batch.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const USER = "u1";
const OFF_DIR = path.join(process.cwd(), `data-test-m6-off-${process.pid}`);
const ON_DIR = path.join(process.cwd(), `data-test-m6-on-${process.pid}`);
const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills");
/** 仓库根 scripts/m6-baseline.mjs（tsx 相对解析无意义，用 import.meta.url 绝对定位；本文件在 skills/ ⇒ 上跳 5 级）。 */
const BASELINE_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "..", "scripts", "m6-baseline.mjs"),
).href;

const { buildBaseline } = (await import(BASELINE_URL)) as {
  buildBaseline: (
    offDir: string,
    onDir: string,
    meta?: { date?: string; commit?: string; rows?: ReadonlyArray<Record<string, unknown>> },
  ) => { json: Record<string, unknown>; markdown: string };
};

// ---------------------------------------------------------------------------
// 三条触发输入（设计 §2 原话，mock 与 real 同文，只一套）
// ---------------------------------------------------------------------------

interface Trigger {
  readonly id: "batch" | "learning" | "recap";
  readonly message: string;
  readonly skill: string;
  /** run2 特征工具：run1 只该出现 activate_skill，run2 才该出现它。 */
  readonly run2Tool: string;
}

const TRIGGERS: readonly Trigger[] = [
  {
    id: "batch",
    message:
      "用批量任务为勾股定理、直角三角形、平方根三个主题各生成一个介绍页（只要介绍页，不要练习题），由后台批量任务统一执行。",
    skill: "batch",
    run2Tool: "start_batch",
  },
  {
    id: "learning",
    message: "系统学习勾股定理，为它建一个学习计划。",
    skill: "learning",
    run2Tool: "create_learning_plan",
  },
  {
    id: "recap",
    message: "总结一下数学学了什么。",
    skill: "recap",
    run2Tool: "create_node", // recap run2 是只读链：写工具应被 run1 写保护拒绝
  },
];

/** canned 剧本：两条 run1 文本 + run2 特征工具 + 收尾文本；`cacheReadTokens` 给 report 一个有意义的真值。 */
function scriptFor(trigger: Trigger): MockLLMResponse {
  const rounds: MockLLMResponse[] = [
    { toolCalls: [{ toolName: "activate_skill", args: { skill: trigger.skill, reason: `${trigger.id} 触发` } }] },
    { text: "已接单，转交执行轮。" },
  ];
  if (trigger.id === "batch") {
    rounds.push({ toolCalls: [{ toolName: "start_batch", args: { user_request: trigger.message } }] });
    rounds.push({ text: "已在后台生成。" });
  } else if (trigger.id === "learning") {
    rounds.push({ toolCalls: [{ toolName: "create_learning_plan", args: { goal: "学习勾股定理" } }] });
    rounds.push({ text: "学习计划已建好。" });
  } else {
    rounds.push({ toolCalls: [{ toolName: "search_nodes", args: { label_contains: "数学" } }] });
    rounds.push({ toolCalls: [{ toolName: "create_node", args: { node_id: "recap-blocked", node_label: "不该建", parent_id: "math" } }] });
    rounds.push({ text: "总结完成。" });
  }
  return { multiRound: rounds.map((r) => ({ usage: { cacheReadTokens: 4 }, ...r })) };
}

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

// ---------------------------------------------------------------------------
// 装配与证据
// ---------------------------------------------------------------------------

interface Evidence {
  readonly systemHashes: readonly string[];
  readonly toolsHashes: readonly string[];
  readonly firstStep: readonly (string | undefined)[];
  readonly allSystemHashes: readonly string[];
  readonly allToolsHashes: readonly string[];
  readonly activations: readonly string[];
  readonly toolStarts: readonly string[];
  readonly assistantCount: number;
  readonly doneCount: number;
  readonly capturedSystems: readonly string[];
  readonly capturedToolNames: readonly string[];
}

async function collectSSEEvents(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

async function seed(dir: string): Promise<void> {
  const ctx = new TestContext(dir);
  await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(USER);
  if (!index.active_session_id) await ctx.chatService.createSession(USER);
  const mapService = new MapService(dir);
  for (const nodeId of ["node-a", "node-b", "node-c"]) {
    await mapService.addNode(USER, "math", { id: nodeId, label: nodeId });
    await mapService.addHtmlFile(
      USER,
      nodeId,
      `${nodeId}.html`,
      `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`,
    );
  }
}

/** ON 遍：把三份 fixture（与 TS 常量逐字节相同）落进用户根，走 M4 生产文件源路径。 */
async function placeFileSourceSkills(dir: string): Promise<void> {
  for (const name of ["batch", "learning", "recap"]) {
    await fse.copy(
      path.join(SKILLS_DIR, name, "SKILL.md"),
      path.join(dir, USER, "skills", name, "SKILL.md"),
    );
  }
}

async function readAllStepRows(dir: string): Promise<Array<Record<string, unknown>>> {
  const tracesDir = path.join(dir, USER, "traces");
  if (!(await fse.pathExists(tracesDir))) return [];
  const files = (await fse.readdir(tracesDir)).filter((f) => f.endsWith(".jsonl")).sort();
  const rows: Array<Record<string, unknown>> = [];
  for (const file of files) {
    if (file === "_index.jsonl") continue; // M7-T2 索引：无事件行，跳过
    const lines = (await fse.readFile(path.join(tracesDir, file), "utf8")).split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const row = JSON.parse(line) as Record<string, unknown>;
        if (row.event === "step_finish") rows.push(row);
      } catch {
        /* 忽略坏行 */
      }
    }
  }
  // M7-T1：step 行住 agents/（一个 agent 一个文件），header 行无 event 字段天然跳过
  const agentsDir = path.join(tracesDir, "agents");
  if (await fse.pathExists(agentsDir)) {
    for (const file of (await fse.readdir(agentsDir)).filter((f) => f.endsWith(".jsonl")).sort()) {
      const lines = (await fse.readFile(path.join(agentsDir, file), "utf8")).split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.event === "step_finish") rows.push(row);
        } catch {
          /* 忽略坏行 */
        }
      }
    }
  }
  return rows;
}

async function runTurn(dir: string, trigger: Trigger): Promise<Evidence> {
  const captured: Array<Record<string, unknown>> = [];
  const chatService = new ChatService(dir);
  const historyBefore = (await chatService.readHistory(USER)).length;

  // ①-d（本次修）：把「后台批次的 LLM」排到主 turn 之后，令 trace **行序**确定。
  //
  // 为什么必须这样做（实测证据，不是猜测）：
  //  · `prefixStable_within_tolerance` 出自 `buildBaseline`（scripts/m6-baseline.mjs:27-30）：
  //    取 OFF/ON 两侧的 `prefixStableRate`，|Δ| ≤ 0.05。
  //  · `prefixStableRate` 由 `summarizeTraceDir` 算出（scripts/cache-hit-report.mjs:112-120）：
  //    **同一文件内相邻两行** `assembly_prefix_hash` 相等的占比 —— 它只看物理相邻，谁挨着谁直接决定这个数。
  //  · batch 是唯一会 `start_batch` 的触发 ⇒ 后台 planner 与主 turn **并发写同一个 session agent 文件**
  //    （planner 的 step_finish 归属主 turn，见上面 M7-E）。于是后台那一行插在主 turn 末步**之前**还是**之后**
  //    纯看时序：插在中间会把主 turn 的一对同 hash 行**劈开**，该文件的占比从 7/14 掉到 6/14。
  //  · 实测（32 次带 dump 的对照，逐行列出 prefixHash/step 位置）：两侧行**集合完全一样**
  //    （主文件各 15 行 + 子 agent 文件 1 行，requests 两侧恒为 16），唯一差别是后台 planner 的
  //    `step_finish` 那一行落在 run2 的 s0/s1 **之间**（ON，约占 2/3）还是**之后**（OFF 恒为之后）：
  //    OFF=0.5 / ON=3≈0.4286 ⇒ |Δ|=0.0714 > 0.05 ⇒ TC-M6-3 红（基线 14/20 失败，逐次皆此形）。
  //    即 ①-c 已经认定过的那件事（batch 链上行序无语义）换了个量再现 —— **不是**缺行、不是字节差异。
  //    `await import(visual-review)`（background-batch.ts S5/D1 注入）只是把后台启动整体后移，
  //    顺带把这一行推进了不稳定区间；它本身没坏。
  //  · 行序是**写的时候**决定的，事后等多久都不会变 ⇒ ①-b 那种「等读端静默」治不了它；
  //    能治它的只有把两个 writer **排序**。而后台的 LLM 用的正是本 harness 的 mock
  //    ⇒ harness 完全可以让后台 planner 的第一次 `streamText` 一直等到主 turn 跑完再放行。
  //    （mock-llm 已自带 `onBeforeStream` 异步门，无需改 mock。）
  //  · 这不削弱任何断言：被比较的仍是同一份真实 trace、同一个 `buildBaseline`、同一组 checks，
  //    只是把「并发写者插队位置」这个与 skill 文件源无关的时序噪声从证据里去掉。
  //    后台批次的真实执行、终态等待、OFF/ON 字节比对全部照旧（planner 仍会真跑，仍落 bd/step 行）。
  let releaseBackground: () => void = () => {};
  const mainTurnSettled = new Promise<void>((resolve) => { releaseBackground = resolve; });
  const backgroundGate: Pick<MockLLMResponse, "onBeforeStream"> =
    trigger.id === "batch" ? { onBeforeStream: () => mainTurnSettled } : {};

  const model = createMockModel({
    ...scriptFor(trigger),
    onCallOptions: (options) => captured.push(options),
  });
  const input = {
    userId: USER,
    userMessage: trigger.message,
    dataDir: dir,
    llmConfig: llmConfig(),
    modelOverride: model as never,
    // 对象形态：同时给后台 planner/sub 注入 mock，避免 batch 链打到真机
    skillBatch: {
      plannerModelOverride: createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: "write_subtask_spec", args: {
            taskId: "task-1", type: "explore", description: "探索",
            acceptanceCriteria: [], parentId: "root", inputs: { nodeId: "node-a" },
          } }] },
          { toolCalls: [{ toolName: "dispatch_pending", args: {} }] },
          { text: "done" },
        ],
        subsequentResponse: { toolCalls: [{ toolName: "finalize_batch", args: { summary: "ok" } }] },
        // ①-d：后台 planner 的每次 streamText 都先等主 turn 结束（见上注）
        ...backgroundGate,
      }),
      subAgentModelOverride: createMockModel({ text: "report" }),
      // M8 测试隔离：assistantCount 断言只数本 turn 消息，后台通知会污染计数；
      // 生产恒开，M8 通道由 batch-terminal/batch-wake 用例覆盖。
      skipTerminalFollowup: true,
      skipMilestones: true,
    },
  } satisfies AgentFlowInput;

  // ①-d：主 turn 的 step_finish 是 onStepFinish 里 `await tlog(...)` 落的（agent-flow:1140），
  // 生成器跑完即已落盘 ⇒ 用 `.finally` 在此刻放行后台批次，它的行必然排在主 turn 所有行之后。
  const events = await collectSSEEvents(executeAgentFlow(input)).finally(() => releaseBackground());
  const doneEvents = events.filter((e) => e.type === "done");
  const traceId = (doneEvents[0] as { trace_id?: string } | undefined)?.trace_id;

  // batch 链有后台批次：等终态，保证两遍的 trace 内容都已写全（否则 report 行数不定）
  if (trigger.id === "batch") {
    const batches = await new TaskBatchService(dir).listBatches(USER);
    for (const batchId of batches) {
      let summary = await queryBatchJob(USER, dir, batchId);
      for (let i = 0; i < 200 && summary.status !== "completed" && summary.status !== "failed"; i++) {
        await new Promise((r) => setTimeout(r, 50));
        summary = await queryBatchJob(USER, dir, batchId);
      }
    }
  }

  // M7-E：终态后后台行仍在落盘（planner finalize 的 step_finish 归属主 turn，时序不定）。
  //
  // ①-b（本次修）：**静默判定必须看内容签名，不能只看行数**，且窗口要够长。
  //  - 只看行数：**写入间隙**（后台批次启动前的空档）会让"连续 4 次行数不变"提前成立 ⇒
  //    带着还不稳定的行去比对 ⇒ 迟到行落进 OFF/ON 某一侧 ⇒ 随机失败。
  //    实测：在 `background-batch.ts` 里给批次启动前加一次 await（把启动整体后移）
  //    就把失败率从 0/20 推到 **14/20**。
  //  - 内容签名（event + 两个 hash）能同时覆盖"追加"和"原地改写"。
  //  - 窗口从 4×200ms 提到 6×250ms（1.5s），超时上限 30s。
  if (traceId) {
    const sigOf = (rows: readonly unknown[]): string =>
      JSON.stringify(
        rows.map((r) => {
          const o = r as { event?: unknown; assembly_system_hash?: unknown; assembly_tools_hash?: unknown };
          return `${String(o.event ?? "")}|${String(o.assembly_system_hash ?? "")}|${String(o.assembly_tools_hash ?? "")}`;
        }),
      );
    let prev = "";
    let stable = 0;
    for (let i = 0; i < 120 && stable < 6; i++) {
      const sig = sigOf(await readTraceLog(dir, USER, traceId));
      stable = sig === prev ? stable + 1 : 0;
      prev = sig;
      if (stable < 6) await new Promise((r) => setTimeout(r, 250));
    }
  }

  const mainRows = traceId
    ? ((await readTraceLog(dir, USER, traceId)).filter((r) => (r as { event?: string }).event === "step_finish") as unknown as Array<Record<string, unknown>>)
    : [];
  const allRows = await readAllStepRows(dir);
  // 三输入共用同一会话，故只统计「本 turn 新增」的 assistant 条数（各 2 = run1 + run2）
  const history = (await chatService.readHistory(USER)).slice(historyBefore);
  const system = (options: Record<string, unknown>): string | undefined =>
    typeof options.system === "string" ? options.system : undefined;
  const toolNames = (options: Record<string, unknown>): string[] =>
    options.tools && typeof options.tools === "object" ? Object.keys(options.tools as object).sort() : [];

  return {
    systemHashes: mainRows.map((r) => String(r.assembly_system_hash)),
    toolsHashes: mainRows.map((r) => String(r.assembly_tools_hash)),
    firstStep: mainRows.length > 0
      ? [
          String(mainRows[0].assembly_system_hash),
          String(mainRows[0].assembly_tools_hash),
          String(mainRows[0].assembly_prefix_hash),
        ]
      : [],
    allSystemHashes: allRows.map((r) => String(r.assembly_system_hash)).sort(),
    allToolsHashes: allRows.map((r) => String(r.assembly_tools_hash)).sort(),
    activations: events
      .filter((e) => e.type === "tool_call_start" && (e as { tool_name?: string }).tool_name === "activate_skill")
      .map((e) => String(((e as { args?: { skill?: unknown } }).args ?? {}).skill)),
    toolStarts: events
      .filter((e) => e.type === "tool_call_start")
      .map((e) => String((e as { tool_name?: string }).tool_name)),
    assistantCount: history.filter((m) => m.role === "assistant").length,
    doneCount: doneEvents.length,
    capturedSystems: captured.map((o) => system(o) ?? ""),
    capturedToolNames: captured.length > 0 ? toolNames(captured[0]) : [],
  };
}

// ---------------------------------------------------------------------------
// 用例
// ---------------------------------------------------------------------------

const evidence = new Map<string, { off: Evidence; on: Evidence }>();

describe("M6 实验 harness（mock 门）", () => {
  before(async () => {
    await removeDirWithRetry(OFF_DIR);
    await removeDirWithRetry(ON_DIR);
    for (const dir of [OFF_DIR, ON_DIR]) await seed(dir);
    await placeFileSourceSkills(ON_DIR);
    for (const trigger of TRIGGERS) {
      const off = await runTurn(OFF_DIR, trigger);
      const on = await runTurn(ON_DIR, trigger);
      evidence.set(trigger.id, { off, on });
    }
  });

  after(async () => {
    // 基线双文件只在显式要求时写进仓库（默认跑测不脏工作树）
    if (process.env.M6_WRITE_BASELINE === "1") {
      const outDir = path.resolve(process.cwd(), "..", "..", "plan", "tmp");
      const rows = TRIGGERS.map((t) => {
        const e = evidence.get(t.id)!;
        return {
          id: t.id,
          systemOk: JSON.stringify(e.off.systemHashes) === JSON.stringify(e.on.systemHashes),
          toolsOk: JSON.stringify(e.off.toolsHashes) === JSON.stringify(e.on.toolsHashes),
          firstStepOk: JSON.stringify(e.off.firstStep) === JSON.stringify(e.on.firstStep),
          activation: e.off.activations.join(","),
          done: e.off.doneCount,
          assistant: e.off.assistantCount,
        };
      });
      const { json, markdown } = buildBaseline(
        path.join(OFF_DIR, USER, "traces"),
        path.join(ON_DIR, USER, "traces"),
        { commit: process.env.M6_COMMIT, date: process.env.M6_DATE, rows },
      );
      await fse.outputFile(path.join(outDir, `${String(json.date)}-m6-baseline.md`), markdown);
      await fse.outputJson(path.join(outDir, "m6-baseline.json"), json, { spaces: 2 });
    }
    await removeDirWithRetry(OFF_DIR);
    await removeDirWithRetry(ON_DIR);
  });

  for (const trigger of TRIGGERS) {
    it(`TC-M6-1 ${trigger.id}：OFF/ON 发送字节一致（首步完整三元组 + 全 turn system/tools 序列）`, () => {
      const { off, on } = evidence.get(trigger.id)!;
      assert.ok(off.systemHashes.length > 0, "OFF 应有 step_finish 行");
      assert.deepEqual(on.firstStep, off.firstStep, "首步三元组（system/tools/prefix）必须一致");

      // ①-c（本次修）：**只有 batch 触发**要降级成多重集比较。
      //
      // 为什么：`systemHashes` 来自**主 trace 文件**的 `step_finish` 行，而后台批次的
      // planner finalize 行**也归属主 turn**（见上面 M7-E 注释）——它的落盘时刻不确定。
      // 于是"这些行在文件里的先后"**本身就没有语义**，逐项顺序断言在 batch 上不成立。
      // learning / recap 不启动后台批次 ⇒ 顺序是确定的，保留逐项比较（更强的断言）。
      const background = trigger.id === "batch";
      const sorted = (xs: readonly string[]): string[] => [...xs].sort();
      const sameOrder = (xs: readonly string[]): string[] => [...xs];

      assert.deepEqual(
        (background ? sorted : sameOrder)(on.systemHashes),
        (background ? sorted : sameOrder)(off.systemHashes),
        background
          ? "systemHash 多重集必须一致（batch 链含后台行，顺序无语义 ⇒ 只比多重集）"
          : "systemHash 序列必须逐项一致（文件源不得改字节）",
      );
      assert.deepEqual(
        (background ? sorted : sameOrder)(on.toolsHashes),
        (background ? sorted : sameOrder)(off.toolsHashes),
        background ? "toolsHash 多重集必须一致（同上）" : "toolsHash 序列必须逐项一致",
      );
      assert.deepEqual(
        on.allSystemHashes,
        off.allSystemHashes,
        "全 turn（含 run2/后台）systemHash 多重集一致",
      );
      assert.deepEqual(on.allToolsHashes, off.allToolsHashes, "全 turn toolsHash 多重集一致");
      assert.deepEqual(
        on.capturedSystems,
        off.capturedSystems,
        "L3 直捕：mock 实收 system 逐次一致",
      );
      assert.deepEqual(on.capturedToolNames, off.capturedToolNames, "L3 直捕：工具集一致");
      assert.equal(off.doneCount, 1, "OFF 全局单 done");
      assert.equal(on.doneCount, 1, "ON 全局单 done");
    });

    it(`TC-M6-2 ${trigger.id}：激活序列一致且等于预期（+ run2 特征工具 + 双 assistant）`, () => {
      const { off, on } = evidence.get(trigger.id)!;
      assert.deepEqual(on.activations, off.activations);
      assert.deepEqual(off.activations, [trigger.skill], `应恰好激活一次 ${trigger.skill}`);
      assert.ok(off.toolStarts.includes(trigger.run2Tool), `run2 应出现 ${trigger.run2Tool}`);
      assert.equal(off.assistantCount, 2, "run1 + run2 各一条 assistant");
      assert.equal(on.assistantCount, 2, "ON 遍同样两条");
    });
  }

  it("TC-M6-1b 装配层等价：文件源 registry 与 TS registry 的 system+tools 字节相同（M1 三元组）", () => {
    const tsRegistry = createSkillRegistry();
    // M11-D1（T5 同源）：注册序由装配表 entries 序派生（= 生产 agent-flow 的注册序），
    // 避免本门与生产静默分叉（漏改不报错、只是 mock 门失效）。
    for (const def of SKILL_ASSEMBLY.definitions()) tsRegistry.register(def);

    // M11-D1：`toolGroups` 是文件（.md）**表达不了**的维度，故"文件 == 内置"的等价性在
    // manifest + instructions 上逐字段断言（这原本是本用例想锁的东西，现在显式化）。
    // 无 fixture 的内置（skill-author / html-authoring：代码侧新增、无项目 SKILL.md）跳过——它们不需要
    // "文件 == TS" 的等价证据，而 fixture 目录里没有它们也不能算回归。
    for (const def of SKILL_ASSEMBLY.definitions()) {
      const fixture = path.join(SKILLS_DIR, def.manifest.name, "SKILL.md");
      if (!fse.existsSync(fixture)) continue;
      const raw = fse.readFileSync(fixture, "utf8");
      const parsed = parseSkillMarkdown(raw);
      assert.ok(!("skipped" in parsed), `${def.manifest.name} fixture 应可解析`);
      if ("skipped" in parsed) return;
      assert.equal(parsed.definition.instructions, def.instructions, `${def.manifest.name} 文件正文 == TS instructions`);
      assert.equal(
        parsed.definition.manifest.description,
        def.manifest.description,
        `${def.manifest.name} 文件 description == TS description`,
      );
    }

    // registry 侧按**生产形状**构造：先注册内置，再让文件源尝试同名（幂等跳过 ⇒ 文件永远赢不了内置）。
    const fileRegistry = createSkillRegistry();
    for (const def of SKILL_ASSEMBLY.definitions()) fileRegistry.register(def);
    const fromFiles = registerFromDirectories(
      [{ dir: SKILLS_DIR, source: "project-file", rank: PROJECT_FILE_RANK }],
      { registry: fileRegistry, onWarn: () => {} },
    );
    assert.deepEqual(
      fromFiles.registered,
      ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching"],
      "registered = 调用后 registry 全量名（3 个有 fixture 的内置 + 无 fixture 的 skill-author/html-authoring/quiz）",
    );
    assert.equal(fromFiles.skipped.length, 0, "在席同名同值不应产生 skipped（幂等）");
    assert.equal(fileRegistry.buildManifestSection(), tsRegistry.buildManifestSection(), "manifest 段字节相同");

    const hashOf = (registry: ReturnType<typeof createSkillRegistry>, dataDir: string) => {
      const tools = createAgentTools(
        USER,
        dataDir,
        undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        undefined, undefined,
        {
          registry,
          batchJobDeps: { userId: USER, dataDir, llmConfig: llmConfig() as never },
        },
        true,
      );
      return hashAssembly({
        system: `${BASE_SYSTEM_PROMPT}\n\n${registry.buildManifestSection()}${SKILL_ACTIVATE_PROTOCOL}${SKILL_ACTIVATE_LEARNING_APPEND}`,
        tools: tools as Record<string, unknown>,
        messages: [{ role: "user", content: "同一输入" }],
      });
    };
    // 两个 dataDir 不同，但 system/tools 装配只依赖 registry 内容 ⇒ 三元组必须逐项相同
    assert.deepEqual(hashOf(fileRegistry, ON_DIR), hashOf(tsRegistry, OFF_DIR));
  });

  it("TC-M6-3 report 可重复 + OFF/ON 可比（结构/同类/容差/零不冒充）", () => {
    const offTraces = path.join(OFF_DIR, USER, "traces");
    const onTraces = path.join(ON_DIR, USER, "traces");
    const rows = TRIGGERS.map((t) => {
      const e = evidence.get(t.id)!;
      // ①-c（本次修）：与 TC-M6-1 同口径 —— batch 链含后台行（落盘时刻不定），
      // 主 trace 里的**先后无语义**，只比多重集；learning/recap 保留逐项比较。
      const bg = t.id === "batch";
      const cmp = (a: readonly string[], b: readonly string[]): boolean =>
        JSON.stringify(bg ? [...a].sort() : a) === JSON.stringify(bg ? [...b].sort() : b);
      return {
        id: t.id,
        systemOk: cmp(e.off.systemHashes, e.on.systemHashes),
        toolsOk: cmp(e.off.toolsHashes, e.on.toolsHashes),
        firstStepOk: JSON.stringify(e.off.firstStep) === JSON.stringify(e.on.firstStep),
        activation: e.off.activations.join(","),
        done: e.off.doneCount,
        assistant: e.off.assistantCount,
      };
    });
    const first = buildBaseline(offTraces, onTraces, { rows });
    const second = buildBaseline(offTraces, onTraces, { rows });
    assert.deepEqual(second.json, first.json, "同目录两次跑必须逐字节等价");
    assert.equal(second.markdown, first.markdown);

    const checks = first.json.checks as Record<string, boolean>;
    assert.deepEqual(
      Object.entries(checks).filter(([, v]) => !v),
      [],
      `可比性五项必须全过，实际：${JSON.stringify(checks)}`,
    );
    const off = first.json.off as { hitRate: number | null; cache_rows: number };
    const on = first.json.on as { hitRate: number | null; cache_rows: number };
    // M0=A（mock 注入了 cacheReadTokens=4）⇒ cache_rows>0 且 hitRate 必须是有限数字
    assert.ok(off.cache_rows > 0 && on.cache_rows > 0, "mock 应落 cache_rows（M0=A 口径）");
    assert.equal(typeof off.hitRate, "number");
    assert.equal(typeof on.hitRate, "number");
    // 反向锁：无账单（cache_rows=0）时出现 0 即"0 冒充测得"
    assert.equal(!(off.cache_rows === 0 && off.hitRate === 0), true);
  });
});
