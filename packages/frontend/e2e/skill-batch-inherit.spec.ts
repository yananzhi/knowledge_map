import { test, expect, type Page } from "@playwright/test";
import { autoAnswerAsks } from "./ask-answer.js";
import { clearUserBatches, ensureUserConfig } from "./reset-user-state.js";

/**
 * skill-batch-inherit.spec.ts — 按需 Skill 批量透传 E2E（E2E-4，B1+B2）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/4-验收E2E设计.md §2（E2E-4）。
 *
 * 策略：
 * - 真后端 + 真 LLM；只 mock auth；种子：
 *     node --import tsx scripts/e2e-seed-skill-user.mts e2eskill-sys4
 * - 每次回归前必须重跑种子（整户删掉重建）。残留旧批次/旧页面时 start_batch 护栏
 *   会先拦下要求核对，模型核对后拒绝重建（防重复 spend 是正确行为），fresh 断言必红
 *   ——不是产品 bug，是测试卫生（S18 实证）。
 * - UI 建按需 Skill《E2E计时器》（description 覆盖批量+生成；正文要求每页含
 *   `<!--E2E4-TIMER-->`）；建后经 /api/skills 读回生成的 kebab 名（trace 断言用）。
 * - 发 2 页小批量（v3b 验证过的主题对）→ 等聊天 done → 经 debug 只读接口轮询
 *   batch completed（G3 注释落成正式代码；token 取 DEBUG_TOKEN，缺省 test123）。
 * - 产物定位：turn 前后 map 差集 → 有 HTML 的新节点逐个断言含指纹。
 * - 机制断言：/api/traces 查 planner_skill_activate 或 pagegen_skill_activate，
 *   且 skills 命中本 Skill 名（poll 吸收归位延迟）。
 *
 * 断言边界（诚实标注）：
 * - B1/B2 贡献拆分不进 E2E（任一事件命中即过；拆分由后端单测+真机覆盖）。
 * - poll 超时取 25 分钟（设计写 15 分钟；m6 真机 27 分钟实测在前，批量时长方差大）。
 * - 每页指纹是严格 EACH（Skill 原文"每个页面"）；若模型多建了页同样要含。
 *
 * 运行：npx playwright test skill-batch-inherit
 * 真 LLM 行为用例，默认跳过；设置 KW_E2E_REAL_LLM=1 且本地 LLM 配置可用时才运行。
 * 注意：全程 ≈ 15-30 分钟；失败时先看产物页与 trace 再重跑（retries=1）。
 */

const BASE = "http://localhost:5173";
const RUN_REAL_LLM = process.env.KW_E2E_REAL_LLM === "1";
/**
 * 2026-10-18：改为**每次运行全新用户**。本用例轮询「批量跑完后新增页面数 > 0」，复用固定用户
 * `e2eskill-sys4` 时历次运行的同名页面会让 create_node 报「节点已存在」→ 永远 fresh=0 假红。
 */
const USER = `e2eskillinherit-${Date.now().toString(36)}`;

// 全新用户默认没有 config.json → 前端显示「还没配置 LLM」引导、消息根本不发。必须先 seed。
test.beforeAll(async () => {
  await ensureUserConfig(USER);
});
const DEBUG_TOKEN = process.env.DEBUG_TOKEN ?? "test123";
const TITLE = "E2E计时器";
const MARKER = "<!--E2E4-TIMER-->";
const DESCRIPTION = "生成或批量生成知识介绍页时用：每个页面加计时器标记。规划批量任务、生成介绍页时用。";
// 2026-10-18 取证结论（后端日志）：机制本身正常——Skill 落盘为规范名 `e2e`、
// 模型确实调了 activate_skill("e2e")、planner/pagegen 各自都有 skill_activate 事件、批次 completed。
// 唯一缺口是**生成时未把标记写进 HTML**（模型未遵守正文要求）。故把正文改成更硬性的验收表述，
// 消歧义；若仍偶发不合规则属真机模型抖动，失败信息会指明「机制已透传」以免误判成产品缺陷。
const BODY = `【硬性验收项】每个生成的 HTML 页面都必须原样包含计时器标记 ${MARKER}，位置在 </body> 之前。`
  + `未包含该标记的页面视为不合格。`;
const BATCH_PROMPT = "用批量任务为小数加法、小数减法两个主题各生成一个介绍页（只要介绍页，不要练习题），由后台批量任务统一执行。";

interface DebugBatch {
  batchId: string;
  status: string;
  traceId: string;
  createdAt: string;
  updatedAt: string;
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

async function createOnDemandSkill(page: Page, title: string, desc: string, body: string): Promise<void> {
  await page.getByRole("button", { name: /新建 Skill/ }).click();
  await page.getByTestId("skill-kind-ondemand").click();
  await page.getByTestId("skill-kind-next").click();
  await page.getByLabel(/名称/).fill(title);
  await page.getByLabel(/何时使用/).fill(desc);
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

/** 读回服务端生成的 kebab 名（中文标题经服务盖章，trace 里记的是名不是标题）。 */
async function resolveSkillName(page: Page, user: string, title: string): Promise<string> {
  const name = await page.evaluate(async ({ u, t }) => {
    const list = (await (await fetch(`/api/skills/${u}`)).json()) as {
      skills: Array<{ name: string; title?: string }>;
    };
    return list.skills?.find((s) => s.title === t)?.name ?? "";
  }, { u: user, t: title });
  expect(name, `Skill 列表应含标题为「${title}」的行`).not.toBe("");
  return name;
}

/** 发批量请求并等聊天 done（只等 turn，不等后台）。 */
async function sendBatchTurn(page: Page, text: string): Promise<void> {
  await page.locator("textarea").first().fill(text);
  // 清历史批次（F-R1-13 守卫：存量批次下未先核对直接 start 必拒）
  await clearUserBatches(USER);
  await page.locator('button[aria-label="发送消息"]').click();
  // 新契约会先 ask_user 追问（难度/类型等），旧 spec 未应答会卡在等待 → 并行自动应答。
  void autoAnswerAsks(page, { deadlineMs: 5 * 60 * 1000 }).catch(() => undefined);
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(1, { timeout: 60000 });
  await expect(page.locator('button[aria-label="停止生成"]')).toHaveCount(0, { timeout: 10 * 60 * 1000 });
}

async function listBatches(page: Page, user: string): Promise<DebugBatch[]> {
  const res = await page.evaluate(async ({ u, token }: { u: string; token: string }) => {
    const r = await fetch(`/api/debug/batches/${u}?token=${token}`);
    if (r.status === 403) throw new Error("debug token 无效（后端 DEBUG_TOKEN 与用例取值不一致）");
    if (!r.ok) throw new Error(`debug batches 接口失败：${r.status}`);
    return (await r.json()) as { batches: DebugBatch[] };
  }, { u: user, token: DEBUG_TOKEN });
  return res.batches ?? [];
}

/** 轮询最新批次到 completed，返回该批次记录（含 traceId）。 */
async function waitBatchCompleted(page: Page, user: string): Promise<DebugBatch> {
  let latest: DebugBatch | null = null;
  await expect.poll(
    async () => {
      const batches = await listBatches(page, user);
      if (batches.length === 0) return "no-batch";
      latest = batches.reduce((a, b) => (a.createdAt > b.createdAt ? a : b));
      return latest.status;
    },
    // 2026-10-18 重标定：原 25 分钟。release 全量轮（workers:3 + 其它重型 spec 同时跑）实测
    // 25 分钟到点批次仍停在 `reviewing`（Timeout 1500000ms exceeded，Expected "completed" /
    // Received "reviewing"）⇒ 属「预算 × 工作量」而非卡死。抬高到 40 分钟。
    { timeout: 40 * 60 * 1000, intervals: [10000] },
  ).toBe("completed");
  return latest!;
}

async function mapNodeIds(page: Page, user: string): Promise<string[]> {
  return page.evaluate(async (u) => {
    const map = (await (await fetch(`/api/map/${u}`)).json()) as {
      nodes: Record<string, { id: string }>;
    };
    return Object.keys(map.nodes ?? {});
  }, user);
}

/** 取节点首个 HTML 原文；无 HTML 抛错（调用方 catch 后跳过纯知识节点）。 */
async function readNodeHtml(page: Page, user: string, nodeId: string): Promise<string> {
  return page.evaluate(async ({ u, nid }: { u: string; nid: string }) => {
    const map = (await (await fetch(`/api/map/${u}`)).json()) as {
      nodes: Record<string, { html_files: string[] }>;
    };
    const files = map.nodes[nid]?.html_files ?? [];
    if (files.length === 0) throw new Error(`node ${nid} has no html_files`);
    return await (await fetch(`/api/pages/${u}/${nid}/${files[0]}`)).text();
  }, { u: user, nid: nodeId });
}

/** 轮询 trace，直到出现命中本 Skill 名的激活事件（吸收归位延迟）。 */
async function waitSkillActivateEvent(page: Page, user: string, traceId: string, skillName: string): Promise<void> {
  await expect.poll(
    async () => {
      const records = await page.evaluate(async ({ u, tid }: { u: string; tid: string }) => {
        const r = await fetch(`/api/traces/${u}/${tid}`);
        if (!r.ok) return [];
        return ((await r.json()) as { records: Array<Record<string, unknown>> }).records ?? [];
      }, { u: user, tid: traceId });
      return records.some(
        (rec) =>
          (rec.event === "planner_skill_activate" || rec.event === "pagegen_skill_activate") &&
          Array.isArray(rec.skills) &&
          (rec.skills as unknown[]).includes(skillName),
      );
    },
    { timeout: 5 * 60 * 1000, intervals: [10000] },
  ).toBe(true);
}

test.describe("按需 Skill 批量透传端到端", () => {
  test.setTimeout(60 * 60 * 1000);

  test("E2E-4：计时器约定透传批量（每页标记 + trace 激活事件）", async ({ page }) => {
    test.skip(!RUN_REAL_LLM, "requires a working real LLM; set KW_E2E_REAL_LLM=1 to run");
    await gotoUser(page, USER);
    await cleanUserSkills(page, USER);
    await openSkills(page);
    await createOnDemandSkill(page, TITLE, DESCRIPTION, BODY);
    const skillName = await resolveSkillName(page, USER, TITLE);
    await closeSkills(page);

    const before = await mapNodeIds(page, USER);
    await sendBatchTurn(page, BATCH_PROMPT);
    const batch = await waitBatchCompleted(page, USER);

    // 产物断言：每个有 HTML 的新节点逐个含指纹
    const after = await mapNodeIds(page, USER);
    const fresh = after.filter((id) => !before.includes(id));
    expect(fresh.length).toBeGreaterThan(0);
    let checked = 0;
    for (const id of fresh) {
      const html = await readNodeHtml(page, USER, id).catch(() => null);
      if (!html) continue;
      checked++;
      expect(html, `${id} 应含计时器标记`).toContain(MARKER);
    }
    expect(checked, "至少一个新产物页").toBeGreaterThanOrEqual(1);

    // 机制断言：trace 有本 Skill 的激活事件（planner 或 pagegen 任一）
    expect(batch.traceId, "批次应带 traceId").toBeTruthy();
    await waitSkillActivateEvent(page, USER, batch.traceId, skillName);
  });
});
