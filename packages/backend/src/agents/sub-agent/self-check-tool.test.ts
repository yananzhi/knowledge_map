/**
 * self-check-tool.test.ts — self_check 工具单测（S7b）。
 *
 * 浏览器运行时来自工程内 vendor/ms-playwright；缺失时必须返回
 * 「自检未执行」而不是「自检失败/请改页面」。
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { buildSelfCheckTool } from "./self-check-tool.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import { resetPlaywrightRuntimeForTests } from "../../services/playwright-runtime.js";

const TEST_DIR = path.join(process.cwd(), `data-test-self-check-${process.pid}-${Date.now()}`);

describe("self-check-tool (S7b)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("buildSelfCheckTool 返回 { self_check: tool } 结构", () => {
    const tools = buildSelfCheckTool(async () => "/tmp/x.html");
    assert.ok(tools.self_check, "应返回 self_check 工具");
    assert.equal(typeof tools.self_check.execute, "function", "execute 应是函数");
    assert.ok(tools.self_check.description, "应有 description");
    assert.ok(tools.self_check.description.includes("Playwright"), "description 应提 Playwright");
  });

  it("execute 返回 passed 时的成功文本", async () => {
    const htmlPath = path.join(TEST_DIR, "ok.html");
    await fse.writeFile(htmlPath, "<!DOCTYPE html><html><body>ok</body></html>");

    const tools = buildSelfCheckTool(async () => htmlPath);
    const result = await tools.self_check.execute({});

    assert.ok(typeof result === "string", "execute 应返回字符串");
    assert.ok(result.includes("自检通过"), `应含「自检通过」，实际: ${result}`);
  });

  it("运行时缺失 → 自检未执行，明确告诉模型不要改页面（且不反复尝试）", async () => {
    const htmlPath = path.join(TEST_DIR, "missing-runtime.html");
    await fse.writeFile(htmlPath, "<!DOCTYPE html><html><body>ok</body></html>");

    const previous = process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
    process.env.KW_PLAYWRIGHT_BROWSERS_PATH = path.join(TEST_DIR, "no-such-runtime");
    resetPlaywrightRuntimeForTests();
    try {
      const tools = buildSelfCheckTool(async () => htmlPath);
      const first = await tools.self_check.execute({});
      assert.match(first, /自检未执行/);
      assert.match(first, /不要修改页面/);

      // 第二次命中 latch：仍返回同一类提示，不再尝试启动浏览器
      const second = await tools.self_check.execute({});
      assert.match(second, /自检未执行/);
      assert.match(second, /不要修改页面/);
    } finally {
      if (previous === undefined) delete process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
      else process.env.KW_PLAYWRIGHT_BROWSERS_PATH = previous;
      resetPlaywrightRuntimeForTests();
    }
  });

  it("execute 含 focus_section 时返回文本带关注区域", async () => {
    const htmlPath = path.join(TEST_DIR, "focus.html");
    await fse.writeFile(htmlPath, "<!DOCTYPE html><html><body>ok</body></html>");

    const tools = buildSelfCheckTool(async () => htmlPath);
    const result = await tools.self_check.execute({ focus_section: "anim-canvas" });

    assert.ok(result.includes("anim-canvas"), `应含 focus_section，实际: ${result}`);
  });

  it("getHtmlPath 闭包每次调 execute 时取最新路径", async () => {
    let currentPath = path.join(TEST_DIR, "v1.html");
    await fse.writeFile(currentPath, "<html><body>v1</body></html>");

    const tools = buildSelfCheckTool(async () => currentPath);
    const r1 = await tools.self_check.execute({});
    assert.ok(r1.includes("自检通过"));

    // 切换路径
    currentPath = path.join(TEST_DIR, "v2.html");
    await fse.writeFile(currentPath, "<html><body>v2</body></html>");
    const r2 = await tools.self_check.execute({});
    assert.ok(r2.includes("自检通过"), "切换路径后仍应正常校验");
  });

  it("execute 工具描述含「生成页面后必须调用」指示", () => {
    const tools = buildSelfCheckTool(async () => "/tmp/x.html");
    assert.ok(
      tools.self_check.description.includes("必须调用") || tools.self_check.description.includes("生成页面后"),
      "description 应指示生成后调用",
    );
  });
});
