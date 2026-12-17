/**
 * skill-file-worker.test.ts — 文件源 Skill 是"约定"不是"工序"：执行轮必须能干活。
 *
 * Bug：线上会话 s_20261010_133918_780_0005（三轮建页全灭，9 次 skill_write_blocked，零交付还谎报后台）。
 * 根因：文件 Skill（零工具）激活后，runN 白名单回退到 batch 四件套，base 写全拦；
 * 执行轮又不保留 activate_skill，死路一条；拒绝文案还硬编码 batch，误导模型编造后台进度。
 * 修法（与 recap 解绑，不再"同形"）：
 *   ① 文件执行轮 = 普通 worker 轮：base 写放行（除非同 turn 有后台型激活，此时回退 batch 白名单防对冲）；
 *   ② 文件执行轮保留 activate_skill（可升级到 html-authoring/quiz；链被 loaded 集限界，必然终止）；
 *   ③ 拒绝文案按实际激活集条件式：只有 batch 真被激活才提后台，否则点名实际 Skill。
 *
 * 本文件先红后绿（TDD）：①②④ 在修前失败，③⑤ 修前修后都必须绿（守护项）。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { executeAgentFlow, type AgentFlowInput } from "./agent-flow.js";
import { createMockModel } from "./mock-llm.js";
import { TestContext } from "./test-context.js";
import { ChatService } from "../services/chat-service.js";
import { readTraceLog } from "./trace.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { SSEEvent } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), `data-test-file-worker-${process.pid}-${Date.now()}`);
const USER = "u1";
const SKILL = "convention-timer";
const TIMER_ANCHOR = "STUDY_TIMER_ANCHOR_K7Q2";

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

/** mock 收到的工具名（兼容 AI SDK 两种 options.tools 形状：数组 / 字典）。 */
function toolNamesOf(options: Record<string, unknown>): string[] {
  const tools = options.tools as
    | ReadonlyArray<{ name?: unknown }>
    | Record<string, unknown>
    | undefined;
  if (Array.isArray(tools)) return tools.map((t) => String(t?.name ?? ""));
  if (tools && typeof tools === "object") return Object.keys(tools);
  return [];
}

async function runTurn(
  userMessage: string,
  script: Parameters<typeof createMockModel>[0],
): Promise<{ systems: string[]; toolSteps: string[][]; events: SSEEvent[] }> {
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
  return {
    systems: captured.map((o) => systemOf(o)),
    toolSteps: captured.map((o) => toolNamesOf(o)),
    events,
  };
}

async function traceEvents(traceId: string, event: string): Promise<Array<Record<string, unknown>>> {
  const rows = await readTraceLog(TEST_DIR, USER, traceId);
  return rows.filter((r) => (r as { event?: string }).event === event) as Array<Record<string, unknown>>;
}

function traceIdOf(events: readonly SSEEvent[]): string {
  const done = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
  assert.ok(done?.trace_id, "done 应带 trace_id");
  return done.trace_id as string;
}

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

const CREATE_ARGS = {
  node_id: "math-timer-page",
  node_label: "计时页",
  parent_id: "math",
  node_type: "page:intro",
  html: "<h1>计时</h1><div>学一会儿</div>",
};

describe("文件 Skill 执行轮是 worker（约定≠工序）", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    await ctx.chatService.createSession(USER);
    await fse.outputFile(
      path.join(TEST_DIR, USER, "skills", SKILL, "SKILL.md"),
      `---\nname: ${SKILL}\ndescription: "生成或修改知识页面时加计时器。"\nversion: 1\n---\n## 计时器\n${TIMER_ANCHOR}：页尾加计时面板，localStorage 键名前缀 studyTimer。\n`,
      "utf8",
    );
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("① BUG：约定型文件 Skill 单独激活时，执行轮 create_node 必须成功（零 skill_write_blocked）", async () => {
    const { systems, events } = await runTurn("建一个计时页", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: SKILL, reason: "建页加计时器" } }] },
        { text: "已接单，转交执行轮。" },
        { toolCalls: [{ toolName: "create_node", args: { ...CREATE_ARGS, node_id: "math-timer-page-a" } }] },
        { text: "执行轮：已建好。" },
      ],
    });
    const traceId = traceIdOf(events);
    assert.deepEqual(await traceEvents(traceId, "skill_write_blocked"), [], "约定型执行轮不得有写拦截");
    const created = toolEndDisplays(events).filter((x) => x.tool === "create_node");
    assert.equal(created.length, 1);
    assert.equal(created[0].result, "success", "create_node 应成功");
    assert.ok(
      await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "math-timer-page-a", "node.json")),
      "节点应真实落盘",
    );
    const exec = systems.find((s) => s.includes("## 已激活 Skill"));
    assert.ok(exec?.includes(TIMER_ANCHOR), "执行轮 system 应含文件 Skill 指令（约定真正生效）");
  });

  it("② BUG：文件执行轮保留 activate_skill，可升级到 html-authoring（run3 带 edit_html）", async () => {
    const { toolSteps, events } = await runTurn("建页并精修", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: SKILL, reason: "建页" } }] },
        { text: "已接单。" },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "html-authoring", reason: "要精修 HTML" } }] },
        { text: "已升级，转交 html 执行轮。" },
        { text: "html 执行轮收尾。" },
      ],
    });
    const traceId = traceIdOf(events);
    const continues = await traceEvents(traceId, "skill_continue");
    assert.equal(continues.length, 2, "应委托两次（run1→文件 run2→html run3）");
    assert.ok(
      toolSteps.some((names) => names.includes("edit_html")),
      "run3 应载入 html 链工具（含 edit_html）",
    );
  });

  it("③ 守护：文件 + batch 同激活时，文件轮回退 batch 白名单（create_node 仍被拦，防对冲）", async () => {
    const { events } = await runTurn("批量建页", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量" } }] },
        { toolCalls: [{ toolName: "activate_skill", args: { skill: SKILL, reason: "计时约定" } }] },
        { text: "已接单。" },
        { text: "batch 轮收尾（mock 不调 start）" },
        { toolCalls: [{ toolName: "create_node", args: { ...CREATE_ARGS, node_id: "should-stay-blocked" } }] },
        { text: "文件轮收尾。" },
      ],
    });
    const traceId = traceIdOf(events);
    const blocked = await traceEvents(traceId, "skill_write_blocked");
    assert.deepEqual(
      blocked.map((r) => String(r.tool_name)),
      ["create_node"],
      "batch 在场时文件轮必须回退到 batch 白名单（create_node 被拦）",
    );
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "should-stay-blocked", "node.json")),
      false,
      "被拦的节点不得落盘",
    );
  });

  it("④ BUG：run1 文件激活的拒绝文案不得提后台、必须点名实际 Skill", async () => {
    const { events } = await runTurn("建页", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: SKILL, reason: "建页" } }] },
        { toolCalls: [{ toolName: "create_node", args: { ...CREATE_ARGS, node_id: "run1-blocked" } }] },
        { text: "已接单。" },
        { text: "执行轮收尾。" },
      ],
    });
    const ends = toolEndDisplays(events).filter((x) => x.tool === "create_node");
    assert.equal(ends.length, 1, "run1 拦截一次（执行轮只收尾，无写调用）");
    assert.equal(ends[0].result, "rejected");
    assert.ok(!ends[0].display.includes("后台"), `不得暗示后台接管，实际：${ends[0].display}`);
    assert.ok(!ends[0].display.includes("批量任务"), `不得提批量任务，实际：${ends[0].display}`);
    assert.ok(ends[0].display.includes(SKILL), `必须点名实际 Skill，实际：${ends[0].display}`);
  });

  it("⑤ 守护：batch 的 run1 拒绝文案逐字不变（V1/R3 对冲防护原样保留）", async () => {
    const { events } = await runTurn("批量建页", {
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "batch", reason: "批量" } }] },
        { toolCalls: [{ toolName: "create_node", args: { ...CREATE_ARGS, node_id: "batch-run1-blocked" } }] },
        { text: "已接单。" },
        { text: "执行轮收尾。" },
      ],
    });
    const ends = toolEndDisplays(events).filter((x) => x.tool === "create_node");
    assert.equal(ends.length, 1);
    assert.equal(
      ends[0].display,
      "batch Skill 已激活：本轮只收尾，写操作由后台批量任务执行（重复建页已拦截）。",
    );
  });
});
