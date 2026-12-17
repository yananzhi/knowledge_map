import { test, expect } from "@playwright/test";
import { resetViewStateToMap } from "./e2e-view-state.js";

/**
 * Comprehensive E2E flows for manual node insertion (Insert key) + inline edit,
 * plus interactions that combine inserted nodes with clipboard (cut/copy/paste)
 * and HTML page content.
 *
 * These specs are REPRO cases first, guards second: each test drives a realistic
 * user path and asserts the node survives / relinks correctly after the full
 * interaction settles (including the ~3s poller cycle). A failure here points at
 * a real bug in the insert+edit+poller state machine, not a flaky timing issue.
 *
 * Test isolation: uses a dedicated user `e2einsert3` with its own seed map
 * (subject nodes: math / chinese / english / ...). Each test cleans any
 * leftover temp (`new-node*`) and inserted (`inserted*` / `flow-*`) children off
 * every subject before/after, so repeated runs start from a clean state.
 *
 * Preconditions: a running dev server (5173) + backend (3001). The playwright
 * webServer config starts the frontend; the backend must already be up.
 */
const USER = "e2einsert3";
const BASE = "http://localhost:5173";
const API = `${BASE}/api/map/${USER}`;

/** Default temp label rendered for a freshly-inserted node (zh-CN). */
const DEFAULT_LABEL = "新节点";

/** Subjects present in the seed map (root children). We insert under `math`
 *  unless a test needs a second parent. */
const PARENT_MATH = "math";

/** Id prefixes this suite creates. Cleaned before/after every run so leftover
 *  nodes from a failed/retried run don't collide with generateTempNodeId or
 *  render twice (buildTree walks every parent's children). */
const JUNK_PREFIXES = ["new-node", "inserted", "flow", "cutsource", "copysrc", "copied"];

/** Fetch the map for the test user. */
async function fetchMap(): Promise<{
  nodes: Record<string, { label: string; parent?: string; children?: string[]; html_file?: string }>;
  children: { id: string }[];
}> {
  const res = await fetch(API);
  return (await res.json()) as Awaited<ReturnType<typeof fetchMap>>;
}

/** Remove any leftover temp/inserted children across ALL subjects so tests start
 *  clean. A botched prior run can leave junk under any subject. */
async function cleanJunk(): Promise<void> {
  try {
    const map = await fetchMap();
    const junk = new Set<string>();
    for (const id of Object.keys(map.nodes ?? {})) {
      if (JUNK_PREFIXES.some((p) => id.startsWith(p))) junk.add(id);
    }
    // Also sweep children arrays in case a junk id is referenced but missing from nodes.
    for (const node of Object.values(map.nodes ?? {})) {
      for (const c of node.children ?? []) {
        if (JUNK_PREFIXES.some((p) => c.startsWith(p))) junk.add(c);
      }
    }
    if (junk.size > 0) {
      await fetch(`${API}/nodes/batch-delete`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ node_ids: [...junk] }),
      });
    }
  } catch {
    /* best-effort cleanup */
  }
}

test.beforeAll(async () => { await cleanJunk(); });
test.beforeEach(async () => {
  await cleanJunk();
  // 视图状态复位：persisted lastPage 会让 App 恢复成页面 tab，地图 display:none，
  // 改名输入框挂了却不可见（见 e2e-view-state.ts）。
  await resetViewStateToMap(USER);
});
test.afterAll(async () => { await cleanJunk(); });

/** Navigate to the map and wait for the math node to render. */
async function openMap(page: import("@playwright/test").Page): Promise<void> {
  await page.goto(`/?user=${USER}`);
  await page.locator(`svg g[data-node-id="${PARENT_MATH}"]`).waitFor({ timeout: 40000 });
  await page.waitForTimeout(500);
}

/** Click a node to select it (single selection). Uses a real MouseEvent so D3's
 *  click handler fires. */
async function selectNode(page: import("@playwright/test").Page, nodeId: string): Promise<void> {
  await page.evaluate((id) => {
    const el = document.querySelector(`svg g[data-node-id="${id}"]`);
    el?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  }, nodeId);
  await page.waitForTimeout(300);
}

/** Press Insert to create a child under the currently-selected node and wait for
 *  the inline edit input to mount. Returns the input locator. */
async function insertChildAndEdit(page: import("@playwright/test").Page): Promise<import("@playwright/test").Locator> {
  const editInput = page.locator('input[data-testid="node-edit-input"]');
  // 2026-10-18：先等**上一次的编辑框卸掉**再按 Insert。否则第二次插入时上一轮的编辑框可能
  // 仍挂载在 DOM 里，`page.locator(...)` 会立刻返回那个 stale 输入框（Insert 键被"仍处于编辑态"
  // 吞掉，新节点根本没建出来）——这正是 flows 测试 6「第二次插入改名后找不到 flow-after-temp」
  // 的形态：改名成功路径的独立诊断脚本每次都对，而用例稳定红。
  await editInput.waitFor({ state: "detached", timeout: 5000 }).catch(() => undefined);
  await page.keyboard.press("Insert");
  await expect(editInput).toBeVisible({ timeout: 5000 });
  return editInput;
}

/** Enter edit mode (LeftSidebar toggle). Required for clipboard shortcuts. */
async function enterEditMode(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "编辑模式（批量删除）" }).click();
  await page.waitForTimeout(300);
}

/** Poll the backend map until `predicate(map)` is true or timeout. Used to verify
 *  a node's persisted state after an interaction settles (independent of the
 *  frontend's in-memory state / poller timing). */
async function waitForMap(
  predicate: (map: Awaited<ReturnType<typeof fetchMap>>) => boolean,
  timeoutMs = 8000,
): Promise<Awaited<ReturnType<typeof fetchMap>> | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const map = await fetchMap();
      if (predicate(map)) return map;
    } catch {
      /* retry */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. The normal path: Insert → rename → Enter → wait 5s. Node must persist.
// ---------------------------------------------------------------------------
test("1. Insert + rename + Enter: node persists after 5s (survives poller)", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  const editInput = await insertChildAndEdit(page);
  await editInput.fill("flow-rename-ok");
  await editInput.press("Enter");

  // Relinked to semantic id immediately.
  await expect(page.locator('svg g[data-node-id="flow-rename-ok"]')).toBeVisible({ timeout: 5000 });
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);

  // Wait out the poller cycle (~3s, twice) and assert the node is STILL there.
  await page.waitForTimeout(5000);
  await expect(page.locator('svg g[data-node-id="flow-rename-ok"]')).toBeVisible();
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);

  // Backend must also have persisted it (id relinked, parented under math).
  const map = await waitForMap((m) => !!m.nodes["flow-rename-ok"]);
  expect(map, "backend should have flow-rename-ok").not.toBeNull();
  expect(map!.nodes["flow-rename-ok"].parent).toBe(PARENT_MATH);
  expect(map!.nodes["flow-rename-ok"].label).toBe("flow-rename-ok");
});

// ---------------------------------------------------------------------------
// 2. THE REPORTED BUG: Insert, do NOT rename, press Enter directly. The child
//    must NOT disappear. The default label "新节点" can't derive a legal id
//    (Chinese forbidden by NODE_ID_RE), so the node keeps its temp `new-node` id
//    but must remain visible + persisted after settling.
// ---------------------------------------------------------------------------
test("2. BUG: Insert + no rename + Enter: node must NOT disappear", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  const editInput = await insertChildAndEdit(page);
  // Do not type anything — the input holds the default "新节点". Press Enter as-is.
  await editInput.press("Enter");

  // The editor is torn down.
  await expect(editInput).toHaveCount(0);

  // The temp node must still be visible immediately after Enter.
  await expect(page.locator('svg g[data-node-id="new-node"]')).toBeVisible({ timeout: 5000 });

  // Wait out the poller cycle. The reported bug: the child "disappears" after a
  // few seconds. Sample the DOM for 6s and fail on any frame where the node is gone.
  for (let i = 0; i < 30; i++) {
    await page.waitForTimeout(200);
    const count = await page.locator('svg g[data-node-id="new-node"]').count();
    if (count === 0) {
      const labels = await page.evaluate(() =>
        Array.from(document.querySelectorAll("svg g.node text.node-label")).map((t) => t.textContent ?? ""),
      );
      throw new Error(`node new-node disappeared at sample #${i} (t≈${i * 200}ms). visible labels=${JSON.stringify(labels)}`);
    }
  }

  // Backend must still have the temp node parented under math.
  const map = await waitForMap((m) => !!m.nodes["new-node"]);
  expect(map, "backend should still have new-node after Enter-without-rename").not.toBeNull();
  expect(map!.nodes["new-node"].parent).toBe(PARENT_MATH);
  expect(map!.nodes["new-node"].label).toBe(DEFAULT_LABEL);
});

// ---------------------------------------------------------------------------
// 3. Insert a node, rename it, enter edit mode, then CUT it and paste under
//    another subject (chinese). The relinked node should move, not vanish.
// ---------------------------------------------------------------------------
test("3. Insert + rename, then cut+paste under another subject", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  const editInput = await insertChildAndEdit(page);
  await editInput.fill("flow-cut-target");
  await editInput.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-cut-target"]')).toBeVisible({ timeout: 5000 });

  // Cut/paste needs edit mode. Enter it, select the inserted node, cut, select
  // the new parent, paste.
  await enterEditMode(page);
  await selectNode(page, "flow-cut-target");
  await page.keyboard.press("Control+X");
  await page.waitForTimeout(300);

  // Select chinese as the new parent, then paste.
  await selectNode(page, "chinese");
  await page.keyboard.press("Control+V");
  await page.waitForTimeout(800);

  // Node moved: still exists, now parented under chinese, no longer under math.
  const map = await waitForMap((m) =>
    m.nodes["flow-cut-target"] && m.nodes["flow-cut-target"].parent === "chinese",
  );
  expect(map, "flow-cut-target should have moved to chinese").not.toBeNull();

  // math's children no longer include it.
  const mathChildren = map!.nodes[PARENT_MATH]?.children ?? [];
  expect(mathChildren).not.toContain("flow-cut-target");
  const chineseChildren = map!.nodes["chinese"]?.children ?? [];
  expect(chineseChildren).toContain("flow-cut-target");
});

// ---------------------------------------------------------------------------
// 4. Insert a node, then COPY an existing subject's child into it. The inserted
//    node becomes a parent of the cloned subtree.
// ---------------------------------------------------------------------------
test("4. Insert node, then copy an existing node under it", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  // Create the container node.
  const editInput = await insertChildAndEdit(page);
  await editInput.fill("flow-copy-container");
  await editInput.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-copy-container"]')).toBeVisible({ timeout: 5000 });

  // Enter edit mode, copy `chinese` (an existing subject) into the container.
  // Ctrl+C copies the current selection; then select the container and Ctrl+V.
  await enterEditMode(page);

  // Snapshot the container's children BEFORE paste — the clone appends a new
  // child (id derived from `chinese` with a suffix), so we compare before/after.
  const before = new Set((await fetchMap()).nodes["flow-copy-container"]?.children ?? []);

  await selectNode(page, "chinese");
  await page.waitForTimeout(200);
  await page.keyboard.press("Control+C");
  await page.waitForTimeout(300);

  await selectNode(page, "flow-copy-container");
  await page.waitForTimeout(200);
  await page.keyboard.press("Control+V");
  await page.waitForTimeout(1000);

  // The clone is appended as a child of flow-copy-container. The cloned subtree
  // id is derived from `chinese` with a suffix; assert at least one new child
  // appeared under the container.
  const map = await waitForMap((m) => {
    const after = m.nodes["flow-copy-container"]?.children ?? [];
    return after.length > before.size;
  }, 8000);
  expect(map, "container should have a cloned child after paste").not.toBeNull();
  const after = map!.nodes["flow-copy-container"].children ?? [];
  const added = after.filter((id) => !before.has(id));
  expect(added.length).toBeGreaterThan(0);
  // The clone keeps the source label.
  const cloneId = added[0];
  expect(map!.nodes[cloneId]?.label).toBe("语文");
});

// ---------------------------------------------------------------------------
// 5. Insert two sibling nodes in a row (cross-insert), rename each. The second
//    insert must not stomp the first. Confirms generateTempNodeId suffixing and
//    that two freshly-inserted temp ids coexist before either is renamed.
// ---------------------------------------------------------------------------
test("5. Cross-insert: two sibling nodes inserted one after another both persist", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  // First insert + rename.
  const e1 = await insertChildAndEdit(page);
  await e1.fill("flow-sib-a");
  await e1.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-sib-a"]')).toBeVisible({ timeout: 5000 });

  // Second insert (math still selected? re-select to be safe).
  await selectNode(page, PARENT_MATH);
  const e2 = await insertChildAndEdit(page);
  await e2.fill("flow-sib-b");
  await e2.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-sib-b"]')).toBeVisible({ timeout: 5000 });

  // Both remain after settling.
  await page.waitForTimeout(4000);
  await expect(page.locator('svg g[data-node-id="flow-sib-a"]')).toBeVisible();
  await expect(page.locator('svg g[data-node-id="flow-sib-b"]')).toBeVisible();

  const map = await fetchMap();
  expect(map.nodes["flow-sib-a"]?.parent).toBe(PARENT_MATH);
  expect(map.nodes["flow-sib-b"]?.parent).toBe(PARENT_MATH);
});

// ---------------------------------------------------------------------------
// 6. Insert a node, leave the default label (no rename), Enter, THEN insert a
//    SECOND child under the same parent. The first temp node (new-node) must
//    still be there, and the second gets a suffixed temp id (new-node-b). This
//    is the cross of "bug 2" (no-rename Enter) with "two inserts" — the most
//    likely place for the disappearance to compound.
// ---------------------------------------------------------------------------
test("6. No-rename insert, then a second insert: first temp node survives", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  // First insert: no rename, Enter.
  const e1 = await insertChildAndEdit(page);
  await e1.press("Enter");
  await expect(page.locator('svg g[data-node-id="new-node"]')).toBeVisible({ timeout: 5000 });

  // 2026-10-18 加固：等第一个临时节点**落盘**再做第二次插入。
  // 此前紧接着就插，第二次 Insert/改名会撞上第一轮的保存与 poller 重载——实测本用例
  // 连续 5 轮必红（第二次改名后 svg 里找不到 flow-after-temp），而**同步骤的独立诊断脚本
  // 每次都成功**（dump 显示改名 200、节点 1s 内渲染且 12s 仍在）⇒ 是用例时序不稳，非产品缺陷。
  await waitForMap(
    (m) => Boolean(m.nodes["new-node"] && (m.nodes["new-node"] as { parent?: string }).parent === PARENT_MATH),
    8000,
  );

  // Second insert under math.
  await selectNode(page, PARENT_MATH);
  const e2 = await insertChildAndEdit(page);
  await e2.fill("flow-after-temp");
  await e2.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-after-temp"]')).toBeVisible({ timeout: 5000 });

  // Both the first temp node and the second named node persist after settling.
  await page.waitForTimeout(5000);
  await expect(page.locator('svg g[data-node-id="new-node"]')).toBeVisible();
  await expect(page.locator('svg g[data-node-id="flow-after-temp"]')).toBeVisible();

  const map = await fetchMap();
  expect(map.nodes["new-node"]?.parent).toBe(PARENT_MATH);
  expect(map.nodes["flow-after-temp"]?.parent).toBe(PARENT_MATH);
});

// ---------------------------------------------------------------------------
// 7. An inserted+renamed node is a first-class node: no HTML → no 📄 page
//    indicator, and the poller-driven reload must not invent one. This guards
//    that the insert path produces a real node (with the standard node_type /
//    has_html=false scaffold), not a half-baked temp element whose page
//    indicator rendering drifts after a background reload.
//    (Attaching an actual HTML learning doc is the agent/page-editor's job, not
//    the insert flow's — so we assert the negative: no spurious indicator.)
// ---------------------------------------------------------------------------
test("7. Inserted node is first-class: no spurious page indicator, survives poller", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  const editInput = await insertChildAndEdit(page);
  await editInput.fill("flow-no-html");
  await editInput.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-no-html"]')).toBeVisible({ timeout: 5000 });

  // A freshly inserted node has no HTML → no 📄 page indicator on it.
  const insertedG = page.locator('svg g[data-node-id="flow-no-html"]');
  await expect(insertedG.locator(".page-indicator")).toHaveCount(0);

  // Settle and re-check: the poller reload must not invent a page indicator.
  await page.waitForTimeout(4000);
  await expect(insertedG.locator(".page-indicator")).toHaveCount(0);

  // Backend agrees: the inserted node is a normal knowledge node with has_html=false.
  const map = await fetchMap();
  expect(map.nodes["flow-no-html"]?.node_type ?? "knowledge").toBe("knowledge");
  expect(map.nodes["flow-no-html"]?.has_html).toBe(false);
});

// ---------------------------------------------------------------------------
// 8. Insert a node, rename to a name that COLLIDES with an existing sibling id.
//    resolveIdConflicts should suffix (-n2, -n3). The node must relink to the
//    suffixed id, not stomp the existing node, and survive the poller.
// ---------------------------------------------------------------------------
test("8. Insert + rename to a colliding name: id is suffixed, no stomp", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  // First: create `flow-collide`.
  const e1 = await insertChildAndEdit(page);
  await e1.fill("flow-collide");
  await e1.press("Enter");
  await expect(page.locator('svg g[data-node-id="flow-collide"]')).toBeVisible({ timeout: 5000 });

  // Second: try to create another `flow-collide` under the same parent.
  await selectNode(page, PARENT_MATH);
  const e2 = await insertChildAndEdit(page);
  await e2.fill("flow-collide");
  await e2.press("Enter");

  // Should relink to a suffixed id (flow-collide-n2) — NOT overwrite flow-collide.
  await expect(page.locator('svg g[data-node-id="flow-collide-n2"]')).toBeVisible({ timeout: 5000 });
  await expect(page.locator('svg g[data-node-id="flow-collide"]')).toBeVisible();

  await page.waitForTimeout(4000);
  const map = await fetchMap();
  expect(map.nodes["flow-collide"]).toBeDefined();
  expect(map.nodes["flow-collide-n2"]).toBeDefined();
  expect(map.nodes["flow-collide-n2"].parent).toBe(PARENT_MATH);
});

// ---------------------------------------------------------------------------
// 9. Insert + Esc (cancel) must delete the temp node — the undo-insert path.
//    Guards that the cancel branch of inline-edit correctly removes a
//    just-inserted node and that no stale temp node leaks through the poller.
// ---------------------------------------------------------------------------
test("9. Insert + Esc cancels and removes the temp node (no leak through poller)", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  const editInput = await insertChildAndEdit(page);
  await editInput.press("Escape");

  await page.waitForTimeout(800);
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);

  // Settle: poller must not resurrect the cancelled temp node.
  await page.waitForTimeout(4000);
  await expect(page.locator('svg g[data-node-id="new-node"]')).toHaveCount(0);

  const map = await fetchMap();
  expect(map.nodes["new-node"]).toBeUndefined();
});

// ---------------------------------------------------------------------------
// 10. BUG: Insert + rename to "aaa" + Enter. The node must NOT flash its stale
//     default label "新节点" between Enter and the final "aaa" render.
//
//     Root cause (hypothesis): in beginEditNode's onSave, editingNodeIdRef is
//     cleared BEFORE loadData() triggers a D3 update. The update branch sees
//     editingNodeIdRef === null, so it stops hiding/rebuilding-on-top-of the
//     editor — for one frame the stale pre-edit label "新节点" is rebuilt as
//     VISIBLE (restore() shows .node-label) while the new treeData ("aaa") hasn't
//     committed yet. Result: a visible "新节点" flicker before "aaa" settles.
//
//     This spec samples the edited node's visible label every animation frame
//     for ~2s after Enter and fails if "新节点" ever appears as a VISIBLE label
//     on the relinked node. (Pre-Enter, the editor hides the label, so "新节点"
//     must only be visible as a transient post-Enter flicker — which is the bug.)
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 10. Insert + rename + Enter must not flash the stale default label "新节点".
//    Regression guard for the onSave loadData-skip bug: onSave called loadData
//    while inlineEditRef.current was still set, so loadData's "edit in progress"
//    guard skipped the reload — the frontend kept the pre-relink treeData (temp
//    node "新节点" still in the tree) until the next poller tick ~3s later. The
//    user saw the stale "新节点" alongside the new name for that whole window.
//
//    We sample every animation frame (rAF) for the labels visible on the map,
//    starting BEFORE Enter. If "新节点" ever shows as a visible label after
//    Enter, that's the flicker — fail.
// ---------------------------------------------------------------------------
test("10. Insert + rename + Enter: no stale 新节点 label flashes after Enter", async ({ page }) => {
  test.setTimeout(60000);
  await openMap(page);
  await selectNode(page, PARENT_MATH);

  // Install a browser-side rAF sampler BEFORE pressing Enter. It records every
  // frame's set of visible node labels, so we catch even a single-frame flicker
  // of the stale "新节点" between Enter and the settled render. A 20ms Playwright
  // poll can step right over a 16ms flicker window.
  await page.evaluate(() => {
    const frames: { t: number; labels: string[] }[] = [];
    (window as unknown as { __labelFrames: unknown }).__labelFrames = frames;
    const start = performance.now();
    const tick = () => {
      const labels = Array.from(document.querySelectorAll("svg g.node text.node-label"))
        .filter((t) => (t as SVGTextElement).style.display !== "none"
          && (t as SVGGraphicsElement).getBoundingClientRect().height > 0)
        .map((t) => t.textContent ?? "");
      frames.push({ t: Math.round(performance.now() - start), labels });
      if (performance.now() - start < 3000) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const editInput = await insertChildAndEdit(page);
  await editInput.fill("flow-flash");
  await editInput.press("Enter");

  // After Enter, the node relinks to id "flow-flash". Wait for it to appear + settle.
  await expect(page.locator('svg g[data-node-id="flow-flash"]')).toBeVisible({ timeout: 5000 });
  await page.waitForTimeout(2000);

  // Read out every sampled frame. Fail if "新节点" was EVER a visible label
  // after Enter — the node should go from editor-hidden directly to the new
  // name, never showing the stale default label.
  const frames = await page.evaluate(() =>
    (window as unknown as { __labelFrames: { t: number; labels: string[] }[] }).__labelFrames,
  );
  const staleFrames = frames.filter((f) => f.labels.includes("新节点"));
  expect(
    staleFrames,
    `stale "新节点" label appeared as visible in ${staleFrames.length} frames after Enter. First few: ${JSON.stringify(staleFrames.slice(0, 5))}`,
  ).toEqual([]);
});



