/**
 * skill-assembly-write-guard.test.ts — M9 T6：写保护白名单表化等价（TC-M9-10）。
 *
 * 覆盖 M9 §1.1 #7 的隐形杀手：第 4 个 Skill 的工具若不在白名单里，执行轮写操作会被
 * guard 全拒。M9 把白名单搬进表项后，逐 Skill 的放行面必须与现状完全相同：
 *  · run2-learning：放行学习白名单（8 学习 + 3 bridge）；BASE 内其它写工具被拒；
 *  · run2-batch   ：放行 batch 四件套；BASE 内写工具被拒；
 *  · 表项缺席     ：沿用现状默认（batch 四件套）——recap 走的正是这条。
 * 观察口径：trace 的 `skill_write_blocked` + mock 实收工具集（与 recap-skill-flow 同源）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { executeAgentFlow, type AgentFlowInput } from "../agent-flow.js";
import { createMockModel } from "../mock-llm.js";
import { MapService } from "../../services/map-service.js";
import { TestContext } from "../test-context.js";
import { readTraceLog } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { SKILL_ASSEMBLY } from "./assembly-table.js";
import { nextPendingSkill } from "./delegation.js";
import type { SSEEvent } from "@knowledge-world/shared";

const USER = "u1";
const TEST_DIR = path.join(process.cwd(), `data-test-m9-guard-${process.pid}-${Date.now()}`);

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function seed(): Promise<void> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(USER);
  if (!index.active_session_id) await ctx.chatService.createSession(USER);
  const mapService = new MapService(TEST_DIR);
  await mapService.addNode(USER, "math", { id: "node-a", label: "node-a" });
  await mapService.addHtmlFile(USER, "node-a", "node-a.html",
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"></div></body></html>`);
}

async function collect(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

async function blockedTools(events: SSEEvent[]): Promise<string[]> {
  const done = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
  assert.ok(done?.trace_id, "done 应带 trace_id");
  const trace = await readTraceLog(TEST_DIR, USER, done.trace_id!);
  return trace
    .filter((e) => (e as { event?: string }).event === "skill_write_blocked")
    .map((e) => String((e as { tool_name?: unknown }).tool_name));
}

describe("M9 TC-M9-10：写保护白名单表化等价", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run2-learning：BASE 内写工具（create_node）被拒；html 链写工具根本不在工具集里", async () => {
    await seed();
    const toolSteps: string[][] = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "learning", reason: "系统学" } }] },
        { text: "已接单。" },
        // run2-learning：create_node 不在学习白名单 → 应被拒
        // （M13 前这里用的是 edit_html；M13 把 html 链搬出 BASE 后，edit_html 在 run2-learning
        //  的工具集里**根本不存在** ⇒ 不会被 guard 拦，而是 NoSuchToolError，故换用仍在 BASE 的
        //  create_node。换用后本用例反而更强：既验白名单拦截，又验懒加载确实把 html 链摘走了。）
        { toolCalls: [{ toolName: "create_node", args: { node_id: "guard-hedge-learning", node_label: "不该建", parent_id: "math" } }] },
        { text: "完成。" },
      ],
      onCallOptions: (options: Record<string, unknown>) => {
        const tools = (options as { tools?: ReadonlyArray<{ name?: unknown }> }).tools;
        if (tools) toolSteps.push(tools.map((t) => String(t.name)));
      },
    });
    const events = await collect(executeAgentFlow({
      userId: USER, userMessage: "系统学习一下", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));

    // run2-learning 工具 = BASE(22) + 8 学习 + 3 bridge + activate_skill = 34
    // （B3：BASE 由 21 减为 19，quiz 2 件移出；2026-10-01：+knowledge 2 件 ⇒ 21；
    //  V15 软链接：+create_link_node ⇒ 22）
    const learningStep = toolSteps.find((names) => names.includes("decompose_learning_goal")) ?? [];
    assert.equal(learningStep.length, 34, `run2-learning 应 34 件，实际 ${learningStep.length}`);
    assert.equal(learningStep[learningStep.length - 1], "activate_skill", "learning 保留 activate_skill");
    // M13 懒加载证据：html 链不激活就看不见（edit_html 已不在 BASE）
    assert.ok(!learningStep.includes("edit_html"), "M13：html 链只在 html-authoring 执行轮可见");
    assert.ok(!learningStep.includes("review_page"), "M13：review_page 同上（P2 顶替 review_animation）");
    assert.ok(learningStep.includes("get_node"), "M13：get_node 仍留 BASE 常驻");
    // B3 懒加载证据：quiz 2 件不激活就看不见
    assert.ok(!learningStep.includes("evaluate_quiz_answers"), "B3：quiz 只在 quiz 执行轮可见");
    assert.ok(!learningStep.includes("extract_quiz_questions"), "B3：extract 同上");
    // 白名单实测：BASE 内写工具被拒
    assert.deepEqual(await blockedTools(events), ["create_node"]);
  });

  it("run2-batch：batch 四件套放行，BASE 内写工具（create_node）被拒", async () => {
    await seed();
    const toolSteps: string[][] = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量建页" } }] },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "guard-hedge", node_label: "不该建", parent_id: "math" } }] },
        { text: "完成。" },
      ],
      onCallOptions: (options: Record<string, unknown>) => {
        const tools = (options as { tools?: ReadonlyArray<{ name?: unknown }> }).tools;
        if (tools) toolSteps.push(tools.map((t) => String(t.name)));
      },
    });
    const events = await collect(executeAgentFlow({
      userId: USER, userMessage: "批量建页", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));

    // run2-batch 工具 = BASE(22) + 5 batch = 27，且无 activate_skill
    // （B3：BASE 21→19；2026-10-01：+knowledge 2 ⇒ 21；V15：+create_link_node ⇒ 22）
    const batchStep = toolSteps.find((names) => names.includes("start_batch")) ?? [];
    assert.equal(batchStep.length, 27, `run2-batch 应 27 件，实际 ${batchStep.length}`);
    assert.ok(!batchStep.includes("activate_skill"), "batch 执行轮不保留 activate_skill");
    assert.deepEqual(await blockedTools(events), ["create_node"]);
  });

  it("run2-quiz（B3）：quiz 2 件可见 + 白名单放行判分/建页、拦截其它写工具", async () => {
    await seed();
    const toolSteps: string[][] = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "quiz", reason: "出一份练习" } }] },
        { text: "已接单。" },
        // run2-quiz：extract 只读直放；delete_node 不在 quiz 白名单 → 应被拒
        { toolCalls: [{ toolName: "extract_quiz_questions", args: { node_id: "node-a", html_file: "node-a.html" } }] },
        { toolCalls: [{ toolName: "delete_node", args: { node_id: "node-a" } }] },
        { text: "完成。" },
      ],
      onCallOptions: (options: Record<string, unknown>) => {
        const tools = (options as { tools?: ReadonlyArray<{ name?: unknown }> }).tools;
        if (tools) toolSteps.push(tools.map((t) => String(t.name)));
      },
    });
    const events = await collect(executeAgentFlow({
      userId: USER, userMessage: "出一份练习", dataDir: TEST_DIR,
      llmConfig: llmConfig(), modelOverride: model as never, skillBatch: true,
    } satisfies AgentFlowInput));

    // run2-quiz 工具 = BASE(22) + quiz 2 件 = 24，且无 activate_skill
    // （2026-10-01：BASE 19→21，+knowledge 2 件；V15：+create_link_node ⇒ 22）
    const quizStep = toolSteps.find((names) => names.includes("evaluate_quiz_answers")) ?? [];
    assert.equal(quizStep.length, 24, `run2-quiz 应 24 件，实际 ${quizStep.length}`);
    assert.ok(!quizStep.includes("activate_skill"), "quiz 执行轮不保留 activate_skill");
    assert.deepEqual(await blockedTools(events), ["delete_node"]);
  });

  it("白名单数据面：learning 11 项 / batch 4 项 / skill-author 3 项 / quiz 3 项 / recap 未声明（沿用默认）", () => {
    const learning = SKILL_ASSEMBLY.get("learning")?.writableToolNames ?? [];
    const batch = SKILL_ASSEMBLY.get("batch")?.writableToolNames ?? [];
    assert.equal(learning.length, 11, "learning = 8 学习 + 3 bridge");
    assert.ok(learning.includes("decompose_learning_goal"));
    assert.ok(learning.includes("confirm_plan_build"));
    assert.deepEqual(batch, ["start_batch", "query_batch", "cancel_batch", "list_batches", "resume_batch_handoff"]);
    // skill-author：执行轮只放行自己的三件（其中 save_user_skill 是唯一非只读工具）
    assert.deepEqual(
      SKILL_ASSEMBLY.get("skill-author")?.writableToolNames,
      ["list_skills", "read_user_skill", "save_user_skill"],
    );
    // recap 零工具 Skill：未声明白名单 ⇒ 沿用现状默认（batch 四件套），行为与 M9 前一致
    assert.equal(SKILL_ASSEMBLY.get("recap")?.writableToolNames, undefined);
    // quiz：执行轮放行判分 + 出卷建页三件（evaluate 写，create/update 建页）
    assert.deepEqual(
      SKILL_ASSEMBLY.get("quiz")?.writableToolNames,
      ["evaluate_quiz_answers", "create_node", "update_node"],
    );
  });

  it("委托序由表派生：learning > batch > recap（现有 delegate 契约不变）", () => {
    assert.equal(nextPendingSkill(["batch", "learning"], [], SKILL_ASSEMBLY.delegationOrder()), "learning");
    assert.equal(nextPendingSkill(["recap", "batch"], [], SKILL_ASSEMBLY.delegationOrder()), "batch");
    assert.equal(nextPendingSkill(["recap"], [], SKILL_ASSEMBLY.delegationOrder()), "recap");
  });

  // M13：html-authoring 的写白名单（TC-M13-7/8）。
  // 这是本刀最危险的新失败模式：白名单漏项 = 功能静默不可用，且 mock 字节测试抓不到
  // （见设计文档 §1.4 的具体例子）。故数据面 + 放行 + 拦截三条都锁。
  it("TC-M13-7/8 html-authoring 白名单：6 项放行，最小权限拦截非必要写工具", () => {
    const html = SKILL_ASSEMBLY.get("html-authoring")?.writableToolNames ?? [];
    assert.deepEqual(
      [...html],
      ["create_node", "update_node", "plan_intro_page", "edit_html", "insert_html", "review_page"],
      "html-authoring 写白名单（推导见 skills/html-authoring/tool-names.ts）",
    );
    // 放行面：S3/S4/S10 的必要写工具 + P1-5 insert_html（行号插入，写工具）
    for (const n of ["create_node", "update_node", "edit_html", "insert_html", "review_page", "plan_intro_page"]) {
      assert.ok(html.includes(n), `${n} 必须放行（否则 html 流程静默不可用）`);
    }
    // 收窄面：html 流程不需要的写工具一律拦（最小权限）
    for (const n of ["delete_node", "move_node", "merge_nodes", "combine_pages", "add_intermediate_node", "add_relation", "update_status", "record_progress"]) {
      assert.ok(!html.includes(n), `${n} 不应放行（最小权限）`);
    }
    // 只读的 html 链工具不需要进白名单（wrapTool 先行放行），但它们在槽位里
    for (const n of ["search_html", "read_html_range", "explore_html"]) {
      assert.ok(!html.includes(n), `${n} 是 readOnly，不该占用白名单项`);
    }
  });
});
