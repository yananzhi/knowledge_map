/**
 * load-page.test.ts — S1.2 页面加载与"等数学渲染"。
 *
 * 覆盖正交维度：
 *  D1  加载（4 个取值）：正常 / 文件不存在 / 加载超时 / 页面 JS 抛错
 *  D1' 数学渲染三态（3 个取值）：none / rendered / pending(超时降级)
 *
 * ⚠️ D1' 的 `none` 取值最容易漏：纯文字页永远不会有 `.katex`，
 * 若无脑 waitForFunction(timeout) 就会**每次白等满超时**。
 *
 * 注意：本文件不进 smoke manifest（起真实 chromium），按项目约定落 Smoke Slow。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../../_test-utils.js";
import { openBrowserSession } from "./browser.js";
import { loadPage } from "./load-page.js";

const TEST_DIR = path.join(process.cwd(), "data-test", "visual-review-load-page");

/** 写一个页面文件并返回路径。 */
async function writePage(name: string, html: string): Promise<string> {
  const p = path.join(TEST_DIR, name);
  await fse.outputFile(p, html);
  return p;
}

describe("load-page", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  // --- D1 加载 ---

  it("文件不存在 → ok:false reason=file-missing（走返回值，不抛异常穿透）", async () => {
    const session = await openBrowserSession();
    try {
      const out = await loadPage(session.page, {
        filePath: path.join(TEST_DIR, "nope.html"),
        navigationTimeoutMs: 5_000,
      });
      assert.equal(out.ok, false);
      assert.equal(out.ok === false && out.reason, "file-missing");
      assert.match(out.ok === false ? out.detail : "", /nope\.html/);
    } finally {
      await session.close();
    }
  });

  it("正常加载 → ok:true，且能读到内容", async () => {
    const filePath = await writePage("ok.html", "<!DOCTYPE html><html><body><h1>标题</h1></body></html>");
    const session = await openBrowserSession();
    try {
      const out = await loadPage(session.page, { filePath, navigationTimeoutMs: 10_000 });
      assert.equal(out.ok, true, `应加载成功，实际 ${JSON.stringify(out)}`);
      assert.equal(await session.page.textContent("h1"), "标题");
    } finally {
      await session.close();
    }
  });

  it("页面 JS 抛错不应阻断加载（动画坏了但版面仍可审）", async () => {
    const filePath = await writePage(
      "jserr.html",
      `<!DOCTYPE html><html><body><h1>仍有内容</h1>
       <script>throw new Error("boom from page");</script></body></html>`,
    );
    const session = await openBrowserSession();
    try {
      const out = await loadPage(session.page, { filePath, navigationTimeoutMs: 10_000 });
      assert.equal(out.ok, true, "页面内 JS 抛错不应让 loadPage 失败（load 事件仍会触发）");
      assert.equal(await session.page.textContent("h1"), "仍有内容");
    } finally {
      await session.close();
    }
  });

  it("signal 已 aborted → 抛 AbortError", async () => {
    const controller = new AbortController();
    controller.abort();
    const session = await openBrowserSession();
    try {
      await assert.rejects(
        () =>
          loadPage(session.page, {
            filePath: path.join(TEST_DIR, "x.html"),
            navigationTimeoutMs: 1_000,
            signal: controller.signal,
          }),
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );
    } finally {
      await session.close();
    }
  });

  // --- D1' 数学渲染三态 ---

  it("D1' none：纯文字页**不等待**（用极短 mathWaitMs 也不应触发超时告警）", async () => {
    const filePath = await writePage(
      "plain.html",
      "<!DOCTYPE html><html><body><p>这里没有任何公式，也没有引用数学库。</p></body></html>",
    );
    const session = await openBrowserSession();
    try {
      const started = Date.now();
      const out = await loadPage(session.page, {
        filePath,
        navigationTimeoutMs: 10_000,
        mathWaitMs: 50, // 若实现无脑等待，这里会命中 50ms 超时并产生 warning
        settleMs: 0,
      });
      const elapsed = Date.now() - started;
      assert.equal(out.ok, true);
      assert.equal(out.ok === true && out.mathState, "none");
      assert.deepEqual(out.ok === true ? out.warnings : ["?"], [], "纯文字页不应产生等待超时告警");
      assert.ok(elapsed < 2_000, `不应白等满超时，实际 ${elapsed}ms`);
    } finally {
      await session.close();
    }
  });

  it("D1' rendered：已渲染公式的页面判为 rendered，且不产生告警", async () => {
    const filePath = await writePage(
      "rendered.html",
      `<!DOCTYPE html><html><body>
         <span class="katex">x</span>
       </body></html>`,
    );
    const session = await openBrowserSession();
    try {
      const out = await loadPage(session.page, { filePath, navigationTimeoutMs: 10_000, settleMs: 0 });
      assert.equal(out.ok, true);
      assert.equal(out.ok === true && out.mathState, "rendered");
      assert.deepEqual(out.ok === true ? out.warnings : ["?"], []);
    } finally {
      await session.close();
    }
  });

  it("D1' pending→超时：降级继续（ok:true + warning），不失败", async () => {
    // 引用一个**非白名单**的数学库地址：网络策略会拦掉它 ⇒ 永远渲染不出来
    // ⇒ 确定性进入 pending→超时 分支（不依赖真实网络是否可达）
    const filePath = await writePage(
      "pending.html",
      `<!DOCTYPE html><html><body>
         <p>公式：$\\frac{1}{2}$</p>
         <script src="https://blocked.example.com/katex.min.js"></script>
       </body></html>`,
    );
    const session = await openBrowserSession();
    try {
      const started = Date.now();
      const out = await loadPage(session.page, {
        filePath,
        navigationTimeoutMs: 10_000,
        mathWaitMs: 600,
        settleMs: 0,
      });
      const elapsed = Date.now() - started;
      assert.equal(out.ok, true, "等不到公式也必须降级成功，而不是失败");
      assert.equal(out.ok === true && out.mathState, "pending");
      assert.equal(out.ok === true ? out.warnings.length : 0, 1, "应恰好产生一条降级告警");
      assert.match(out.ok === true ? out.warnings[0] : "", /降级|CDN/);
      // 【回归锁】mathWaitMs 必须真的生效。
      // 曾踩坑：waitForFunction 的选项是第三个参数，传成第二个会静默失效、
      // 走 Playwright 默认 30s —— 本用例耗时从 0.6s 变成 30.7s。
      assert.ok(
        elapsed < 5_000,
        `mathWaitMs=600 必须生效（实际 ${elapsed}ms；若接近 30000ms 说明超时参数被忽略）`,
      );
    } finally {
      await session.close();
    }
  });

  it("D1' pending：被网络策略拦下的数学库会记入 blocked（可解释为何公式没渲染）", async () => {
    const filePath = await writePage(
      "blocked-lib.html",
      `<!DOCTYPE html><html><body><p>$x^2$</p>
       <script src="https://blocked.example.com/katex.min.js"></script></body></html>`,
    );
    const session = await openBrowserSession();
    try {
      await loadPage(session.page, {
        filePath,
        navigationTimeoutMs: 10_000,
        mathWaitMs: 400,
        settleMs: 0,
      });
      assert.ok(
        session.blocked.some((b) => b.url.includes("blocked.example.com")),
        `被拦列表应含该地址，实际 ${JSON.stringify(session.blocked)}`,
      );
    } finally {
      await session.close();
    }
  });
});
