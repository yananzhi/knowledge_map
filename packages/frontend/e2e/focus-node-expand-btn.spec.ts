import { test, expect } from "@playwright/test";

/**
 * focus-node-expand-btn.spec.ts — focus 模式下「焦点节点自己的 − / + 按钮」守卫。
 *
 * End-to-end regression guard for focus-node +/- button behavior.
 *
 * Why this exists alongside the jsdom test in KnowledgeMap.test.tsx: jsdom
 * cannot prove the real browser dispatches click events through d3's
 * `<g class="expand-btn">` handler the same way, nor that the focus subtree
 * re-renders correctly in a real DOM. This drives the actual app.
 *
 * Repro history: setting a node as focus made BOTH its − (collapse) and +
 * (expand) buttons unresponsive, because KnowledgeMap.tsx guarded the
 * expand-btn click with `d.data.id === focusNodeIdRef.current` — blocking
 * the focus node itself. This test pins the fix: a focused node's own +/-
 * must work.
 *
 * 历史（2026-10-10 重写）：老版本把前置条件写成「dev seed 的 default 用户里有
 * root → example → math-b，且 math-b 有 7 个直接子节点」。那份 seed 早已被改掉
 * （实测 default 的 map.json 只剩 6 个根学科，example/math-b 全不存在），于是
 * `svg g[data-node-id="math-b"]` 永远等不到 —— 用例把 fixture 寄托在开发者本地
 * DEV 数据上，属「用例不自持」。现在改为**自带 fixture**：在专用用户下用后端 API
 * 建一对父子节点，用例自己负责把被 focus 的父节点和它的子节点造出来。
 *
 * Preconditions: 后端 3001 已起（beforeAll 直接调后端 API 建 fixture）；前端 5173
 * 由 playwright webServer 拉起。
 */

const USER = "e2efocus";
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const MAP_API = `http://127.0.0.1:${BACKEND_PORT}/api/map/${USER}`;

const PARENT = "focus-parent";
const CHILD = "focus-child";

/** 幂等建节点（已存在则忽略）。 */
async function ensureNode(id: string, label: string, parentId: string): Promise<void> {
  const res = await fetch(`${MAP_API}/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId, node: { id, label } }),
  });
  // 409/400 = 已存在，重复跑时容忍
  if (!res.ok && res.status !== 409 && res.status !== 400) {
    throw new Error(`create node ${id} failed: ${res.status}`);
  }
}

test.beforeAll(async () => {
  // 先 GET 一次触发首次 seed（root → 各学科），否则 parentId=math 不存在
  const seed = await fetch(MAP_API);
  if (!seed.ok) throw new Error(`GET map failed: ${seed.status}`);
  await ensureNode(PARENT, "焦点父节点", "math");
  await ensureNode(CHILD, "焦点子节点", PARENT);
});

test("focus node − collapses and + expands its own children", async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(`/?user=${USER}`);

  // 等到被 focus 的父节点和它的子节点都渲染出来（父节点默认展开，无持久折叠态）
  await page.locator(`svg g[data-node-id="${CHILD}"]`).waitFor({ timeout: 40000 });
  await page.waitForTimeout(500);

  // 1. Set focus on the parent by dblclicking it.
  await page.evaluate((id) => {
    const el = document.querySelector(`svg g[data-node-id="${id}"]`);
    if (el) el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
  }, PARENT);
  // Focus mode shows the 回到全景 button.
  await expect(page.getByText("回到全景")).toBeVisible({ timeout: 5000 });

  // A direct child of the focus node must be visible in the focus subtree.
  await expect(page.locator(`svg g[data-node-id="${CHILD}"]`)).toBeVisible();
  // The focus node's expand-btn shows "−" (children expanded).
  const expandText = await page.locator(`[data-node-id="${PARENT}"] .expand-btn text`).textContent();
  expect(expandText).toBe("−");

  // 2. Click the "−" button — focus node's own collapse must NOT be blocked.
  await page.evaluate((id) => {
    const el = document.querySelector(`[data-node-id="${id}"] .expand-btn`) as Element | null;
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }, PARENT);
  await page.waitForTimeout(500);

  // Children are removed from the DOM and the button flips to "+".
  await expect(page.locator(`svg g[data-node-id="${CHILD}"]`)).toHaveCount(0);
  const expandTextAfterCollapse = await page
    .locator(`[data-node-id="${PARENT}"] .expand-btn text`)
    .textContent();
  expect(expandTextAfterCollapse).toBe("+");

  // 3. Click the "+" button — focus node's own expand must NOT be blocked.
  await page.evaluate((id) => {
    const el = document.querySelector(`[data-node-id="${id}"] .expand-btn`) as Element | null;
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }, PARENT);
  await page.waitForTimeout(500);

  // Children are restored and the button flips back to "−".
  await expect(page.locator(`svg g[data-node-id="${CHILD}"]`)).toBeVisible();
  const expandTextAfterExpand = await page
    .locator(`[data-node-id="${PARENT}"] .expand-btn text`)
    .textContent();
  expect(expandTextAfterExpand).toBe("−");

  // Focus is still active throughout (回到全景 never disappeared).
  await expect(page.getByText("回到全景")).toBeVisible();
});
