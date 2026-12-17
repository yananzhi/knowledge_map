import { test, expect } from "@playwright/test";
import { resetViewStateToMap } from "./e2e-view-state.js";

/**
 * 本文件用**专属用户** `e2erename`（页面以 ?user=e2erename 打开）。
 *
 * 2026-10-18 测试隔离修复：此前本文件与 `plan-link-reorg.spec.ts` 共用 `default`，两者
 * 都有「批量删除 `new-node*` 与 `insertednode*` 残留」的清理动作，Playwright 并行跑时互相踩——
 * 一方刚插入 `new-node` 待断言，另一方的清理就把它删了（表现为
 * `svg g[data-node-id="new-node"]` 不可见 / 后端 `node "new-node" not found`）。
 * 换独立用户后互不干扰；后端对空用户目录会 bootstrap 默认种子地图（含 math 主体节点），
 * 与 `insert-node-flows.spec.ts` 用 `e2einsert3` 的做法一致。
 */
const USER = "e2erename";

/**
 * End-to-end regression guard for manual node insert + inline rename.
 *
 * jsdom cannot prove the real browser mounts the foreignObject <input>, that Enter
 * saves through the HTTP rename-id path, or that the relinked node re-renders under
 * a new id. This drives the actual app + backend.
 *
 * Preconditions: a running dev server (5173) + backend (3001), with seed map data
 * for the `default` user. The seed map has a `math` subject node at root level.
 *
 * Test isolation: every test inserts a temp `new-node*` child under `math` and renames
 * it. A failed/retried run leaves orphan temp children under `math` (the next run's
 * generateTempNodeId then collides, producing `new-node-b`, `-c`, … and confusion).
 * beforeAll cleans any leftover `new-node*` / `insertednode*` children off `math` so
 * each run starts from a clean seed state.
 */

const API = `http://localhost:5173/api/map/${USER}`;

/** Remove any leftover temp/inserted children under `math` so tests start clean. */
async function cleanTempChildren(): Promise<void> {
  const r = await fetch(`${API}`);
  if (!r.ok) return;
  const map = await r.json() as { nodes: Record<string, { children: string[] }> };
  // Collect temp children across ALL subjects (not just math) — a botched prior run
  // can leave a new-node/insertednode reference under any subject (e.g. if the user
  // had selected english before math), and buildTree would then render the node twice.
  const junk = new Set<string>();
  for (const node of Object.values(map.nodes ?? {})) {
    for (const c of node.children ?? []) {
      if (c.startsWith("new-node") || c.startsWith("insertednode")) junk.add(c);
    }
  }
  if (junk.size === 0) return;
  await fetch(`${API}/nodes/batch-delete`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ node_ids: [...junk] }),
  });
}

test.beforeAll(async () => {
  await cleanTempChildren();
});

// Clean before EVERY test (not just beforeAll) — prior tests in the same file leave
// temp/inserted children behind that the next test's Insert would collide with or
// render twice (buildTree walks every parent's children).
test.beforeEach(async () => {
  await cleanTempChildren();
  // 视图状态也复位：persisted lastPage 会让 App 恢复成页面 tab，地图被
  // display:none，改名输入框虽已挂载却不可见（见 e2e-view-state.ts）。
  await resetViewStateToMap(USER);
});

test.afterAll(async () => {
  // Also clean up after a successful run so the next run starts fresh.
  await cleanTempChildren();
});

test("Insert key inserts a child and Enter renames it to a semantic id", async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(`/?user=${USER}`);
  // Wait for the map to render and the math node to be visible.
  await page.locator('svg g[data-node-id="math"]').waitFor({ timeout: 40000 });
  await page.waitForTimeout(500);

  // 1. Select the math node (single click selects it).
  await page.evaluate(() => {
    const el = document.querySelector('svg g[data-node-id="math"]');
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(300);

  // 2. Press Insert — a child node "新节点" (default label) with a temp id is created
  //    and an inline edit input appears.
  await page.keyboard.press("Insert");
  // The new node's temp id is `new-node` (or `new-node-b` etc. on conflict). Wait for
  // the edit input to mount inside the node's foreignObject.
  const editInput = page.locator('input[data-testid="node-edit-input"]');
  await expect(editInput).toBeVisible({ timeout: 5000 });

  // 3. Type a semantic English name and press Enter — this should relink the node's
  //    id from the temp `new-node*` to the sanitized id. (Labels containing digits
  //    can't become ids — NODE_ID_RE forbids digits — so use a digit-free name here.)
  await editInput.fill("insertednode");
  await editInput.press("Enter");

  // 4. The node now exists under the new id `insertednode`, parented under `math`.
  await expect(page.locator('svg g[data-node-id="insertednode"]')).toBeVisible({ timeout: 5000 });
  // The temp node id is gone.
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);
  // The edit input has been torn down.
  await expect(editInput).toHaveCount(0);
});

test("Esc after insert cancels and deletes the temp node", async ({ page }) => {
  test.setTimeout(60000);
  await page.goto(`/?user=${USER}`);
  await page.locator('svg g[data-node-id="math"]').waitFor({ timeout: 40000 });
  await page.waitForTimeout(500);

  await page.evaluate(() => {
    const el = document.querySelector('svg g[data-node-id="math"]');
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(300);

  await page.keyboard.press("Insert");
  const editInput = page.locator('input[data-testid="node-edit-input"]');
  await expect(editInput).toBeVisible({ timeout: 5000 });

  // Esc cancels — the freshly-inserted temp node should be deleted.
  await editInput.press("Escape");
  await page.waitForTimeout(800);

  // No temp node remains, no edit input.
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);
  await expect(editInput).toHaveCount(0);
});

test("Insert + Chinese label keeps temp id but updates the rendered label text", async ({ page }) => {
  // Repro: user inserts a node, types a Chinese label like "小学五年级", presses Enter.
  // Expected: label (display name) updates to "小学五年级" in the DOM; id stays the temp
  // `new-node` (Chinese can't sanitize to a legal id). Previously the DOM kept showing
  // "新节点" after Enter, only showing the new label after a second dblclick — a stale
  // render bug in the inline-edit teardown / D3 re-render path.
  test.setTimeout(60000);
  await page.goto(`/?user=${USER}`);
  await page.locator('svg g[data-node-id="math"]').waitFor({ timeout: 40000 });
  await page.waitForTimeout(500);

  await page.evaluate(() => {
    const el = document.querySelector('svg g[data-node-id="math"]');
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await page.waitForTimeout(300);

  await page.keyboard.press("Insert");
  const editInput = page.locator('input[data-testid="node-edit-input"]');
  await expect(editInput).toBeVisible({ timeout: 5000 });

  await editInput.fill("小学五年级");
  await editInput.press("Enter");

  // The temp node still exists (Chinese label can't derive a legal id → label-only rename).
  const tempNode = page.locator('svg g[data-node-id="new-node"]');
  await expect(tempNode).toBeVisible({ timeout: 5000 });
  // The rendered label text must reflect the new Chinese name (not the stale "新节点").
  await expect(tempNode.locator(".node-label")).toContainText("小学五年级", { timeout: 5000 });
  await expect(tempNode.locator(".node-label")).not.toContainText("新节点");
  // Edit input torn down.
  await expect(editInput).toHaveCount(0);
});

