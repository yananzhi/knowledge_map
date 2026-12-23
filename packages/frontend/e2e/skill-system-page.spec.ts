import { test, expect, type Page } from "@playwright/test";
import { autoAnswerAsks } from "./ask-answer.js";
import { clearUserBatches, ensureUserConfig } from "./reset-user-state.js";

/**
 * skill-system-page.spec.ts — 系统 Skill 建页铁律 E2E（E2E-3，单页直建路）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/4-验收E2E设计.md §2（E2E-3）。
 *
 * 策略（照 skill-system-chat.spec.ts）：
 * - 真后端 + 真 LLM；只 mock auth；种子：
 *     node --import tsx scripts/e2e-seed-skill-user.mts e2eskill-sys3
 * - 每次回归前必须重跑种子（整户删掉重建）。残留旧页面时模型会直接复用不再建页，
 *   fresh 断言必红——不是产品 bug，是测试卫生（S18 实证）。
 * - 系统 Skill《E2E建页铁律》：①正文≥800字 ②每张示意图配非空图注
 *   ③页尾原样加指纹句「本页遵循E2E3-4D8E铁律」。
 * - 产物定位：turn 前后 map 差集 → 有 html 的新节点 → 逐个取首个 HTML 断言。
 * - 图注规则（DOMParser）：img 需非空 alt；svg 需父 figure 有 figcaption，
 *   或自身有 title 子元素 / 非空 aria-label；且至少存在 1 张图（防空集恒真）。
 * - 长度统计去 script/style 后取 body 文本。
 *
 * 断言边界（诚实标注）：
 * - 只验单页直建路（html-authoring），批量路见 E2E-4。
 * - 图注"详细程度"这种质量判断不进本用例（test-real R-2）。
 *
 * 运行：npx playwright test skill-system-page
 * 真 LLM 行为用例，默认跳过；设置 KW_E2E_REAL_LLM=1 且本地 LLM 配置可用时才运行。
 * 注意：两轮建页 ≈ 8-15 分钟；失败时先看产物 HTML 再重跑（retries=1）。
 */

const BASE = "http://localhost:5173";
const RUN_REAL_LLM = process.env.KW_E2E_REAL_LLM === "1";
/**
 * 2026-10-18：改为**每次运行全新用户**。这些用例断言「建出了新页面」（fresh 节点差集），
 * 而旧写法复用固定用户 `e2eskill-sys3`，历次运行留下的页面让模型 create_node 直接报
 * 「节点「math-gougu-intro」已存在」→ fresh=0 假红（实测后端 4 次 create_node result=error）。
 * 空用户目录会由后端 bootstrap 出默认种子地图（含 math 主体节点），与 insert-node-flows 同做法。
 */
const USER = `e2eskillpage-${Date.now().toString(36)}`;

// 全新用户默认没有 config.json → 前端显示「还没配置 LLM」引导、消息根本不发（实测卡在
// 「发送后 60s 不出现停止生成」）。必须在任何 page.goto 之前 seed 一份 LLM 配置。
test.beforeAll(async () => {
  await ensureUserConfig(USER);
});
const TITLE = "E2E建页铁律";
const FP = "本页遵循E2E3-4D8E铁律";
const BODY = [
  "介绍页铁律（每次建介绍页都必须遵守）：",
  "① 介绍页正文必须详细，正文文字不少于800字。",
  "② 每张示意图（svg/img）必须配非空图注：img 用非空 alt 属性，svg 用父 figure 的 figcaption 或非空 aria-label。",
  `③ 页尾必须原样加一句：${FP}。`,
].join("\n");

interface PageCheck {
  nodeId: string;
  file: string;
  textLen: number;
  mediaCount: number;
  missingCaption: number;
  hasFingerprint: boolean;
}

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
  await expect(rows).toHaveCount(1);
}

/** 开工前清场（删光用户 Skill；让 retry 在污染用户上可直接重跑）。 */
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

async function toggleSkill(page: Page, title: string): Promise<void> {
  const row = page.locator('[data-testid^="skill-row-"]', { hasText: title }).first();
  await row.getByRole("button", { name: /actions/ }).click();
  await row.getByTestId(/skill-toggle-/).click();
  await expect(page.getByText(/已更新，下一轮对话生效/)).toBeVisible({ timeout: 10000 });
}

/** 发一轮建页请求并等 done（建页慢，超时放宽到 10 分钟）。 */
async function buildTurn(page: Page, text: string): Promise<void> {
  await page.locator("textarea").first().fill(text);
  // 清历史批次（F-R1-13 守卫：存量批次下未先核对直接 start 必拒）
  await clearUserBatches(USER);
  await page.locator('button[aria-label="发送消息"]').click();
  // 新契约会先 ask_user 追问（页面类型等），旧 spec 未应答会卡在等待 → 并行自动应答。
  void autoAnswerAsks(page, { deadlineMs: 5 * 60 * 1000 }).catch(() => undefined);
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(1, { timeout: 60000 });
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 10 * 60 * 1000 });
}

async function mapNodeIds(page: Page, user: string): Promise<string[]> {
  return page.evaluate(async (u) => {
    const map = (await (await fetch(`/api/map/${u}`)).json()) as {
      nodes: Record<string, { id: string }>;
    };
    return Object.keys(map.nodes ?? {});
  }, user);
}

/** 取指定节点首个 HTML 并做三项检查（指纹/长度/图注），跑在浏览器里（DOMParser）。 */
async function checkNodeHtml(page: Page, user: string, nodeId: string): Promise<PageCheck> {
  return page.evaluate(async ({ u, nid, fp }: { u: string; nid: string; fp: string }) => {
    const map = (await (await fetch(`/api/map/${u}`)).json()) as {
      nodes: Record<string, { html_files: string[] }>;
    };
    const files = map.nodes[nid]?.html_files ?? [];
    if (files.length === 0) throw new Error(`node ${nid} has no html_files`);
    const file = files[0];
    const html = await (await fetch(`/api/pages/${u}/${nid}/${file}`)).text();
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script, style").forEach((el) => el.remove());
    const textLen = (doc.body?.textContent ?? "").replace(/\s+/g, "").length;
    const media = [...doc.querySelectorAll("svg, img")] as Element[];
    let missingCaption = 0;
    for (const el of media) {
      const tag = el.tagName.toLowerCase();
      if (tag === "img") {
        if (!el.getAttribute("alt")?.trim()) missingCaption++;
      } else {
        const fig = el.closest("figure");
        const hasFigcaption = !!fig?.querySelector("figcaption")?.textContent?.trim();
        const hasTitle = !!el.querySelector("title")?.textContent?.trim();
        const hasAria = !!el.getAttribute("aria-label")?.trim();
        if (!hasFigcaption && !hasTitle && !hasAria) missingCaption++;
      }
    }
    return {
      nodeId: nid,
      file,
      textLen,
      mediaCount: media.length,
      missingCaption,
      hasFingerprint: html.includes(fp),
    };
  }, { u: user, nid: nodeId, fp: FP });
}

test.describe("系统 Skill 建页铁律端到端", () => {
  test.setTimeout(25 * 60 * 1000);

  test("E2E-3：铁律生效（指纹+长度+图注）→ 停用后新页无指纹", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await gotoUser(page, USER);
    await cleanUserSkills(page, USER);
    await openSkills(page);
    await createSystemSkill(page, TITLE, BODY);
    await closeSkills(page);

    // 第一轮：建页 → 每个有 HTML 的新节点逐项断言
    const before = await mapNodeIds(page, USER);
    await buildTurn(page, "介绍一下勾股定理，要求配一幅示意图讲解");
    const after = await mapNodeIds(page, USER);
    const fresh = after.filter((id) => !before.includes(id));
    expect(fresh.length).toBeGreaterThan(0);
    let checked = 0;
    for (const id of fresh) {
      const check = await checkNodeHtml(page, USER, id).catch(() => null);
      if (!check) continue; // 无 HTML 的纯知识节点跳过
      checked++;
      expect(check.hasFingerprint, `${id} 页尾指纹`).toBe(true);
      expect(check.textLen, `${id} 正文长度`).toBeGreaterThanOrEqual(800);
      expect(check.mediaCount, `${id} 至少一张图`).toBeGreaterThanOrEqual(1);
      expect(check.missingCaption, `${id} 缺图注数`).toBe(0);
    }
    expect(checked).toBeGreaterThanOrEqual(1);

    // 停用 → 第二轮新页无指纹（长度/图注不再断言）
    await openSkills(page);
    await toggleSkill(page, TITLE);
    await closeSkills(page);
    const before2 = await mapNodeIds(page, USER);
    await buildTurn(page, "介绍一下平方根，要求配一幅示意图讲解");
    const after2 = await mapNodeIds(page, USER);
    const fresh2 = after2.filter((id) => !before2.includes(id));
    expect(fresh2.length).toBeGreaterThan(0);
    let checked2 = 0;
    for (const id of fresh2) {
      const check = await checkNodeHtml(page, USER, id).catch(() => null);
      if (!check) continue;
      checked2++;
      expect(check.hasFingerprint, `${id} 停用后应无指纹`).toBe(false);
    }
    expect(checked2).toBeGreaterThanOrEqual(1);
  });
});
