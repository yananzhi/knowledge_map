import { test, expect, type Page } from "@playwright/test";
import { resetViewStateToMap } from "./e2e-view-state.js";

/**
 * Tab context-menu acceptance: a page tab can return to its source node and
 * the map centers that node. The test seeds a real node/page through the API,
 * then exercises the same click path a user takes in the browser.
 */
const USER = "e2etabreturnmap";
const BASE = process.env.E2E_BASE_URL ?? "http://localhost:5173";
const API = `${BASE}/api/map/${USER}`;
const NODE_ID = "tab-return-map-node";

async function fetchMap(): Promise<{ nodes?: Record<string, unknown> }> {
  const response = await fetch(API);
  if (!response.ok) throw new Error(`fetchMap failed: ${response.status}`);
  return (await response.json()) as { nodes?: Record<string, unknown> };
}

async function deleteSeedNode(): Promise<void> {
  try {
    const map = await fetchMap();
    if (!map.nodes?.[NODE_ID]) return;
    await fetch(`${API}/nodes/${NODE_ID}`, { method: "DELETE" });
  } catch {
    // The test should still be able to start from a clean state if the node
    // was already removed by a previous interrupted run.
  }
}

async function seedNodePage(): Promise<void> {
  await deleteSeedNode();
  const nodeResponse = await fetch(`${API}/nodes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ parentId: "math", node: { id: NODE_ID, label: "回地图验收节点" } }),
  });
  if (!nodeResponse.ok) throw new Error(`create node failed: ${nodeResponse.status} ${await nodeResponse.text()}`);

  const pageResponse = await fetch(`${API}/nodes/${NODE_ID}/import-html`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ content: "<!doctype html><html><body><h1>回地图验收页面</h1></body></html>" }),
  });
  if (!pageResponse.ok) throw new Error(`create page failed: ${pageResponse.status} ${await pageResponse.text()}`);
}

async function openMap(page: Page): Promise<void> {
  await page.goto(`${BASE}/?user=${USER}`);
  await page.evaluate(() => localStorage.clear());
  await resetViewStateToMap(USER);
  await page.reload();
  await page.locator(`svg g[data-node-id="${NODE_ID}"]`).waitFor({ timeout: 40_000 });
  await page.waitForTimeout(500);
}

test.describe("标签菜单：回到知识地图对应节点", () => {
  test.beforeEach(async () => {
    await seedNodePage();
  });

  test.afterEach(async () => {
    await deleteSeedNode();
  });

  test("打开页面标签后可回地图并居中源节点", async ({ page }) => {
    test.setTimeout(90_000);
    await openMap(page);

    await page.locator(`svg g[data-node-id="${NODE_ID}"] .page-indicator-hit`).dispatchEvent("click");
    await expect(page.locator("iframe").first()).toBeVisible({ timeout: 20_000 });

    const pageTab = page.locator('[data-testid="tab-item"]').filter({ has: page.getByText("回地图验收节点") });
    await expect(pageTab).toHaveCount(1);
    await pageTab.click({ button: "right" });
    await expect(page.getByText("回到知识地图对应节点")).toBeVisible();
    await page.getByText("回到知识地图对应节点").click();

    await expect(page.locator('[data-testid="tab-item"][data-tab-id="map"]')).toHaveCSS("box-shadow", /74, 144, 217/);
    await expect(page.locator(`svg g[data-node-id="${NODE_ID}"] rect`)).toHaveAttribute("stroke", "#ff5722");
    await expect.poll(async () => page.evaluate((nodeId) => {
      const node = document.querySelector(`svg g[data-node-id="${nodeId}"]`);
      const svg = node?.closest("svg") ?? null;
      if (!svg || !node) return "missing";
      const svgRect = svg.getBoundingClientRect();
      const nodeRect = node.getBoundingClientRect();
      const svgCenter = { x: svgRect.left + svgRect.width / 2, y: svgRect.top + svgRect.height / 2 };
      const nodeCenter = { x: nodeRect.left + nodeRect.width / 2, y: nodeRect.top + nodeRect.height / 2 };
      const dx = Math.round(nodeCenter.x - svgCenter.x);
      const dy = Math.round(nodeCenter.y - svgCenter.y);
      return Math.abs(dx) < 100 && Math.abs(dy) < 100 ? "centered" : `off(${dx},${dy}) svg(${Math.round(svgRect.width)}x${Math.round(svgRect.height)})`;
    }, NODE_ID), { timeout: 10_000 }).toBe("centered");
  });
});
