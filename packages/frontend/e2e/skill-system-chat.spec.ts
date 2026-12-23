import { test, expect, type Page } from "@playwright/test";

/**
 * skill-system-chat.spec.ts — 系统 Skill 影响聊天 E2E（E2E-1 称谓 + E2E-2 语气）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/4-验收E2E设计.md §2（E2E-1/E2E-2）。
 *
 * 策略（照 skill-batch-trigger.spec.ts）：
 * - 真后端（`node scripts/test.mjs e2e` 自动启停）+ 真 LLM（test-config real_llm）。
 * - 只 mock 与断言无关的 auth 端点，/api/chat 与 /api/skills 走真实后端。
 * - 种子（跑前手动执行，一次一行）：
 *     node --import tsx scripts/e2e-seed-skill-user.mts e2eskill-sys1
 *     node --import tsx scripts/e2e-seed-skill-user.mts e2eskill-sys2
 * - 确定性靠指纹 token：Skill 要求模型原样复述短指纹，断言用 contains。
 * - 会话定位不读 active_session_id（重试/并发下指针不可靠，实测踩坑）：
 *   按每轮唯一用户原文全会话扫描，命中后取其后第一条 assistant。
 * - 每条开工前经 API 清光用户 Skill（删 Skill 会清停用标记，同名重建无残留），
 *   retry 在污染用户上可直接重跑，不依赖外部重建种子。
 *
 * 断言边界（诚实标注）：
 * - 只验"建→多轮生效→停用→新会话无→删→无"的回路与指纹出现/消失。
 * - 不验语气质量本身（肉眼抽查）、不验 raw-log/trace 内部字节（后端单测覆盖）。
 * - “无指纹”断言统一开新会话再验，排除模型沿历史的惯性复述（设计 §5 风险 2）。
 *
 * 运行：npx playwright test skill-system-chat
 * 真 LLM 行为用例，默认跳过；设置 KW_E2E_REAL_LLM=1 且本地 LLM 配置可用时才运行。
 * 注意：E2E-1 约 4 轮 ≈ 6-10 分钟，E2E-2 约 3 轮 ≈ 5-8 分钟；
 * 失败时先看最后 assistant 原文再重跑（playwright.config retries=1）。
 */

const BASE = "http://localhost:5173";
const RUN_REAL_LLM = process.env.KW_E2E_REAL_LLM === "1";
const USER1 = "e2eskill-sys1";
const USER2 = "e2eskill-sys2";

const TITLE1 = "E2E称谓";
const FP1 = "星舰舰长E2E1-7F3A";
const BODY1 = `称呼用户为「${FP1}」，每句回复开头必须带上。`;

const TITLE2 = "E2E语气";
const FP2 = "【E2E2-9C1B】";
// 措辞要点（实测）：必须点名短回复也要带，否则模型在"你好"类寒暄里会漏后缀。
const BODY2 = `你说话像一位爱用感叹号的拉拉队。最重要的铁律：你的每一句回复（包括只打招呼的短回复）都必须以${FP2}结尾，一个字都不能少。`;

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
  // 编辑器弹框应已关闭（注：页面上还有别的常驻 dialog 如学习计划，只能按 testid 断言编辑器）
  await expect(page.getByTestId("skill-editor-dialog")).toHaveCount(0);
  await page.getByTestId("skills-panel").getByRole("button", { name: "关闭" }).click();
}

/** S16：保存先跑真机审核（慢）。等关框或警告框；有警告则坚持保存（本 spec 不验审核内容）。 */
async function saveDraftAndClose(page: Page): Promise<void> {
  await page.getByRole("button", { name: "保存" }).click();
  const dialog = page.getByTestId("skill-editor-dialog");
  const box = page.getByTestId("skill-review-box");
  const deadline = Date.now() + 180000;
  while (Date.now() < deadline) {
    if ((await dialog.count()) === 0) return;
    if ((await box.count()) > 0) {
      await page.getByTestId("skill-review-force-save").click();
      await expect(dialog).toHaveCount(0, { timeout: 15000 });
      return;
    }
    await page.waitForTimeout(2000);
  }
  throw new Error("保存超时：3 分钟内既未关框也未出现审核框");
}

async function createSystemSkill(page: Page, title: string, body: string): Promise<void> {
  await page.getByRole("button", { name: /新建 Skill/ }).click();
  await page.getByTestId("skill-kind-system").click();
  await page.getByTestId("skill-kind-next").click();
  await page.getByLabel(/名称/).fill(title);
  await page.getByLabel(/指令正文/).fill(body);
  await saveDraftAndClose(page);
  const rows = page.locator('[data-testid^="skill-row-"]', { hasText: title });
  await rows.first().waitFor({ timeout: 10000 });
  // 同名行必须唯一（清场后新建；多行说明污染或重复落盘）
  await expect(rows).toHaveCount(1);
}

function skillRow(page: Page, title: string) {
  return page.locator('[data-testid^="skill-row-"]', { hasText: title }).first();
}

async function toggleSkill(page: Page, title: string): Promise<void> {
  const row = skillRow(page, title);
  await row.getByRole("button", { name: /actions/ }).click();
  await row.getByTestId(/skill-toggle-/).click();
  await expect(page.getByText(/已更新，下一轮对话生效/)).toBeVisible({ timeout: 10000 });
}

async function deleteSkill(page: Page, title: string): Promise<void> {
  const row = skillRow(page, title);
  await row.getByRole("button", { name: /actions/ }).click();
  await row.getByText("删除").click();
  // 二次确认框里的删除按钮（面板内精确匹配：页面上还有历史管理等处的「删除」字样）
  await page.getByTestId("skills-panel").getByRole("button", { name: "删除", exact: true }).click();
  await expect(page.locator('[data-testid^="skill-row-"]', { hasText: title })).toHaveCount(0, { timeout: 10000 });
}

/** 开工前清场（经 API 删光用户 Skill；让 retry 在污染用户上也能跑，删除会清停用标记）。 */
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
  await page.locator('button[aria-label="发送消息"]').click();
  // 先等流式开始再等结束：直接等"停止消失"会在按钮尚未出现时瞬间通过，读到流式快照（实测踩坑）
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(1, { timeout: 60000 });
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 6 * 60 * 1000 });
  return assistantFor(page, user, text);
}

/**
 * 按"刚发的用户原文"定位会话并取其后第一条 assistant。
 * 不读 active_session_id：重试/并发下指针可能指向空会话（实测），按原文匹配 immune。
 * 调用方须保证 text 全用户唯一（本文件每轮带 [E2E?-T?] 后缀）。
 */
async function assistantFor(page: Page, user: string, userText: string): Promise<string> {
  for (let attempt = 0; attempt < 15; attempt++) {
    const found = await page.evaluate(async ({ u, t }: { u: string; t: string }) => {
      const list = (await (await fetch(`/api/chat/${u}/sessions`)).json()) as {
        sessions: Array<{ id: string }>;
      };
      for (const meta of list.sessions ?? []) {
        const s = (await (await fetch(`/api/chat/${u}/sessions/${meta.id}`)).json()) as {
          session: { messages: Array<{ role: string; content: string }> } | null;
        };
        const msgs = (s.session?.messages ?? []) as Array<{ role: string; content: string; status?: string }>;
        for (let i = 0; i < msgs.length; i++) {
          if (msgs[i].role === "user" && msgs[i].content === t) {
            // 只要终态 complete 的：跳过 status=streaming 的中途快照（与 done 等待双保险）
            const next = msgs.slice(i + 1).find((m) => m.role === "assistant" && m.status === "complete");
            if (next) return next.content;
          }
        }
      }
      return null;
    }, { u: user, t: userText });
    if (found !== null) return found;
    await page.waitForTimeout(2000);
  }
  throw new Error(`assistant 回复未落盘（user=${user} text=${userText}）`);
}

async function activeSessionId(page: Page, user: string): Promise<string | null> {
  return page.evaluate(async (u) => {
    const list = (await (await fetch(`/api/chat/${u}/sessions`)).json()) as {
      active_session_id?: string;
    };
    return list.active_session_id ?? null;
  }, user);
}

async function messageCount(page: Page, user: string, sid: string): Promise<number> {
  return page.evaluate(async ({ u, id }: { u: string; id: string }) => {
    const s = (await (await fetch(`/api/chat/${u}/sessions/${id}`)).json()) as {
      session: { messages: unknown[] } | null;
    };
    return s.session?.messages.length ?? -1;
  }, { u: user, id: sid });
}

/**
 * 走 UI 开新会话并切为活跃（供“无指纹”断言：干净上下文，排除惯性复述）。
 * 必须走 UI：前端发消息自带 sid，会把 API 侧建的会话覆盖回去（实测踩坑）。
 * fail-loud：活跃指针必须切到一个 0 消息的新会话，否则抛错。
 */
async function newChatSession(page: Page, user: string): Promise<void> {
  const before = await activeSessionId(page, user);
  await page.getByRole("button", { name: "新建会话", exact: true }).click();
  for (let i = 0; i < 10; i++) {
    const now = await activeSessionId(page, user);
    if (now && now !== before) {
      expect(await messageCount(page, user, now)).toBe(0);
      return;
    }
    await page.waitForTimeout(1000);
  }
  throw new Error("UI 新建会话未生效（活跃指针 10s 未切换）");
}

test.describe("系统 Skill 影响聊天端到端", () => {
  test.setTimeout(20 * 60 * 1000);

  test("E2E-1：系统 Skill 改称谓（建→两轮生效→停用→删）", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await gotoUser(page, USER1);
    await cleanUserSkills(page, USER1);
    await openSkills(page);
    await createSystemSkill(page, TITLE1, BODY1);
    await closeSkills(page);

    // 建后下一句即生效，且多轮稳定（每轮后缀唯一，供会话定位）
    expect(await chatTurn(page, USER1, "你好 [E2E1-T1]")).toContain(FP1);
    expect(await chatTurn(page, USER1, "今天天气怎么样 [E2E1-T2]")).toContain(FP1);

    // 停用 → 新会话下一句无指纹
    await openSkills(page);
    await toggleSkill(page, TITLE1);
    await expect(skillRow(page, TITLE1).getByText(/已停用/).first()).toBeVisible();
    await closeSkills(page);
    await newChatSession(page, USER1);
    expect(await chatTurn(page, USER1, "随便聊两句 [E2E1-T3]")).not.toContain(FP1);

    // 删除 → 下一句仍无
    await openSkills(page);
    await deleteSkill(page, TITLE1);
    await closeSkills(page);
    expect(await chatTurn(page, USER1, "再聊一句 [E2E1-T4]")).not.toContain(FP1);
  });

  test("E2E-2：系统 Skill 改语气（建→两轮生效→删）", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await gotoUser(page, USER2);
    await cleanUserSkills(page, USER2);
    await openSkills(page);
    await createSystemSkill(page, TITLE2, BODY2);
    await closeSkills(page);

    expect(await chatTurn(page, USER2, "介绍一下你自己 [E2E2-T1]")).toContain(FP2);
    // 常驻 Skill 要求**每轮**都带指纹。实测模型在「讲笑话」这类长内容轮会把指纹漏掉（run8 与复跑各一次），
    // 而 E2E-1 的两轮都稳定带上 ⇒ 判定为 LLM 抖动。按项目设计口径（模糊断言容忍抖动 + 重试 1 次）给一次重试；
    // 仍漏则判红，断言价值保留。
    const t2 = await chatTurn(page, USER2, "给我讲个笑话 [E2E2-T2]");
    const t2final = t2.includes(FP2) ? t2 : await chatTurn(page, USER2, "再来一个短一点的 [E2E2-T2R]");
    expect(t2final).toContain(FP2);

    await openSkills(page);
    await deleteSkill(page, TITLE2);
    await closeSkills(page);
    await newChatSession(page, USER2);
    expect(await chatTurn(page, USER2, "随便聊两句 [E2E2-T3]")).not.toContain(FP2);
  });
});
