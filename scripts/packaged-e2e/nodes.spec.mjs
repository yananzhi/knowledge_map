/**
 * nodes.spec.mjs — Packaged-app E2E: delete / export / import a node.
 *
 * Each test = fresh app session. After each step the app stays visible briefly
 * (--linger, default 3s) or until Enter (--interactive) so you can see the
 * result before it closes.
 *
 * Delete/import assertions POLL for the node count to change (up to 15s)
 * instead of waiting a fixed time — the frontend refreshes via mapVersion
 * polling which can lag a few seconds behind the API response.
 */
import { expect, freshSession, step, waitFor, SHOTS, DOWNLOAD_DIR } from "./test-harness.mjs";
import path from "node:path";
import fs from "node:fs";

/** Count SVG nodes with data-node-id. */
function countNodes(page) {
  return page.evaluate(() => document.querySelectorAll('[data-node-id]').length);
}

/**
 * Pick a node fully inside the viewport (SVG <g> can't be scrolled into view).
 * Returns {id, x, y} — a clickable point at the node's center.
 */
async function pickClickableNode(page, preferIds) {
  return page.evaluate((prefer) => {
    const vw = window.innerWidth, vh = window.innerHeight;
    const candidates = [...document.querySelectorAll("[data-node-id]")]
      .map(g => {
        const id = g.getAttribute("data-node-id");
        const r = g.getBoundingClientRect();
        const cx = Math.round(r.x + r.width / 2), cy = Math.round(r.y + r.height / 2);
        return { id, x: cx, y: cy, w: Math.round(r.width), h: Math.round(r.height), area: r.width * r.height };
      })
      .filter(n => n.id !== "root" && n.w > 20 && n.h > 20
        && n.x >= 10 && n.y >= 10 && n.x <= vw - 10 && n.y <= vh - 10)
      // CRITICAL: only nodes whose center is actually the topmost element at that
      // point. The edit-mode toolbar (a fixed <div>) can overlay the SVG and
      // intercept clicks — clicking through it does NOT select the node. Skip
      // nodes whose center is covered by a non-SVG element.
      .filter(n => {
        const el = document.elementFromPoint(n.x, n.y);
        const hitNode = el?.closest?.("[data-node-id]")?.getAttribute("data-node-id");
        return hitNode === n.id;
      });
    for (const p of prefer) {
      const found = candidates.find(c => c.id === p);
      if (found) return { id: found.id, x: found.x, y: found.y };
    }
    candidates.sort((a, b) => b.area - a.area);
    const top = candidates[0];
    return top ? { id: top.id, x: top.x, y: top.y } : null;
  }, preferIds);
}

export async function runSpec() {
  console.log("\n=== packaged-app: nodes (delete / export / import) ===");

  // ---- Test 1: delete a node ----
  await step("delete a node reduces node count", async () => {
    const s = await freshSession("delete");
    const before = await countNodes(s.page);
    if (before === 0) throw new Error("no nodes rendered before delete");
    console.log(`    nodes before: ${before}`);

    await s.page.click('button[title="编辑模式（批量删除）"]', { timeout: 10000 });
    await s.page.waitForTimeout(2000); // SVG re-pans on edit-mode toggle

    const target = await pickClickableNode(s.page, ["math-number-b", "math-arithmetic-b", "math-ratio-b"]);
    if (!target) throw new Error("no clickable node found to delete");
    console.log(`    target node: ${target.id} at (${target.x},${target.y})`);

    // Click to select; retry — edit-mode select can miss on first click and the
    // SVG may still be re-panning after the edit-mode toggle, so re-pick the
    // node each attempt (its viewport coords can shift).
    let selected = false;
    let curTarget = target;
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) {
        // Re-pick: layout may have settled into a different position.
        curTarget = await pickClickableNode(s.page, ["math-number-b", "math-arithmetic-b", "math-ratio-b"]);
        if (!curTarget) continue;
      }
      await s.page.mouse.click(curTarget.x, curTarget.y);
      await s.page.waitForTimeout(1000);
      const enabled = await s.page.evaluate(() => {
        const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.includes("确认删除🗑"));
        return btn ? !btn.disabled : false;
      });
      if (enabled) { selected = true; console.log(`    selected ${curTarget.id} on attempt ${attempt + 1}`); break; }
    }
    if (!selected) throw new Error("could not select a node (确认删除🗑 stayed disabled)");

    // Capture the batch-delete API response so we can see if it actually succeeded
    const deleteRespPromise = s.page.waitForResponse(
      (r) => r.url().includes("/batch-delete"), { timeout: 15000 }
    ).catch(() => null);

    await s.page.getByRole("button", { name: /确认删除🗑/ }).click({ timeout: 10000 });
    await s.page.waitForTimeout(500);
    await s.page.getByRole("button", { name: "确认删除", exact: true }).click({ timeout: 10000 });

    const deleteResp = await deleteRespPromise;
    if (deleteResp) {
      console.log(`    batch-delete API: ${deleteResp.status()}`);
    } else {
      console.log("    batch-delete API: no response captured");
    }

    // Poll for node count to drop — frontend refreshes via mapVersion polling,
    // which can lag a few seconds behind the delete API response.
    await s.page.screenshot({ path: path.join(SHOTS, "nodes-after-delete.png") });
    let after = before;
    try {
      after = await waitFor(async () => {
        const n = await countNodes(s.page);
        return n < before ? n : false;
      }, 15000, 500);
    } catch {
      after = await countNodes(s.page);
    }
    console.log(`    nodes after: ${after}`);
    if (after >= before) throw new Error(`node count did not decrease (before=${before}, after=${after})`);
    return s;
  });

  // ---- Test 2: export a subtree ----
  await step("export a subtree calls the export API with 200", async () => {
    const s = await freshSession("export");
    const exportRespPromise = s.page.waitForResponse(
      (r) => r.url().includes("/export") || r.url().includes("/share"),
      { timeout: 15000 }
    ).catch(() => null);

    const target = await pickClickableNode(s.page, ["math-number-b", "math-arithmetic-b"]);
    if (!target) throw new Error("no clickable node to export");
    console.log(`    target node: ${target.id}`);

    await s.page.mouse.click(target.x, target.y, { button: "right" });
    await s.page.waitForTimeout(600);
    await s.page.getByText("导出子树", { exact: true }).click({ timeout: 5000 });

    const resp = await exportRespPromise;
    if (!resp) throw new Error("export API was not called");
    console.log(`    export API: ${resp.status()} ${resp.url()}`);
    if (!resp.ok()) throw new Error(`export API returned ${resp.status()}`);
    await s.page.screenshot({ path: path.join(SHOTS, "nodes-after-export.png") });
    return s;
  });

  // ---- Test 3: import a subtree ----
  await step("import a subtree increases node count", async () => {
    const s = await freshSession("import");
    const before = await countNodes(s.page);
    console.log(`    nodes before: ${before}`);

    // Materialize a ZIP via the export API (Electron's <a download> may pop a
    // save dialog automation can't dismiss, so fetch the blob directly).
    const resp = await s.page.evaluate(async () => {
      const r = await fetch("http://localhost:3001/api/share/default/export/math-number-b");
      const buf = new Uint8Array(await r.arrayBuffer());
      return { status: r.status, bytes: Array.from(buf) };
    });
    if (resp.status !== 200) throw new Error(`export API returned ${resp.status}`);
    const zipPath = path.join(DOWNLOAD_DIR, "import-source.zip");
    fs.writeFileSync(zipPath, Buffer.from(resp.bytes));
    if (resp.bytes.length < 100) throw new Error("exported zip too small");
    console.log(`    materialized zip: ${resp.bytes.length} bytes`);

    await s.page.click('button[title="导入知识节点"]', { timeout: 10000 });
    const fileInput = s.page.locator('input[type="file"][accept=".zip,application/zip"]').first();
    await fileInput.waitFor({ state: "visible", timeout: 10000 });
    await fileInput.setInputFiles(zipPath);

    const confirmBtn = s.page.getByRole("button", { name: "确认导入", exact: true });
    await confirmBtn.waitFor({ state: "visible", timeout: 15000 });
    await confirmBtn.click();

    // Poll for node count to rise — import calls the import API, then the
    // frontend refreshes via mapVersion polling.
    await s.page.screenshot({ path: path.join(SHOTS, "nodes-after-import.png") });
    let after = before;
    try {
      after = await waitFor(async () => {
        const n = await countNodes(s.page);
        return n > before ? n : false;
      }, 15000, 500);
    } catch {
      after = await countNodes(s.page);
    }
    console.log(`    nodes after: ${after}`);
    if (after <= before) throw new Error(`node count did not increase (before=${before}, after=${after})`);
    return s;
  });
}
