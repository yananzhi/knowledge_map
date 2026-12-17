import { test, expect } from "@playwright/test";

/**
 * Repro: after Insert + rename + Enter, ~2s later a stale "新节点" (default temp
 * label) re-appears in the background. We sample the DOM repeatedly after Enter to
 * catch any transient re-render that resurrects the old label.
 *
 * Uses a dedicated test user `e2einsert` so default user data is never touched.
 * The user is freshly seeded on first run.
 */
const USER = "e2einsert";
const BASE = "http://localhost:5173";

async function cleanupTempNodes(): Promise<void> {
  try {
    const res = await fetch(`${BASE}/api/map/${USER}`);
    const map = (await res.json()) as { nodes: Record<string, unknown> };
    const tempIds = Object.keys(map.nodes ?? {}).filter((id) => id.startsWith("new-node"));
    if (tempIds.length > 0) {
      await fetch(`${BASE}/api/map/${USER}/nodes/batch-delete`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ node_ids: tempIds }),
      });
    }
  } catch {
    /* best-effort cleanup */
  }
}

test.beforeAll(async () => { await cleanupTempNodes(); });
test.afterAll(async () => { await cleanupTempNodes(); });

test("Insert + rename Enter: no stale 新节点 re-appears after delay", async ({ page }) => {
  test.setTimeout(60000);
  // Instrument: log every map fetch (loadData + poller refresh).
  const mapFetches: string[] = [];
  page.on("request", (r) => {
    const u = r.url();
    if (u.includes(`/api/map/${USER}`)) mapFetches.push(`${new Date().toISOString().slice(11, 23)} ${r.method()} ${u.replace("http://localhost:5173", "")}`);
  });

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

  await editInput.fill("insertednode");
  await editInput.press("Enter");

  // Node relinked to semantic id immediately.
  await expect(page.locator('svg g[data-node-id="insertednode"]')).toBeVisible({ timeout: 5000 });
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);

  // Sample the whole SVG text content repeatedly for 5s — any "新节点" reappearance
  // (from a background re-render / stale state / poller refresh) is a failure.
  const samples: string[][] = [];
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(200);
    const allLabels = await page.evaluate(() => {
      return Array.from(document.querySelectorAll('svg g.node text.node-label'))
        .map((t) => t.textContent ?? "");
    });
    samples.push(allLabels);
    const hasStale = allLabels.some((l) => l.includes("新节点"));
    if (hasStale) {
      const nodeIds = await page.evaluate(() =>
        Array.from(document.querySelectorAll('svg g.node')).map((g) => ({
          id: g.getAttribute("data-node-id"),
          labels: Array.from(g.querySelectorAll("text.node-label")).map((t) => t.textContent),
        })));
      throw new Error(`stale 新节点 at sample #${i} (t≈${i * 200}ms). labels=${JSON.stringify(allLabels)} nodes=${JSON.stringify(nodeIds)} mapFetches=${JSON.stringify(mapFetches)}`);
    }
  }
  console.log("PASS: all 25 samples clean. mapFetches=", JSON.stringify(mapFetches));
});
