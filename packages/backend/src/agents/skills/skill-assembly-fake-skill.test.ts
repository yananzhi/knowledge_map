/**
 * skill-assembly-fake-skill.test.ts — M9 T6 判成物证（TC-M9-9）。
 *
 * "加第 4 个 Skill 只加 1 个 definition 文件 + 1 个表项，agent-flow.ts 零 diff"：
 *  ① 表 API 正常（rank 6 排在全部内置之后）；
 *  ② flow 注入假表跑完整 turn（run1 激活 fake → run2 载 fake_probe、无 activate_skill）；
 *  ③ 假 Skill 的 writableToolNames 生效（fake_probe 放行、create_node 被拒）；
 *  ④ 源码断言：主循环不含任何按 Skill 名硬编码的装配符号，且只读表。
 *
 * 本文件**不修改** agent-flow.ts / tools/index.ts —— 假 Skill 的全部接入都发生在这里
 * （表项 + definition 字面量），这正是 D8 判成标准的机械证明。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { fileURLToPath } from "node:url";
import { executeAgentFlow, type AgentFlowInput } from "../agent-flow.js";
import { createMockModel } from "../mock-llm.js";
import { ChatService } from "../../services/chat-service.js";
import { TestContext } from "../test-context.js";
import { readTraceLog } from "../trace.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import {
  createSkillAssemblyTable,
  BUILTIN_SKILL_ENTRIES,
  type SkillAssemblyEntry,
} from "./assembly-table.js";
import type { AgentToolDef } from "../tools/types.js";
import type { SkillToolFactory } from "./types.js";
import type { SSEEvent } from "@knowledge-world/shared";

const USER = "u1";
const TEST_DIR = path.join(process.cwd(), `data-test-m9-fake-${process.pid}-${Date.now()}`);

/** 假 Skill：1 个 definition 字面量 + 1 个表项 + 1 个槽位绑定，零主循环改动（M11-D1 形态）。 */
const FAKE_ENTRY: SkillAssemblyEntry = {
  definition: {
    manifest: { name: "fake", description: "假 Skill（测试专用）", version: 1 },
    instructions: "## Fake\n只做探针调用。",
    toolGroups: ["fake-probe"], // M11-D1：Skill 自己声明要哪个槽位
  },
  // quiz 占 rank 6（B3）⇒ 假 Skill 取 7，仍排在全部内置之后
  delegationRank: 8,
  writableToolNames: ["fake_probe"],
};

/** M11-D1 的槽位注入缝：新引擎 = 表 1 行 + definition 声明 1 行（生产不需要这条缝）。 */
const FAKE_SLOTS: Record<string, SkillToolFactory> = {
  "fake-probe": (): Record<string, AgentToolDef> => ({
    fake_probe: {
      description: "测试探针（放行写）",
      readOnly: false,
      silent: false,
      mapDirty: false,
      execute: async () => ({ success: true, result: "success", display: "probe ok" }),
    } as unknown as AgentToolDef,
  }),
};

const FAKE_TABLE = createSkillAssemblyTable(
  [...BUILTIN_SKILL_ENTRIES, FAKE_ENTRY],
  { extraSlots: FAKE_SLOTS },
);

function llmConfig() {
  return {
    protocol: "openai",
    provider: "mock",
    model: "mock-model",
    api_key: "test-key",
    base_url: "http://localhost",
  };
}

async function collectSSEEvents(generator: AsyncGenerator<SSEEvent>): Promise<SSEEvent[]> {
  const events: SSEEvent[] = [];
  for await (const e of generator) events.push(e);
  return events;
}

describe("M9 TC-M9-9：第 4 个假 Skill 只加表项（主循环零 diff）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("① 表 API：假 Skill（rank 7）排在全部内置之后，槽位按声明解析", () => {
    assert.deepEqual(FAKE_TABLE.names(), ["batch", "learning", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching", "fake"]);
    assert.deepEqual(FAKE_TABLE.delegationOrder(), ["learning", "batch", "recap", "skill-author", "html-authoring", "quiz", "physics-station-teaching", "fake"]);
    assert.deepEqual(FAKE_TABLE.loadSkillsFor("fake"), ["fake"]);
    // M11-D1：按 definition 声明的槽位名装配（id 即槽位名，无 legacyFlag）
    assert.deepEqual(FAKE_TABLE.resolveLoaders({ toolGroups: ["fake-probe"] }).map((l) => l.id), ["fake-probe"]);
    assert.ok(FAKE_TABLE.knownNames().has("fake"));
  });

  it("②③ flow 注入假表：run1 manifest 多一行 / run2 载 fake_probe / 写白名单生效", async () => {
    const ctx = new TestContext(TEST_DIR);
    await ctx.initUser(USER, [{ id: "math", label: "数学" }]);
    const index = await ctx.chatService.readIndex(USER);
    if (!index.active_session_id) await ctx.chatService.createSession(USER);

    const systems: string[] = [];
    const toolNameSteps: string[][] = [];
    const model = createMockModel({
      multiRound: [
        { toolCalls: [{ toolName: "activate_skill", args: { skill: "fake", reason: "测试假 Skill" } }] },
        { text: "已接单。" },
        // run2（执行轮）：probe 放行 → create_node 被写保护拒 → 收尾
        { toolCalls: [{ toolName: "fake_probe", args: {} }] },
        { toolCalls: [{ toolName: "create_node", args: { node_id: "fake-hedge", node_label: "不该建", parent_id: "math" } }] },
        { text: "完成。" },
      ],
      onCallOptions: (options: Record<string, unknown>) => {
        // AI SDK 把 system 折进 prompt[0]（role=system），doStream 选项无顶层 system 字段。
        const prompt = options.prompt as ReadonlyArray<{ role?: unknown; content?: unknown }> | undefined;
        const sysMsg = prompt?.find((m) => m.role === "system");
        if (typeof sysMsg?.content === "string") systems.push(sysMsg.content);
        const tools = (options as { tools?: ReadonlyArray<{ name?: unknown }> }).tools;
        if (tools) toolNameSteps.push(tools.map((t) => String(t.name)));
      },
    });

    const events = await collectSSEEvents(executeAgentFlow({
      userId: USER,
      userMessage: "跑一下假 Skill",
      dataDir: TEST_DIR,
      llmConfig: llmConfig(),
      modelOverride: model as never,
      skillBatch: true,
      skillAssembly: FAKE_TABLE,
    } satisfies AgentFlowInput));

    // ② run1 system：manifest 多出 fake 一行（表驱动，主循环零 diff）
    assert.ok(systems.length >= 1, "应捕获到发送的 system");
    assert.ok(
      systems[0].includes("- fake: 假 Skill（测试专用）"),
      `run1 system 应含 fake manifest 行，实际尾部: ${systems[0].slice(-400)}`,
    );
    // onCallOptions 按 **step** 触发（非按 run）：run1 的每步 27 件（BASE 22 + 自检 4 + activate_skill），
    // run2 的每步 23 件（BASE 22 + fake_probe）。按特征定位而非按序号。
    // （BASE 2026-09-19 由 20 增为 21：新增 combine_pages；B3 由 21 减为 19：quiz 2 件移出 BASE；
    //  L3 自检下放 2026-09-29：主聊天轮 run1 +4（selfcheck_run/archive_page/adopt_page/backfill_binding），
    //  run2 有 activeSkill 故不接；2026-10-01 内置依赖树 +2（get_learning_prerequisites/search_knowledge）
    //  ⇒ BASE 21、run1 26、run2 22；2026-10-30 V15 软链接 +1（create_link_node）⇒ BASE 22、run1 27、run2 23。
    //  activate_skill 在两轮都保持末位/缺席语义不变。）
    const run1Tools = toolNameSteps[0] ?? [];
    const run2Tools = toolNameSteps.find((names) => names.includes("fake_probe")) ?? [];
    assert.equal(run1Tools.length, 27, `run1 工具应 27 件，实际 ${run1Tools.length}`);
    assert.equal(run1Tools[run1Tools.length - 1], "activate_skill");
    assert.ok(!run1Tools.includes("fake_probe"), "run1 不得载执行轮工具（渐进披露）");
    assert.ok(run2Tools.length > 0, "run2 应实际发生（委托走通）");
    assert.equal(run2Tools.length, 23, `run2 工具应 23 件，实际 ${run2Tools.length}`);
    assert.ok(run2Tools.includes("fake_probe"), "run2 应载表项声明的 fake_probe");
    assert.ok(!run2Tools.includes("activate_skill"), "run2 不得保留 activate_skill（chainContinues 缺席）");
    assert.ok(!run2Tools.includes("start_batch"), "run2 不得载 batch 句柄");

    // ③ 写白名单：fake_probe 放行、create_node 被拒
    const doneEvent = events.find((e) => e.type === "done") as { trace_id?: string } | undefined;
    assert.ok(doneEvent?.trace_id, "done 应带 trace_id");
    const trace = await readTraceLog(TEST_DIR, USER, doneEvent.trace_id!);
    const blocked = trace
      .filter((e) => (e as { event?: string }).event === "skill_write_blocked")
      .map((e) => String((e as { tool_name?: unknown }).tool_name));
    assert.deepEqual(blocked, ["create_node"], `只应拦 create_node，实际: ${JSON.stringify(blocked)}`);
    const probeEnd = trace.filter((e) =>
      (e as { event?: string }).event === "tool_call_end"
      && (e as { tool_name?: unknown }).tool_name === "fake_probe");
    assert.ok(probeEnd.length >= 1, "fake_probe 应实际执行成功（白名单放行）");
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "fake-hedge", "node.json")),
      false,
      "被拒的对冲建页不得落盘",
    );

    // 委托链走通：单 done + run1/run2 各一条 assistant
    assert.equal(events.filter((e) => e.type === "done").length, 1, "全局单 done");
    const history = await new ChatService(TEST_DIR).readHistory(USER);
    assert.equal(history.filter((m) => m.role === "user").length, 1);
    assert.equal(history.filter((m) => m.role === "assistant").length, 2, "run1+run2 各一条");
  });

  it("④ 源码断言：主循环无按 Skill 名硬编码的装配符号，且只读表", async () => {
    const agentFlowPath = fileURLToPath(new URL("../agent-flow.ts", import.meta.url));
    const src = await fse.readFile(agentFlowPath, "utf8");
    for (const forbidden of [
      "loadLearningTools",
      "loadBridgeTools",
      "makeBatchJobTools",
      "isSkillBatchRun2",
      "isSkillLearningRun2",
      "LEARNING_TOOL_NAMES",
      "START_BATCH_TOOL_NAME",
      "QUERY_BATCH_TOOL_NAME",
      "CANCEL_BATCH_TOOL_NAME",
      "LIST_BATCHES_TOOL_NAME",
    ]) {
      assert.ok(!src.includes(forbidden), `agent-flow.ts 不得再出现 "${forbidden}"（应走装配表）`);
    }
    assert.ok(src.includes("SKILL_ASSEMBLY"), "agent-flow.ts 应读装配表");
  });
});
