/**
 * subagent-b2-inheritance.test.ts — S13：page-gen B2 + dispatch 子继承（mock，无真机）。
 *
 * 覆盖：page-gen 主 run B2（分类→拼块→落盘）+ dispatch_child 透传父集合（B1+B2 展平）
 * + 子（animation-gen）按父集合组装 + 跑自己的 B2 + 无快照回落（老行为零变化）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { createMockModel } from "../mock-llm.js";
import { runSubAgentLoop } from "./runner.js";
import { pageGenSpec } from "./page-gen-spec.js";
import { animationGenSpec } from "./animation-gen-spec.js";
import { buildDispatchChildTool } from "./dispatch-child-tool.js";
import { createBatchRecord } from "../orchestrator/orchestrator.js";
import { TaskBatchService } from "../../services/task-batch-service.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { readAgentFile, listAgentFiles } from "../trace.js";
import type { SkillSnapshot } from "@knowledge-world/shared";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { SubAgentRunInput } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-b2-inherit-${process.pid}-${Date.now()}`);
const USER = "u1";

function systemOf(options: Record<string, unknown>): string {
  if (typeof options.system === "string" && options.system.length > 0) return options.system;
  const prompt = options.prompt;
  if (!Array.isArray(prompt)) return "";
  return prompt
    .filter((m) => (m as { role?: string } | undefined)?.role === "system")
    .map((m) => {
      const content = (m as { content?: unknown }).content;
      return typeof content === "string" ? content : "";
    })
    .join("\n");
}

async function writeSkillFile(name: string, body: string): Promise<void> {
  await fse.outputFile(
    path.join(TEST_DIR, USER, "skills", name, "SKILL.md"),
    `---\nname: ${name}\ndescription: "${name}描述。"\nversion: 1\n---\n${body}\n`,
    "utf8",
  );
}

async function setupNodeHtml(nodeId: string, filename: string): Promise<void> {
  const nodeDir = path.join(TEST_DIR, USER, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  await fse.writeFile(
    path.join(nodeDir, filename),
    `<!DOCTYPE html><html><head><title>T</title></head><body><div id="anim">占位</div></body></html>`,
  );
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: nodeId, label: nodeId, parent: "root", children: [],
    status: "need_review", node_type: "page", html_files: [filename],
  });
}

/** 读某 agent 文件的 pagegen_skill_activate 事件（按 source 分组返回 skills）。 */
async function skillEventsOf(agentId: string): Promise<{ b1: string[][]; b2: string[][] }> {
  // listAgentFiles 返回裸 agentId（无 .jsonl 后缀），此处入参保持裸形
  const rows = await readAgentFile(TEST_DIR, USER, agentId);
  const activates = rows.filter((r) => r["event"] === "pagegen_skill_activate");
  return {
    b1: activates.filter((r) => r["source"] === "B1").map((r) => [...(r["skills"] as string[])]) ,
    b2: activates.filter((r) => r["source"] === "B2").map((r) => [...(r["skills"] as string[])]),
  };
}

describe("S13 page-gen 主 run B2", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("分类命中 ⇒ system 含 B2 块 + 落盘 B1/B2 两事件", async () => {
    await writeSkillFile("diagram", "图解执行全文。");
    const snap: SkillSnapshot = {
      version: 1, always: "", inherited: [],
      manifest: [{ name: "diagram", description: "图解。" }],
      manifestVersion: "mv-s13",
    };
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      skillSnapshot: snap,
    });
    const captured: Array<Record<string, unknown>> = [];
    const model = createMockModel({
      multiRound: [{ text: '["diagram"]' }, { text: "page done" }],
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const result = await runSubAgentLoop(
      {
        taskId: "pg-1", type: "page-gen", description: "建介绍页",
        acceptanceCriteria: ["有图"],
        inputs: { nodeId: "n1" },
        ctx: { userId: USER, dataDir: TEST_DIR },
        batchId,
        model: model as unknown as LanguageModelV3,
        runtime: { selfCheckMode: "off", createdNodeIds: [] },
      },
      pageGenSpec,
    );
    assert.equal(result.status, "completed");
    const system = captured.map((o) => systemOf(o)).find((s) => s.length > 0) ?? "";
    assert.ok(system.includes("## 本任务补激活的 Skill（分类器追补）"));
    assert.ok(system.includes("图解执行全文。"));
    const events = await skillEventsOf("ag_pg-1");
    assert.deepEqual(events.b1, [[]]);
    assert.deepEqual(events.b2, [["diagram"]]);
  });

  it("无快照 ⇒ 无事件、无块（老行为）", async () => {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
    });
    const captured: Array<Record<string, unknown>> = [];
    const model = createMockModel({
      text: "page done",
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const result = await runSubAgentLoop(
      {
        taskId: "pg-old", type: "page-gen", description: "建介绍页",
        inputs: { nodeId: "n1" },
        ctx: { userId: USER, dataDir: TEST_DIR },
        batchId,
        model: model as unknown as LanguageModelV3,
        runtime: { selfCheckMode: "off", createdNodeIds: [] },
      },
      pageGenSpec,
    );
    assert.equal(result.status, "completed");
    assert.equal(captured.length, 1, "无快照 ⇒ 不跑分类器（单次调用）");
    const system = systemOf(captured[0]);
    assert.ok(!system.includes("本批次"));
    assert.ok(!system.includes("补激活"));
    const events = await skillEventsOf("ag_pg-old");
    assert.deepEqual(events.b1, []);
    assert.deepEqual(events.b2, []);
  });

  it("animation-gen 纯拼装：extras 进块、无 extras 不进", () => {
    const input = { taskId: "t", type: "animation-gen", description: "d", inputs: {}, ctx: { userId: USER, dataDir: TEST_DIR }, model: {} } as unknown as SubAgentRunInput;
    const base = animationGenSpec.buildSystemPrompt(input);
    assert.ok(!base.includes("补激活"));
    const snap: SkillSnapshot = {
      version: 1, always: "常驻A。",
      inherited: [{ name: "timer", instructions: "计时器。" }],
      manifest: [], manifestVersion: "mv",
    };
    const full = animationGenSpec.buildSystemPrompt(input, {
      skillSnapshot: snap,
      extraActivated: [{ name: "diagram", instructions: "图解。" }],
    });
    assert.ok(full.startsWith(base), "块拼在 base 尾部");
    assert.ok(full.includes("常驻A。") && full.includes("计时器。") && full.includes("图解。"));
  });
});

describe("S13 dispatch 子继承", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  async function setupBatchWithParentTask(snapshot?: SkillSnapshot): Promise<string> {
    const { batchId } = await createBatchRecord({
      userId: USER, dataDir: TEST_DIR, userRequest: "建页", parentSessionId: "s",
      ...(snapshot ? { skillSnapshot: snapshot } : {}),
    });
    // dispatch 需要父任务节点存在（taskId=parent-1 挂 root 下）
    const svc = new TaskBatchService(TEST_DIR);
    const batch = await svc.readBatch(USER, batchId);
    const now = new Date().toISOString();
    batch.tasks["parent-1"] = {
      id: "parent-1", parentId: "root", type: "page-gen",
      spec: { type: "page-gen", description: "父页面", acceptanceCriteria: [], inputs: {} },
      status: "running", childIds: [], attempt: 0, createdAt: now,
    };
    batch.tasks[batch.rootTaskId].childIds.push("parent-1");
    await svc.writeBatch(USER, batch);
    return batchId;
  }

  function childSpec() {
    return {
      type: "animation-gen",
      description: "生成分数切饼动画",
      acceptanceCriteria: ["动画体现分数=切饼"],
      inputs: { nodeId: "math-fraction", htmlFilename: "math-fraction.html" },
    };
  }

  it("显式 parentSkills：子按父集合组装 + 跑自己的 B2", async () => {
    const snap: SkillSnapshot = {
      version: 1, always: "快照常驻（应被父集合覆盖）。",
      inherited: [{ name: "stale", instructions: "过期继承（应被父集合覆盖）。" }],
      manifest: [
        { name: "timer", description: "计时器。" },
        { name: "diagram", description: "图解。" },
      ],
      manifestVersion: "mv-s13-child",
    };
    const batchId = await setupBatchWithParentTask(snap);
    await setupNodeHtml("math-fraction", "math-fraction.html");
    await writeSkillFile("diagram", "图解子全文。");
    const captured: Array<Record<string, unknown>> = [];
    const childModel = createMockModel({
      multiRound: [{ text: '["diagram"]' }, { text: "动画完成" }],
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const parentInput: SubAgentRunInput = {
      taskId: "parent-1", type: "page-gen", description: "父页面",
      inputs: { nodeId: "math-fraction" },
      ctx: { userId: USER, dataDir: TEST_DIR },
      batchId,
      model: childModel as unknown as LanguageModelV3,
    };
    const tools = buildDispatchChildTool(parentInput, undefined, {
      always: "父常驻A。",
      inherited: [{ name: "timer", instructions: "计时器父集。" }],
    });
    const out = await tools.dispatch_child!.execute({ childSpec: childSpec() });
    assert.match(String(out), /完成|成功|child/i, `dispatch 应成功，实际：${String(out).slice(0, 200)}`);
    // 子 agent 文件：B1=父集合（非 batch 快照），B2=自己追补
    // （子文件名形如 ag_parent-1-child-xxx，含 parent-1，故只排除父文件本身）
    const agentFiles = await listAgentFiles(TEST_DIR, USER);
    const childFiles = agentFiles.filter((f) => f.startsWith("ag_") && f !== "ag_parent-1");
    assert.ok(childFiles.length >= 1, `应有子 agent 文件，实际：${agentFiles.join(",")}`);
    let foundB1: string[][] = [];
    let foundB2: string[][] = [];
    for (const f of childFiles) {
      const ev = await skillEventsOf(f);
      foundB1.push(...ev.b1);
      foundB2.push(...ev.b2);
    }
    assert.deepEqual(foundB1, [["timer"]]);
    assert.deepEqual(foundB2, [["diagram"]]);
    // 子 system：父集合 + 自己 B2（batch 快照的 stale 内容不得出现）
    const childSystem = captured.map((o) => systemOf(o)).find((s) => s.includes("补激活")) ?? "";
    assert.ok(childSystem.includes("父常驻A。"));
    assert.ok(childSystem.includes("计时器父集。"));
    assert.ok(childSystem.includes("图解子全文。"));
    assert.ok(!childSystem.includes("过期继承"), "不得含 batch 快照的 stale 继承");
  });

  it("无 parentSkills：子回落读 batch 快照（等价顶层行为）", async () => {
    const snap: SkillSnapshot = {
      version: 1, always: "", inherited: [{ name: "timer", instructions: "计时器B1。" }],
      manifest: [{ name: "timer", description: "计时器。" }],
      manifestVersion: "mv-s13-fb",
    };
    const batchId = await setupBatchWithParentTask(snap);
    await setupNodeHtml("math-fraction", "math-fraction.html");
    const childModel = createMockModel({
      multiRound: [{ text: "[]" }, { text: "动画完成" }],
    });
    const parentInput: SubAgentRunInput = {
      taskId: "parent-1", type: "page-gen", description: "父页面",
      inputs: { nodeId: "math-fraction" },
      ctx: { userId: USER, dataDir: TEST_DIR },
      batchId,
      model: childModel as unknown as LanguageModelV3,
    };
    const tools = buildDispatchChildTool(parentInput);
    await tools.dispatch_child!.execute({ childSpec: childSpec() });
    const agentFiles = await listAgentFiles(TEST_DIR, USER);
    const childFiles = agentFiles.filter((f) => f.startsWith("ag_") && f !== "ag_parent-1");
    let foundB1: string[][] = [];
    for (const f of childFiles) {
      foundB1.push(...(await skillEventsOf(f)).b1);
    }
    assert.deepEqual(foundB1, [["timer"]]);
  });

  it("page-gen buildTools 闭包：父 B1+B2 展平后透给子（B2 继承不断链）", async () => {
    const snap: SkillSnapshot = {
      version: 1, always: "常驻A。",
      inherited: [{ name: "timer", instructions: "计时器B1。" }],
      manifest: [
        { name: "timer", description: "计时器。" },
        { name: "parent-extra", description: "父追补。" },
        { name: "diagram", description: "图解。" },
      ],
      manifestVersion: "mv-s13-chain",
    };
    const batchId = await setupBatchWithParentTask(snap);
    await setupNodeHtml("math-fraction", "math-fraction.html");
    await writeSkillFile("parent-extra", "父追补全文。");
    await writeSkillFile("diagram", "图解子全文。");
    // 父子共享同一 mock（dispatch 把 input.model 传给子）：轮次严格串行
    // [父B2, 父dispatch, 子B2, 子文本, 父文本]
    const captured: Array<Record<string, unknown>> = [];
    const shared = createMockModel({
      multiRound: [
        { text: '["parent-extra"]' },
        { toolCalls: [{ toolName: "dispatch_child", args: { childSpec: childSpec() } }] },
        { text: '["diagram"]' },
        { text: "动画完成" },
        { text: "父页面完成" },
      ],
      onCallOptions: (options) => captured.push(options as Record<string, unknown>),
    });
    const result = await runSubAgentLoop(
      {
        taskId: "parent-1", type: "page-gen", description: "父页面",
        inputs: { nodeId: "math-fraction" },
        ctx: { userId: USER, dataDir: TEST_DIR },
        batchId,
        model: shared as unknown as LanguageModelV3,
        runtime: { selfCheckMode: "off", createdNodeIds: [] },
      },
      pageGenSpec,
    );
    assert.equal(result.status, "completed");
    // 子事件：B1=父集合（B1 timer + 父 B2 parent-extra），B2=自己追补 diagram
    const agentFiles = await listAgentFiles(TEST_DIR, USER);
    const childFiles = agentFiles.filter((f) => f.startsWith("ag_") && f !== "ag_parent-1");
    assert.ok(childFiles.length >= 1);
    let foundB1: string[][] = [];
    let foundB2: string[][] = [];
    for (const f of childFiles) {
      const ev = await skillEventsOf(f);
      foundB1.push(...ev.b1);
      foundB2.push(...ev.b2);
    }
    assert.deepEqual(foundB1, [["timer", "parent-extra"]]);
    assert.deepEqual(foundB2, [["diagram"]]);
    // 父事件：B1=[timer]，B2=[parent-extra]
    const parentEvents = await skillEventsOf("ag_parent-1");
    assert.deepEqual(parentEvents.b1, [["timer"]]);
    assert.deepEqual(parentEvents.b2, [["parent-extra"]]);
  });
});
