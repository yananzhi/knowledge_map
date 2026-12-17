import { test, expect } from "@playwright/test";
import { autoAnswerAsks } from "./ask-answer.js";
import { clearUserBatches, ensureUserConfig } from "./reset-user-state.js";

/**
 * skill-batch-trigger.spec.ts — Skill 长程提示词触发端到端验收（B3b 真机链路）。
 *
 * 验收目标：用户在聊天框输入批量建页请求 → 后端 LLM 自主走 Skill 路
 * （activate_skill → start_batch → 后台 Job）→ 前端渲染工具卡片 → done。
 *
 * 策略（与 batch-progress.spec.ts 的全 mock 不同）：
 * - 真后端（`node scripts/test.mjs e2e` 自动启停），真 LLM（后端 test-config real_llm，与 42 号后端用例同源）。
 * - 只 mock 与断言无关的外围端点（auth），/api/chat 走真实后端。
 * - 提示词用 42 号验证过的那句（`activate_skill → start_batch` 干净触发，无对冲直建）。
 *
 * 断言边界（诚实标注）：
 * - 本用例只验到“触发 + 启动”（卡片 + done + 会话双 assistant 消息）。
 * - 后台 Job 跑到 completed 由 42 号后端真机用例覆盖（真建页几分钟，e2e 不等）。
 *   如需端到端等到完成，见下方注释掉的轮询段（默认关闭）。
 *
 * 运行：npx playwright test skill-batch-trigger
 * 真 LLM 用例默认跳过；设置 KW_E2E_REAL_LLM=1 且本地 LLM 配置可用时才运行。
 * 注意：真 LLM 调用，单次约 2-4 分钟；路由有天然抖动（见 42 号“对冲直建”观察），
 * 失败时先看工具卡片序列再重跑，不要直接当 bug 修。
 */

const USER = "e2eskillbatch";
const RUN_REAL_LLM = process.env.KW_E2E_REAL_LLM === "1";
// 2026-10-17：提示词补明确难度。batch skill 新规则要求「批量出题/练习页且没说难度时先 ask_user 问难度」，
// 不给难度就必然多一轮问询（旧 spec 没接）。给了难度即「直接 start_batch，不要多问一轮」。
const PROMPT =
  "批量生成7个主题的学习页面：勾股定理、直角三角形、平方根、三角函数、特殊角的三角函数值、解直角三角形、勾股定理的实际应用，每个主题各生成一个介绍页和一个练习页，难度=中等。";

test.describe("Skill 长程提示词触发端到端", () => {
  test.setTimeout(12 * 60 * 1000);

  test("批量建页请求触发 activate_skill → start_batch → done", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    // 固定用户长期复用：配置可能是几个月前写下的过期 Key（实测 2026-10 的
    // 配置在多地图迁移后仍是旧 provider，聊天直接报「API密钥验证失败」）。
    // 这里用 default 的当前配置覆盖，保证真 LLM 路径可用。
    await ensureUserConfig(USER, { overwrite: true });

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

    const textarea = page.locator("textarea").first();
    await textarea.waitFor({ state: "visible", timeout: 20000 });
    await textarea.fill(PROMPT);
    // 清掉该用户的历史批次：`start_batch` 有 F-R1-13 守卫，存量批次下未先核对会被拒
    // （「本轮尚未核对现存批次（已有 N 个）」）→ 卡片永远不出现，误判为模型不干活。
    await clearUserBatches(USER);
    await page.locator('button[aria-label="发送消息"]').click();
    // 新契约：batch skill 规定「批量出题/练习页且没说难度时先 ask_user 问难度再 start_batch」，
    // 旧 spec「发一句就等卡片」会永远等不到 → 这里并行自动应答（不 await，与下方等待同时跑）。
    void autoAnswerAsks(page, { deadlineMs: 5 * 60 * 1000 }).catch(() => undefined);

    // run1 激活：activate_skill 卡片（display: Skill「batch」已激活；注：tool-result-card 是 className，无 data-testid）
    const activateCard = page.locator(".tool-result-card", { hasText: "已激活" });
    await activateCard.first().waitFor({ state: "visible", timeout: 6 * 60 * 1000 });

    // run2 启动：start_batch 卡片（display: 后台批量任务已启动）
    const startCard = page.locator(".tool-result-card", { hasText: "后台批量任务已启动" });
    await startCard.first().waitFor({ state: "visible", timeout: 6 * 60 * 1000 });

    // 全局 done：停止按钮消失、发送按钮回来（空输入时发送按钮本就 disabled，故不断言 enabled）
    await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 6 * 60 * 1000 });
    await expect(page.locator('button[aria-label="发送消息"]')).toBeVisible();

    // 双 run 证据：会话里 user 1 条、assistant 2 条（经真实会话接口查，不靠 DOM 数气泡）
    const sessionList = await page.evaluate(async (user) => {
      const r = await fetch(`/api/chat/${user}/sessions`);
      return r.json();
    }, USER);
    const activeId = sessionList.active_session_id as string;
    expect(activeId).toBeTruthy();
    const session = await page.evaluate(async ({ user, sid }: { user: string; sid: string }) => {
      const r = await fetch(`/api/chat/${user}/sessions/${sid}`);
      return r.json();
    }, { user: USER, sid: activeId });
    const messages = session.session.messages as Array<{ role: string }>;
    expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
    expect(messages.filter((m) => m.role === "assistant")).toHaveLength(2);

    // 可选：等到后台 completed（默认关闭，开后本用例延长到 ~15 分钟）。
    // 开启方式：取消下行注释。判定经 debug 只读接口（需后端 DEBUG_TOKEN 注入页面环境，见 release 手册）。
    // const batchId = await startCard.first().textContent() ... 解析 batch-xxx
    // await expect.poll(async () => {
    //   const r = await page.evaluate(async ({ user, bid }: { user: string; bid: string }) => {
    //     const res = await fetch(`/api/debug/batches/${user}`);
    //     return res.json();
    //   }, { user: USER, bid: "" });
    //   return "pending";
    // }, { timeout: 10 * 60 * 1000 }).toBe("completed");
  });
});
