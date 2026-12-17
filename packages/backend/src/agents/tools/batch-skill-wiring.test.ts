/**
 * batch-skill-wiring.test.ts — B3a batch Skill 定义 + run1 接线 + 全链路 mock（TDD 先行）。
 *
 * 覆盖设计文档 plan/tmp/2026-09-08-b3a-batch-definition.md 的 D1/D2/D3/D5。
 * D4 选路集是真 LLM，非 smoke 常驻（见 scripts/b3a-routing-set.experiment.ts + 结果归档）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { streamText, stepCountIs } from "ai";
import { createMockModel } from "../mock-llm.js";
import { createAgentTools } from "./index.js";
import { createSkillRegistry } from "../skills/loader.js";
import { ACTIVATE_SKILL_TOOL_NAME } from "../skills/activate-skill-tool.js";
import { BATCH_SKILL, BATCH_SKILL_NAME } from "../skills/batch/definition.js";
import { makeBatchJobTools, START_BATCH_TOOL_NAME, QUERY_BATCH_TOOL_NAME } from "../orchestrator/batch-job-tools.js";
import { queryBatchJob } from "../orchestrator/background-batch.js";
import { buildNextRunSystem } from "../runtime/skill-loop.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { SkillActivation } from "../skills/types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-b3a-${process.pid}-${Date.now()}`);

const MOCK_LLM_CONFIG: LLMConfig = {
  protocol: "openai", provider: "mock", model: "mock-model",
  api_key: "mock-key", base_url: "http://mock", max_tokens: 4096,
};

const TEST_HTML = `<!DOCTYPE html><html><head><title>T</title></head><body><div id="a"><canvas id="c"></canvas></div></body></html>`;

async function setupNode(userId: string, nodeId: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(path.join(nodeDir, `${nodeId}.html`), TEST_HTML);
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [`${nodeId}.html`],
  });
}

describe("B3a wiring switch (D1)", () => {
  it("缺省关闭：工具集不含 activate_skill", () => {
    const tools = createAgentTools("u-off", TEST_DIR);
    assert.equal(tools[ACTIVATE_SKILL_TOOL_NAME], undefined);
  });

  it("开启：仅多 activate_skill 一个（start/query/cancel 不在 run1）", () => {
    const off = createAgentTools("u-off", TEST_DIR);
    const on = createAgentTools("u-on", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { batchJobDeps: { userId: "u-on", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG } });
    assert.ok(on[ACTIVATE_SKILL_TOOL_NAME]);
    assert.deepEqual(
      Object.keys(on).sort().filter((k) => k !== ACTIVATE_SKILL_TOOL_NAME),
      Object.keys(off).sort(),
    );
    assert.equal(on[START_BATCH_TOOL_NAME], undefined);
    assert.equal(on[QUERY_BATCH_TOOL_NAME], undefined);
  });
});

describe("B3a definition content (D2)", () => {
  it("manifest 非空 + instructions 含 5 锚点", () => {
    assert.equal(BATCH_SKILL.manifest.name, BATCH_SKILL_NAME);
    assert.ok(BATCH_SKILL.manifest.description.trim().length > 0);
    for (const anchor of ["一页一", "dependsOn", "acceptance", "query_batch", "start_batch"]) {
      assert.ok(BATCH_SKILL.instructions.includes(anchor), `instructions 缺锚点: ${anchor}`);
    }
  });

  it("F-R1-9/F-R1-12：manifest 学习计划 defer + 终态后继续节", () => {
    assert.ok(
      BATCH_SKILL.manifest.description.includes("有学习计划上下文的建页"),
      "manifest 应声明学习计划建页走 learning（防抢确认单）",
    );
    assert.ok(
      BATCH_SKILL.instructions.includes("### 终态后继续"),
      "instructions 应有终态后继续节（防终态静默重开）",
    );
  });
});

describe("B3a full chain mock (D3)", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("run1 真工具激活 → run2 真 start_batch 落盘 → query 到 completed", async () => {
    await setupNode("u1", "node-a");
    const activated: SkillActivation[] = [];
    const registry = createSkillRegistry();
    const run1Tools = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      {
        registry,
        batchJobDeps: { userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG },
        onSkillActivated: (a) => { activated.push(a); },
      });

    // run1：mock 调真 activate_skill
    const run1 = streamText({
      model: createMockModel({
        multiRound: [
          { toolCalls: [{ toolName: ACTIVATE_SKILL_TOOL_NAME, args: { skill: "batch", reason: "批量建页" } }] },
          { text: "启动批量任务" },
        ],
      }) as never,
      system: `Core. ${registry.buildManifestSection()}`,
      prompt: "批量生成 1 个探索页",
      tools: { [ACTIVATE_SKILL_TOOL_NAME]: run1Tools[ACTIVATE_SKILL_TOOL_NAME] } as never,
      stopWhen: stepCountIs(5),
    });
    for await (const _p of run1.fullStream) { /* drain */ }
    await run1.text;
    assert.equal(activated.length, 1);
    assert.equal(activated[0].skill, "batch");
    const steps1 = await (run1 as unknown as { steps: Promise<Array<{ response: { messages: unknown[] } }>> }).steps;
    const history1 = steps1.flatMap((s) => s.response.messages);
    assert.ok(history1.length > 0);

    // run2：真 batch 工具 + 真拼装 + 真引擎（mock planner/sub）。
    // 注：LLM 侧“先 start 拿 id 再 query”的时序无法用固定 mock 表达（mock 回显不了运行时 id），
    // 故 run2 的 LLM 调度形状由 P0 实验覆盖；此处验证真工具 + 真拼装 + 真引擎的执行链路。
    const system2 = buildNextRunSystem("Core.", [BATCH_SKILL]);
    assert.ok(system2.includes("batch"));
    assert.ok(system2.includes("query_batch"));
    const jobTools = makeBatchJobTools({
      userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG,
      defaultParentSessionId: "sess-1",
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
      }),
      subAgentModelOverride: createMockModel({ text: "report" }),
    });
    const started = await jobTools[START_BATCH_TOOL_NAME].execute({ user_request: "批量生成 1 个探索页" });
    assert.equal(started.success, true);
    const batchId = (started.data as { batch_id: string }).batch_id;
    let summary = await queryBatchJob("u1", TEST_DIR, batchId);
    for (let i = 0; i < 150 && summary.status !== "completed" && summary.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 100));
      summary = await queryBatchJob("u1", TEST_DIR, batchId);
    }
    assert.equal(summary.status, "completed");
    const queried = await jobTools[QUERY_BATCH_TOOL_NAME].execute({ batch_id: batchId });
    assert.equal(queried.success, true);
    assert.equal((queried.data as { status?: unknown }).status, "completed");
  });

  it("run1 调未知 skill：真工具返回 error，不进 run2", async () => {
    const run1Tools = createAgentTools("u1", TEST_DIR,
      undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
      { batchJobDeps: { userId: "u1", dataDir: TEST_DIR, llmConfig: MOCK_LLM_CONFIG } });
    const result = await run1Tools[ACTIVATE_SKILL_TOOL_NAME].execute({ skill: "research", reason: "x" });
    assert.equal(result.success, false);
  });
});
