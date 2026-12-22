/**
 * fix-runner.test.ts — 视觉审核自动修复入口（生产 runFix）的契约测试。
 *
 * 用 mock LLM 驱动真实 review 子代理（review spec + edit_html + MapService），
 * 不需要浏览器/真实模型，验证：
 *  - 修复子代理真的改了页面文件，且结果映射为 { ok: true }；
 *  - 页面文件不存在 / 子代理失败时返回 { ok: false, detail }（不假装修好）；
 *  - 推理预算（maxOutputTokens）透传到子代理调用。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { createMockModel } from "../../mock-llm.js";
import { removeDirWithRetry } from "../../../_test-utils.js";
import type { CaptureOk } from "../critic/prompt.js";
import type { CriticResult } from "../critic/types.js";
import type { PageCaptureResult } from "../capture/capture-page.js";
import type { VisualReviewDeps } from "./run-visual-review.js";
import { runVisualReview } from "./run-visual-review.js";
import { runVisualFix } from "./fix-runner.js";
import { pinCompatConcurrencyMode } from "../../../_test-compat-mode.js";

pinCompatConcurrencyMode();

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-fix-runner");
const USER = "u1";
const NODE = "demo-node";

async function seedHtml(html: string): Promise<string> {
  const nodeDir = path.join(TEST_DIR, USER, "nodes", NODE);
  await fse.ensureDir(nodeDir);
  const htmlPath = path.join(nodeDir, `${NODE}.html`);
  await fse.writeFile(htmlPath, html, "utf-8");
  await fse.writeJson(path.join(nodeDir, "node.json"), {
    id: NODE,
    label: "示例节点",
    parent: "root",
    children: [],
    status: "need_review",
    node_type: "page:intro",
    html_files: [`${NODE}.html`],
  });
  return htmlPath;
}

const HTML = `<!DOCTYPE html>
<html><head><title>Demo</title></head>
<body><p>旧文本</p></body></html>`;

describe("visual-review / fix-runner", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("【核心】调用真实 review 子代理并用 edit_html 修改页面 → ok:true", async () => {
    const htmlPath = await seedHtml(HTML);
    const model = createMockModel({
      multiRound: [
        {
          toolCalls: [
            { toolName: "edit_html", args: { old_string: "<p>旧文本</p>", new_string: "<p>新文本</p>" } },
          ],
        },
        { text: "⚠️ 审核发现 1 个问题，已修复 1 个\n- 修复：旧文本→新文本" },
      ],
    });

    const result = await runVisualFix({
      userId: USER,
      dataDir: TEST_DIR,
      nodeId: NODE,
      htmlPath,
      problem: "把旧文本改成新文本",
      model,
    });

    assert.deepEqual(result, { ok: true });
    const after = await fse.readFile(htmlPath, "utf-8");
    assert.match(after, /<p>新文本<\/p>/, "页面文件应被真实修复子代理改写");
    assert.ok(!after.includes("<p>旧文本</p>"), "旧内容应已被替换");
  });

  it("页面文件不存在 ⇒ ok:false + 原因（绝不谎报修好）", async () => {
    const missing = path.join(TEST_DIR, USER, "nodes", NODE, `${NODE}.html`);
    const model = createMockModel({ text: "✅ 审核通过" });

    const result = await runVisualFix({
      userId: USER,
      dataDir: TEST_DIR,
      nodeId: NODE,
      htmlPath: missing,
      problem: "修复问题",
      model,
    });

    assert.equal(result.ok, false);
    assert.ok(result.ok === false && result.detail.length > 0, "失败要带原因");
  });

  it("【预算】maxOutputTokens 透传到子代理的模型调用", async () => {
    const htmlPath = await seedHtml(HTML);
    let seenMaxOutputTokens: unknown;
    const model = createMockModel({
      text: "✅ 审核通过",
      onCallOptions: (opts) => {
        if (opts.maxOutputTokens !== undefined) seenMaxOutputTokens = opts.maxOutputTokens;
      },
    });

    const result = await runVisualFix({
      userId: USER,
      dataDir: TEST_DIR,
      nodeId: NODE,
      htmlPath,
      problem: "检查一下",
      model,
      maxOutputTokens: 16384,
    });

    assert.deepEqual(result, { ok: true });
    assert.equal(seenMaxOutputTokens, 16384);
  });

  it("【闭环】pipeline 修复 → 复验通过才判 fixed（真调 runVisualFix 改文件）", async () => {
    const htmlPath = await seedHtml(HTML);
    const fixModel = createMockModel({
      multiRound: [
        {
          toolCalls: [
            { toolName: "edit_html", args: { old_string: "<p>旧文本</p>", new_string: "<p>新文本</p>" } },
          ],
        },
        { text: "⚠️ 审核发现 1 个问题，已修复 1 个" },
      ],
    });
    const okCapture: CaptureOk = {
      ok: true,
      fullPage: Buffer.from("full"),
      targets: [],
      mathState: "none",
      blocked: [],
      warnings: [],
    };
    const issue: CriticResult = {
      verdict: "issues",
      findings: [
        {
          target: "__fullpage__",
          severity: "high",
          kind: "label",
          observed: "画面显示旧文本",
          expected: "应显示新文本",
          suggestion: "替换文本",
        },
      ],
      rawText: "{}",
      notes: [],
    };
    const ref = { criticCalls: 0, fixProblems: [] as string[] };
    const deps: VisualReviewDeps = {
      capturePage: async (): Promise<PageCaptureResult> => okCapture,
      prepareImages: async () => ({ fullPageJpeg: Buffer.from("j"), strips: [], notes: [] }),
      resolveCritic: () => ({
        ok: true,
        name: "critic",
        config: {
          protocol: "openai",
          provider: "p",
          model: "v",
          api_key: "k",
          base_url: "https://x",
          vision: true,
        },
      }),
      resolveModel: () => createMockModel({ text: "{}" }),
      runCritic: async () => {
        ref.criticCalls++;
        if (ref.criticCalls === 1) return { ok: true, result: issue };
        const after = await fse.readFile(htmlPath, "utf-8");
        const fixed = after.includes("<p>新文本</p>");
        return {
          ok: true,
          result: fixed
            ? { verdict: "pass", findings: [], rawText: "{}", notes: [] }
            : issue,
        };
      },
      runFix: async (problem) => {
        ref.fixProblems.push(problem);
        return runVisualFix({
          userId: USER,
          dataDir: TEST_DIR,
          nodeId: NODE,
          htmlPath,
          problem,
          model: fixModel,
        });
      },
    };

    const out = await runVisualReview(
      { nodeId: NODE, htmlPath, mode: "auto", selfCheck: "passed" },
      deps,
    );

    assert.equal(out.outcome, "fixed");
    assert.equal(out.fixRounds, 1);
    assert.equal(out.findings.length, 0);
    assert.equal(out.fixedFindings.length, 1);
    assert.equal(ref.criticCalls, 2, "必须复验一次才能判 fixed");
    assert.ok(ref.fixProblems[0]?.includes("画面显示旧文本"), "findings 要被翻成给修复者的 problem 文本");
    assert.match(await fse.readFile(htmlPath, "utf-8"), /<p>新文本<\/p>/);
  });
});
