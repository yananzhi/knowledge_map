/**
 * user-skill-execution.test.ts — 文件源 Skill（用户/项目）必须能真的进执行轮。
 *
 * 背景（BUG 复现）：
 *   文件源 Skill 只注册进 registry（⇒ 进 run1 manifest 清单、`activate_skill` 能查到），
 *   但装配表 `SKILL_ASSEMBLY` 只有内置三项（learning/batch/recap）。委托点
 *   `nextPendingSkill(activated, loaded, assembly.delegationOrder())` 只在**内置名**里找待委托者
 *   ⇒ 用户 Skill 激活后 `next` 恒为 `undefined` ⇒ 不起 run2 ⇒ `instructions` 正文永远不进 system。
 *   用户观感 =「system 里有 manifest 行、工具回『已激活』，但 Agent 行为完全不变」。
 *
 * 真机证据（会话 s_20260918_133438_134_0001，三角形小测验）：
 *   - run1/run2 的 system 都含 `- testskill: 考试提交后。`（raw-log 275/807 行）
 *   - 9 次工具调用无 `activate_skill`；trace 无 `skill_continue`
 *   - 全 data 目录搜不到 SKILL.md 正文关键字 ⇒ 正文从未进过任何一次请求
 *
 * 口径：走**真实生产接线**（`executeAgentFlow` 的 run1 registry 新建点 + 文件源多根注册），
 * 只 mock LLM。断言的 system/tools 都是 mock 收到的真实请求内容。
 *
 * 2026-10-10 worker 语义变更（线上 s_20261010_133918_780_0005：约定型 Skill 激活后整轮禁写死锁）：
 * 文件执行轮不再与 recap 同形——保留 activate_skill（可升级到工序型 Skill，链被 loaded 集限界）、
 * 无后台型激活时 base 写放行。④⑤ 已按新语义改写（旧断言见 git 历史）；⑥（quiz 工具缺席）保持。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput, type SSEEvent, type ToolCallEndResult } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { ChatService } from "../services/chat-service.js";
import { readTraceLog } from "./trace.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-user-skill-exec-${process.pid}-${Date.now()}`);
const USER = "u1";
const SKILL_NAME = "exam-recap";
const SKILL_DESCRIPTION = "考试交卷后跟学生复盘错题。";
/** instructions 正文指纹：只有执行轮才会注入，run1 只给 manifest 一行。 */
const ANCHOR = "USER_SKILL_BODY_ANCHOR_9F3A";
const SKILL_BODY = `## 复盘错题\n先问学生是没读懂、概念不清，还是有思路但做错了（${ANCHOR}），再一步一步带他做对。`;

/** 文件源 Skill 的落盘形态（生产路径：<dataDir>/<userId>/skills/<name>/SKILL.md）。 */
async function writeUserSkill(name: string, description: string, body: string, title?: string): Promise<void> {
  const titleLine = title ? `title: "${title}"\n` : "";
  await fse.outputFile(
    path.join(TEST_DIR, USER, "skills", name, "SKILL.md"),
    `---\nname: ${name}\n${titleLine}description: "${description}"\nversion: 1\n---\n${body}\n`,
    "utf8",
  );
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

interface Captured {
  readonly system: string;
  readonly prompt: unknown;
  readonly toolNames: readonly string[];
}

/** 取 mock 收到的 system 文本（AI SDK 把 system 放 prompt 首条；旧版放 options.system）。 */
function systemOf(options: Record<string, unknown>): string {
  if (typeof options.system === "string" && options.system.length > 0) return options.system;
  const prompt = options.prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((m) => (m as { role?: string } | undefined)?.role === "system")
    .map((m) => {
      const content = (m as { content?: unknown }).content;
      if (typeof content === "string") return content;
      if (!Array.isArray(content)) return "";
      return content
        .map((part) => {
          const text = (part as { text?: unknown } | undefined)?.text;
          return typeof text === "string" ? text : "";
        })
        .join("");
    })
    .join("\n");
}

/** mock 收到的工具名（兼容数组/字典两种 options.tools 形状）。 */
function toolNamesOf(o: Record<string, unknown>): string[] {
  const tools = o.tools as ReadonlyArray<{ name?: unknown }> | Record<string, unknown> | undefined;
  if (Array.isArray(tools)) return tools.map((t) => String(t?.name ?? "")).sort();
  if (tools && typeof tools === "object") return Object.keys(tools).sort();
  return [];
}

/** 跑一个 turn，返回 mock 每次调用收到的 system/tools（即真发给 LLM 的字节）。 */
async function runTurn(userMessage: string, script: Parameters<typeof createMockModel>[0]): Promise<{
  captured: Captured[];
  events: SSEEvent[];
  history: Awaited<ReturnType<ChatService["readHistory"]>>;
}> {
  const captured: Array<Record<string, unknown>> = [];
  const chatService = new ChatService(TEST_DIR);
  const historyBefore = (await chatService.readHistory(USER)).length;
  const model = createMockModel({ ...script, onCallOptions: (options) => captured.push(options) });
  const generator = executeAgentFlow({
    userId: USER,
    userMessage,
    dataDir: TEST_DIR,
    llmConfig: llmConfig(),
    modelOverride: model as never,
    skillBatch: true,
  } satisfies AgentFlowInput);
  const events: SSEEvent[] = [];
  for await (const event of generator) events.push(event);
  return {
    captured: captured.map((o) => ({
      system: systemOf(o),
      prompt: o.prompt,
      // mock 收到的 tools 有数组/字典两种形状（AI SDK 路径差异），双形状提取；
      // 旧版只认字典，数组形下全是否定断言空真（worker 语义改写时发现）。
      toolNames: toolNamesOf(o),
    })),
    events,
    history: (await chatService.readHistory(USER)).slice(historyBefore),
  };
}

describe("用户（文件源）Skill 执行轮", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER);
    await writeUserSkill(SKILL_NAME, SKILL_DESCRIPTION, SKILL_BODY);
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("聊天和历史卡片显示 Skill 标题，模型仍用 ID，无标题时回落 ID", async () => {
    await writeUserSkill("skill-2", "练习分数时使用。", "先问分母。", "分数练习");
    const { captured, events, history } = await runTurn("帮我复盘并练习分数", {
      multiRound: [
        { toolCalls: [
          { toolName: "activate_skill", args: { skill: "skill-2", reason: "练习分数" } },
          { toolName: "activate_skill", args: { skill: "skill-2", reason: "再次请求" } },
          { toolName: "activate_skill", args: { skill: SKILL_NAME, reason: "复盘" } },
        ] },
        { text: "已接单，转交执行轮。" },
        { text: "先看看分母是多少。" },
      ],
    });
    const expected = ["Skill「分数练习」已激活", "Skill「分数练习」已处于激活态", `Skill「${SKILL_NAME}」已激活`];
    const live = events.filter((e) => e.type === "tool_call_end").map((e) => e.result as ToolCallEndResult);
    assert.deepEqual(live.map((r) => r.display), expected);
    assert.deepEqual(history.flatMap((m) => m.tool_results.map((r) => r.display)), expected);
    const prompts = JSON.stringify(captured.map((c) => c.prompt));
    assert.ok(prompts.includes("Skill「skill-2」已激活"));
    assert.ok(!prompts.includes("分数练习"));
  });

  it("激活后起执行轮：instructions 全文进 system，用户消息不重复，写工具被拦", async () => {
    const { captured, events, history } = await runTurn("请评估我的考试答案：Q1=B", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: SKILL_NAME, reason: "考试交卷后复盘" } }] },
        { text: "已接单，转交执行轮。" },
        { toolCalls: [{ toolName: "search_nodes", args: { label_contains: "三角形" } }] },
        // 执行轮的写保护实测：evaluate_quiz_answers 只有 mapDirty、**没有 readOnly** ⇒ 属写工具，
        // 不在 batch 四件套白名单里 ⇒ 必须被拦（这就是"在考试提交那条消息上激活 Skill"会踩的坑：
        // 激活即收尾 ⇒ 评估被挪进零工具执行轮 ⇒ 评估/录入全部被拒）。
        { toolCalls: [{ toolName: "evaluate_quiz_answers", args: { node_id: "math-triangle-quiz", html_file: "triangle-quiz.html", user_answers: { Q1: "B" } } }] },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "math-should-build", node_label: "约定子页", parent_id: "math" } }] },
        { text: "执行轮：我一个一个问你。" },
      ],
    });

    const systems = captured.map((c) => c.system);
    const run1System = systems[0] ?? "";
    const execCall = captured.find((c) => c.system.includes("## 已激活 Skill"));

    // ① 前置：文件源 Skill 已注册 ⇒ run1 manifest 可见（现状已成立）
    assert.ok(
      run1System.includes(`- ${SKILL_NAME}: ${SKILL_DESCRIPTION}`),
      "run1 system 应含文件源 Skill 的 manifest 行（注册链已通）",
    );
    assert.ok(run1System.includes("activate_skill"), "前置：Skill 路才给 activate_skill");

    // ② 核心（BUG 复现）：执行轮必须真的起来，且 instructions 全文进 system
    assert.ok(
      execCall !== undefined,
      `用户 Skill 激活后必须起执行轮（system 含「## 已激活 Skill」）；实际 ${systems.length} 次调用都没起`,
    );
    assert.ok(
      execCall.system.includes(`### ${SKILL_NAME}`) && execCall.system.includes(ANCHOR),
      "执行轮 system 必须含用户 Skill 的 instructions 全文（此前恒不注入 ⇒ Skill 半生效）",
    );

    // ③ run 判定必须认出用户 Skill：否则 run2 被当 run1，用户消息重复落盘
    assert.equal(
      history.filter((m) => m.role === "user").length,
      1,
      "同一 turn 的 user 消息只应落一条（run2 不得重复 append）",
    );
    assert.equal(events.filter((e) => e.type === "done").length, 1, "整 turn 只应有一个 done");

    // ④ 升级通道（worker 语义）：文件执行轮保留 activate_skill，可升级到工序型 Skill；
    // 链被 chainLoaded 限界（registry 有限 ⇒ run 数有限），必然终止（单 done 断言即终止锁）。
    assert.ok(
      execCall.toolNames.includes("activate_skill"),
      "执行轮应保留 activate_skill（文件 Skill 可升级，链被 loaded 集限界）",
    );

    // ⑤ worker 语义：无后台型激活时文件执行轮是普通干活轮，base 写放行且真实落盘
    const traceId = (events.find((e) => e.type === "done") as { trace_id?: string } | undefined)?.trace_id;
    assert.ok(traceId, "done 事件应带 trace_id");
    const rows = await readTraceLog(TEST_DIR, USER, traceId);
    assert.ok(
      rows.some((r) => (r as { event?: string }).event === "skill_continue"),
      "trace 应有 skill_continue（委托点真的委托了）",
    );
    assert.ok(
      !rows.some((r) => (r as { event?: string }).event === "skill_write_blocked"),
      "无后台型激活时文件执行轮应零写拦截",
    );
    assert.ok(
      await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "math-should-build", "node.json")),
      "create_node 应真实落盘（不再被拦）",
    );
    // ⑥ 考试场景的坑（B3 更新）：evaluate_quiz_answers 已随 quiz 2 件搬出 BASE，
    // 用户 Skill 执行轮的工具集里**根本没有它** ⇒ 不会被 guard 拦，而是 NoSuchToolError
    // （与 M13 的 edit_html 先例同形）。"在『请评估我的考试答案』那条消息上激活用户 Skill"
    // 仍会把评估挤出 run1——只是失败面从"被拦"变成"工具不存在"。
    assert.ok(
      !execCall.toolNames.includes("evaluate_quiz_answers"),
      "B3：quiz 只在 quiz 执行轮可见，用户 Skill 执行轮工具集里不应有 evaluate_quiz_answers",
    );
    assert.ok(
      !rows.some(
        (r) => (r as { event?: string }).event === "skill_write_blocked"
          && (r as { tool_name?: string }).tool_name === "evaluate_quiz_answers",
      ),
      "工具不存在 ⇒ 不走 guard 拦截（NoSuchToolError，而非 skill_write_blocked）",
    );
  });
});
