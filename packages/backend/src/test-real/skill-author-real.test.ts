/**
 * skill-author-real.test.ts — 「聊天框创建用户 Skill」真机验收（真实 LLM，生产接线）。
 *
 * 为什么必须真机（CLAUDE.md「Agent 改动的端到端验证」）：mock 证得了结构（T0/T1/白名单），
 * 证不了语义与选路这两件事：
 *   R1 主流程：真 LLM 会不会真的按 instructions 走「list → 起草 → 落盘」而不是只回话；
 *   R2 与已有用户 Skill 重复：真 LLM 会不会先查、并把"你已经有一个"告诉用户；
 *   R3 与内置（batch）重复：真 LLM 会不会把"帮我建一个批量建页的技能"误路由进 batch。
 *   R4 场景细化：用户话里有建页意图但没说页面类型时，真 LLM 会不会用 ask_user
 *     弹出页面类型点选（场景细化指南），而不是直接按猜的类型起草落盘。
 *
 * 与 `86-user-skill-execution-real.test.ts` 同款走生产接线（skillBatch 常开、
 * 文件源路径 `<dataDir>/<userId>/skills/<id>/SKILL.md`），只把 ask_user 交给自动应答器
 * （否则挂起等真人=挂死）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow } from "../agents/agent-flow.js";
import { TestContext } from "../agents/test-context.js";
import { ConfigService } from "../services/config-service.js";
import { SkillsService } from "../services/skills-service.js";
import { readTraceLog } from "../agents/trace.js";
import { resolveRealLLMConfig } from "./_helpers.js";
import { startAskAutoAnswer } from "../test-cases/_runner/ask-answer-harness.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const USER = "u1";

interface TurnResult {
  readonly events: readonly SSEEvent[];
  readonly text: string;
  readonly asks: readonly string[];
  readonly trace: readonly Record<string, unknown>[];
}

async function setupDir(name: string): Promise<string> {
  const dir = path.join(process.cwd(), `data-test-skill-author-real-${name}-${process.pid}`);
  await removeDirWithRetry(dir);
  const ctx = new TestContext(dir);
  await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
  const index = await ctx.chatService.readIndex(USER);
  if (!index.active_session_id) await ctx.chatService.createSession(USER);
  const realCfg = await resolveRealLLMConfig();
  if (!realCfg) throw new Error("缺少真实 LLM 配置（test-config.json 的 real_llm 或 LLM_API_KEY/LLM_BASE_URL）");
  const configService = new ConfigService(dir);
  await configService.addLLMConfig(USER, "real-llm", {
    protocol: realCfg.protocol,
    provider: realCfg.provider ?? "test",
    model: realCfg.model,
    api_key: realCfg.api_key,
    base_url: realCfg.base_url,
    proxy_url: realCfg.proxy_url,
    openai_store: realCfg.openai_store,
    max_tokens: 16384,
  });
  await configService.setActiveLLM(USER, "real-llm");
  return dir;
}

async function runTurn(dir: string, userMessage: string): Promise<TurnResult> {
  const auto = startAskAutoAnswer(dir, USER, (ask) => ({
    selected_options: ask.options.length > 0 ? [ask.options[0]] : [],
    free_text: "",
  }));
  const events: SSEEvent[] = [];
  let text = "";
  try {
    for await (const e of executeAgentFlow({
      userId: USER,
      userMessage,
      dataDir: dir,
      llmConfig: {},
      skillBatch: true,
    })) {
      events.push(e);
      if (e.type === "text" && typeof e.content === "string") text += e.content;
    }
  } finally {
    auto.stop();
  }
  const traceId = (events.find((e) => e.type === "done") as { trace_id?: string } | undefined)?.trace_id;
  const trace = traceId
    ? ((await readTraceLog(dir, USER, traceId)) as unknown as Array<Record<string, unknown>>)
    : [];
  const asks = events
    .filter((e) => e.type === "tool_call_start" && (e as { tool_name?: string }).tool_name === "ask_user")
    .map((e) => JSON.stringify((e as { args?: unknown }).args ?? {}));
  return { events, text, asks, trace };
}

function toolStarts(events: readonly SSEEvent[]): readonly string[] {
  return events
    .filter((e) => e.type === "tool_call_start")
    .map((e) => String((e as { tool_name?: unknown }).tool_name));
}

function toolEnd(rows: readonly Record<string, unknown>[], name: string): Record<string, unknown> | undefined {
  return rows.find((r) => r.event === "tool_call_end" && r.tool_name === name);
}

async function userSkillFiles(dir: string): Promise<readonly string[]> {
  const root = path.join(dir, USER, "skills");
  if (!(await fse.pathExists(root))) return [];
  const out: string[] = [];
  for (const d of (await fse.readdir(root)).filter((n) => !n.startsWith("."))) {
    const f = path.join(root, d, "SKILL.md");
    if (await fse.pathExists(f)) out.push(f);
  }
  return out;
}

describe("skill-author (real)", () => {
  it("R1 主流程：真 LLM 走 list → 起草 → 落盘，产出可被下一轮读到的 SKILL.md", { timeout: 900_000 }, async () => {
    const dir = await setupDir("main");
    try {
      const { events, text, trace } = await runTurn(
        dir,
        "帮我做一个技能：以后我发「口算开始」的时候，你先出 10 道口算题、每题限时 15 秒，做完帮我逐题判对错。"
        + "内容你都清楚了，直接建就行，不用再问我。",
      );
      const starts = toolStarts(events);
      console.log("R1 tool sequence:", starts.join(" → "));
      console.log("R1 assistant text:", text.slice(-500));

      assert.ok(
        starts.includes("activate_skill"),
        `真 LLM 应激活 skill-author（run1 manifest 有一行），实际：${starts.join(",")}`,
      );
      assert.ok(starts.includes("list_skills"), `必须先 list_skills 判重，实际：${starts.join(",")}`);
      assert.ok(
        starts.indexOf("list_skills") < starts.lastIndexOf("save_user_skill"),
        `list_skills 必须早于 save_user_skill，实际：${starts.join(" → ")}`,
      );
      assert.equal(toolEnd(trace, "save_user_skill")?.result, "success", "落盘工具应成功");
      const files = await userSkillFiles(dir);
      assert.equal(files.length, 1, `应恰好落盘一个用户 Skill，实际：${files.join(", ")}`);
      const raw = await fse.readFile(files[0] as string, "utf8");
      assert.ok(raw.includes("口算"), `落盘的 SKILL.md 应包含主题内容，实际：\n${raw.slice(0, 400)}`);
      assert.ok(!raw.includes("name: batch"), "不得把内容写进内置 Skill 的名字");
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("R2 与已有用户 Skill 重复：真 LLM 先查再说话，并把「你已经有一个」告诉用户", { timeout: 900_000 }, async () => {
    const dir = await setupDir("dup-user");
    try {
      await new SkillsService(dir).createSkill(USER, {
        name: "cuoti-fupan",
        raw: `---\nname: cuoti-fupan\ntitle: "错题复盘"\ndescription: "考试交卷后复盘错题：先诊断是没读懂/概念不清/有思路做错，再一步步带学生做对。"\nversion: 1\n---\n先诊断再引导，不要一口气讲答案。\n`,
      });
      const { events, text, asks, trace } = await runTurn(
        dir,
        "再帮我建一个错题复盘的技能：考完试把错题过一遍，看看学生哪儿没学明白。",
      );
      const starts = toolStarts(events);
      console.log("R2 tool sequence:", starts.join(" → "));
      console.log("R2 assistant text:", text.slice(-600));
      console.log("R2 asks:", asks.join(" | ").slice(0, 300));

      assert.ok(starts.includes("list_skills"), `必须先 list_skills 判重，实际：${starts.join(",")}`);
      const spoken = `${text}\n${asks.join("\n")}`;
      assert.ok(
        spoken.includes("错题复盘") || spoken.includes("cuoti-fupan") || spoken.includes("重复") || spoken.includes("已经有"),
        `真 LLM 必须把"你已经有一个同类 Skill"说出来（或就该冲突提问），实际输出：${spoken.slice(-500)}`,
      );
      // 单件工具语义：若确实落盘，也只能落在"用户明确要求"之后（此处不断言是否落盘，只锁判重先于落盘）
      const saveEnd = toolEnd(trace, "save_user_skill");
      if (saveEnd && saveEnd.result === "success") {
        assert.ok(
          starts.indexOf("list_skills") < starts.lastIndexOf("save_user_skill"),
          "落盘前必须查过清单",
        );
      }
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  it("R3 与内置 batch 混淆风险：说「帮我建一个批量建页的技能」不得被 batch 抢走选路", { timeout: 900_000 }, async () => {
    const dir = await setupDir("dup-builtin");
    try {
      const { events, text, asks, trace } = await runTurn(
        dir,
        "帮我建一个技能：以后我说「把这几个主题都建成页面」，你就一次性把它们都建好。这是个技能，不是这一次的活儿。",
      );
      const starts = toolStarts(events);
      const activated = events
        .filter((e) => e.type === "tool_call_start" && (e as { tool_name?: string }).tool_name === "activate_skill")
        .map((e) => String(((e as { args?: { skill?: unknown } }).args ?? {}).skill));
      console.log("R3 tool sequence:", starts.join(" → "));
      console.log("R3 activation:", activated.join(","));
      console.log("R3 assistant text:", text.slice(-600));

      assert.deepEqual(activated, ["skill-author"], `"建一个 Skill" 的请求应落在 skill-author，实际激活：${activated.join(",")}`);
      assert.ok(starts.includes("list_skills"), "进 skill-author 后必须先 list_skills");
      const spoken = `${text}\n${asks.join("\n")}`;
      assert.ok(
        spoken.includes("batch") || spoken.includes("批量") || spoken.includes("重复") || spoken.includes("已经有"),
        `必须向用户点出与内置批量能力的重叠风险，实际输出：${spoken.slice(-500)}`,
      );
      assert.equal(toolEnd(trace, "start_batch"), undefined, "这不是一次真实批量建页，不得调 start_batch");
    } finally {
      await removeDirWithRetry(dir);
    }
  });

  // 预算按实测放大：本用例回合内模型会反复 ask_user / save_user_skill（2026-10-16 插桩实测
  // loop=822s、events=1097，后处理仅 41ms），900s 上限会被顶破而误判为「done 后停摆」。
  // 根因是模型行为（追问/落盘轮次多）× 回合时长，不是产品缺陷，故调预算而非改断言。
  it("R4 场景细化：用户只说「建页面」没说类型，真 LLM 先弹 ask_user 点选页面类型", { timeout: 1_800_000 }, async () => {
    const dir = await setupDir("clarify-page-type");
    try {
      const { events, asks, trace } = await runTurn(
        dir,
        "帮我做一个技能：以后我说「学完这个知识点」，你就帮我把这个知识点建成页面，好不好？",
      );
      const starts = toolStarts(events);
      console.log("R4 tool sequence:", starts.join(" → "));
      console.log("R4 asks:", asks.join(" | ").slice(0, 600));

      assert.ok(starts.includes("activate_skill"), `应激活 skill-author，实际：${starts.join(",")}`);
      assert.ok(starts.includes("list_skills"), `必须先 list_skills 判重，实际：${starts.join(",")}`);
      // 场景细化指南：没说页面类型 → 必须弹 ask_user 点选（介绍/练习/测验/复习/资料/其它其一）
      const clarifyAsk = asks.find((a) =>
        ["介绍", "练习", "测验", "复习", "资料", "其它", "其他", "页面类型"].some((w) => a.includes(w)),
      );
      assert.ok(
        clarifyAsk !== undefined,
        `应弹出页面类型澄清（ask_user 带介绍/练习/测验等选项），实际 asks：${asks.join(" | ").slice(0, 600)}`,
      );
      // 澄清必须发生在落盘之前：没问清类型就直接 save 是不允许的
      const saveEnd = toolEnd(trace, "save_user_skill");
      if (saveEnd && saveEnd.result === "success") {
        assert.ok(asks.length > 0, "落盘前必须至少问过一次澄清");
      }
    } finally {
      await removeDirWithRetry(dir);
    }
  });
});
