/**
 * skill-author-flow.test.ts — 「聊天框创建用户 Skill」端到端（mock LLM，走生产接线）。
 *
 * 为什么 mock e2e 也要有一条：真机（`test-real/skill-author-real.test.ts`）证不了**结构性**主张——
 * 真 LLM 是否每次都先 list、T0/T1 门是否真的挡住静默落盘、写白名单是否放行 save 而拦住 create_node，
 * 这些必须用确定性剧本锁死；真机只补"语义判重/选路"这两件 mock 证不了的事。
 *
 * 剧本形状 = 生产链路：run1（manifest + activate_skill，写全拦）→ runN（instructions 全文 + 3 工具）。
 * ask_user 用 `startAskAutoAnswer` 真实续跑（不 mock 工具），所以"确认后才落盘"这条链是真跑通的。
 * 每个用例一个独立 userId（Skill 根 = `data/{userId}/skills`），互不串状态。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel, type MockLLMResponse } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { ChatService } from "../services/chat-service.js";
import { SkillsService } from "../services/skills-service.js";
import { readTraceLog } from "./trace.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { BATCH_SKILL } from "./skills/batch/definition.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-skill-author-flow-${process.pid}-${Date.now()}`);

const DRAFT = {
  title: "口算训练",
  description: "用户要求做口算限时训练时用；只是讲一道题不要用。",
  instructions: "## 口算训练\n先出 10 题，每题限时 15 秒，逐题判对错。",
} as const;

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

/** 建一个可跑 turn 的用户（map + 活跃会话）。 */
async function seedUser(user: string): Promise<void> {
  const ctx = new TestContext(TEST_DIR);
  await ctx.initUser(user, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(user);
  if (!index.active_session_id) await ctx.chatService.createSession(user);
}

interface Captured {
  readonly system: string;
  readonly toolNames: readonly string[];
}

interface TraceRow {
  readonly event?: string;
  readonly tool_name?: string;
  readonly result?: string;
  readonly display?: string;
}

interface Outcome {
  readonly events: readonly SSEEvent[];
  readonly captured: readonly Captured[];
  readonly trace: readonly TraceRow[];
  readonly text: string;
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

/** AI SDK 可能以数组（{name}）或对象 map 传工具；两种都兜住。 */
function toolNamesOf(options: Record<string, unknown>): readonly string[] {
  const tools = options.tools;
  if (Array.isArray(tools)) return tools.map((t) => String((t as { name?: unknown }).name));
  if (tools && typeof tools === "object") return Object.keys(tools as object);
  return [];
}

/** S16：落盘前审核 mock（干净结论；不注则 save 拿 mock api_key 建真模型调 LLM，直接 hang）。 */
const REVIEW_CLEAN_JSON = JSON.stringify({ conflicts: [], ambiguities: [], unexecutable: [], surfaces: ["chat"] });

async function runTurn(
  user: string,
  userMessage: string,
  script: MockLLMResponse,
  opts: { readonly skillBatchOverrides?: Record<string, unknown> } = {},
): Promise<Outcome> {
  const captured: Array<Record<string, unknown>> = [];
  const model = createMockModel({
    ...script,
    onCallOptions: (options: Record<string, unknown>) => captured.push(options),
  });
  const input: AgentFlowInput = {
    userId: user,
    userMessage,
    dataDir: TEST_DIR,
    llmConfig: llmConfig(),
    modelOverride: model as never,
    skillBatch: {
      skillReviewModelOverride: createMockModel({ text: REVIEW_CLEAN_JSON }),
      ...(opts.skillBatchOverrides
        ? { plannerModelOverride: createMockModel({ text: "done" }), subAgentModelOverride: createMockModel({ text: "report" }), skipTerminalFollowup: true, skipMilestones: true, ...opts.skillBatchOverrides }
        : {}),
    },
  };
  const events: SSEEvent[] = [];
  let text = "";
  for await (const e of executeAgentFlow(input)) {
    events.push(e);
    if (e.type === "text" && typeof e.content === "string") text += e.content;
  }
  const traceId = (events.find((e) => e.type === "done") as { trace_id?: string } | undefined)?.trace_id;
  const trace = traceId ? ((await readTraceLog(TEST_DIR, user, traceId)) as unknown as TraceRow[]) : [];
  return {
    events,
    captured: captured.map((o) => ({ system: systemOf(o), toolNames: toolNamesOf(o) })),
    trace,
    text,
  };
}

function startedTools(events: readonly SSEEvent[]): readonly string[] {
  return events
    .filter((e) => e.type === "tool_call_start")
    .map((e) => String((e as { tool_name?: unknown }).tool_name));
}

function endedTool(rows: readonly TraceRow[], toolName: string): TraceRow | undefined {
  return rows.find((r) => r.event === "tool_call_end" && r.tool_name === toolName);
}

function execRound(outcome: Outcome): Captured | undefined {
  return outcome.captured.find((c) => c.system.includes("### skill-author"));
}

/**
 * 激活序列（读 SSE 上 activate_skill 的 args.skill）。
 * 用于负样本：断言"这次请求落在哪个 Skill"，不看正文措辞。
 */
function activatedSkills(events: readonly SSEEvent[]): readonly string[] {
  return events
    .filter((e) => e.type === "tool_call_start" && (e as { tool_name?: unknown }).tool_name === "activate_skill")
    .map((e) => String(((e as { args?: { skill?: unknown } }).args ?? {}).skill));
}

const SKILL_AUTHOR_TOOLS = ["list_skills", "read_user_skill", "save_user_skill"] as const;

function userSkillFile(user: string, id: string): string {
  return path.join(TEST_DIR, user, "skills", id, "SKILL.md");
}

async function listUserSkillDirs(user: string): Promise<readonly string[]> {
  const root = path.join(TEST_DIR, user, "skills");
  if (!(await fse.pathExists(root))) return [];
  return (await fse.readdir(root)).filter((n) => !n.startsWith(".")).sort();
}

/** 建一个已有用户 Skill（模拟"用户之前已经建过"）。 */
async function seedUserSkill(user: string, id: string): Promise<void> {
  await new SkillsService(TEST_DIR).createSkill(user, {
    name: id,
    raw: `---\nname: ${id}\ntitle: ${JSON.stringify(DRAFT.title)}\ndescription: ${JSON.stringify(DRAFT.description)}\nversion: 1\n---\n旧正文\n`,
  });
}

const ACTIVATE = {
  toolCalls: [{ toolName: "activate_skill", args: { skill: "skill-author", reason: "用户要创建/修改一个 Skill" } }],
} as const;

describe("内置 skill-author：聊天框创建用户 Skill（mock e2e）", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("① 主流程：activate → list → dry_run → ask_user 确认 → 落盘 + 下一轮生效", async () => {
    const user = "u-main";
    await seedUser(user);
    const auto = startAskAutoAnswer(TEST_DIR, user, (ask) => ({
      selected_options: [ask.options[0] ?? "保存"],
    }));
    try {
      const outcome = await runTurn(user, "帮我做个技能：以后我要口算练习时，先出 10 题每题限时 15 秒。", {
        multiRound: [
          { ...ACTIVATE },
          { text: "已接单，转交执行轮。" },
          { toolCalls: [{ toolName: "list_skills", args: {} }] },
          { toolCalls: [{ toolName: "save_user_skill", args: { ...DRAFT, dry_run: true } }] },
          { toolCalls: [{ toolName: "ask_user", args: { question: "确认保存这个 Skill 吗？", options: ["保存", "我再改改"], timeout_mode: "none" } }] },
          { toolCalls: [{ toolName: "save_user_skill", args: { ...DRAFT } }] },
          { text: "已保存，下一轮对话生效。" },
        ],
      });

      // ① run1：manifest 多一行（可发现）；执行轮：instructions 全文 + 3 工具
      assert.ok(
        outcome.captured[0]?.system.includes("- skill-author:"),
        "run1 system 应含 skill-author 的 manifest 行",
      );
      const exec = execRound(outcome);
      assert.ok(exec, "激活后必须起执行轮（system 含「### skill-author」）");
      assert.ok(exec.system.includes("判重与混淆"), "执行轮 system 必须含 instructions 的判重章节");
      // M13：html 链 5 件（search_html / read_html_range / edit_html / explore_html / review_page；P2 审核位替换）
      // 已移出 BASE，改由 `html-authoring` 槽位在 runN 懒加载 ⇒ BASE 25 → 20。
      // 2026-09-19 §12.12-M3：BASE 20 → 21（map 组新增 combine_pages）。
      // B3：quiz 2 件移出 BASE ⇒ BASE 21 → 19。
      // 2026-10-01（内置依赖树）：knowledge 组 2 件常驻 BASE
      // （`get_learning_prerequisites` / `search_knowledge`）⇒ BASE 19 → 21。
      // 本执行轮的 toolGroups = ["skill-authoring"]（未声明 quiz）⇒ 22 + 3 = 25。
      // V15 软链接：map 组 +1（create_link_node）⇒ BASE 21 → 22。
      assert.equal(exec.toolNames.length, 25, `执行轮工具应 25 件（BASE 22 + 3），实际 ${exec.toolNames.length}`);
      for (const name of ["list_skills", "read_user_skill", "save_user_skill"]) {
        assert.ok(exec.toolNames.includes(name), `执行轮应装配 ${name}`);
      }
      // M13：html 链不随 skill-authoring 槽位装载（懒加载按 Slot 收窄）。
      for (const name of ["search_html", "read_html_range", "edit_html", "explore_html", "review_page"]) {
        assert.ok(!exec.toolNames.includes(name), `M13：${name} 不应出现在 skill-author 执行轮`);
      }
      // B3：quiz 2 件不随 skill-authoring 槽位装载（懒加载按 Slot 收窄）。
      for (const name of ["evaluate_quiz_answers", "extract_quiz_questions"]) {
        assert.ok(!exec.toolNames.includes(name), `B3：${name} 不应出现在 skill-author 执行轮`);
      }
      assert.ok(!exec.toolNames.includes("activate_skill"), "skill-author 执行轮不保留 activate_skill");

      // ② 顺序：list 在 save 之前（判重前置）
      const starts = startedTools(outcome.events);
      assert.ok(starts.includes("list_skills"), "必须调用 list_skills");
      assert.ok(
        starts.indexOf("list_skills") < starts.lastIndexOf("save_user_skill"),
        `list_skills 必须早于 save_user_skill，实际：${starts.join(" → ")}`,
      );
      // ③ ask_user 被真实应答（确认链跑通，不是被 mock 掉）
      assert.ok(auto.answered.length >= 1, "确认用的 ask_user 应被真实应答后同 turn 续跑");
      // ④ 落盘：ID 由中文标题推导（skill），frontmatter 盖章
      assert.equal(await fse.pathExists(userSkillFile(user, "skill")), true);
      const raw = await fse.readFile(userSkillFile(user, "skill"), "utf8");
      assert.match(raw, /^---\nname: skill\n/);
      assert.ok(raw.includes(`title: ${JSON.stringify(DRAFT.title)}`));
      assert.ok(raw.includes("每题限时 15 秒"));
      // ⑤ 写保护：save 被白名单放行
      assert.equal(endedTool(outcome.trace, "save_user_skill")?.result, "success");
      // ⑥ 单 turn 形状
      assert.equal(outcome.events.filter((e) => e.type === "done").length, 1);
      const history = await new ChatService(TEST_DIR).readHistory(user);
      assert.equal(history.filter((m) => m.role === "user").length, 1, "同一 turn 不得重复落 user 消息");
    } finally {
      auto.stop();
    }
  });

  it("② T0：执行轮没 list 就 save ⇒ 被拒且不落盘", async () => {
    const user = "u-t0";
    await seedUser(user);
    const outcome = await runTurn(user, "帮我建个技能", {
      multiRound: [
        { ...ACTIVATE },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "save_user_skill", args: { title: "没查重的技能", description: "某描述", instructions: "某正文" } }] },
        { text: "我没先查重。" },
      ],
    });
    const save = endedTool(outcome.trace, "save_user_skill");
    assert.equal(save?.result, "error", "T0 应结构性拒绝");
    assert.match(String(save?.display), /list_skills/);
    assert.deepEqual([...(await listUserSkillDirs(user))], [], "T0 拒绝时不得落盘");
  });

  it("③ 与已有用户 Skill 同名 ⇒ 报重复、建议不建、不落盘", async () => {
    const user = "u-dup";
    await seedUser(user);
    await seedUserSkill(user, "kousuan");
    const outcome = await runTurn(user, "再帮我建一个口算训练的技能", {
      multiRound: [
        { ...ACTIVATE },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "list_skills", args: {} }] },
        { toolCalls: [{ toolName: "save_user_skill", args: { ...DRAFT } }] },
        { text: "你已经有一个口算训练的 Skill 了，建议改它而不是重复建。" },
      ],
    });
    const save = endedTool(outcome.trace, "save_user_skill");
    assert.equal(save?.result, "error", "T1 应拦下未确认的重复建");
    assert.match(String(save?.display), /重复|同名/);
    assert.deepEqual([...(await listUserSkillDirs(user))], ["kousuan"], "不得新增重复目录");
  });

  it("④ 与内置 Skill 同 description ⇒ 工具直接报 ts-builtin 重复（系统重复的机械面）", async () => {
    const user = "u-builtin-dup";
    await seedUser(user);
    const outcome = await runTurn(user, "帮我建一个批量出题的技能", {
      multiRound: [
        { ...ACTIVATE },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "list_skills", args: {} }] },
        { toolCalls: [{ toolName: "save_user_skill", args: {
          title: "批量出题技能",
          description: BATCH_SKILL.manifest.description,
          instructions: "按用户要求批量出题。",
        } }] },
        { text: "内置 batch 已经在做这件事了，建议不要重复建。" },
      ],
    });
    const save = endedTool(outcome.trace, "save_user_skill");
    assert.equal(save?.result, "error");
    assert.match(String(save?.display), /batch/, "报重复时必须点名是与哪个 Skill 撞");
    assert.deepEqual([...(await listUserSkillDirs(user))], []);
  });

  it("⑤ 改已有：read 后带 skill_id 覆盖同一 ID（不新建）", async () => {
    const user = "u-update";
    await seedUser(user);
    await seedUserSkill(user, "kousuan");
    const outcome = await runTurn(user, "把我那个口算技能改成先出 20 题", {
      multiRound: [
        { ...ACTIVATE },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "list_skills", args: {} }] },
        { toolCalls: [{ toolName: "read_user_skill", args: { skill_id: "kousuan" } }] },
        { toolCalls: [{ toolName: "save_user_skill", args: {
          skill_id: "kousuan",
          title: DRAFT.title,
          description: DRAFT.description,
          instructions: "## 口算训练\n先出 20 题，每题限时 10 秒。",
        } }] },
        { text: "已更新，下一轮对话生效。" },
      ],
    });
    assert.equal(endedTool(outcome.trace, "save_user_skill")?.result, "success");
    const raw = await fse.readFile(userSkillFile(user, "kousuan"), "utf8");
    assert.ok(raw.includes("先出 20 题"), "应覆盖为改后的正文");
    assert.ok(raw.includes("name: kousuan"), "ID 不得改变");
    assert.deepEqual([...(await listUserSkillDirs(user))], ["kousuan"], "改已有不得新建目录");
  });

  it("⑥ 恒注册（2026-09-20 摘门后）：缺省形状 run1 manifest 即含该行，activate 可直接命中", async () => {
    const user = "u-gate";
    await seedUser(user);
    const outcome = await runTurn(user, "帮我建个技能", {
      multiRound: [{ ...ACTIVATE }, { text: "好的。" }],
    });
    assert.ok(
      outcome.captured[0]?.system.includes("- skill-author:"),
      "摘门后 skill-author 恒进 run1 manifest（与 batch/learning/recap 同形）",
    );
    assert.ok(
      outcome.captured[0]?.toolNames.includes("activate_skill"),
      "run1 应装配 activate_skill",
    );
    assert.equal(endedTool(outcome.trace, "activate_skill")?.result, "success", "恒注册后 activate_skill 应直接命中");
    assert.ok(execRound(outcome), "激活后应起执行轮（system 含「### skill-author」）");
  });

  it("⑦ 执行轮写白名单：save_user_skill 放行，create_node 仍被拦", async () => {
    const user = "u-guard";
    await seedUser(user);
    const outcome = await runTurn(user, "帮我建个技能，顺便建个页面", {
      multiRound: [
        { ...ACTIVATE },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "list_skills", args: {} }] },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "should-be-blocked", node_label: "不该建", parent_id: "math" } }] },
        { toolCalls: [{ toolName: "save_user_skill", args: {
          title: "心情记录", description: "用户要记录每天心情时用。", instructions: "每天问一句心情并记下。",
        } }] },
        { text: "Skill 已保存；建页面不在本 Skill 能力内。" },
      ],
    });
    assert.ok(
      outcome.trace.some((r) => r.event === "skill_write_blocked" && r.tool_name === "create_node"),
      "执行轮的 create_node 应被写保护拦截（白名单只有 skill-authoring 三件）",
    );
    assert.equal(endedTool(outcome.trace, "save_user_skill")?.result, "success");
    assert.equal(await fse.pathExists(userSkillFile(user, "skill")), true);
  });

  it("⑧ 选路负样本：一次建多页走 batch ⇒ 不进 skill-author、不装三件套、不落盘", async () => {
    const user = "u-neg-batch";
    await seedUser(user);
    const outcome = await runTurn(user, "帮我建三个页面：光合作用、呼吸作用、蒸腾作用", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "一次要建三个页面" } }] },
        { text: "已接单，转交执行轮。" },
        { text: "已确认这是批量建页，转后台执行。" },
      ],
    }, { skillBatchOverrides: {} });

    // ① 选路：这一句必须落 batch
    assert.deepEqual([...activatedSkills(outcome.events)], ["batch"], "「一次建三个页面」应激活 batch");
    assert.ok(!activatedSkills(outcome.events).includes("skill-author"), "不得激活 skill-author");

    // ② 执行轮：装的是 batch 句柄，不是 skill-authoring 三件套
    const batchExec = outcome.captured.find((c) => c.toolNames.includes("start_batch"));
    assert.ok(batchExec, "run2 应装载 batch 句柄（start_batch 在工具集内）");
    for (const name of SKILL_AUTHOR_TOOLS) {
      assert.ok(!batchExec.toolNames.includes(name), `batch 执行轮不得装配 ${name}`);
    }
    for (const c of outcome.captured) {
      assert.ok(!c.system.includes("### skill-author"), "本轮不得注入 skill-author instructions 正文");
    }

    // ③ 没有任何 skill-author 工具被执行，也没有用户 Skill 落盘
    for (const name of SKILL_AUTHOR_TOOLS) {
      assert.ok(!startedTools(outcome.events).includes(name), `负样本：不得调用 ${name}`);
      assert.equal(endedTool(outcome.trace, name), undefined, `负样本：trace 里不得出现 ${name}`);
    }
    assert.deepEqual([...(await listUserSkillDirs(user))], [], "负样本：不得落盘任何用户 Skill");
  });

  it("⑨ 选路负样本（反向）：模型误激活 skill-author 但用户要的是批量建页 ⇒ 仍不得落盘/不得 list", async () => {
    const user = "u-neg-author";
    await seedUser(user);
    const outcome = await runTurn(user, "帮我建三个页面：光合作用、呼吸作用、蒸腾作用", {
      multiRound: [
        { ...ACTIVATE },
        { text: "已接单。" },
        { text: "这个请求其实是建页，不该走 Skill 创建。" },
      ],
    }, { skillBatchOverrides: {} });

    // 即使模型走了 skill-author 执行轮，也不得真的动判重/落盘（结构性反向锁：
    // 走错门时"不产生副作用"仍成立）
    for (const name of SKILL_AUTHOR_TOOLS) {
      assert.ok(!startedTools(outcome.events).includes(name), `反向负样本：不得调用 ${name}`);
    }
    assert.deepEqual([...(await listUserSkillDirs(user))], [], "反向负样本：不得落盘用户 Skill");
  });
});
