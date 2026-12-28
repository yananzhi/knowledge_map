import { test, expect } from "@playwright/test";

// Real Fastify/LLM server with isolated users. Only a stale SSE prelude is injected;
// the edit request, HTML validation and final report all come from the real backend.
for (const surface of ["desktop", "mobile"] as const) {
  test.describe(surface, () => {
    test.use({ viewport: surface === "desktop" ? { width: 1440, height: 1000 } : { width: 390, height: 844 } });
    test("真实聊天完成后清除同一页面的旧 HTML 警告", async ({ page }, testInfo) => {
      test.skip(!process.env.KW_HTML_VALIDATION_UI_URL, "requires the isolated real-LLM validation server");
      test.setTimeout(300_000);
      let responseBody = "";
      await page.route("**/api/**", async route => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        const chat = request.method() === "POST" && (/\/chat$/.test(pathname) || /^\/api\/chat\/[^/]+$/.test(pathname));
        if (!chat) { await route.continue(); return; }
        const response = await route.fetch({ timeout: 240_000 });
        responseBody = await response.text();
        const stale = { type: "html_validation_warning", node_id: "physics-metric-check", filename: "physics-metric-check.html", source: "html", errors: ["STALE_HTML_VALIDATION_REGRESSION"] };
        await route.fulfill({ response, body: `data: ${JSON.stringify(stale)}\n\n${responseBody}` });
      });
      const user = surface === "desktop" ? "e2ehtmlpc" : "e2ehtmlmobile";
      await page.goto(`${process.env.KW_HTML_VALIDATION_UI_URL}/?user=${user}`);
      if (surface === "mobile") await page.getByRole("button", { name: "对话", exact: true }).click({ timeout: 20_000 });
      const input = page.locator("textarea").first();
      await expect(input).toBeVisible({ timeout: 30_000 });
      await input.fill("把已有学习页面 physics-metric-check 的 h1 标题‘初稿’改为‘终稿’，保留 SVG 和正文，不要新建节点。请实际编辑后简短报告。");
      await page.getByRole("button", { name: "发送消息", exact: true }).click();
      await expect.poll(() => responseBody.includes('"type":"done"'), { timeout: 240_000 }).toBe(true);
      expect(responseBody).toContain('"source":"html"');
      expect(responseBody).toMatch(/"status":"(?:passed|fixed)"/);
      await expect(page.getByText("STALE_HTML_VALIDATION_REGRESSION", { exact: true })).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`${surface}-final.png`), fullPage: true });
    });
  });
}
