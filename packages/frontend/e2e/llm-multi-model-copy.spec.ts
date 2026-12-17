import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";

const baseURL = process.env.KW_E2E_LLM_BASE_URL;
const apiKey = process.env.KW_E2E_LLM_API_KEY;
const first = process.env.KW_E2E_LLM_MODEL_A;
const second = process.env.KW_E2E_LLM_MODEL_B;
const port = process.env.KW_E2E_LLM_PORT ?? "5173";

for (const layout of ["desktop", "mobile"] as const) {
  test(`one real gateway, model copy and session switch (${layout})`, async ({ page }) => {
    test.skip(!baseURL || !apiKey || !first || !second || first === second,
      "Set KW_E2E_LLM_BASE_URL, KW_E2E_LLM_API_KEY and two available model IDs");
    test.setTimeout(240_000);
    page.setDefaultTimeout(15_000);
    const user = "e2ellm" + randomUUID().replaceAll("-", "").slice(0, 10);
    if (layout === "mobile") await page.setViewportSize({ width: 390, height: 844 });
    await page.route("**/api/auth/status", route => route.fulfill({ json: { authenticated: false, authConfigured: false } }));
    await page.goto(`http://localhost:${port}/?user=${user}`);
    if (layout === "mobile") {
      await page.getByRole("navigation").getByRole("button", { name: /^(聊天|对话|Chat|對話)$/i }).click();
    }
    await page.getByTestId("model-seat-trigger").click();
    const panel = page.getByRole("region", { name: /LLM/ });
    await panel.getByRole("button", { name: /自定义网关|自訂閘道|Custom endpoint/ }).click();
    await panel.getByLabel(/配置名称|設定名稱|Configuration name/).fill("E2E gateway");
    await panel.getByLabel(/Base URL|API地址|API 位址/i).fill(baseURL!);
    await panel.getByLabel(/API Key|API密钥|API 金鑰/i).fill(apiKey!);
    await panel.getByRole("button", { name: /手动输入 ID|手動輸入 ID|Enter model ID/ }).click();
    await panel.getByLabel("Model ID", { exact: true }).or(panel.getByLabel("模型 ID", { exact: true })).fill(first!);
    await panel.getByRole("button", { name: /应用模型参数|套用模型參數|Apply model parameters/ }).click();
    await panel.getByRole("button", { name: /^(保存|儲存|Save)$/ }).click();
    await expect(page.getByTestId("settings-drawer")).toHaveAttribute("aria-hidden", "true");

    const message = page.locator("textarea").first();
    await message.fill("Reply with KW-MODEL-SWITCH-2 only.");
    if (!(await page.getByTestId("model-seat-menu").isVisible())) await page.getByTestId("model-seat-trigger").click();
    await page.getByRole("button", { name: /管理模型|Manage models/ }).click();
    await panel.getByRole("button", { name: /复制参数|複製參數|Copy parameters/ }).click();
    await panel.getByLabel("Model ID", { exact: true }).or(panel.getByLabel("模型 ID", { exact: true })).fill(second!);
    await panel.getByRole("button", { name: /应用模型参数|套用模型參數|Apply model parameters/ }).click();
    await panel.getByRole("button", { name: /^(保存|儲存|Save)$/ }).click();
    await expect(page.getByTestId("settings-drawer")).toHaveAttribute("aria-hidden", "true");
    await expect(message).toHaveValue("Reply with KW-MODEL-SWITCH-2 only.");
    if (!(await page.getByTestId("model-seat-menu").isVisible())) await page.getByTestId("model-seat-trigger").click();
    await page.getByTestId(`model-seat-model-${second}`).click();
    await expect(page.getByTestId("model-seat-trigger")).toContainText(second!);
    await page.getByRole("button", { name: /^(发送消息|傳送訊息|Send message)$/ }).click();
    await expect(page.getByText("KW-MODEL-SWITCH-2", { exact: true }).last()).toBeVisible({ timeout: 150_000 });
    await expect(page.getByRole("button", { name: /^(停止生成|停止產生|Stop generating)$/ })).toHaveCount(0, { timeout: 90_000 });

    await page.getByTestId("model-seat-trigger").click();
    await page.getByRole("button", { name: /管理模型|Manage models/ }).click();
    await panel.getByRole("button", { name: /^(取消|Cancel)$/ }).click();
    // Copy is available directly on the connection card.
    await panel.getByRole("button", { name: /^(复制配置|複製設定|Copy configuration)$/ }).click();
    const copyResponse = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/copy"));
    await panel.getByLabel(/新配置名称|新設定名稱|New configuration name/).fill("E2E gateway copy");
    await panel.getByRole("button", { name: /创建副本|建立副本|Create copy/ }).click();
    const copied = await copyResponse;
    expect(copied.status()).toBe(201);
    expect(await copied.json()).toEqual({ id: expect.any(String), name: "E2E gateway copy" });
    const row = panel.locator(".kw-llm-row").filter({ hasText: second! });
    await row.getByRole("button", { name: /^(测试|測試|Test)$/ }).click();
    await expect(row.getByText(/测试通过|測試通過|Test passed/)).toBeVisible({ timeout: 90_000 });
  });
}
