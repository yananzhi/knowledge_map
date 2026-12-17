/**
 * review-spec-runtime.test.ts — review 的 runtime 自举单测。
 *
 * DEV 事故（batch-16580_8wi457）：page-gen 派 review 孙任务，child 3ms/5ms 秒挂：
 *   `子任务执行异常: review spec: htmlPath/nodeDir/reviewState missing in runtime`
 * 根因：dispatch_child 直调 runSubAgent 跳过薄壳（review-animation-agent.ts 才填 runtime）。
 *
 * 本用例锁死自举契约：
 *  · 有 inputs.nodeId + inputs.htmlFilename → 自举成功，并**写回** input.runtime
 *    （resultParser 靠它读 editsApplied，不写回则 artifacts 照空）
 *  · 两者缺任一 → 抛可读错误，绝不静默用 ctx.nodeId 去审父节点
 *  · 薄壳已注入完整 runtime → 原样返回（行为不变）
 *  · canResolveReviewRuntime 与自举判定一致（dispatch_child 前置校验依赖它）
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createMockModel } from "../mock-llm.js";
import { getSubAgentSpec } from "./registry.js";
import { canResolveReviewRuntime } from "./review-spec.js";
import "./review-spec.js"; // 注册副作用

const TEST_DIR = path.join(process.cwd(), `data-test-review-runtime-${process.pid}`);
const USER = "u1";
const NODE = "gravity-and-weight-intro";
const FILE = "gravity-and-weight-intro.html";

/** 线上失败任务的真实 inputs 形状：只有 nodeId/parentId/htmlFilename，无 constraints、无 runtime */
function buildInput(overrides: {
  inputs?: { nodeId?: string; filename?: string };
  runtime?: Readonly<Record<string, unknown>>;
  ctxNodeId?: string;
} = {}) {
  return {
    taskId: "page-gen-x-child-abc",
    type: "review" as const,
    description: "审查页面",
    inputs: overrides.inputs ?? { nodeId: NODE, filename: FILE },
    ctx: {
      userId: USER,
      dataDir: TEST_DIR,
      ...(overrides.ctxNodeId !== undefined ? { nodeId: overrides.ctxNodeId } : {}),
    },
    model: createMockModel({ text: "审核通过" }),
    ...(overrides.runtime !== undefined ? { runtime: overrides.runtime } : {}),
  };
}

describe("review spec runtime 自举", () => {
  let spec: NonNullable<ReturnType<typeof getSubAgentSpec>>;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(path.join(TEST_DIR, USER, "nodes", NODE));
    await fse.writeFile(
      path.join(TEST_DIR, USER, "nodes", NODE, FILE),
      `<!DOCTYPE html><html><head><title>t</title></head><body><div id="anim">x</div></body></html>`,
    );
    const s = getSubAgentSpec("review");
    assert.ok(s, "review spec 应已注册");
    spec = s;
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("缺 runtime 但有 nodeId+filename → 自举成功且工具注册齐全", () => {
    const input = buildInput();
    const tools = spec.buildTools(input as never);
    assert.ok(tools.search_html, "应有 search_html");
    assert.ok(tools.read_html_range, "应有 read_html_range");
    assert.ok(tools.edit_html, "应有 edit_html");
  });

  it("自举结果写回 input.runtime（resultParser 依赖，否则 editsApplied 丢失）", () => {
    const input = buildInput();
    spec.buildTools(input as never);
    const rt = input.runtime as { htmlPath?: string; nodeDir?: string; reviewState?: { editsApplied: number } };
    assert.equal(
      rt?.htmlPath,
      path.join(TEST_DIR, USER, "nodes", NODE, FILE),
      "htmlPath 应指向节点 HTML",
    );
    assert.equal(rt?.nodeDir, path.join(TEST_DIR, USER, "nodes", NODE), "nodeDir 应是节点目录");
    assert.equal(rt?.reviewState?.editsApplied, 0, "reviewState 应是可变的零计数容器");
  });

  it("buildTools 与 resultParser 共享同一 reviewState（edit 计数不丢）", () => {
    const input = buildInput();
    spec.buildTools(input as never);
    const rt = input.runtime as { reviewState: { editsApplied: number } };
    rt.reviewState.editsApplied = 3; // 模拟 edit_html 递增
    const parsed = spec.resultParser!({
      text: "审核通过", input: input as never, stepCount: 1, durationMs: 1,
    } as never);
    assert.deepEqual(parsed.artifacts.updatedNodeIds, [NODE], "有编辑应上报 updatedNodeIds");
  });

  it("缺 nodeId → 抛可读错误（不静默）", () => {
    assert.throws(
      () => spec.buildTools(buildInput({ inputs: { filename: FILE } }) as never),
      /无法自举/,
    );
  });

  it("缺 filename → 抛可读错误（不静默）", () => {
    assert.throws(
      () => spec.buildTools(buildInput({ inputs: { nodeId: NODE } }) as never),
      /无法自举/,
    );
  });

  it("不回落 ctx.nodeId：ctx 有值但 inputs 缺 → 仍抛错（防审错父节点）", () => {
    assert.throws(
      () => spec.buildTools(buildInput({ inputs: {}, ctxNodeId: "some-parent-node" }) as never),
      /无法自举/,
      "ctx.nodeId 在嵌套路径下可能是父任务节点，不能拿来当审查目标",
    );
  });

  it("薄壳路径（runtime 完整）→ 原样返回，不覆盖", () => {
    const injected = { htmlPath: "/custom/path.html", nodeDir: "/custom", reviewState: { editsApplied: 7 } };
    const input = buildInput({ runtime: injected });
    spec.buildTools(input as never);
    assert.equal(input.runtime, injected, "完整 runtime 应原样返回（对象同一性）");
  });

  it("canResolveReviewRuntime 与自举判定一致", () => {
    assert.equal(canResolveReviewRuntime({ inputs: { nodeId: NODE, filename: FILE }, ctx: {} }), true);
    assert.equal(canResolveReviewRuntime({ inputs: { nodeId: NODE }, ctx: {} }), false);
    assert.equal(canResolveReviewRuntime({ inputs: { filename: FILE }, ctx: {} }), false);
    assert.equal(canResolveReviewRuntime({ inputs: {}, ctx: {} }), false);
    // runtime 已完整时直接为 true（无需 inputs）
    assert.equal(
      canResolveReviewRuntime({
        runtime: { htmlPath: "/a.html", nodeDir: "/a", reviewState: { editsApplied: 0 } },
        inputs: {},
        ctx: {},
      }),
      true,
    );
  });
});
