import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fse from "fs-extra";
import { TestContext } from "./test-context.js";
import { createMockModel } from "./mock-llm.js";
import { createHtmlValidationSession, type HtmlValidationInput, type HtmlValidationDependencies } from "./html-validation-session.js";
import type { ValidationResult } from "./validate-html.js";

const fail: ValidationResult = { skipped: false, passed: false, consoleErrors: [], jsErrors: [], cssWarnings: [], domErrors: ["animation-container#(no-id) 缺少 data-viz-intent"] };
const pass: ValidationResult = { ...fail, passed: true, domErrors: [] };

async function fixture(nodeType: "page:intro" | "page:quiz" = "page:intro") {
  const dataDir = await fse.mkdtemp(path.join(os.tmpdir(), "kw-validation-unit-"));
  const ctx = new TestContext(dataDir);
  await ctx.initUser("tester", [{ id: "math", label: "数学" }]);
  const nodeId = "math-halves";
  await ctx.mapService.addNode("tester", "math", { id: nodeId, label: "一半", parent: "math", children: [], relations: [], level: "general", tags: [], node_type: nodeType });
  await ctx.mapService.addHtmlFile("tester", nodeId, "lesson.html", "<!doctype html><html><head><title>保留</title></head><body><h1>一半</h1><div class=\"animation-container\"><svg width=\"80\" height=\"40\"></svg></div></body></html>");
  const htmlPath = path.join(dataDir, "tester/nodes", nodeId, "lesson.html");
  const input: HtmlValidationInput = { userId: "tester", dataDir, nodeId, model: createMockModel({ text: "完成" }), maxOutputTokens: 4096, visualMode: "auto" };
  return { ctx, input, htmlPath, nodeDir: path.dirname(htmlPath) };
}

describe("HTML validation repair lifecycle", () => {
  it("内容改变后必须复验；同版本缓存；下一 turn 不复用；绑定文件正确", async () => {
    const f = await fixture();
    let checks = 0;
    let repairs = 0;
    const deps: HtmlValidationDependencies = {
      validate: async (file) => { assert.equal(file, f.htmlPath); return ++checks === 1 ? fail : pass; },
      repair: async () => { repairs++; await fse.appendFile(f.htmlPath, "<!-- repaired -->"); },
    };
    const session = createHtmlValidationSession(deps);
    const first = await session.inspect(f.input);
    assert.equal(first?.status, "fixed");
    assert.equal(first.checks, 2);
    assert.equal(first.rounds, 1);
    assert.equal(first.filename, "lesson.html");
    assert.equal((await session.inspect(f.input))?.cached, true);
    assert.equal(checks, 2);
    await fse.appendFile(f.htmlPath, "<!-- visual changed -->");
    await session.inspect(f.input);
    assert.equal(checks, 3);
    await createHtmlValidationSession(deps).inspect(f.input);
    assert.equal(checks, 4);
    assert.equal(repairs, 1);
    assert.equal(await fse.pathExists(path.join(f.nodeDir, "_validation.json")), false);
  });

  it("声称已修但不改内容只调用一次，保留真实失败报告", async () => {
    const f = await fixture();
    let repairs = 0;
    const result = await createHtmlValidationSession({ validate: async () => fail, repair: async () => { repairs++; } }).inspect(f.input);
    assert.equal(result?.status, "remaining");
    assert.equal(repairs, 1);
    assert.equal((await fse.readJson(path.join(f.nodeDir, "_validation.json"))).passed, false);
  });

  it("连续修改仍失败最多两轮、三次检查", async () => {
    const f = await fixture();
    const result = await createHtmlValidationSession({ validate: async () => fail, repair: async () => { await fse.appendFile(f.htmlPath, " "); } }).inspect(f.input);
    assert.equal(result?.status, "remaining");
    assert.equal(result.rounds, 2);
    assert.equal(result.checks, 3);
  });

  it("off 不要求 intent，成功清理之前的失败报告", async () => {
    const f = await fixture();
    await fse.writeJson(path.join(f.nodeDir, "_validation.json"), fail);
    await createHtmlValidationSession({ validate: async (_file, opts) => { assert.equal(opts?.requireVizIntent, false); return pass; } }).inspect({ ...f.input, visualMode: "off" });
    assert.equal(await fse.pathExists(path.join(f.nodeDir, "_validation.json")), false);
  });

  it("加载超时、浏览器不可用、quiz 均不交给模型乱改", async () => {
    for (const kind of ["timeout", "network", "browser", "quiz"] as const) {
      const f = await fixture(kind === "quiz" ? "page:quiz" : "page:intro");
      const result: ValidationResult = kind === "browser"
        ? { ...fail, skipped: true, passed: false, skipReason: "browser-runtime-missing", skipHint: "缺浏览器" }
        : kind === "timeout" ? { ...fail, domErrors: ["Page load timed out after 15000ms"] }
        : kind === "network" ? { ...fail, domErrors: ["Page resources failed to load: https://example.test/math.js"] } : fail;
      const report = await createHtmlValidationSession({ validate: async () => result, repair: async () => { assert.fail("不应修页面"); } }).inspect(f.input);
      assert.equal(report?.rounds, 0);
      assert.equal(report.status, kind === "browser" ? "skipped" : "remaining");
    }
  });

  it("修复过程中取消立即传播，不保存假成功", async () => {
    const f = await fixture();
    const controller = new AbortController();
    await assert.rejects(createHtmlValidationSession({ validate: async () => fail, repair: async () => { controller.abort(); } }).inspect({ ...f.input, signal: controller.signal }), { name: "AbortError" });
    assert.equal(await fse.pathExists(path.join(f.nodeDir, "_validation.json")), false);
  });

  it("节点删除后跳过，绝不重建", async () => {
    const f = await fixture();
    await fse.remove(path.join(f.nodeDir, "node.json"));
    assert.equal(await createHtmlValidationSession({ validate: async () => { assert.fail(); } }).inspect(f.input), null);
    assert.equal(await fse.pathExists(path.join(f.nodeDir, "node.json")), false);
  });
});
