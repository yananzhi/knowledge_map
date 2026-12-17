/**
 * animation-gen-spec.test.ts — animation-gen spec 骨架单测（S9a）。
 *
 * 验证 spec 结构（注册/buildTools 4 工具/buildSystemPrompt 含流程提示），
 * 不跑真实 LLM 生成（那是 S9c 端到端的事）。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { animationGenSpec } from "./animation-gen-spec.js";
import { getSubAgentSpec } from "./registry.js";
import { createMockModel } from "../mock-llm.js";
import { runSubAgentLoop } from "./runner.js";
import type { SubAgentRunInput } from "./types.js";
import { removeDirWithRetry } from "../../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-animgen-spec-${process.pid}-${Date.now()}`);

/** 造一个已存在节点的 HTML 文件（animation-gen 编辑它） */
async function setupHtmlFile(userId: string, nodeId: string, filename: string): Promise<string> {
  const nodeDir = path.join(TEST_DIR, userId, "nodes", nodeId);
  await fse.ensureDir(nodeDir);
  const htmlPath = path.join(nodeDir, filename);
  await fse.writeFile(htmlPath, `<!DOCTYPE html><html><head><title>T</title></head>
<body><div class="animation-container" id="anim-fraction">占位</div></body></html>`);
  return htmlPath;
}

function buildInput(overrides?: Partial<SubAgentRunInput>): SubAgentRunInput {
  return {
    taskId: "ag-1",
    type: "animation-gen",
    description: "生成分数切饼动画",
    inputs: { nodeId: "math-fraction", filename: "math-fraction.html" },
    ctx: { userId: "u1", dataDir: TEST_DIR },
    model: createMockModel({ text: "动画生成完成" }),
    runtime: { selfCheckMode: "auto", htmlPath: path.join(TEST_DIR, "u1", "nodes", "math-fraction", "math-fraction.html") },
    ...overrides,
  };
}

describe("animation-gen spec (S9a 骨架)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("spec 已注册到 registry，type=animation-gen", () => {
    const spec = getSubAgentSpec("animation-gen");
    assert.ok(spec, "animation-gen spec 应已注册");
    assert.equal(spec?.type, "animation-gen");
  });

  it("spec 基本字段：maxSteps=15 / readOnly=false / callType=SUBAGENT_ANIMATION_GEN / allowNesting=false", () => {
    assert.equal(animationGenSpec.maxSteps, 15);
    assert.equal(animationGenSpec.readOnly, false);
    assert.equal(animationGenSpec.callType, "SUBAGENT_ANIMATION_GEN");
    assert.equal(animationGenSpec.toolNameForTiming, "animation_gen");
    assert.equal(animationGenSpec.thinkingMode, undefined, "需思考，不禁用");
    assert.equal(animationGenSpec.allowNesting, false, "S9 不让派孙");
  });

  it("buildSystemPrompt 含 read→edit→self_check 流程 + IIFE + #anim-xxx 前缀", () => {
    const prompt = animationGenSpec.buildSystemPrompt(buildInput());
    assert.ok(prompt.includes("read"), "prompt 应含 read 阶段");
    assert.ok(prompt.includes("edit"), "prompt 应含 edit 阶段");
    assert.ok(prompt.includes("self_check"), "prompt 应含 self_check 阶段");
    assert.ok(prompt.includes("IIFE"), "prompt 应提 IIFE 包裹");
    assert.ok(prompt.includes("#anim-xxx"), "prompt 应提 #anim-xxx 前缀");
    assert.ok(prompt.includes("animation-container"), "prompt 应提 animation-container CSS 类");
  });

  it("buildUserPrompt 含节点 ID + HTML 文件名 + 验收标准", () => {
    const prompt = animationGenSpec.buildUserPrompt(buildInput({
      acceptanceCriteria: ["动画体现分数=切饼", "可交互"],
    }));
    assert.ok(prompt.includes("math-fraction"), "应含节点 ID");
    assert.ok(prompt.includes("math-fraction.html"), "应含 HTML 文件名");
    assert.ok(prompt.includes("切饼"), "应含验收标准");
  });

  it("buildTools 返回工具集（selfCheckMode=auto 时含 self_check，不含 create_node/dispatch_child）", () => {
    const tools = animationGenSpec.buildTools(buildInput({ runtime: { selfCheckMode: "auto", htmlPath: "/tmp/x.html" } }));
    const toolNames = Object.keys(tools);
    assert.ok(tools.get_node, "应含 get_node");
    assert.ok(tools.edit_html, "应含 edit_html");
    assert.ok(tools.read_html_range, "应含 read_html_range");
    assert.ok(tools.self_check, "selfCheckMode=auto 时应含 self_check");
    // search_html 来自 buildSubAgentHtmlTools（shared-html-tools 标准集），保留无害
    assert.ok(!tools.create_node, "不应含 create_node（animation-gen 编辑已存在节点）");
    assert.ok(!tools.dispatch_child, "allowNesting=false 不应含 dispatch_child");
  });

  it("buildTools selfCheckMode=off 时不注册 self_check", () => {
    const tools = animationGenSpec.buildTools(buildInput({ runtime: { selfCheckMode: "off", htmlPath: "/tmp/x.html" } }));
    assert.ok(!tools.self_check, "selfCheckMode=off 时不应有 self_check");
    assert.ok(tools.get_node, "其他工具仍应有");
  });

  it("runtime 自举：htmlPath 缺失时从 inputs.filename 拼，selfCheckMode 缺失时默认 auto", () => {
    const input = buildInput({ runtime: { selfCheckMode: "auto" } }); // htmlPath 缺失，但 inputs.nodeId+filename 存在
    // 不抛错——buildTools 内部 animationGenRuntimeOf 自举 htmlPath
    const tools = animationGenSpec.buildTools(input);
    assert.ok(tools.edit_html, "自举 htmlPath 后应正常建工具");
    assert.ok(tools.self_check, "selfCheckMode 缺失默认 auto，应有 self_check");
  });

  it("runtime 缺 htmlPath 且无法从 inputs 自举（缺 nodeId/filename）→ buildTools 抛错", () => {
    assert.throws(
      () => animationGenSpec.buildTools(buildInput({
        runtime: { selfCheckMode: "auto" },
        inputs: {}, // 无 nodeId/filename，无法自举
      })),
      /htmlPath missing/,
    );
  });

  it("runner 能驱动 animation-gen spec（stub LLM 直接返回文本）", async () => {
    const htmlPath = await setupHtmlFile("u1", "math-fraction", "math-fraction.html");
    const model = createMockModel({ text: "动画生成完成" });
    const result = await runSubAgentLoop(buildInput({ model, runtime: { selfCheckMode: "off", htmlPath } }), animationGenSpec);
    assert.equal(result.status, "completed");
    assert.ok(result.report.includes("动画生成完成"));
  });
});
