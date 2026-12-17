/**
 * skill-batch-coactivation.test.ts — A方案 e2e（自设目标，先失败后通过）。
 *
 * 目标：同一 turn 激活的多个零工具 worker 文件 Skill 必须同批委托、
 * 同一执行轮共同生效 —— 建页轮一次性看到全部文件 Skill 全文。
 *
 * 复现场景（线上声波页事故 s_20261013_141109_498_0001）：
 * run1 同时激活 html-authoring + skill-2 + skill-3，
 * 但旧委托一次只取一个（nextPendingSkill 取首个），导致：
 * run2 只见 html-authoring（create_node 初版无约定）、
 * run3 才见 skill-2（鼓励章节补上）、run4 才见 skill-3（但只读收尾，宠物永不写入）。
 *
 * 本用例用两个文件 Skill（file-a / file-b，各带正文指纹）+ html-authoring，
 * 断言第一执行轮的 system 已同时含两指纹（旧行为下恒失败），
 * 且 create_node 落盘 HTML 含两指纹（端到端共同生效）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { ChatService } from "../services/chat-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-skill-coact-${process.pid}-${Date.now()}`);
const USER = "u1";

const ANCHOR_A = "COACT_ANCHOR_A_7X1Q";
const ANCHOR_B = "COACT_ANCHOR_B_3K9M";

async function writeFileSkill(name: string, description: string, body: string): Promise<void> {
  await fse.outputFile(
    path.join(TEST_DIR, USER, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: "${description}"\nversion: 1\n---\n${body}\n`,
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

describe("A方案：多零工具文件Skill同批委托、建页轮共同生效", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER);
    await writeFileSkill(
      "file-a",
      "建页时追加甲约定。",
      `## 甲约定\n建页正文必须包含指纹 ${ANCHOR_A}，否则视为未生效。`,
    );
    await writeFileSkill(
      "file-b",
      "建页时追加乙约定。",
      `## 乙约定\n建页正文必须包含指纹 ${ANCHOR_B}，否则视为未生效。`,
    );
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("run1激活html+file-a+file-b → 首个执行轮system已含双指纹 → create_node落盘含双指纹", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const model = createMockModel({
      multiRound: [
        // run1：一次激活三个（含工序型 html-authoring + 两个零工具文件 Skill）
        {
          toolCalls: [
            { toolName: "activate_skill", args: { skill: "html-authoring", reason: "建介绍页" } },
            { toolName: "activate_skill", args: { skill: "file-a", reason: "甲约定" } },
            { toolName: "activate_skill", args: { skill: "file-b", reason: "乙约定" } },
          ],
        },
        { text: "已接单，转交执行轮。" },
        // 执行轮：建页（模拟“看到双约定后一次写进去”的合规 LLM）
        {
          toolCalls: [
            {
              toolName: "create_node",
              args: {
                node_id: "math-coact",
                node_label: "同生效页",
                parent_id: "math",
                node_type: "page:intro",
                html: `<h1>同生效</h1><p>${ANCHOR_A}</p><p>${ANCHOR_B}</p>`,
                html_filename: "math-coact",
              },
            },
          ],
        },
        { text: "建好啦。" },
      ],
      onCallOptions: (options) => captured.push(options),
    });
    const chatService = new ChatService(TEST_DIR);
    const historyBefore = (await chatService.readHistory(USER)).length;
    const generator = executeAgentFlow({
      userId: USER,
      userMessage: "建一个介绍页，要同时满足甲乙约定",
      dataDir: TEST_DIR,
      llmConfig: llmConfig(),
      modelOverride: model as never,
      skillBatch: true,
    } satisfies AgentFlowInput);
    const events: SSEEvent[] = [];
    for await (const event of generator) events.push(event);

    const systems = captured.map((o) => systemOf(o));
    const execSystems = systems.filter((s) => s.includes("## 已激活 Skill"));
    assert.ok(
      execSystems.length >= 1,
      `应起执行轮；实际共 ${systems.length} 次 LLM 调用，无一含「## 已激活 Skill」`,
    );

    // 核心：首个执行轮即应同时看到双约定（旧单委托下首轮只见 html-authoring，恒失败）
    const firstExec = execSystems[0] ?? "";
    assert.ok(
      firstExec.includes("### file-a") && firstExec.includes(ANCHOR_A),
      "首个执行轮 system 应含 file-a 全文（含指纹 A）—— 旧行为下缺席",
    );
    assert.ok(
      firstExec.includes("### file-b") && firstExec.includes(ANCHOR_B),
      "首个执行轮 system 应含 file-b 全文（含指纹 B）—— 旧行为下缺席",
    );

    // 同批后：执行轮 system 应为 2 个（首轮 html 全批 + 终轮 file-a/file-b 全批），
    // 旧行为为 3 个（html / html+file-a / html+file-a+file-b 逐轮膨胀）。
    // 注：mock 脚本的第 3 个 round（create_node）被首个执行轮消费后，
    // 第 4 个 round（{ text: "建好啦。" }）落到第二执行轮，故终轮多一次空转 LLM 调用。
    assert.equal(
      execSystems.length,
      2,
      `同批委托后应只有 2 个执行轮 system；实际 ${execSystems.length} 个（旧行为为 3）`,
    );
    // 第二执行轮应同时含双指纹（同批语义），且不再新增轮次
    const secondExec = execSystems[1] ?? "";
    assert.ok(
      secondExec.includes("### file-a") && secondExec.includes("### file-b"),
      "第二执行轮 system 应同时含 file-a 与 file-b 全文（同批语义）",
    );

    // 端到端：页面真实落盘且含双指纹
    const nodePath = path.join(TEST_DIR, USER, "nodes", "math-coact", "node.json");
    assert.ok(await fse.pathExists(nodePath), "create_node 应真实落盘");
    const files = await fse.readdir(path.join(TEST_DIR, USER, "nodes", "math-coact"));
    const htmlFile = files.find((f) => f.endsWith(".html"));
    assert.ok(htmlFile, "应有 HTML 文件落盘");
    const html = await fse.readFile(
      path.join(TEST_DIR, USER, "nodes", "math-coact", htmlFile as string),
      "utf8",
    );
    assert.ok(html.includes(ANCHOR_A), "落盘 HTML 应含指纹 A");
    assert.ok(html.includes(ANCHOR_B), "落盘 HTML 应含指纹 B");

    // turn 完整性：单 user、单 done
    const history = (await chatService.readHistory(USER)).slice(historyBefore);
    assert.equal(history.filter((m) => m.role === "user").length, 1, "同一 turn 用户消息只应落一条");
    assert.equal(events.filter((e) => e.type === "done").length, 1, "整 turn 只应有一个 done");
  });
});
