/**
 * basic.spec.mjs — Packaged-app E2E: boot + settings + history.
 *
 * Each test = fresh app session. The step() helper lingers (keeps the app
 * visible) for a few seconds after each step so you can see the result, then
 * cleans up. Use --interactive to pause until Enter instead.
 */
import { expect, freshSession, step, SHOTS, BASE_DATA, EXE } from "./test-harness.mjs";
import { localizePageAssetUrls } from "../../packages/shared/dist/page-assets.js";
import fs from "node:fs";
import path from "node:path";

export async function runSpec() {
  console.log("\n=== packaged-app: basic (boot / settings / history) ===");

  await step("app boots and renders the knowledge map SVG", async () => {
    const s = await freshSession("boot");
    await expect(s.page.locator("svg").first()).toBeVisible({ timeout: 15000 });
    await expect(s.page.locator('[data-node-id="root"]')).toBeVisible({ timeout: 10000 });
    await s.page.screenshot({ path: path.join(SHOTS, "basic-boot.png") });
    return s;
  });

  await step("packaged page scripts and fonts render in an opaque iframe without CDN access", async () => {
    const assetDir = path.join(path.dirname(EXE), "resources", "page-assets");
    expect(fs.existsSync(path.join(assetDir, "katex/0.16.11/katex.min.js"))).toBe(true);
    expect(fs.existsSync(path.join(assetDir, "mathjax/3.2.2/tex-mml-chtml.js"))).toBe(true);
    const s = await freshSession("local-page-assets");
    const origin = "http://localhost:3001";
    const external = [];
    const fonts = [];
    const failed = [];
    const context = s.page.context();
    context.on("request", request => {
      const url = new URL(request.url());
      if (["http:", "https:"].includes(url.protocol) && url.origin !== origin) external.push(request.url());
    });
    context.on("requestfailed", request => failed.push(request.url()));
    context.on("requestfinished", request => {
      if (request.resourceType() === "font" && request.url().startsWith(`${origin}/api/page-assets/`)) fonts.push(request.url());
    });
    await context.route("**/*", route => {
      const url = new URL(route.request().url());
      return ["http:", "https:"].includes(url.protocol) && url.origin !== origin ? route.abort() : route.continue();
    });
    const html = await s.page.evaluate(async base => {
      const response = await fetch(`${base}/api/pages/default/math-number-big-intro-b/math-number-big-intro.html`);
      if (!response.ok) throw new Error(`seed page: HTTP ${response.status}`);
      return response.text();
    }, origin);
    await s.page.evaluate(content => {
      const frame = document.createElement("iframe");
      frame.id = "packaged-local-page";
      frame.sandbox = "allow-scripts";
      frame.style.cssText = "position:fixed;inset:0;width:100%;height:100%;z-index:99999;background:white";
      frame.srcdoc = content;
      document.body.appendChild(frame);
    }, localizePageAssetUrls(html, `${origin}/api/page-assets/`));
    const frame = s.page.frameLocator("#packaged-local-page");
    await expect.poll(() => frame.locator("body").evaluate(() =>
      typeof renderMathInElement === "function" && typeof window.MathJax?.tex2chtmlPromise === "function"),
    { timeout: 15000 }).toBe(true);
    await frame.locator("body").evaluate(async () => {
      const target = document.createElement("div");
      target.id = "packaged-math-check";
      target.textContent = String.raw`$\frac{1}{2}+\sqrt{3}$`;
      document.body.prepend(target);
      renderMath(target);
      await MathJax.startup.promise;
      target.appendChild(await MathJax.tex2chtmlPromise(String.raw`\mathbb{R}+\sum_{i=1}^{n}i`, { display: true }));
      await document.fonts.ready;
    });
    await expect(frame.locator("#packaged-math-check .katex")).toHaveCount(1);
    await expect(frame.locator("#packaged-math-check mjx-container")).toHaveCount(1);
    expect(fonts.length).toBeGreaterThan(0);
    expect(external).toEqual([]);
    expect(failed).toEqual([]);
    await s.page.screenshot({ path: path.join(SHOTS, "local-page-assets.png") });
    return s;
  });

  await step("open settings panel shows LLM 配置", async () => {
    const s = await freshSession("settings");
    const [configResponse] = await Promise.all([
      s.page.waitForResponse(response => response.request().method() === "GET"
        && new URL(response.url()).pathname === "/api/config/default"),
      s.page.getByRole("button", { name: "设置", exact: true }).click({ timeout: 10000 }),
    ]);
    expect(configResponse.status()).toBe(200);
    const drawer = s.page.getByTestId("settings-drawer");
    const connections = drawer.getByRole("region", { name: "LLM 配置", exact: true });
    await expect(connections.getByRole("button", { name: "添加 LLM 配置", exact: true })).toBeVisible({ timeout: 10000 });
    await s.page.screenshot({ path: path.join(SHOTS, "basic-settings.png") });
    return s;
  });

  await step("open history panel shows history UI", async () => {
    const s = await freshSession("history");
    await s.page.click('button[title="历史管理"]', { timeout: 10000 });
    // Wait for the history API call (confirms the panel actually opened + fetched)
    await s.page.waitForResponse((r) => r.url().includes("/api/history/"), { timeout: 10000 }).catch(() => {});
    await s.page.waitForTimeout(1000);
    await s.page.screenshot({ path: path.join(SHOTS, "basic-history.png") });
    const bodyText = await s.page.evaluate(() => document.body.innerText);
    if (!/历史|版本|回退|操作记录/.test(bodyText)) {
      throw new Error("history panel did not show expected text (历史/版本/回退)");
    }
    return s;
  });

  // 打包版默认带 DEBUG_TOKEN（packages/electron/src/debug-token.ts）：用户不配 .env
  // 也能从侧边栏 /debug 入口打开 Debug 页。这里验两条路：
  //   1) 显式环境变量注入（harness 默认 packaged-e2e-debug）能一路传到后端；
  //   2) 不注入任何 token 时，应用自己生成 32 位 hex 并落盘到 userData，且后端口径一致。
  await step("debug token: injected env token reaches the backend", async () => {
    const s = await freshSession("debug-token-env");
    const probe = await s.page.evaluate(async () => {
      const body = await fetch("http://localhost:3001/api/debug-token").then((r) => r.json());
      if (!body?.token) return { token: null, status: 0 };
      const res = await fetch(`http://localhost:3001/api/debug/process?token=${encodeURIComponent(body.token)}`);
      return { token: body.token, status: res.status };
    });
    if (probe.token !== "packaged-e2e-debug") throw new Error(`unexpected debug token: ${String(probe.token)}`);
    if (probe.status !== 200) throw new Error(`debug API rejected the injected token (status ${probe.status})`);
    return s;
  });

  await step("debug token: default build generates and persists its own", async () => {
    const sessionName = "debug-token-generated";
    const s = await freshSession(sessionName, { debugTokenEnv: null });
    const tokenFile = path.join(BASE_DATA, sessionName, "userData", "debug-token.txt");
    const persisted = fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, "utf8").trim() : "";
    if (!/^[0-9a-f]{32}$/.test(persisted)) {
      throw new Error(`userData/debug-token.txt missing or not 32-hex (got "${persisted}")`);
    }
    const probe = await s.page.evaluate(async () => {
      const body = await fetch("http://localhost:3001/api/debug-token").then((r) => r.json());
      if (!body?.token) return { token: null, status: 0 };
      const res = await fetch(`http://localhost:3001/api/debug/process?token=${encodeURIComponent(body.token)}`);
      return { token: body.token, status: res.status };
    });
    if (probe.token !== persisted) throw new Error("in-app /api/debug-token differs from the persisted token file");
    if (probe.status !== 200) throw new Error(`debug API rejected the generated token (status ${probe.status})`);
    return s;
  });
}
