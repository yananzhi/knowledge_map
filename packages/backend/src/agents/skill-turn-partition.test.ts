/**
 * skill-turn-partition.test.ts — turn 起点三桶分区单测 + 集成（重构 S4）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §2。
 * 范围：停用排除（exclude）→ 常驻分流（always）→ 装配表过滤（without）→
 * 激活提示（hint）→ 生产链路集成（mock LLM，直调 executeAgentFlow）。
 * 默认态零漂移由本文件 + 既有全套件共同锁定（见末条用例）。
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
import { createSkillRegistry } from "./skills/loader.js";
import { registerFromDirectories, USER_FILE_RANK } from "./skills/file-source.js";
import {
  BUILTIN_SKILL_ENTRIES,
  createSkillAssemblyTable,
  SKILL_ASSEMBLY,
} from "./skills/assembly-table.js";
import { BATCH_SKILL } from "./skills/batch/definition.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-turn-partition-${process.pid}-${Date.now()}`);
const USER = "u1";
const USER_PLAIN = "u2";

const VALID_ANCHOR = "VALID_FILE_ANCHOR_7Q2Z";
const SYS_ANCHOR = "SYS_FILE_ANCHOR_4M9X";

function writeSkill(root: string, name: string, content: string): void {
  fse.outputFileSync(path.join(root, name, "SKILL.md"), content);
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
  userId: string,
  userMessage: string,
  script: Parameters<typeof createMockModel>[0],
): Promise<{
  systems: string[];
  events: SSEEvent[];
  history: Awaited<ReturnType<ChatService["readHistory"]>>;
}> {
  const captured: Array<Record<string, unknown>> = [];
  const chatService = new ChatService(TEST_DIR);
  const historyBefore = (await chatService.readHistory(userId)).length;
  const model = createMockModel({ ...script, onCallOptions: (options) => captured.push(options) });
  const generator = executeAgentFlow({
    userId,
    userMessage,
    dataDir: TEST_DIR,
    llmConfig: llmConfig(),
    modelOverride: model as never,
    skillBatch: true,
  } satisfies AgentFlowInput);
  const events: SSEEvent[] = [];
  for await (const event of generator) events.push(event);
  return {
    systems: captured.map((o) => systemOf(o)),
    events,
    history: (await chatService.readHistory(userId)).slice(historyBefore),
  };
}

/** SSE tool_call_end 结果体投影（agent-flow 内建形状，跨包取回时收窄）。 */
function toolEndDisplays(events: readonly SSEEvent[]): Array<{ tool: string; result: string; display: string }> {
  const out: Array<{ tool: string; result: string; display: string }> = [];
  for (const e of events) {
    const row = e as unknown as {
      type?: string;
      result?: { tool_name?: string; result?: string; display?: string };
    };
    if (row.type === "tool_call_end" && row.result?.tool_name) {
      out.push({
        tool: row.result.tool_name,
        result: row.result.result ?? "",
        display: row.result.display ?? "",
      });
    }
  }
  return out;
}

describe("turn 起点三桶分区（S4）", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER);
    await ctx.initUser(USER_PLAIN, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER_PLAIN);
    const root = path.join(TEST_DIR, USER, "skills");
    writeSkill(
      root,
      "valid-file",
      `---\nname: valid-file\ndescription: "命中测试用。"\nversion: 1\n---\n## 有效\n${VALID_ANCHOR}\n`,
    );
    writeSkill(root, "sys-file", `---\nname: sys-file\nload: system\nversion: 1\n---\n## 常驻\n${SYS_ANCHOR}\n`);
    writeSkill(
      root,
      "off-file",
      `---\nname: off-file\ndescription: "停用测试用。"\nversion: 1\n---\n## 停用\n不应出现\n`,
    );
    await fse.writeJson(path.join(TEST_DIR, USER, "skills-state.json"), {
      version: 1,
      disabledSkillIds: ["batch", "off-file"],
    });
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("① exclude：停用名裁决前静默剔除（不注册、不 skipped、不 warn、不抢槽位）", () => {
    const dir = path.join(TEST_DIR, "fs-exclude");
    writeSkill(dir, "off", `---\nname: off\ndescription: d\n---\nbody`);
    writeSkill(dir, "on", `---\nname: on\ndescription: d\n---\nbody`);
    const warns: string[] = [];
    const result = registerFromDirectories(
      [{ dir, source: "user-file", rank: USER_FILE_RANK }],
      { onWarn: (m) => warns.push(m) },
    );
    // 对照组：不过 exclude 时两者都注册
    assert.deepEqual(result.registered, ["off", "on"]);

    const warns2: string[] = [];
    const registry2 = createSkillRegistry();
    const result2 = registerFromDirectories(
      [{ dir, source: "user-file", rank: USER_FILE_RANK }],
      { registry: registry2, exclude: new Set(["off"]), onWarn: (m) => warns2.push(m) },
    );
    assert.deepEqual(result2.registered, ["on"]);
    assert.deepEqual(result2.skipped, []);
    assert.deepEqual(warns2, []);
    assert.ok(!registry2.buildManifestSection().includes("off:"));
  });

  it("② 常驻分流：system 赢家进 always、永不进 registry/manifest", () => {
    const dir = path.join(TEST_DIR, "fs-always");
    writeSkill(dir, "sys", `---\nname: sys\nload: system\n---\nSYS_BODY`);
    writeSkill(dir, "dem", `---\nname: dem\ndescription: d\n---\nDEM_BODY`);
    const registry = createSkillRegistry();
    const result = registerFromDirectories(
      [{ dir, source: "user-file", rank: USER_FILE_RANK }],
      { registry, onWarn: () => {} },
    );
    assert.deepEqual(result.registered, ["dem"]);
    assert.equal(result.always.length, 1);
    assert.equal(result.always[0].manifest.name, "sys");
    assert.equal(result.always[0].instructions, "SYS_BODY");
    assert.equal(registry.get("sys"), undefined);
    assert.ok(!registry.buildManifestSection().includes("sys"));
  });

  it("③ 内置保护不分 kind：system 文件敢叫 batch 照样被拦", () => {
    const dir = path.join(TEST_DIR, "fs-protected");
    writeSkill(dir, "batch", `---\nname: batch\nload: system\n---\n假常驻`);
    const registry = createSkillRegistry();
    registry.register(BATCH_SKILL);
    const result = registerFromDirectories(
      [{ dir, source: "user-file", rank: USER_FILE_RANK }],
      { registry, onWarn: () => {} },
    );
    assert.equal(result.always.length, 0);
    assert.ok(result.skipped.some((s) => s.reason.includes("protected builtin")));
  });

  it("④ assembly.without：快路径同对象 + 过滤 + 槽位表不丢", () => {
    assert.equal(SKILL_ASSEMBLY.without(new Set()), SKILL_ASSEMBLY);
    assert.equal(SKILL_ASSEMBLY.without(new Set(["nope"])), SKILL_ASSEMBLY);
    const filtered = SKILL_ASSEMBLY.without(new Set(["batch"]));
    assert.notEqual(filtered, SKILL_ASSEMBLY);
    assert.ok(!filtered.names().includes("batch"));
    assert.ok(!filtered.delegationOrder().includes("batch"));
    assert.ok(!filtered.knownNames().has("batch"));
    assert.ok(filtered.names().includes("learning"));
    // 假槽位表透传：重建时丢 slotTable 会在此抛未知槽位
    const fake = createSkillAssemblyTable(
      [{
        definition: {
          manifest: { name: "fake-a", description: "d", version: 1 },
          instructions: "i",
          toolGroups: ["fake-slot"],
        },
        delegationRank: 1,
      }],
      { extraSlots: { "fake-slot": () => ({}) } },
    );
    const fakeKept = fake.without(new Set(["other"]));
    assert.equal(fakeKept, fake);
    assert.deepEqual(fakeKept.resolveLoaders({ toolGroups: ["fake-slot"] }).map((l) => l.id), ["fake-slot"]);
    assert.deepEqual(fake.without(new Set(["fake-a"])).names(), []);
  });

  it("⑤ 内置恒为按需（S4 前提锁：builtin 注册循环无需分流分支）", () => {
    for (const e of BUILTIN_SKILL_ENTRIES) {
      assert.equal(e.definition.load ?? "on-demand", "on-demand", `${e.definition.manifest.name} 必须按需`);
    }
  });

  it("⑥ 生产链路：manifest 三桶 + 激活三态 + 执行轮 + 单消息单 done", async () => {
    const { systems, events, history } = await runTurn(USER, "请用有效 Skill 干活", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "valid-file", reason: "命中" } }] },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "sys-file", reason: "试常驻" } }] },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "off-file", reason: "试停用" } }] },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "试停用内置" } }] },
        { text: "已接单，转交执行轮。" },
        { text: "执行轮收尾。" },
      ],
    });

    const run1 = systems[0] ?? "";
    // manifest 段投影（S5 起 run1 另有常驻块含系统名，故只在清单段内断言有无）
    const manifestStart = run1.indexOf("可用 Skill");
    const manifestEnd = run1.indexOf("## Skill 激活协议");
    assert.ok(manifestStart >= 0 && manifestEnd > manifestStart, "run1 应含 manifest 清单段");
    const manifest = run1.slice(manifestStart, manifestEnd);
    // manifest：只有启用的按需（内置 batch 被停用 ⇒ 无 batch 行；系统/停用文件 ⇒ 无行）
    assert.ok(manifest.includes("- valid-file: 命中测试用。"), "run1 应含启用的按需文件行");
    assert.ok(!manifest.includes("sys-file"), "manifest 不得含系统 Skill 名");
    assert.ok(!manifest.includes("off-file"), "manifest 不得含停用 Skill 名");
    assert.ok(!manifest.includes("- batch:"), "manifest 不得含停用内置行");
    assert.ok(manifest.includes("- learning:"), "manifest 应含其它启用内置行");
    // 常驻块（S5）：系统正文在 run1 即注入（与 manifest 分离）
    assert.ok(run1.includes("### sys-file") && run1.includes(SYS_ANCHOR), "run1 常驻块应含系统正文");

    // 激活三态（经 SSE tool_call_end 的 display 断言，不读 trace 私有形状）
    const ends = toolEndDisplays(events).filter((x) => x.tool === "activate_skill");
    assert.equal(ends.filter((x) => x.result === "success").length, 1, "仅 valid-file 应激活成功");
    assert.ok(ends.some((x) => x.display.includes("常驻") && x.display.includes("无需激活")), "常驻应报无需激活");
    assert.equal(ends.filter((x) => x.display.includes("已停用")).length, 2, "两个停用应各报一次已停用");

    // 执行轮：valid-file 全文进 system，常驻正文不得串入
    const exec = systems.find((s) => s.includes("## 已激活 Skill"));
    assert.ok(exec !== undefined, "应起执行轮");
    assert.ok(exec.includes("### valid-file") && exec.includes(VALID_ANCHOR));
    assert.ok(exec.includes(SYS_ANCHOR), "执行轮含常驻正文（S5：runN base 同拼常驻块）");

    // run 判定：同一 turn 用户消息只落一条 + 单 done
    assert.equal(history.filter((m) => m.role === "user").length, 1);
    assert.equal(events.filter((e) => e.type === "done").length, 1);
  });

  it("⑦ 默认态（无 skills/ 无状态文件）：manifest 含 6 内置行（按序）+ 无常驻块", async () => {
    const { systems } = await runTurn(USER_PLAIN, "你好", { multiRound: [{ text: "你好呀。" }] });
    const run1 = systems[0] ?? "";
    const lines = ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz"];
    let last = -1;
    for (const name of lines) {
      const at = run1.indexOf(`- ${name}:`);
      assert.ok(at > last, `manifest 应按序含 ${name} 行`);
      last = at;
    }
    assert.ok(!run1.includes("常驻"), "默认态不得含常驻块");
  });
});
