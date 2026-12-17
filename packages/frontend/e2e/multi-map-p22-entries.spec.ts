import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-p22-entries.spec.ts — P2-2 三个缺失 UI 入口真机验收。
 *
 * 1. 跨图复制粘贴：A 编辑模式复制 function → 切 B → 编辑模式粘贴 → 同一个预览 → 确认。
 * 2. 跨图剪切粘贴：A 剪切 algebra → 切 B → 粘贴 → 移入模式预览 → 确认（A 摘除）。
 * 3. 操作记录：管理面板 → 操作记录 → 详情（编号变化）→ 预览撤销 → 确认撤销。
 * 4. 已移入找回：B 开页签 → 移走该页 → 重载旧签 → 已移入占位 → 打开目标落 B 新页。
 *
 * 诚实边界：
 *   · 移动端入口由同一套编辑工具条/菜单组件承载（M4 双端等价 + 路由单测覆盖），
 *     e2e 只跑桌面端。
 *   · 粘贴目标父选择：弹窗内用户确认（与右键入口一致），不做跨图 id 自动映射。
 *
 * Preconditions: 后端 3001 已起，前端 5173 由 playwright webServer 拉起。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

const USER = "e2ep22entries";
const FINGERPRINT_A = "KW_P22_A";
const FINGERPRINT_B = "KW_P22_B";
const FINGERPRINT_ALGEBRA = "KW_P22_ALGEBRA";

const SPACE_DIR = path.join(DATA_ROOT, "_knowledge-maps", USER);

interface MapsResponse {
  layout: string;
  maps: Array<{ id: string; name: string; status: string }>;
  compat_map_id: string | null;
}

interface Seed {
  aId: string;
  bId: string;
}

function mapDir(mapId: string): string {
  return path.join(SPACE_DIR, "maps", mapId);
}

function nodeFile(mapId: string, nodeId: string, file = "node.json"): string {
  return path.join(mapDir(mapId), "nodes", nodeId, file);
}

async function resetUser(): Promise<void> {
  await removeWithRetry(path.join(DATA_ROOT, USER));
  await removeWithRetry(SPACE_DIR);
}

/**
 * Windows 下后端 git 子进程/文件句柄释放有延迟，直接删偶发 EBUSY
 *（实测锁可持续 15s 以上）。与后端 removeDirWithRetry 同策略：
 * 重试 60 次（60s）， happy path 一次即成，不拖慢正常运行。
 */
async function removeWithRetry(target: string, attempts = 60): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    try {
      await fse.remove(target);
      return;
    } catch (err) {
      if (i === attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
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
  await writeNode({
    id: "algebra",
    label: "代数",
    html_files: ["algebra.html"],
    primary_html_file: "algebra.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "algebra", "algebra.html"),
    `<html><body><h1>${FINGERPRINT_ALGEBRA}</h1></body></html>`,
    "utf-8",
  );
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

async function prepare(): Promise<Seed> {
  await resetUser();
  await seedV0User();
  const migrated = await postJson<{ layout?: string }>(
    `${API}/users/${USER}/maps/migration/retry`,
    {},
  );
  if (migrated.status !== 200 || migrated.body.layout !== "v1") {
    throw new Error(`layout migration failed: ${migrated.status} ${JSON.stringify(migrated.body)}`);
  }
  const catalog = (await (await fetch(`${API}/users/${USER}/maps`)).json()) as MapsResponse;
  const aId = catalog.compat_map_id;
  if (!aId) throw new Error("compat map id missing after migration");
  const created = await postJson<{ map?: { id: string } }>(`${API}/users/${USER}/maps`, {
    name: "函数专题",
  });
  if (created.status !== 201 || !created.body.map?.id) {
    throw new Error(`create target map failed: ${created.status} ${JSON.stringify(created.body)}`);
  }
  const bId = created.body.map.id;
  await seedTargetMap(bId);
  return { aId, bId };
}

async function openMap(page: import("@playwright/test").Page, mapId: string): Promise<void> {
  await page.goto(`/?user=${USER}&map=${mapId}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
}

async function enterEditMode(page: import("@playwright/test").Page): Promise<void> {
  const toggle = page.getByRole("button", { name: "编辑模式", exact: false });
  await toggle.click();
  await expect(page.getByText("退出编辑", { exact: false }).first()).toBeVisible({ timeout: 10000 });
}

async function exitEditMode(page: import("@playwright/test").Page): Promise<void> {
  await page.getByText("退出编辑", { exact: false }).first().click();
  await expect(page.getByText("退出编辑", { exact: false })).toHaveCount(0, { timeout: 10000 });
}

/** 编辑工具条点复制/剪切（先左键选中节点）。 */
async function toolbarCopy(
  page: import("@playwright/test").Page,
  nodeId: string,
  mode: "复制" | "剪切",
): Promise<void> {
  await page.locator(`svg g[data-node-id="${nodeId}"]`).click();
  await page.getByText(mode === "复制" ? "复制📋" : "剪切✂", { exact: true }).click();
}

/** 编辑工具条点粘贴（先左键选中目标；跨图时打开传输弹窗）。 */
async function toolbarPaste(page: import("@playwright/test").Page, targetId: string): Promise<void> {
  await page.locator(`svg g[data-node-id="${targetId}"]`).click();
  await page.getByText("粘贴📌", { exact: true }).click();
}

test.afterAll(async () => {
  await resetUser();
});

test("P2-2a 复制→切图→粘贴：同一个预览，确认后 B 得副本", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openMap(page, aId);
  await enterEditMode(page);
  await toolbarCopy(page, "function", "复制");
  // 退出编辑再切图（免切图确认框；V1 剪贴板存 sessionStorage 不丢）。
  await exitEditMode(page);

  await page.getByTestId("map-selector-select").selectOption(bId);
  await page.waitForURL((url) => url.searchParams.get("map") === bId, { timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
  await enterEditMode(page);
  await toolbarPaste(page, "function");
  // 同一个预览弹窗（复制模式），目标默认当前图 B。
  await expect(page.getByTestId("transfer-preview")).toBeVisible({ timeout: 30000 });
  await expect(page.getByTestId("transfer-target-map")).toHaveValue(bId);
  await page.getByRole("button", { name: "确认复制", exact: true }).click();
  await expect(page.getByTestId("transfer-preview")).toHaveCount(0, { timeout: 30000 });
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);
  expect(await fse.readFile(nodeFile(bId, "function-n2", "intro.html"), "utf-8")).toContain(
    FINGERPRINT_A,
  );
});

test("P2-2a 剪切→切图→粘贴：移入模式预览，确认后源摘除", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openMap(page, aId);
  await enterEditMode(page);
  await toolbarCopy(page, "algebra", "剪切");
  await exitEditMode(page);

  await page.getByTestId("map-selector-select").selectOption(bId);
  await page.waitForURL((url) => url.searchParams.get("map") === bId, { timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
  await enterEditMode(page);
  await toolbarPaste(page, "function");
  const preview = page.getByTestId("transfer-preview");
  await expect(preview).toBeVisible({ timeout: 30000 });
  await expect(preview).toContainText("移入", { timeout: 30000 });
  await expect(preview).toContainText("源图摘除", { timeout: 30000 });
  await page.getByRole("button", { name: "确认移入", exact: true }).click();
  await expect(page.getByTestId("transfer-preview")).toHaveCount(0, { timeout: 30000 });
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "algebra")), { timeout: 30000 }).toBe(true);
  expect(await fse.pathExists(nodeFile(aId, "algebra"))).toBe(false);
});

test("P2-2b 操作记录：列表→详情→预览撤销→确认撤销", async ({ page }) => {
  const { aId, bId } = await prepare();
  // 先经 API 做一次复制（UI 复制链路上一条已覆盖）。
  const preview = await postJson<{
    operation?: { operation_id: string };
    preview?: { preview_token: string };
  }>(`${API}/users/${USER}/maps/operations/preview`, {
    type: "copy",
    source_map_id: aId,
    target_map_id: bId,
    parent_id: "root",
    input: { roots: ["function"] },
  });
  expect(preview.status).toBe(201);
  const confirmed = await postJson<{ status?: string }>(
    `${API}/users/${USER}/maps/operations/${preview.body.operation?.operation_id}/confirm`,
    { preview_token: preview.body.preview?.preview_token },
  );
  expect(confirmed.body.status).toBe("completed");

  await openMap(page, bId);
  await page.getByTestId("map-manage").click();
  await expect(page.getByTestId("map-manager")).toBeVisible({ timeout: 15000 });
  await page.getByTestId("map-manager-history").click();
  await expect(page.getByTestId("op-history")).toBeVisible({ timeout: 15000 });
  await page.getByTestId("op-history-item").first().click();
  const detail = page.getByTestId("op-detail");
  await expect(detail).toBeVisible({ timeout: 15000 });
  await expect(detail).toContainText("function → function-n2");
  await page.getByTestId("op-preview-undo").click();
  await expect(page.getByTestId("op-undo-preview")).toBeVisible({ timeout: 30000 });
  await page.getByTestId("op-confirm-undo").click();
  await expect(page.getByTestId("op-history-notice")).toContainText("撤销完成", { timeout: 30000 });
  expect(await fse.pathExists(nodeFile(bId, "function-n2"))).toBe(false);
});

test("P2-2c 旧签重载见已移入占位，打开目标落 B 新页", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openMap(page, aId);
  // 先开 algebra 页签（旧签）。
  await page.locator('svg g[data-node-id="algebra"] .page-indicator-hit').dispatchEvent("click");
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(FINGERPRINT_ALGEBRA, { timeout: 30000 });

  // 经 API 移走 algebra（UI 移入链路前面已覆盖）。
  const preview = await postJson<{
    operation?: { operation_id: string };
    preview?: { preview_token: string };
  }>(`${API}/users/${USER}/maps/operations/preview`, {
    type: "move",
    source_map_id: aId,
    target_map_id: bId,
    parent_id: "root",
    input: { roots: ["algebra"] },
  });
  expect(preview.status).toBe(201);
  const confirmed = await postJson<{ status?: string }>(
    `${API}/users/${USER}/maps/operations/${preview.body.operation?.operation_id}/confirm`,
    { preview_token: preview.body.preview?.preview_token },
  );
  expect(confirmed.body.status).toBe("completed");

  // 重载旧签 → 404 嗅探 → 已移入占位 → 打开目标。
  await page.reload();
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  const notice = page.getByTestId("page-moved-notice");
  await expect(notice).toBeVisible({ timeout: 30000 });
  await expect(notice).toContainText("函数专题");
  await page.getByTestId("page-moved-open").click();
  await page.waitForURL((url) => url.searchParams.get("map") === bId, { timeout: 20000 });
  await expect(frame.locator("body")).toContainText(FINGERPRINT_ALGEBRA, { timeout: 30000 });
});
