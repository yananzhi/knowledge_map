import { test, expect, type Page } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeThinkingModelKey } from "@knowledge-world/shared";
import type { LlmCatalogEntry } from "../src/services/api/config.js";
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
 * - 真后端 + 真 LLM；不依赖 default 配置里可能失效的第三方模型/key：
 *   从 default 配置读取可用的 opencode-go base_url + api_key，为用户自建两条连接
 *   （deepseek-v4.1-flash chat + deepseek-v4-pro responses），两条均走给定 key。
 * - 切换/持久化/删配置断言零 LLM；两轮 trivial 真机（1+1 / 2+2）只验
 *   “last_llm_route 生效 + 有 assistant 回复”，不验回复文本（容忍 LLM 抖动）。
 *
 * 运行：npx playwright test model-seat-switch
 * 注意：两轮真机约 1-3 分钟；失败先看 trigger 文案与会话 last_llm_route 再重跑。
 */

const USER = "e2emodelseat";
const DS_NAME = "OpenCode Go deepseek v4.1 flash";
const DS_MODEL = "deepseek-v4.1-flash";
const RESP_MODEL = "deepseek-v4-pro";
const RESP_NAME = "OpenCode Go deepseek v4 pro responses";
const RESP_ID = "e2e-opencode-deepseek-pro-responses";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BACKEND_DATA_ROOT = path.resolve(__dirname, "../../backend/data");

/**
 * 自包含用户配置：从 default 的 opencode-go 连接取 base_url/api_key，
 * 写两条本用例需要的连接（chat flash + responses pro），避免 default 漂移到
 * 失效的 muse/huanvel 配置导致“无可用 Responses 模型”。
 */
async function prepareDualModelConfig(): Promise<void> {
  const candidates = [
    path.join(BACKEND_DATA_ROOT, "_knowledge-maps", "default", "settings", "config.json"),
    path.join(BACKEND_DATA_ROOT, "default", "config.json"),
  ];
  let template: { _version?: number; llms?: Record<string, Record<string, unknown>> } | null = null;
  for (const p of candidates) {
    if (await fse.pathExists(p)) {
      template = (await fse.readJson(p)) as typeof template;
      break;
    }
  }
  if (!template?.llms) throw new Error("default config.json not found under backend/data");
  const connections = Object.values(template.llms);
  const source =
    connections.find((c) => {
      const base = String(c.base_url ?? "");
      const models = Array.isArray(c.models) ? (c.models as Array<{ model?: string }>) : [];
      return base.includes("opencode.ai/zen/go") && Boolean(c.api_key) && models.some((m) => m.model === DS_MODEL);
    }) ??
    connections.find((c) => String(c.base_url ?? "").includes("opencode.ai/zen/go") && Boolean(c.api_key));
  if (!source) throw new Error("No opencode-go base_url/api_key configured in default config");

  const llms: Record<string, Record<string, unknown>> = {
    "e2e-opencode-deepseek-flash": {
      name: DS_NAME,
      protocol: "openai",
      provider: String(source.provider ?? "opencode-go"),
      base_url: String(source.base_url),
      api_key: String(source.api_key),
      default_model: DS_MODEL,
      models: [{ model: DS_MODEL, thinking_effort: "xhigh", vision: true }],
    },
    [RESP_ID]: {
      name: RESP_NAME,
      protocol: "openai-responses",
      provider: String(source.provider ?? "opencode-go"),
      base_url: String(source.base_url),
      api_key: String(source.api_key),
      default_model: RESP_MODEL,
      models: [{ model: RESP_MODEL }],
    },
  };
  const config = {
    ...template,
    llms,
    active_llm: "e2e-opencode-deepseek-flash",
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
    page.setDefaultTimeout(15000);
    await ensureUserConfig(USER, { overwrite: true });
    await prepareDualModelConfig();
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

    // 切到 muse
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

    // 发一轮 trivial 真机 → last_llm_route 生效 muse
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

    // 切回 deepseek 再发一轮 → notice 分隔带出现
    await page.getByTestId("model-seat-trigger").click();
    await page.getByTestId(`model-seat-model-${DS_MODEL}`).click();
    await expect(page.getByTestId("model-seat-trigger")).toContainText(DS_MODEL, { timeout: 15000 });
    await page.locator("textarea").first().fill("2+2=?只回数字");
    await page.locator('button[aria-label="发送消息"]').click();
    await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 4 * 60 * 1000 });
    await expect(page.getByTestId("model-switch-divider").first()).toBeVisible({ timeout: 15000 });

    // E5：给会话挂上 muse 覆盖后删掉该配置 → 回退全局 + 黄条
    await page.getByTestId("model-seat-trigger").click();
    await page.getByTestId(`model-seat-model-${responsesModel}`).click();
    await expect(page.getByTestId("model-seat-trigger")).toContainText(responsesModel, { timeout: 15000 });
    const del = await apiJson(page, "DELETE", `/api/config/${USER}/llms/${encodeURIComponent(responsesEntry.name)}`);
    expect(del.status).toBe(200);
    await page.reload();
    await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });
    await expect(page.getByTestId("model-seat-stale-banner")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("model-seat-trigger")).toContainText(DS_MODEL, { timeout: 15000 });
  });
});
