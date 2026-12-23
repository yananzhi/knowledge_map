import { test, expect, type Page } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeThinkingModelKey } from "@knowledge-world/shared";
import type { LlmCatalogEntry } from "../src/services/api/config.js";
import { startMockLlmServer } from "./mock-llm-server.js";
import { clearUserSessions, ensureUserConfig } from "./reset-user-state.js";

/**
 * model-seat-switch.spec.ts — 聊天框切换模型+档位端到端验收（P0-5 E1+E5）。
 *
 * 验收目标：
 *  E1：聊天框切模型+档位 → trigger 更新 → 刷新持久化 → 发消息 → last_llm_route 生效
 *      → 切回再发 → model-switch 分隔带出现（notice 方案 A 进上下文且落盘）
 *  E5：删掉被会话引用的配置 → 回退全局 + 黄条（stale_override）
 *
 * 策略：
 * - 真后端 + 本地 Mock LLM（mock-llm-server.ts，/chat/completions 与 /responses 两条真实协议）。
 *   不连任何真实 LLM、不读任何 api_key；本用例只验 UI/路由/持久化/notice，不验模型能力。
 * - 自建两条指向本地 mock 的连接：
 *     chat:      openai          model=deepseek-v4.1-flash（仅作为 THINKING_CATALOG 里已有档位能力的测试标签）
 *     responses: openai-responses model=gpt-6.2-sol（同上；两个字符串都不会发往外部服务）
 *
 * 运行：npx playwright test model-seat-switch
 */

const USER = "e2emodelseat";
const DS_NAME = "Mock Chat Model";
const DS_MODEL = "deepseek-v4.1-flash";
const RESP_MODEL = "gpt-6.2-sol";
const RESP_NAME = "Mock Responses Model";
const RESP_ID = "e2e-mock-responses";
const CHAT_ID = "e2e-mock-chat";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DATA_ROOT = path.resolve(__dirname, "../../backend/data");

/**
 * 自包含用户配置：两条连接都指向本地 Mock LLM，不依赖 default 的任何真实配置/key。
 * 仅借用 default config.json 的无关字段（_version/language/content_gen 等）。
 */
async function prepareDualModelConfig(mockBaseUrl: string): Promise<void> {
  const candidates = [
    path.join(BACKEND_DATA_ROOT, "_knowledge-maps", "default", "settings", "config.json"),
    path.join(BACKEND_DATA_ROOT, "default", "config.json"),
  ];
  let template: Record<string, unknown> = {};
  for (const p of candidates) {
    if (await fse.pathExists(p)) {
      template = (await fse.readJson(p)) as Record<string, unknown>;
      break;
    }
  }
  const baseUrl = `${mockBaseUrl}/v1`;
  const llms: Record<string, Record<string, unknown>> = {
    [CHAT_ID]: {
      name: DS_NAME,
      protocol: "openai",
      provider: "mock",
      base_url: baseUrl,
      api_key: "mock-key",
      default_model: DS_MODEL,
      models: [{ model: DS_MODEL, vision: true }],
    },
    [RESP_ID]: {
      name: RESP_NAME,
      protocol: "openai-responses",
      provider: "mock",
      base_url: baseUrl,
      api_key: "mock-key",
      default_model: RESP_MODEL,
      models: [{ model: RESP_MODEL }],
    },
  };
  const config = {
    ...template,
    llms,
    active_llm: CHAT_ID,
    privacyPolicyAccepted: true,
    language: "zh-CN",
  };
  await fse.outputJson(path.join(BACKEND_DATA_ROOT, USER, "config.json"), config, { spaces: 2 });
  if (await fse.pathExists(path.join(BACKEND_DATA_ROOT, "_knowledge-maps", USER))) {
    await fse.outputJson(
      path.join(BACKEND_DATA_ROOT, "_knowledge-maps", USER, "settings", "config.json"),
      config,
      { spaces: 2 },
    );
  }
}

async function apiJson(page: Page, method: string, url: string, body?: unknown) {
  return page.evaluate(
    async ({ method, url, body }) => {
      const r = await fetch(url, {
        method,
        headers: body ? { "content-type": "application/json" } : {},
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, json: await r.json().catch(() => null) };
    },
    { method, url, body },
  );
}

/** 等后端 turn 注销（done SSE 先到、registry 慢半拍，直接切会 409）。 */
async function waitTurnIdle(page: Page, user: string, sessionId: string, timeoutMs = 30000) {
  const start = Date.now();
  for (;;) {
    const r = await apiJson(page, "GET", `/api/chat/${user}/sessions/${sessionId}/turn`);
    if ((r.json as { status?: string } | null)?.status === "idle") return;
    if (Date.now() - start > timeoutMs) throw new Error("turn still not idle after send");
    await page.waitForTimeout(500);
  }
}

test.describe("聊天框切换模型+档位端到端", () => {
  test.setTimeout(10 * 60 * 1000);

  test("E1 切模型/档位→持久化→生效→notice；E5 删配置→回退+黄条", async ({ page }) => {
    const mock = await startMockLlmServer({
      reply: (request) => (request.body.includes("1+1") ? "2" : "4"),
    });
    try {
    page.setDefaultTimeout(15000);
    await ensureUserConfig(USER, { overwrite: true });
    await prepareDualModelConfig(mock.baseUrl);
    await clearUserSessions(USER);

    // 只绕过登录，其余走真后端
    await page.route("http://localhost:5173/api/auth/status", (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ authenticated: false, authConfigured: false }),
      }),
    );

    await page.goto(`http://localhost:5173/?user=${USER}`);
    await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });
    const catalogResponse = await page.request.get(`/api/config/${USER}/llm-catalog`);
    await expect(catalogResponse).toBeOK();
    const { models }: { models: LlmCatalogEntry[] } = await catalogResponse.json();
    const responsesEntry = models.find(entry => entry.protocol === "openai-responses"
      && normalizeThinkingModelKey(entry.model) === RESP_MODEL && entry.available);
    if (!responsesEntry) throw new Error(`No configured, available ${RESP_MODEL} Responses model`);
    const responsesModel = responsesEntry.model;
    // 全局 active 显式钉死后重载（ensure 复制来的 active 随 default 空间当前值漂移，
    // 全量 e2e 实测 drift 到 huanvel 导致初始断言挂；钉死+重载后用例自包含）。
    await apiJson(page, "PUT", `/api/config/${USER}/active-llm`, { name: DS_NAME });
    await page.reload();
    await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });

    const textarea = page.locator("textarea").first();
    await textarea.waitFor({ state: "visible", timeout: 20000 });
    const trigger = page.getByTestId("model-seat-trigger");
    await trigger.waitFor({ state: "visible", timeout: 20000 });

    // 初始：全局 active（deepseek flash）
    await expect(trigger).toContainText(DS_MODEL, { timeout: 15000 });

    // 切到 responses 连接（本地 Mock LLM）
    await trigger.click();
    await page.getByTestId(`model-seat-model-${responsesModel}`).click();
    await expect(trigger).toContainText(responsesModel, { timeout: 15000 });

    // 刷新持久化
    await page.reload();
    await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });
    await expect(page.getByTestId("model-seat-trigger")).toContainText(responsesModel, { timeout: 20000 });

    // 切档位 low
    await page.getByTestId("model-seat-effort-trigger").click();
    await page.getByTestId("model-seat-effort-low").click();
    await expect(page.getByTestId("model-seat-effort-trigger")).toContainText("low", { timeout: 15000 });

    // 发一轮 → last_llm_route 生效 responses（本地 Mock LLM）
    await page.locator("textarea").first().fill("1+1=?只回数字");
    await page.locator('button[aria-label="发送消息"]').click();
    await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 4 * 60 * 1000 });
    const sid1 = await page.evaluate(async (user) => {
      const r = await fetch(`/api/chat/${user}/sessions`);
      const j = await r.json();
      return j.active_session_id as string;
    }, USER);
    await waitTurnIdle(page, USER, sid1);
    const s1 = await apiJson(page, "GET", `/api/chat/${USER}/sessions/${sid1}`);
    expect(s1.json.session.last_llm_route).toBe(`openai-responses://${RESP_MODEL}`);
    const msgs1 = s1.json.session.messages as Array<{ role: string; content: string }>;
    expect(msgs1.some((m) => m.role === "assistant" && m.content.trim().length > 0)).toBe(true);

    // 切回 chat 再发一轮 → notice 分隔带出现
    await page.getByTestId("model-seat-trigger").click();
    await page.getByTestId(`model-seat-model-${DS_MODEL}`).click();
    await expect(page.getByTestId("model-seat-trigger")).toContainText(DS_MODEL, { timeout: 15000 });
    await page.locator("textarea").first().fill("2+2=?只回数字");
    await page.locator('button[aria-label="发送消息"]').click();
    await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 4 * 60 * 1000 });
    await expect(page.getByTestId("model-switch-divider").first()).toBeVisible({ timeout: 15000 });

    // E5：给会话挂上 responses 覆盖后删掉该配置 → 回退全局 + 黄条
    await page.getByTestId("model-seat-trigger").click();
    await page.getByTestId(`model-seat-model-${responsesModel}`).click();
    await expect(page.getByTestId("model-seat-trigger")).toContainText(responsesModel, { timeout: 15000 });
    const del = await apiJson(page, "DELETE", `/api/config/${USER}/llms/${encodeURIComponent(responsesEntry.name)}`);
    expect(del.status).toBe(200);
    await page.reload();
    await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });
    await expect(page.getByTestId("model-seat-stale-banner")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("model-seat-trigger")).toContainText(DS_MODEL, { timeout: 15000 });

    // 两轮真实对话都只打到本地 Mock LLM（chat + responses 两条协议均被走到）。
    expect(mock.requests.some((r) => r.url.includes("/responses"))).toBe(true);
    expect(mock.requests.some((r) => r.url.includes("/chat/completions"))).toBe(true);
    expect(mock.requests.every((r) => r.url.startsWith("/v1/"))).toBe(true);
    } finally {
      await mock.close();
    }
  });
});
