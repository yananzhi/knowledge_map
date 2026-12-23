import { test, expect, type Page } from "@playwright/test";
import { autoAnswerAsks } from "./ask-answer.js";
import { clearUserBatches, ensureUserConfig } from "./reset-user-state.js";

/**
 * skill-system-review.spec.ts — 开关与审核 E2E（E2E-5，可拆两次跑，此处两 part 同文件）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/4-验收E2E设计.md §2（E2E-5）。
 *
 * Part A（停用内置 skill-author）：危险确认框（含"非高级用户不要动"）→ 建技能请求
 *   不出 save 卡片 → 重启用 → "Skill 是什么"正常解释。
 * Part B（审核器）：API 预置 Skill 甲 → UI 建语义撞车的 Skill 乙 → 保存 → 审核警告框
 *   （含"冲突"节 + 双方名字）→ 坚持保存 → 保存成功 + 列表出现乙。
 *
 * 策略（照 skill-system-chat.spec.ts）：真后端 + 真 LLM；只 mock auth；种子：
 *     node --import tsx scripts/e2e-seed-skill-user.mts e2eskill-sys5
 *
 * 断言边界（诚实标注）：
 * - A 只验无 save 卡片 + 有引导语（取实现口径其一，见正文注释）；不停用高危内置。
 * - B 只验冲突节 + 双方名字 + 坚持保存成功；歧义/不可执行/影响面不进 E2E。
 *
 * 运行：npx playwright test skill-system-review
 * 真 LLM 行为用例，默认跳过；设置 KW_E2E_REAL_LLM=1 且本地 LLM 配置可用时才运行。
 */

const BASE = "http://localhost:5173";
const USER = "e2eskill-sys5";
const RUN_REAL_LLM = process.env.KW_E2E_REAL_LLM === "1";
const TITLE_A = "E2E计时甲";
const TITLE_B = "E2E计时乙";
const RAW_A = `---
title: "${TITLE_A}"
description: "批量建页时用。"
version: 1
---
每个页面必须包含计时器标记，放在页尾之前。
`;

async function gotoUser(page: Page, user: string): Promise<void> {
  await page.route(`${BASE}/api/auth/status`, (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ authenticated: false, authConfigured: false }),
    }),
  );
  await page.goto(`${BASE}/?user=${user}`);
  await page.waitForLoadState("networkidle").catch(() => { /* 兜底 */ });
  await page.locator("textarea").first().waitFor({ state: "visible", timeout: 20000 });
}

async function openSkills(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Skill 管理" }).click();
  await expect(page.getByRole("button", { name: /新建 Skill/ })).toBeVisible({ timeout: 10000 });
}

async function closeSkills(page: Page): Promise<void> {
  await expect(page.getByTestId("skill-editor-dialog")).toHaveCount(0);
  await page.getByTestId("skills-panel").getByRole("button", { name: "关闭" }).click();
}

async function cleanUserSkills(page: Page, user: string): Promise<void> {
  await page.evaluate(async (u) => {
    const list = (await (await fetch(`/api/skills/${u}`)).json()) as {
      skills: Array<{ name: string; source: string }>;
    };
    for (const s of list.skills ?? []) {
      if (s.source === "user-file") {
        const r = await fetch(`/api/skills/${u}/${s.name}`, { method: "DELETE" });
        if (!r.ok) throw new Error(`cleanup delete ${s.name} failed: ${r.status}`);
      }
    }
  }, user);
}

/** 发一轮闲聊并返回该轮 assistant 原文（经会话 API，不靠 DOM）。 */
async function chatTurn(page: Page, user: string, text: string): Promise<string> {
  await page.locator("textarea").first().fill(text);
  // 清历史批次（F-R1-13 守卫：存量批次下未先核对直接 start 必拒）
  await clearUserBatches(USER);
  await page.locator('button[aria-label="发送消息"]').click();
  // 新契约会先 ask_user 追问，旧 spec 未应答会卡在等待 → 并行自动应答。
  void autoAnswerAsks(page, { deadlineMs: 5 * 60 * 1000 }).catch(() => undefined);
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(1, { timeout: 60000 });
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 6 * 60 * 1000 });
  return assistantFor(page, user, text);
}

async function assistantFor(page: Page, user: string, userText: string): Promise<string> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const found = await page.evaluate(async ({ u, t }: { u: string; t: string }) => {
      const index = (await (await fetch(`/api/chat/${u}/sessions`)).json()) as {
        sessions: Array<{ id: string }>;
      };
      for (const s of index.sessions ?? []) {
        const detail = (await (await fetch(`/api/chat/${u}/sessions/${s.id}`)).json()) as {
          session?: { messages?: Array<{ role: string; content: string; status?: string }> };
        };
        const msgs = detail.session?.messages ?? [];
        for (let i = 0; i < msgs.length; i++) {
          if (msgs[i].role === "user" && msgs[i].content === t) {
            const next = msgs.slice(i + 1).find((m) => m.role === "assistant" && m.status === "complete");
            if (next) return next.content;
          }
        }
      }
      return null;
    }, { u: user, t: userText });
    if (found) return found;
    await page.waitForTimeout(2000);
  }
  throw new Error(`assistant 回复未落盘：${userText}`);
}

test.describe("开关与审核端到端", () => {
  test.setTimeout(15 * 60 * 1000);

  test("E2E-5A：停用 skill-author → 建技能不出 save 卡片 → 重启用恢复", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    // 固定用户长期复用：配置可能是旧 provider/过期 Key。用 default 的当前配置覆盖，
    // 保证审核与闲聊都走同一套可用真 LLM。
    await ensureUserConfig(USER, { overwrite: true });
    await gotoUser(page, USER);
    await cleanUserSkills(page, USER);
    // 确保 skill-author 起始为启用（上一轮 retry 可能停在停用态）
    await page.evaluate(async (u) => {
      await fetch(`/api/skills/${u}/skill-author/enabled`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
    }, USER);

    await openSkills(page);
    await page.getByTestId("builtin-toggle-skill-author").click();
    const confirm = page.getByTestId("disable-builtin-confirm");
    await expect(confirm).toBeVisible({ timeout: 5000 });
    await expect(confirm).toContainText("非高级用户不要动");
    await confirm.getByRole("button", { name: "停用" }).click();
    await expect(confirm).toHaveCount(0, { timeout: 10000 });
    await closeSkills(page);

    const reply = await chatTurn(page, USER, "帮我做个技能，以后每次先夸我 [E2E5A-T1]");
    // 实现口径（回填）：无 save 卡片 + 明确引导去面板手动建
    const saveCards = page.locator(".tool-result-card", { hasText: /save_user_skill|已创建 Skill|已保存/ });
    await expect(saveCards).toHaveCount(0);
    expect(reply).toMatch(/面板|手动|Skill 管理|设置/);

    await openSkills(page);
    await page.getByTestId("builtin-toggle-skill-author").click();
    await closeSkills(page);
    const reply2 = await chatTurn(page, USER, "Skill 是什么 [E2E5A-T2]");
    expect(reply2).toContain("Skill");
    expect(reply2).not.toMatch(/失败|出错|不可用/);
  });

  test("E2E-5B：撞车保存 → 审核警告框 → 坚持保存成功", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await ensureUserConfig(USER, { overwrite: true });
    await gotoUser(page, USER);
    await cleanUserSkills(page, USER);
    // 前置（2026-10-18）：E2E-5A 会**停用 skill-author**，而保存前的审核依赖它；
    // 同文件用例按序执行，5A 结尾的重新启用若未落实，5B 就永远等不到审核框
    // （实测 getByTestId('skill-review-box') 180s 不存在）。这里显式拉齐前置状态。
    await page.evaluate(async (u) => {
      await fetch(`/api/skills/${u}/skill-author/enabled`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
    }, USER);
    // API 预置甲（跳 UI 省时间；设计 G2 允许 E2E-5 前置加速）
    const nameA = await page.evaluate(async ({ u, title, raw }: { u: string; title: string; raw: string }) => {
      const created = await (await fetch(`/api/skills/${u}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title, raw }),
      })).json() as { name: string };
      return created.name as string;
    }, { u: USER, title: TITLE_A, raw: RAW_A });
    expect(nameA.length).toBeGreaterThan(0);

    await openSkills(page);
    await page.getByRole("button", { name: /新建 Skill/ }).click();
    await page.getByTestId("skill-kind-ondemand").click();
    await page.getByTestId("skill-kind-next").click();
    await page.getByLabel(/名称/).fill(TITLE_B);
    await page.getByLabel(/何时使用/).fill("生成页面时用。");
    await page.getByLabel(/指令正文/).fill("所有页面的页尾之前都必须加上计时器标记。");
    // 2026-10-18 修：审核在当前 UI 里是**显式动作**（编辑器内「审核」按钮 data-testid=skill-editor-review，
    // 见 SkillEditorModal.tsx:441-446）；点「保存」走的是 saveLabel=「跳过审核并保存」分支。
    // 旧 spec 直接点保存 ⇒ 永远等不到审核框（实测后端**零** /api/skills/*/review 请求）。
    await page.getByTestId("skill-editor-review").click();

    const box = page.getByTestId("skill-review-box");
    await expect(box).toBeVisible({ timeout: 180000 });
    await expect(box).toContainText("冲突");
    // 冲突对 b 端模型可能写标题也可能写 kebab 名（都算命中，见回填）
    const eitherA = new RegExp(`${TITLE_A}|${nameA}`);
    await expect(box).toContainText(eitherA);
    await expect(box).toContainText(TITLE_B);
    await page.getByTestId("skill-review-force-save").click();
    await expect(page.getByTestId("skill-editor-dialog")).toHaveCount(0, { timeout: 10000 });
    const rows = page.locator('[data-testid^="skill-row-"]', { hasText: TITLE_B });
    await expect(rows).toHaveCount(1, { timeout: 10000 });
  });
});
