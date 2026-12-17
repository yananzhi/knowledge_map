/**
 * skill-always-assembly.test.ts — 常驻块装配单测 + 集成（重构 S5）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §3。
 * 范围：插入位置（BASE 后/上下文前）→ run1/run2 装配 → 闲置零漂移红线。
 * 生产链路走真实接线（mock LLM，直调 executeAgentFlow）。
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
import { BASE_SYSTEM_PROMPT, buildSystemPrompt, type AgentContext } from "./context.js";
import { renderAlwaysSection } from "./skills/loader.js";
import type { SkillDefinition } from "./skills/types.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-always-assembly-${process.pid}-${Date.now()}`);
const USER = "u1";

const SYS_ANCHOR_A = "SYS_ANCHOR_A_8K2P";
const SYS_ANCHOR_B = "SYS_ANCHOR_B_3N7Q";
const DEM_ANCHOR = "DEM_ANCHOR_5T1W";

function writeSkill(root: string, name: string, content: string): void {
  fse.outputFileSync(path.join(root, name, "SKILL.md"), content);
}

function emptyCtx(): AgentContext {
  return {
    selected_node: null,
    recent_actions: [],
    map_summary: { subjects: [] },
    profile_summary: null,
    plans_summary: [],
    active_page: null,
  };
}

function llmConfig(): Record<string, unknown> {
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

async function runTurn(
  userMessage: string,
  script: Parameters<typeof createMockModel>[0],
): Promise<{ systems: string[]; events: SSEEvent[] }> {
  const captured: Array<Record<string, unknown>> = [];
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
  return { systems: captured.map((o) => systemOf(o)), events };
}

/** manifest 清单段投影（清单头 → 激活协议头之间；供闲置漂移比对）。 */
function manifestOf(system: string): string {
  const start = system.indexOf("可用 Skill");
  const end = system.indexOf("## Skill 激活协议");
  assert.ok(start >= 0 && end > start, "system 应含 manifest 清单段");
  return system.slice(start, end);
}

describe("常驻块装配（S5）", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER);
    const root = path.join(TEST_DIR, USER, "skills");
    writeSkill(root, "sys-b", `---\nname: sys-b\nload: system\n---\n## 乙\n${SYS_ANCHOR_B}\n`);
    writeSkill(root, "sys-a", `---\nname: sys-a\nload: system\n---\n## 甲\n${SYS_ANCHOR_A}\n`);
    writeSkill(
      root,
      "dem-file",
      `---\nname: dem-file\ndescription: "按需描述。"\n---\n## 按需\n${DEM_ANCHOR}\n`,
    );
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("① 纯函数：空表→空串；混集过滤；ASCII 序；格式逐字", () => {
    assert.equal(renderAlwaysSection([]), "");
    const onDemand: SkillDefinition = {
      manifest: { name: "dem", description: "d", version: 1 },
      instructions: "i",
    };
    assert.equal(renderAlwaysSection([onDemand]), "");
    const zb: SkillDefinition = {
      manifest: { name: "zb", description: "", version: 1 },
      instructions: "ZB",
      load: "system",
    };
    const ap: SkillDefinition = {
      manifest: { name: "ap", description: "", version: 1 },
      instructions: "AP",
      load: "system",
    };
    assert.equal(
      renderAlwaysSection([onDemand, zb, ap]),
      "## 常驻要求（每次生效）\n### ap\nAP\n\n### zb\nZB",
    );
  });

  it("② 插入位置：BASE 后 → 常驻 → 上下文；空常驻与旧字节一致", () => {
    const full = buildSystemPrompt(emptyCtx(), undefined, undefined, undefined, "## 常驻要求（每次生效）\n### x\nX");
    assert.ok(full.startsWith(BASE_SYSTEM_PROMPT), "前缀必须是 BASE 原字节");
    const iAlways = full.indexOf("## 常驻要求");
    const iCtx = full.indexOf("## 当前上下文");
    assert.ok(iAlways > BASE_SYSTEM_PROMPT.length && iAlways < iCtx, "常驻块应在 BASE 后、上下文前");

    const empty = buildSystemPrompt(emptyCtx());
    assert.ok(
      empty.startsWith(`${BASE_SYSTEM_PROMPT}\n\n## 当前上下文\n`),
      "空常驻时 BASE→上下文衔接与旧拼装逐字节一致",
    );
    const emptyExplicit = buildSystemPrompt(emptyCtx(), undefined, undefined, undefined, "");
    assert.equal(emptyExplicit, empty, "显式空串与缺席同义");
  });

  it("③ run1 装配：BASE 前缀 + 常驻块（ASCII 序）+ 上下文 + manifest 行", async () => {
    const { systems } = await runTurn("你好", { multiRound: [{ text: "你好呀。" }] });
    const run1 = systems[0] ?? "";
    assert.ok(run1.startsWith(BASE_SYSTEM_PROMPT), "run1 前缀必须是 BASE 原字节");
    const iAlways = run1.indexOf("## 常驻要求（每次生效）");
    const iCtx = run1.indexOf("## 当前上下文");
    const iManifest = run1.indexOf("可用 Skill");
    assert.ok(iAlways > 0 && iAlways < iCtx && iCtx < iManifest, "顺序：BASE → 常驻 → 上下文 → 清单");
    assert.ok(run1.includes(SYS_ANCHOR_A) && run1.includes(SYS_ANCHOR_B), "两系统正文都在");
    assert.ok(
      run1.indexOf("### sys-a") < run1.indexOf("### sys-b"),
      "常驻块内按 name ASCII 序",
    );
    assert.ok(run1.includes("- dem-file: 按需描述。"), "按需项仍在清单");
    assert.ok(!run1.includes("## 已激活 Skill"), "未激活时无执行段");
  });

  it("④ run2 装配：常驻块与已激活段共存，常驻在前", async () => {
    const { systems } = await runTurn("请干活", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "dem-file", reason: "命中" } }] },
        { text: "已接单，转交执行轮。" },
        { text: "执行轮收尾。" },
      ],
    });
    const exec = systems.find((s) => s.includes("## 已激活 Skill"));
    assert.ok(exec !== undefined, "应起执行轮");
    assert.ok(exec.includes(SYS_ANCHOR_A), "执行轮含常驻正文");
    assert.ok(exec.includes("### dem-file") && exec.includes(DEM_ANCHOR), "执行轮含激活全文");
    assert.ok(
      exec.indexOf("## 常驻要求") < exec.indexOf("## 已激活 Skill"),
      "常驻块在前、已激活段在尾",
    );
  });

  it("⑤ 红线：闲置两轮，BASE+常驻前缀与 manifest 段逐字节一致", async () => {
    const first = await runTurn("第一句", { multiRound: [{ text: "回一。" }] });
    const second = await runTurn("第二句", { multiRound: [{ text: "回二。" }] });
    const run1a = first.systems[0] ?? "";
    const run1b = second.systems[0] ?? "";
    assert.ok(run1a.length > 0 && run1b.length > 0);
    assert.equal(
      run1a.split("## 当前上下文")[0],
      run1b.split("## 当前上下文")[0],
      "BASE+常驻前缀跨轮零漂移",
    );
    assert.equal(manifestOf(run1a), manifestOf(run1b), "manifest 清单段跨轮零漂移");
  });
});
