import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { startMockLlmServer } from "./mock-llm-server.js";

const baseURL = process.env.KW_E2E_LLM_BASE_URL;
const apiKey = process.env.KW_E2E_LLM_API_KEY;
const first = process.env.KW_E2E_LLM_MODEL_A;
const second = process.env.KW_E2E_LLM_MODEL_B;
const port = process.env.KW_E2E_LLM_PORT ?? "5173";

test("add models from mobile settings, retaining the draft across layout changes", async ({ page }) => {
  const gateway = await startMockLlmServer();
  try {
    const user = "e2ellm" + randomUUID().replaceAll("-", "").slice(0, 10);
    const origin = `http://localhost:${port}`;
    const url = `${origin}/api/config/${user}/connections`;
    const models = Array.from({ length: 20 }, (_, i) => ({ model: "example-" + i, max_tokens: 4096 + i }));
    const created = await page.request.post(url, { data: {
      name: "Local gateway", base_url: gateway.baseUrl + "/v1", api_key: "test-only", protocol: "openai",
      provider: "custom", models, default_model: models[1].model,
    } });
    await expect(created).toBeOK();
    await page.setViewportSize({ width: 360, height: 640 });
    await page.route("**/api/auth/status", route => route.fulfill({ json: { authenticated: false, authConfigured: false } }));
    await page.goto(`${origin}/?user=${user}`);
    await page.getByRole("navigation").getByRole("button", { name: /更多|More/ }).click();
    await page.getByRole("button", { name: /设置$|設定$|Settings$/ }).click();
    const panel = page.getByRole("region", { name: /LLM/ });
    await panel.getByRole("button", { name: /^(管理配置|管理設定|Manage)$/ }).click();
    const add = /^(添加模型|新增模型|Add model)$/;
    await panel.getByRole("button", { name: add }).click();
    const dialog = panel.getByRole("dialog", { name: add });
    const ids = ["deepseek-v4.1-flash", "gpt-6.2-sol"];
    for (const name of ids) await dialog.getByRole("checkbox", { name }).check();
    await page.setViewportSize({ width: 1366, height: 768 });
    await expect(panel.getByRole("complementary")).toBeVisible();
    await dialog.getByRole("button", { name: /添加 2|新增 2|Add models \(2\)/ }).click();
    await expect(dialog).toBeHidden();
    await expect(panel.getByRole("article").getByText(ids[0], { exact: true })).toBeInViewport();
    const saved = await page.request.get(url);
    await expect(saved).toBeOK();
    expect((await saved.json()).connections[0]).toMatchObject({
      default_model: models[1].model,
      models: [...models, ...ids.map(model => ({ model, max_tokens: models[1].max_tokens }))],
    });
  } finally {
    await gateway.close();
  }
});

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
    await panel.getByLabel(/API Endpoint|API地址|API 位址/i).fill(baseURL!);
    await panel.getByLabel(/API Key|API密钥|API 金鑰/i).fill(apiKey!);
    await panel.getByLabel(/首个模型 ID|第一個模型 ID|First model ID/).fill(first!);
    const parameters = panel.getByText(/^(模型参数|模型參數|Model Parameters)$/);
    const output = panel.getByLabel(/最大输出|最大輸出|Maximum output/);
    await parameters.click();
    await output.fill("4096");
    await panel.getByRole("button", { name: /^(创建配置|建立設定|Create)$/ }).click();
    await expect(page.getByTestId("settings-drawer")).toHaveAttribute("aria-hidden", "true");

    const message = page.locator("textarea").first();
    await message.fill("Reply with KW-MODEL-SWITCH-2 only.");
    if (!(await page.getByTestId("model-seat-menu").isVisible())) await page.getByTestId("model-seat-trigger").click();
    await page.getByRole("button", { name: /管理模型|Manage models/ }).click();
    const add = /^(添加模型|新增模型|Add model)$/;
    if (layout === "desktop") {
      await panel.getByRole("button", { name: add }).click();
      await panel.getByRole("button", { name: /手动输入 ID|手動輸入 ID|Enter model ID/ }).click();
      await parameters.click();
    } else {
      await panel.getByRole("button", { name: /更多模型操作|More actions/ }).click();
      await panel.getByRole("menuitem", { name: /复制参数|複製參數|Copy parameters/ }).click();
    }
    await panel.getByLabel("Model ID", { exact: true }).or(panel.getByLabel("模型 ID", { exact: true })).fill(second!);
    await expect(output).toHaveValue("4096");
    await panel.getByRole("dialog", { name: /添加模型|新增模型|Add model|复制参数|複製參數|Copy parameters/ })
      .getByRole("button", { name: add }).click();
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
    await panel.getByRole("button", { name: /^(更多|More)$/ }).click();
    await panel.getByRole("menuitem", { name: /^(复制配置|複製設定|Copy configuration)$/ }).click();
    const copyResponse = page.waitForResponse(response => response.request().method() === "POST" && response.url().endsWith("/copy"));
    await panel.getByLabel(/新配置名称|新設定名稱|New configuration name/).fill("E2E gateway copy");
    await panel.getByRole("button", { name: /创建副本|建立副本|Create copy/ }).click();
    const copied = await copyResponse;
    expect(copied.status()).toBe(201);
    expect(await copied.json()).toEqual({ id: expect.any(String), name: "E2E gateway copy" });
    const copy = panel.getByRole("article", { name: "E2E gateway copy" });
    const row = copy.locator(".kw-connection-model-row").filter({ has: page.getByText(second!, { exact: true }) });
    await row.getByRole("button", { name: /^(测试|測試|Test)$/ }).click();
    await expect(row.getByText(/测试通过|測試通過|Test passed/)).toBeVisible({ timeout: 90_000 });
  });
}
