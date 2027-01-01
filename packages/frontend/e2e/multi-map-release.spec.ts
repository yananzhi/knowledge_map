import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-release.spec.ts — P1-3 发布组合旅程（04 §3 全链路冒烟）。
 *
 * 一份数据走完全旅程（单用例顺序执行，不断言深度、断言闭环）：
 *   旧底座 → 首次升级 → 默认落原图看旧页 → 建 B → 切图往返 → 复制 → ZIP 导出导入
 *   → 移入 → 老入口（直链）找回 → 移入撤销 → 归档/恢复 B
 *   → 另一份旧盘（浏览器 prompt 分支）接入副本 → 校验源数据 → 开副本 → 归档/恢复副本。
 *
 * 诚实边界：
 *   · 验：跨功能闭环（每步只断关键落点，深度由各 E/R 专项覆盖）。
 *   · 不验：真实后台任务终态（R04-live 覆盖）；2000 节点性能（E09 perf 专场覆盖）；
 *     旧应用启动老底座（需旧版二进制，手动发布步骤）；Electron 壳（packaged-e2e 覆盖）。
 *   · 本文件跑在默认 e2e 门禁内（分钟级），保持精简。
 *
 * Preconditions: 后端 3001 已起，前端 5173 由 playwright webServer 拉起；git 可用。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

const USER = "e2erelease1";
const MENU_TEXT = "复制/移入到知识地图…";
const FINGERPRINT_A = "KW_REL_A";
const FINGERPRINT_B = "KW_REL_B";
const FINGERPRINT_EXT = "KW_REL_EXT";
const EXTERNAL_ROOT = path.join(DATA_ROOT, "external-release-legacy");
const EXTERNAL_MAP_DIR = path.join(EXTERNAL_ROOT, "old-user");

const SPACE_DIR = path.join(DATA_ROOT, "_knowledge-maps", USER);

interface MapsResponse {
  layout: string;
  maps: Array<{ id: string; name: string; status: string }>;
  compat_map_id: string | null;
}

function mapDir(mapId: string): string {
  return path.join(SPACE_DIR, "maps", mapId);
}

function nodeFile(mapId: string, nodeId: string, file = "node.json"): string {
  return path.join(mapDir(mapId), "nodes", nodeId, file);
}

async function resetAll(): Promise<void> {
  await fse.remove(path.join(DATA_ROOT, USER));
  await fse.remove(SPACE_DIR);
  await fse.remove(EXTERNAL_ROOT);
}

async function postJson<T>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function seedV0User(): Promise<void> {
  const userDir = path.join(DATA_ROOT, USER);
  await fse.outputJson(
    path.join(userDir, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: "数学",
      children: [
        { id: "function", label: "函数", ref: "nodes/function/node.json" },
        { id: "algebra", label: "代数", ref: "nodes/algebra/node.json" },
      ],
    },
    { spaces: 2 },
  );
  const writeNode = async (node: Record<string, unknown> & { id: string }) => {
    await fse.outputJson(path.join(userDir, "nodes", node.id, "node.json"), {
      _version: CURRENT_DATA_VERSION,
      children: [],
      ...node,
    });
  };
  await writeNode({
    id: "function",
    label: "函数",
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "function", "intro.html"),
    `<html><body><h1>${FINGERPRINT_A}</h1></body></html>`,
    "utf-8",
  );
  await writeNode({ id: "algebra", label: "代数" });
}

async function seedTargetMap(bId: string): Promise<void> {
  const bMapPath = path.join(mapDir(bId), "map.json");
  const bMap = await fse.readJson(bMapPath);
  bMap.children = [{ id: "function", label: "旧函数", ref: "nodes/function/node.json" }];
  await fse.writeJson(bMapPath, bMap, { spaces: 2 });
  await fse.outputJson(nodeFile(bId, "function"), {
    _version: CURRENT_DATA_VERSION,
    id: "function",
    label: "旧函数",
    children: [],
    html_files: ["own.html"],
    primary_html_file: "own.html",
  });
  await fse.outputFile(
    nodeFile(bId, "function", "own.html"),
    `<html><body><h1>${FINGERPRINT_B}</h1></body></html>`,
    "utf-8",
  );
}

async function seedExternalLegacy(): Promise<void> {
  await fse.outputJson(
    path.join(EXTERNAL_MAP_DIR, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: "旧数学",
      children: [{ id: "topic", label: "旧专题", ref: "nodes/topic/node.json" }],
    },
    { spaces: 2 },
  );
  await fse.outputJson(path.join(EXTERNAL_MAP_DIR, "nodes", "topic", "node.json"), {
    _version: CURRENT_DATA_VERSION,
    id: "topic",
    label: "旧专题",
    children: [],
    html_files: ["topic.html"],
    primary_html_file: "topic.html",
  });
  await fse.outputFile(
    path.join(EXTERNAL_MAP_DIR, "nodes", "topic", "topic.html"),
    `<html><body><h1>${FINGERPRINT_EXT}</h1></body></html>`,
    "utf-8",
  );
  execFileSync("git", ["init"], { cwd: EXTERNAL_MAP_DIR });
  execFileSync("git", ["add", "."], { cwd: EXTERNAL_MAP_DIR });
  execFileSync("git", ["-c", "user.email=e2e@test", "-c", "user.name=e2e", "commit", "-m", "旧盘初版"], {
    cwd: EXTERNAL_MAP_DIR,
  });
}

async function openMap(page: import("@playwright/test").Page, mapId: string): Promise<void> {
  await page.goto(`/?user=${USER}&map=${mapId}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
}

/**
 * 打开地图画布视图（清掉 active 标签恢复）。
 *
 * activeTab 恢复后内容区直接显示页面而非画布；本旅程的地图操作步需要画布态，
 * 故清掉恢复直达（页签恢复本身由 f02 覆盖，此处不断言）。
 */
async function openMapCanvas(
  page: import("@playwright/test").Page,
  mapId: string,
): Promise<void> {
  await openMap(page, mapId);
  await page.evaluate((key) => window.localStorage.removeItem(key), `knowledge-world:ui:${mapId}:activeTabId`);
  await page.reload();
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 30000 });
}

async function openTransferFromNode(
  page: import("@playwright/test").Page,
  nodeId = "function",
): Promise<void> {
  const g = page.locator(`svg g[data-node-id="${nodeId}"]`);
  await expect(g).toBeVisible({ timeout: 20000 });
  // D3 力导向初渲未稳时右键会打偏：等节点稳定后再点。
  await expect(g).toBeEnabled({ timeout: 20000 });
  await page.waitForTimeout(1200);
  await g.click({ button: "right", timeout: 30000 });
  await page.getByText(MENU_TEXT, { exact: true }).first().click({ timeout: 30000 });
  await expect(page.getByTestId("transfer-preview")).toBeVisible({ timeout: 30000 });
}

async function switchToMove(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "移入", exact: true }).click();
  const preview = page.getByTestId("transfer-preview");
  await expect(preview).toContainText("移入", { timeout: 30000 });
  await expect(preview).toContainText("源图摘除", { timeout: 30000 });
}

async function confirmTransfer(page: import("@playwright/test").Page, label: string): Promise<void> {
  await page.getByRole("button", { name: label, exact: true }).click();
  await expect(page.getByTestId("transfer-preview")).toHaveCount(0, { timeout: 30000 });
}

test.afterAll(async () => {
  await resetAll();
});

test("发布组合旅程：升级→建图→切图→复制→ZIP→移入→找回→撤销→归档→旧盘接入", async ({ page }) => {
  test.setTimeout(300000);
  await resetAll();
  await seedV0User();
  await seedExternalLegacy();

  // 1. 首次升级 + 旧目录保留。
  const migrated = await postJson<{ layout?: string }>(
    `${API}/users/${USER}/maps/migration/retry`,
    {},
  );
  expect(migrated.status).toBe(200);
  expect(migrated.body.layout).toBe("v1");
  let catalog = (await (await fetch(`${API}/users/${USER}/maps`)).json()) as MapsResponse;
  const aId = catalog.compat_map_id as string;
  expect(aId).toBeTruthy();
  expect(
    (await fse.readJson(path.join(DATA_ROOT, USER, "map.json")) as { id: string }).id,
  ).toBe("root");

  // 2. 默认落原图 + 看旧页（E01-UI：无 ?map 进原图）。
  await page.goto(`/?user=${USER}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("map-selector-select")).toHaveValue(aId, { timeout: 15000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function"] .page-indicator-hit').dispatchEvent("click");
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(FINGERPRINT_A, { timeout: 30000 });

  // 3. 建 B + 切图往返（标签恢复轻断言）。
  const created = await postJson<{ map?: { id: string } }>(`${API}/users/${USER}/maps`, {
    name: "发布B",
  });
  expect(created.status).toBe(201);
  const bId = created.body.map?.id as string;
  await seedTargetMap(bId);
  // B 建于页载之后，选择器 options 已过期：重载刷新清单再切。
  await page.goto(`/?user=${USER}&map=${aId}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await page.getByTestId("map-selector-select").selectOption(bId, { timeout: 20000 });
  await page.waitForURL((url) => url.searchParams.get("map") === bId, { timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function"] .page-indicator-hit').dispatchEvent("click");
  await expect(frame.locator("body")).toContainText(FINGERPRINT_B, { timeout: 30000 });
  await page.getByTestId("map-selector-select").selectOption(aId);
  await page.waitForURL((url) => url.searchParams.get("map") === aId, { timeout: 20000 });
  await expect(page.locator('[data-testid="tab-item"]').filter({ hasText: "函数" })).toHaveCount(1);

  // 4. 复制 A/function → B（UI 弹窗）。
  await openMapCanvas(page, aId);
  await openTransferFromNode(page);
  await confirmTransfer(page, "确认复制");
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);

  // 5. ZIP：导出 B/function-n2 → 导入 A 根（HTTP）→ A 内开页。
  const exportRes = await fetch(`${API}/users/${USER}/maps/${bId}/share/export/function-n2`);
  expect(exportRes.status).toBe(200);
  const zipBuffer = Buffer.from(await exportRes.arrayBuffer());
  const importPreview = await fetch(
    `${API}/users/${USER}/maps/${aId}/share/preview?parent_id=root`,
    { method: "POST", headers: { "content-type": "application/zip" }, body: zipBuffer },
  );
  expect(importPreview.status).toBe(200);
  const importMeta = (await importPreview.json()) as {
    operation_id?: string;
    preview_token?: string;
  };
  const imported = await fetch(
    `${API}/users/${USER}/maps/${aId}/share/import?parent_id=root&operation_id=${importMeta.operation_id}&preview_token=${importMeta.preview_token}`,
    { method: "POST", headers: { "content-type": "application/zip" }, body: zipBuffer },
  );
  expect(imported.status).toBe(200);
  // A 已有 function：导入的 function-n2 无冲突，原样落盘；断指纹可读。
  await openMapCanvas(page, aId);
  await expect(page.locator('svg g[data-node-id="function-n2"]')).toBeVisible({ timeout: 20000 });

  // 6. 移入 A/algebra → B（UI 弹窗）。
  await openTransferFromNode(page, "algebra");
  await switchToMove(page);
  await confirmTransfer(page, "确认移入");
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "algebra")), { timeout: 30000 }).toBe(true);
  expect(await fse.pathExists(nodeFile(aId, "algebra"))).toBe(false);

  // 7. 老入口找回：直链 compat id 打开原图旧页。
  await openMapCanvas(page, aId);
  await page.locator('svg g[data-node-id="function"] .page-indicator-hit').dispatchEvent("click");
  await expect(frame.locator("body")).toContainText(FINGERPRINT_A, { timeout: 30000 });

  // 8. 移入撤销（HTTP move-undo）：A/algebra 回来。
  const operationsDir = path.join(SPACE_DIR, "operations");
  const opNames = (await fse.readdir(operationsDir)).filter((n) => n.endsWith(".json"));
  let moveOpId = "";
  for (const name of opNames) {
    const record = await fse.readJson(path.join(operationsDir, name));
    if (record.operation?.type === "move" && record.operation?.status === "completed") {
      moveOpId = record.operation.operation_id;
    }
  }
  expect(moveOpId).toBeTruthy();
  const undoPreview = await postJson<{
    operation?: { operation_id: string };
    preview?: { preview_token: string };
  }>(`${API}/users/${USER}/maps/operations/preview`, {
    type: "move-undo",
    source_map_id: aId,
    target_map_id: bId,
    parent_id: "root",
    input: { original_operation_id: moveOpId },
  });
  expect(undoPreview.status).toBe(201);
  const undoConfirm = await postJson<{ status?: string }>(
    `${API}/users/${USER}/maps/operations/${undoPreview.body.operation?.operation_id}/confirm`,
    { preview_token: undoPreview.body.preview?.preview_token },
  );
  expect(undoConfirm.status).toBe(200);
  expect(undoConfirm.body.status).toBe("completed");
  expect(await fse.pathExists(nodeFile(aId, "algebra"))).toBe(true);

  // 9. 归档/恢复 B：原地址恢复入口点恢复。
  const archivedB = await postJson(`${API}/users/${USER}/maps/${bId}/archive`, {});
  expect(archivedB.status).toBe(200);
  await page.goto(`/?user=${USER}&map=${bId}`);
  await expect(page.getByTestId("map-blocked")).toBeVisible({ timeout: 20000 });
  await page.getByTestId("map-blocked-restore").click();
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  catalog = (await (await fetch(`${API}/users/${USER}/maps`)).json()) as MapsResponse;
  expect(catalog.maps.find((m) => m.id === bId)?.status).toBe("active");

  // 10. 另一份旧盘接入（浏览器 prompt 分支）→ 校验源数据 → 开副本 → 归档/恢复副本。
  await openMap(page, aId);
  await page.getByTestId("map-manage").click();
  await expect(page.getByTestId("map-manager")).toBeVisible({ timeout: 15000 });
  // 两连站内弹窗：prompt 填路径 → confirm 确认预览。
  await page.getByTestId("map-manager-import").click();
  await page.getByTestId("app-dialog-input").fill(EXTERNAL_MAP_DIR);
  await page.getByTestId("app-dialog-confirm").click();
  await expect(page.locator('[data-testid="app-dialog"][data-dialog-kind="confirm"]')).toBeVisible({ timeout: 15000 });
  await page.getByTestId("app-dialog-confirm").click();
  await page.waitForURL(
    (url) => {
      const m = url.searchParams.get("map");
      return m !== null && m !== aId && m !== bId;
    },
    { timeout: 60000 },
  );
  const replicaId = new URL(page.url()).searchParams.get("map") as string;
  await expect(page.locator('svg g[data-node-id="topic"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="topic"] .page-indicator-hit').dispatchEvent("click");
  await expect(frame.locator("body")).toContainText(FINGERPRINT_EXT, { timeout: 30000 });
  expect(await fse.pathExists(path.join(EXTERNAL_MAP_DIR, "map.json"))).toBe(true);
  const archivedR = await postJson(`${API}/users/${USER}/maps/${replicaId}/archive`, {});
  expect(archivedR.status).toBe(200);
  const restoredR = await postJson(`${API}/users/${USER}/maps/${replicaId}/restore`, {});
  expect(restoredR.status).toBe(200);
  catalog = (await (await fetch(`${API}/users/${USER}/maps`)).json()) as MapsResponse;
  expect(catalog.maps.find((m) => m.id === replicaId)?.status).toBe("active");
});
