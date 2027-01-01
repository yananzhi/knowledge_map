import { test, expect } from "@playwright/test";
import { resetViewStateToMap } from "./e2e-view-state.js";

/**
 * 软链接（前置引用）端到端验收（设计 §10 E1/E2 + E5-copy/E6-import 前端段）。
 *
 * - E1：建"固体压强"→"密度"前置引用→树下 🔗→点开见密度页+只读横幅→跳原文。
 * - E2：删 link 不伤真；删真节点先 409 弹窗列出引用者→确认后连带消失。
 * - E5-copy：复制 link→粘贴→新 link 指同一目标。
 * - E6-import：导出含 link 子树→导入→引用不断（keep）。
 *
 * 只验触发+显示，不验 LLM 措辞；模糊断言（contains），失败重试 1 次。
 * Preconditions: dev server (5173) + backend (3001)，见 insert-node-flows.spec.ts 头注。
 */
const USER = "e2elink";
const BASE = "http://localhost:5173";
const API = `${BASE}/api/map/${USER}`;

async function fetchMap(): Promise<{
  nodes: Record<string, { label: string; parent?: string; children?: string[]; html_file?: string; has_html?: boolean; link_target?: string | null }>;
}> {
  const res = await fetch(API);
  return (await res.json()) as Awaited<ReturnType<typeof fetchMap>>;
}

async function cleanAll(): Promise<void> {
  try {
    const map = await fetchMap();
    const junk = Object.keys(map.nodes ?? {}).filter(
      (id) => !["math", "chinese", "english", "science", "general", "profession"].includes(id),
    );
    if (junk.length > 0) {
      await fetch(`${API}/nodes/batch-delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node_ids: junk, force: true }),
      }).catch(() => {});
    }
  } catch {
    /* best-effort cleanup */
  }
}

async function postNode(parentId: string, id: string, label: string): Promise<void> {
  const res = await fetch(`${API}/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId, node: { id, label } }),
  });
  if (!res.ok) throw new Error(`postNode ${id} failed: ${res.status} ${await res.text()}`);
}

async function postHtml(nodeId: string, html: string): Promise<void> {
  const res = await fetch(`${API}/nodes/${nodeId}/import-html`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: html }),
  });
  if (!res.ok) throw new Error(`postHtml ${nodeId} failed: ${res.status} ${await res.text()}`);
}

async function postLink(parentId: string, targetId: string, label: string): Promise<string> {
  const res = await fetch(`${API}/nodes/${parentId}/link`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    // 显式 link_id：导出→导入 roundtrip 后 id 不变，引用不断才可断言
    body: JSON.stringify({ target_id: targetId, label, link_id: "pressure-density-link" }),
  });
  if (!res.ok) throw new Error(`postLink failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { link_id: string };
  assertLinkId(body.link_id);
  return body.link_id;
}

function assertLinkId(linkId: string): void {
  if (linkId !== "pressure-density-link") {
    throw new Error(`link id 不稳定（期望 pressure-density-link，实际 ${linkId}）`);
  }
}

/** 标准树：math-density（有页）+ physics-solid-pressure + 前置 link。返回 linkId。 */
async function seedLinkTree(): Promise<string> {
  await postNode("math", "math-density", "密度");
  await postHtml("math-density", "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body><h1>密度正文-指纹TOKEN-denshi</h1></body></html>");
  await postNode("science", "physics-solid-pressure", "固体压强");
  return postLink("physics-solid-pressure", "math-density", "前置：密度");
}

async function openMap(page: import("@playwright/test").Page): Promise<void> {
  await page.goto(`/?user=${USER}`);
  await page.locator('svg g[data-node-id="math"]').waitFor({ timeout: 40000 });
  await page.waitForTimeout(800);
}

test.beforeAll(async () => { await cleanAll(); });
test.beforeEach(async () => {
  await cleanAll();
  await resetViewStateToMap(USER);
});
test.afterAll(async () => { await cleanAll(); });

test.describe("E1 前置引用显示与代理页", () => {
  test("树上 🔗→点开见目标页+横幅→跳转原文", async ({ page }) => {
    test.setTimeout(120000);
    await seedLinkTree();
    await openMap(page);

    // 树上出现 🔗 前缀
    const linkG = page.locator('svg g[data-node-id="pressure-density-link"]');
    await expect(linkG).toHaveCount(1, { timeout: 15000 });
    await expect(linkG.locator(".node-link")).toContainText("🔗", { timeout: 15000 });
    // poller 刷新（update 路径重建 label）后 🔗 不能丢
    await page.waitForTimeout(6000);
    await expect(linkG.locator(".node-link")).toContainText("🔗", { timeout: 15000 });

    // 点 📄 打开代理页
    await linkG.locator(".page-indicator-hit").dispatchEvent("click");
    const viewer = page.locator("iframe").first();
    await expect(viewer).toBeVisible({ timeout: 20000 });
    // 横幅出现（含目标名）
    const banner = page.locator('[data-testid="link-banner"]');
    await expect(banner).toContainText("密度", { timeout: 15000 });

    // 跳转原文 → 地图树选中真节点（描边变橙）
    await page.locator('[data-testid="link-banner-jump"]').click();
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const g = document.querySelector('svg g[data-node-id="math-density"] rect');
            return g?.getAttribute("stroke");
          }),
        { timeout: 15000 },
      )
      .toBe("#ff5722");
  });
});

test.describe("E2 删除语义", () => {
  test("删 link 不伤真：真节点页照常可开", async ({ page }) => {
    test.setTimeout(120000);
    const linkId = await seedLinkTree();
    // 直接调单删（trash 语义）
    const res = await fetch(`${API}/nodes/${linkId}`, { method: "DELETE" });
    expect(res.ok).toBeTruthy();
    const map = await fetchMap();
    expect(map.nodes[linkId]).toBeUndefined();
    expect(map.nodes["math-density"]).toBeTruthy();
    // 真页照常可开（代理链无残留）
    const pageRes = await fetch(`http://localhost:5173/api/pages/${USER}/math-density/math-density.html`);
    expect(pageRes.ok).toBeTruthy();
    expect(await pageRes.text()).toContain("denshi");
    await openMap(page);
    await expect(page.locator(`svg g[data-node-id="${linkId}"]`)).toHaveCount(0);
  });

  test("删真节点（有引用）→ 409 明细 → force 连带", async () => {
    const linkId = await seedLinkTree();
    // dry-run：409 + referrers
    const dry = await fetch(`${API}/nodes/math-density`, { method: "DELETE" });
    expect(dry.status).toBe(409);
    const body = (await dry.json()) as { code: string; referrers: { linkId: string }[] };
    expect(body.code).toBe("HAS_REFERRERS");
    expect(body.referrers.map((r) => r.linkId)).toContain(linkId);
    // 树不变
    expect((await fetchMap()).nodes["math-density"]).toBeTruthy();
    // force：真 + link 一并消失
    const forced = await fetch(`${API}/nodes/math-density?force=true`, { method: "DELETE" });
    expect(forced.ok).toBeTruthy();
    const after = await fetchMap();
    expect(after.nodes["math-density"]).toBeUndefined();
    expect(after.nodes[linkId]).toBeUndefined();
  });

  test("UI：编辑模式删有引用节点 → confirm 列出引用者 → 确认后连带", async ({ page }) => {
    test.setTimeout(120000);
    const linkId = await seedLinkTree();
    await openMap(page);
    // 进编辑模式
    await page.getByRole("button", { name: "编辑模式（批量删除）" }).click();
    // 选中 math-density（单击 <g> 即选中）
    await page.evaluate(() => {
      document
        .querySelector('svg g[data-node-id="math-density"]')
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await page.waitForTimeout(400);

    // 工具栏"确认删除" → 打开二次确认弹窗 → 点弹窗里的"确认删除"（红色按钮在后）
    await page.getByRole("button", { name: /确认删除/ }).first().click();
    await page.getByRole("button", { name: "确认删除", exact: true }).last().click();
    // 站内确认弹窗文案含引用者
    await expect(page.getByTestId("app-dialog")).toBeVisible({ timeout: 15000 });
    await expect(page.getByTestId("app-dialog-message")).toContainText("前置");
    await page.getByTestId("app-dialog-confirm").click();
    // 连带删除后树上两者皆无（等 poller 同步）
    await expect
      .poll(async () => Object.keys((await fetchMap()).nodes ?? {}), { timeout: 30000 })
      .not.toContain(linkId);
    const after = await fetchMap();
    expect(after.nodes["math-density"]).toBeUndefined();
  });
});

test.describe("E6 导入（keep 链路走前端导入弹窗）", () => {
  test("导出含 link 子树→清树→经导入弹窗导回→引用不断", async ({ page }, testInfo) => {
    test.setTimeout(180000);
    await seedLinkTree();
    // REST 导出 keep 包
    const zipRes = await fetch(`${BASE}/api/share/${USER}/export/physics-solid-pressure`);
    expect(zipRes.ok).toBeTruthy();
    const zipBuffer = Buffer.from(await zipRes.arrayBuffer());
    const zipPath = testInfo.outputPath("pressure-with-link.zip");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(zipPath, zipBuffer);

    // 清树（只留学科），再进页面经 UI 导入
    await cleanAll();
    let map = await fetchMap();
    expect(map.nodes["math-density"]).toBeUndefined();
    await openMap(page);

    // 右键 science → 导入子树 → 经弹窗选文件（zip input 唯一，html 导入是另一个 accept）
    await page.locator('svg g[data-node-id="science"]').click({ button: "right" });
    await page.getByText("导入子树", { exact: true }).first().click();
    const fileInput = page.locator('input[type="file"][accept*="zip"]');
    await fileInput.waitFor({ timeout: 15000 });
    await fileInput.setInputFiles(zipPath);
    // 预览出现（父下拉 = 进入 preview 步）→ 选 science → 确认导入
    await page.locator('[data-testid="import-parent-select"]').waitFor({ timeout: 20000 });
    await page.locator('[data-testid="import-parent-select"]').selectOption("science");
    await page.getByRole("button", { name: "确认导入", exact: true }).click();
    // 导入后树上出现 link（id 不变）且指向不断
    await expect
      .poll(async () => Object.keys((await fetchMap()).nodes ?? {}), { timeout: 60000 })
      .toContain("pressure-density-link");
    map = await fetchMap();
    expect(map.nodes["pressure-density-link"]?.link_target).toBe("math-density");
    // 目标缺失时置灰（C 情形）；补齐目标后自动恢复（S1 端到端）
    await expect
      .poll(async () => (await fetchMap()).nodes["pressure-density-link"], { timeout: 30000 })
      .toMatchObject({ has_html: false });
    await postNode("math", "math-density", "密度");
    await postHtml("math-density", "<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head><body><h1>密度正文-指纹TOKEN-denshi</h1></body></html>");
    await expect
      .poll(async () => (await fetchMap()).nodes["pressure-density-link"], { timeout: 30000 })
      .toMatchObject({ has_html: true });
  });
});

test.describe("E5-copy 复制 link 粘贴", () => {
  test("copy link → paste 到别处 → 新 link 指同一目标", async ({ page }) => {
    test.setTimeout(120000);
    const linkId = await seedLinkTree();
    await openMap(page);
    await page.getByRole("button", { name: "编辑模式（批量删除）" }).click();
    // 选中 link（单击）
    await page.evaluate((id) => {
      document.querySelector(`svg g[data-node-id="${id}"]`)?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    }, linkId);
    await page.waitForTimeout(400);
    // 复制
    const copyBtn = page.getByRole("button", { name: /复制/ }).first();
    await expect(copyBtn).toBeEnabled({ timeout: 10000 });
    await copyBtn.click();
    // 选中粘贴目标 chinese（单击即单选替换）
    await page.evaluate(() => {
      document.querySelector('svg g[data-node-id="chinese"]')?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await page.waitForTimeout(400);
    const pasteBtn = page.getByRole("button", { name: /粘贴/ }).first();
    await expect(pasteBtn).toBeEnabled({ timeout: 10000 });
    await pasteBtn.click();
    // 新 link 落到 chinese 下且指向 density（等后端 clone + 前端 poller 同步；
    // poll 断言通过即验证成立——poll 本身不返回值）
    await expect
      .poll(
        async () => {
          const map = await fetchMap();
          return Object.entries(map.nodes)
            .filter(([id, n]) => id !== linkId && n.link_target === "math-density" && n.parent === "chinese")
            .map(([id]) => id);
        },
        { timeout: 30000 },
      )
      .toHaveLength(1);
  });
});
