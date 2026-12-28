import { validateHtmlWithPlaywright } from "./validate-html.js";
import fse from "fs-extra";
import path from "node:path";
import os from "node:os";
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { removeDirWithRetry } from "../_test-utils.js";
import { resetPlaywrightRuntimeForTests } from "../services/playwright-runtime.js";
import { createServer } from "node:http";

const tmpDir = await fse.mkdtemp(path.join(os.tmpdir(), "pw-test-"));

// Helper: write a temp HTML file and return path
async function writeHtml(filename: string, content: string): Promise<string> {
  const filePath = path.join(tmpDir, filename);
  await fse.writeFile(filePath, content, "utf-8");
  return filePath;
}

describe("validateHtmlWithPlaywright", () => {
  it("两次各八秒的依赖加载仍能完成重试并检查最终 DOM", { timeout: 40_000 }, async () => {
    let requests = 0;
    const server = createServer((_req, res) => {
      requests++;
      const first = requests === 1;
      setTimeout(() => {
        if (first) { res.writeHead(503); res.end("temporarily unavailable"); return; }
        res.setHeader("content-type", "application/javascript");
        res.end('document.body.insertAdjacentHTML("beforeend",\'<div class="animation-container"><svg width="80" height="40"></svg></div>\');');
      }, 8_000);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const file = await writeHtml("retry-dependency.html", `<html><head><script defer src="http://127.0.0.1:${address.port}/math.js" onerror="throw new Error('DEPENDENCY_NOT_READY')"></script></head><body>学习页</body></html>`);
      const result = await validateHtmlWithPlaywright(file, { requireVizIntent: true });
      assert.ok(requests >= 2);
      assert.equal(result.jsErrors.length, 0, JSON.stringify(result));
      assert.ok(result.domErrors.some(e => e.includes("data-viz-intent")), JSON.stringify(result));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
  it("等待超过三秒的异步公式脚本后仍执行 DOM 校验", { timeout: 25_000 }, async () => {
    const server = createServer((_req, res) => {
      setTimeout(() => { res.setHeader("content-type", "application/javascript"); res.end('document.querySelector("#formula").textContent="排版完成";document.body.insertAdjacentHTML("beforeend",\'<div class="animation-container"><svg width="100" height="50"><rect width="100" height="50"/></svg></div>\');'); }, 4_200);
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const htmlPath = await writeHtml("slow-math.html", `<!doctype html><html><head><script async src="http://127.0.0.1:${address.port}/math.js"></script></head><body><p id="formula">加载中</p></body></html>`);
      const result = await validateHtmlWithPlaywright(htmlPath, { requireVizIntent: true });
      assert.ok(result.domErrors.some(error => error.includes("data-viz-intent")), JSON.stringify(result));
      assert.ok(!result.domErrors.some(error => error.includes("timed out")), JSON.stringify(result));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("永不完成的外部脚本在指定预算内诚实超时", { timeout: 10_000 }, async () => {
    const server = createServer(() => {});
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    try {
      const file = await writeHtml("never-load.html", `<html><head><script src="http://127.0.0.1:${address.port}/never.js"></script></head><body>正文</body></html>`);
      const result = await validateHtmlWithPlaywright(file, { timeoutMs: 500 });
      assert.equal(result.passed, false);
      assert.match(result.domErrors.join("\n"), /Page load timed out after 500ms/);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });

  it("加载期间取消立即退出且不冒充页面错误", { timeout: 10_000 }, async () => {
    const server = createServer(() => {});
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 800);
    try {
      const file = await writeHtml("cancel-load.html", `<html><head><script src="http://127.0.0.1:${address.port}/never.js"></script></head><body>正文</body></html>`);
      await assert.rejects(validateHtmlWithPlaywright(file, { signal: controller.signal }), { name: "AbortError" });
    } finally {
      clearTimeout(timer);
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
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
