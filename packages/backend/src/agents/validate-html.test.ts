import { validateHtmlWithPlaywright } from "./validate-html.js";
import fse from "fs-extra";
import path from "node:path";
import os from "node:os";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { removeDirWithRetry } from "../_test-utils.js";
import { resetPlaywrightRuntimeForTests } from "../services/playwright-runtime.js";

const tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), "pw-test-"));

// Helper: write a temp HTML file and return path
async function writeHtml(filename: string, content: string): Promise<string> {
  const filePath = path.join(tmpDir, filename);
  await fse.writeFile(filePath, content, "utf-8");
  return filePath;
}

describe("validateHtmlWithPlaywright", () => {
  it("passes for valid HTML with scoped animation-container", async () => {
    const htmlPath = await writeHtml("good.html", `<!DOCTYPE html><html><head><style>
.animation-container { border: 1px solid #ccc; min-height: 200px; }
</style></head><body><h1>Test</h1>
<div class="animation-container" id="anim-test">
  <style>#anim-test .btn { background: blue; }</style>
  <div class="anim-scene"><button class="btn">Click</button></div>
  <script>(function() { var x = 1; })();</` + `script>
</div></body></html>`);

    const result = await validateHtmlWithPlaywright(htmlPath);
    assert.ok(result.passed, `Expected pass, got: ${JSON.stringify(result)}`);
    assert.equal(result.jsErrors.length, 0);
    assert.equal(result.domErrors.length, 0);
  });

  it("detects JS errors", async () => {
    const htmlPath = await writeHtml("bad-js.html", `<!DOCTYPE html><html><body>
<h1>Bad</h1>
<script>undefinedVar.method();</` + `script>
</body></html>`);

    const result = await validateHtmlWithPlaywright(htmlPath);
    assert.ok(!result.passed);
    assert.ok(result.jsErrors.length > 0, `Expected JS errors, got: ${JSON.stringify(result.jsErrors)}`);
  });

  it("detects bare CSS selectors in animation-container", async () => {
    const htmlPath = await writeHtml("bare-css.html", `<!DOCTYPE html><html><body>
<div class="animation-container" id="anim-bare">
  <style>.btn { background: red; }</style>
  <div class="anim-scene"><button class="btn">Click</button></div>
</div>
</body></html>`);

    const result = await validateHtmlWithPlaywright(htmlPath);
    assert.ok(!result.passed);
    assert.ok(result.cssWarnings.length > 0, `Expected CSS warnings, got: ${JSON.stringify(result.cssWarnings)}`);
    assert.ok(result.cssWarnings[0].includes("bare selector"),
      `Warning should mention "bare selector": ${result.cssWarnings[0]}`);
  });

  it("detects empty anim-scene", async () => {
    const htmlPath = await writeHtml("empty-scene.html", `<!DOCTYPE html><html><body>
<div class="animation-container" id="anim-empty">
  <style>#anim-empty .anim-scene { min-height: 200px; }</style>
  <div class="anim-scene"></div>
</div>
</body></html>`);

    const result = await validateHtmlWithPlaywright(htmlPath);
    assert.ok(!result.passed);
    assert.ok(result.domErrors.length > 0, `Expected DOM errors, got: ${JSON.stringify(result.domErrors)}`);
  });

  it("ignores placeholder animation-container without anim-scene", async () => {
    const htmlPath = await writeHtml("placeholder.html", `<!DOCTYPE html><html><body>
<h1>Placeholder</h1>
<div class="animation-container">Loading...</div>
</body></html>`);

    const result = await validateHtmlWithPlaywright(htmlPath);
    assert.ok(result.passed, `Placeholder should pass, got: ${JSON.stringify(result)}`);
  });

  it("浏览器运行时缺失 → skipped，不把启动失败写进 jsErrors", async () => {
    const htmlPath = await writeHtml("skip.html", "<!DOCTYPE html><html><body>ok</body></html>");
    const previous = process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
    process.env.KW_PLAYWRIGHT_BROWSERS_PATH = path.join(tmpDir, "no-such-runtime");
    resetPlaywrightRuntimeForTests();
    try {
      const result = await validateHtmlWithPlaywright(htmlPath);
      assert.equal(result.skipped, true);
      assert.equal(result.passed, false);
      assert.equal(result.jsErrors.length, 0, "启动失败不能冒充页面 JS 错误");
      assert.equal(result.skipReason, "browser-runtime-missing");
      assert.ok(result.skipHint.includes("setup:browser"));
    } finally {
      if (previous === undefined) delete process.env.KW_PLAYWRIGHT_BROWSERS_PATH;
      else process.env.KW_PLAYWRIGHT_BROWSERS_PATH = previous;
      resetPlaywrightRuntimeForTests();
    }
  });
});

// Cleanup after all tests
after(async () => {
  await removeDirWithRetry(tmpDir);
});
