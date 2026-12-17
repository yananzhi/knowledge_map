import { test, expect } from "@playwright/test";

/**
 * Repro: Insert creates a temp node and enters inline-edit (in-memory input state).
 * The backend still has the default label "新节点". The poller fires ~3s later
 * (apiAddNode bumped the revision) -> refreshMap -> loadData -> D3 re-renders from
 * backend data, wiping the in-progress edit and resurrecting "新节点".
 *
 * This spec holds the editor open WITHOUT pressing Enter, so the only thing that
 * can resurrect the stale label is the poller-driven background reload. We assert
 * the editor stays mounted and the node being edited shows no stale visible
 * "新节点" label alongside the editor for 5s.
 *
 * The node being edited is the one whose <g> contains the edit input - NOT just any
 * g[data-node-id="new-node"] (leftover temp nodes from prior runs would match that).
 * Temp nodes are cleaned before/after each run via the batch-delete API so leftover
 * new-node* nodes don't pollute the assertion.
 */
const USER = "e2einsert2";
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

test("Insert + hold edit: poller must not wipe in-progress edit with stale 新节点", async ({ page }) => {
  test.setTimeout(60000);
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

  // Type into the editor but DO NOT press Enter - leave the in-memory edit pending.
  await editInput.fill("jjjj");
  await expect(editInput).toHaveValue("jjjj");

  // Sample for 5s. The poller (3s default) must NOT trigger a reload that wipes the
  // editor or resurrects the backend's stale "新节点" label on the node being edited.
  for (let i = 0; i < 25; i++) {
    await page.waitForTimeout(200);
    const state = await page.evaluate(() => {
      // The node being edited is the <g> that contains the edit input - not just any
      // new-node g (leftover temp nodes would match a bare [data-node-id="new-node"]).
      const input = document.querySelector('input[data-testid="node-edit-input"]') as HTMLInputElement | null;
      const g = input ? (input.closest("g") as SVGGElement | null) : null;
      // Visible labels = not display:none AND has layout height.
      const labels = g
        ? Array.from(g.querySelectorAll("text.node-label"))
            .filter((t) => (t as SVGTextElement).style.display !== "none" && (t as SVGGraphicsElement).getBoundingClientRect().height > 0)
            .map((t) => t.textContent)
        : [];
      return { editorMounted: !!input, editingNodeId: g?.getAttribute("data-node-id") ?? null, inputValue: input?.value ?? null, labels };
    });
    if (!state.editorMounted) {
      throw new Error(`editor wiped at sample #${i} (t≈${i * 200}ms). mapFetches=${JSON.stringify(mapFetches)} state=${JSON.stringify(state)}`);
    }
    if (state.labels.some((l) => (l ?? "").includes("新节点"))) {
      throw new Error(`stale 新节点 label resurrected at sample #${i} (t≈${i * 200}ms) on the edited node ${state.editingNodeId}. mapFetches=${JSON.stringify(mapFetches)} state=${JSON.stringify(state)}`);
    }
  }
  console.log("PASS: editor survived 5s. mapFetches=", JSON.stringify(mapFetches));
});
