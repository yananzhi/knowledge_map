/**
 * net-policy.test.ts — S1.3 网络白名单（D-1 决策）。
 *
 * 覆盖正交维度 D2（5 个取值）：
 *  非白名单外部域 / 白名单域 / 白名单子路径 / file: 本地资源 / 页面无外部请求
 * 外加**高危边界**：字符串匹配式误放行、解析失败、协议白名单外的远端协议。
 *
 * 注意：本文件不进 smoke manifest（含真实 chromium 交互），按项目约定落 Smoke Slow。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { ALLOWED_REMOTE_HOSTS, applyNetPolicy, applyRemoteStub, isAllowedRequestUrl } from "./net-policy.js";

describe("net-policy / isAllowedRequestUrl（纯函数）", () => {
  // --- 白名单域放行 ---

  it("放行白名单 CDN 域（KaTeX/MathJax 依赖它，断了公式就渲染不出）", () => {
    assert.equal(isAllowedRequestUrl("https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.css"), true);
    assert.equal(isAllowedRequestUrl("https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"), true);
  });

  it("白名单判定与大小写无关", () => {
    assert.equal(isAllowedRequestUrl("https://CDN.JSDELIVR.NET/npm/x.js"), true);
  });

  it("白名单列表本身非空且不含通配（防止误配成全网放行）", () => {
    assert.ok(ALLOWED_REMOTE_HOSTS.length > 0);
    for (const h of ALLOWED_REMOTE_HOSTS) {
      assert.ok(!h.includes("*"), `白名单不得含通配: ${h}`);
      assert.equal(h, h.toLowerCase(), `白名单主机名应为小写: ${h}`);
    }
  });

  // --- 非白名单拒绝 ---

  it("拒绝非白名单远端域", () => {
    assert.equal(isAllowedRequestUrl("https://evil.example.com/beacon.png"), false);
    assert.equal(isAllowedRequestUrl("https://example.com/x.js"), false);
  });

  it("【高危】拒绝把白名单域藏在 query/path 里的 URL（必须解析 hostname，不能字符串匹配）", () => {
    // 若实现用 includes("cdn.jsdelivr.net") 之类的子串匹配，下面这些会被误放行
    assert.equal(isAllowedRequestUrl("https://evil.example.com/?x=cdn.jsdelivr.net"), false);
    assert.equal(isAllowedRequestUrl("https://evil.example.com/cdn.jsdelivr.net/katex.js"), false);
    assert.equal(isAllowedRequestUrl("https://evil.example.com#cdn.jsdelivr.net"), false);
  });

  it("【高危】拒绝白名单域的子域（精确 hostname 匹配，防 DNS 域后缀混淆）", () => {
    assert.equal(isAllowedRequestUrl("https://sub.cdn.jsdelivr.net/x.js"), false);
    assert.equal(isAllowedRequestUrl("https://cdn.jsdelivr.net.evil.com/x.js"), false);
  });

  it("拒绝内网地址（SSRF 防护）", () => {
    assert.equal(isAllowedRequestUrl("http://192.168.1.1/admin"), false);
    assert.equal(isAllowedRequestUrl("http://127.0.0.1:3001/api/health"), false);
    assert.equal(isAllowedRequestUrl("http://localhost:8080/x"), false);
  });

  // --- 本地/内联协议放行 ---

  it("放行 file: / data: / blob: / about:（本地与内联，不出站）", () => {
    assert.equal(isAllowedRequestUrl("file:///D:/work/nodes/a/node.html"), true);
    assert.equal(isAllowedRequestUrl("data:image/png;base64,iVBORw0KGgo="), true);
    assert.equal(isAllowedRequestUrl("blob:null/abc-123"), true);
    assert.equal(isAllowedRequestUrl("about:blank"), true);
  });

  // --- 边界与非法输入 ---

  it("解析失败一律拒绝（fail-closed：看不懂的目标不放行）", () => {
    assert.equal(isAllowedRequestUrl(""), false);
    assert.equal(isAllowedRequestUrl("not a url"), false);
    assert.equal(isAllowedRequestUrl("://missing-scheme"), false);
  });

  it("拒绝白名单之外的远端协议（ftp: / ws: 等）", () => {
    assert.equal(isAllowedRequestUrl("ftp://cdn.jsdelivr.net/x"), false);
    assert.equal(isAllowedRequestUrl("wss://cdn.jsdelivr.net/x"), false);
  });
});

describe("net-policy / applyNetPolicy（真实浏览器接线）", () => {
  it("拦下非白名单请求并记录，同时页面仍能加载", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const blocked = await applyNetPolicy(page);

      // 页面里混一个外部 beacon 与一个 file 资源引用
      await page.setContent(
        `<!DOCTYPE html><html><body>
           <h1>hello</h1>
           <img id="beacon" src="https://evil.example.com/beacon.png" alt="">
           <img id="inline" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">
         </body></html>`,
        { waitUntil: "load" },
      );
      // 给被 abort 的请求一点时间落账
      await page.waitForTimeout(200);

      assert.equal(blocked.length, 1, `应恰好拦下 1 个外部请求，实际: ${JSON.stringify(blocked)}`);
      assert.equal(blocked[0].url, "https://evil.example.com/beacon.png");
      assert.equal(typeof blocked[0].resourceType, "string");

      // 页面本身与内联资源不受影响
      assert.equal(await page.textContent("h1"), "hello");
      const inlineOk = await page.$eval("#inline", (el) => (el as HTMLImageElement).src.startsWith("data:"));
      assert.equal(inlineOk, true, "内联 data: 资源不应被拦");
    } finally {
      await browser.close();
    }
  });
});

describe("net-policy / applyRemoteStub（离线桩，仅测试用）", () => {
  it("连白名单 CDN 也桩掉（fulfill 空），本地资源放行", async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const stubbed = await applyRemoteStub(page);

      await page.setContent(
        `<!DOCTYPE html><html><body>
           <h1>hello</h1>
           <script src="https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"></script>
           <img id="inline" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">
         </body></html>`,
        { waitUntil: "load" },
      );
      await page.waitForTimeout(200);

      assert.deepEqual(stubbed, ["https://cdn.jsdelivr.net/npm/katex@0.16.11/dist/katex.min.js"]);
      assert.equal(await page.textContent("h1"), "hello");
      // 空库：katex 全局变量不存在（公式不渲染，但页面照常加载）。
      assert.equal(await page.evaluate(() => typeof (window as unknown as { katex?: unknown }).katex), "undefined");
    } finally {
      await browser.close();
    }
  });
});
