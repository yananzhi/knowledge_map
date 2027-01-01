import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-f02-navigation.spec.ts — F02 建图/切换与按图视图恢复真机验收（E02 导航部分）。
 *
 * 链路：真实 Fastify 后端 + 真实前端 + 真实磁盘（localStorage 按图键隔离）
 *   → A/B 分设不同标签与选中 → 切图往返 → 各自恢复；
 *   → 浏览器前进/后退切图；手机布局切图；新建地图。
 *
 * 诚实边界：
 *   · 验：桌面选择器、手机入口、前进后退、tabs/选中按图恢复（UI + localStorage 双通道）。
 *   · 折叠/焦点/缩放：与 tabs/选中同一套“按图键隔离”机制（unit 覆盖键名前缀），
 *     e2e 只抽查折叠（expand-btn），焦点/缩放不做 UI 交互（wheel/聚焦链路脆弱）。
 *   · 不验：真实 LLM 双发与共享模型观察（test-real mm-e02-shared-llm 覆盖）；
 *     归档/恢复（f03 spec 覆盖）；进行中任务终态（R04 覆盖）。
 *
 * Preconditions: 后端 3001 已起，前端 5173 由 playwright webServer 拉起。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

/** 专用 e2e 用户：数据只落在它自己的空间，不碰 default。 */
const USER = "e2ef02nav";
const FINGERPRINT_A = "KW_F02_A_FUNCTION";
const FINGERPRINT_B = "KW_F02_B_OWN";

const SPACE_DIR = path.join(DATA_ROOT, "_knowledge-maps", USER);

interface MapSummaryView {
  id: string;
  name: string;
  status: string;
}

interface MapsResponse {
  layout: string;
  maps: MapSummaryView[];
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
  await fse.remove(path.join(DATA_ROOT, USER));
  await fse.remove(SPACE_DIR);
}

async function postJson<T>(url: string, payload: unknown): Promise<{ status: number; body: T }> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as T,
  };
}

/** A：function（含 linear 子页）+ algebra；B：自有 function 同名页（标签不同名以区分）。 */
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
    children: ["linear"],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "function", "intro.html"),
    `<html><body><h1>${FINGERPRINT_A}</h1></body></html>`,
    "utf-8",
  );
  await writeNode({
    id: "linear",
    label: "一次函数",
    parent: "function",
    html_files: ["linear.html"],
    primary_html_file: "linear.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "linear", "linear.html"),
    `<html><body><h1>${FINGERPRINT_A}-LINEAR</h1></body></html>`,
    "utf-8",
  );
  await writeNode({ id: "algebra", label: "代数" });
}

/** B 由真实建图 API 创建，再写入自有 function 节点（标签“旧函数”以区分）。 */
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

/** 每个用例独立 reset → 真实迁移 → 真实建图 → 写目标同名节点。 */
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

  const catalog = await (await fetch(`${API}/users/${USER}/maps`)).json() as MapsResponse;
  const aId = catalog.compat_map_id;
  if (!aId) throw new Error("compat map id missing after migration");

  const created = await postJson<{ map?: { id: string; name: string } }>(
    `${API}/users/${USER}/maps`,
    { name: "函数专题" },
  );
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

/** 选择器切图（pushState + 整页重载）：等 URL 与选择器双重落定。
 * 注意不能等 SVG/tab-bar——回切后 active 标签页恢复，内容区可能是页面视图（桌面），
 * 移动端更是单视图；调用方用各自的正向断言（自带等待）确认落定。 */
async function switchMap(page: import("@playwright/test").Page, mapId: string): Promise<void> {
  await page.getByTestId("map-selector-select").selectOption(mapId);
  await page.waitForURL((url) => url.searchParams.get("map") === mapId, { timeout: 20000 });
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
}

/** 点页面指示器打开标签页（tab-return-to-map.spec.ts 同款路径）。 */
async function openPageTab(
  page: import("@playwright/test").Page,
  nodeId: string,
  tabTitle: string,
): Promise<void> {
  await page.locator(`svg g[data-node-id="${nodeId}"] .page-indicator-hit`).dispatchEvent("click");
  const tab = page.locator('[data-testid="tab-item"]').filter({ hasText: tabTitle });
  await expect(tab).toHaveCount(1, { timeout: 20000 });
}

async function readLocalStorage(page: import("@playwright/test").Page, key: string): Promise<string | null> {
  return page.evaluate((k) => window.localStorage.getItem(k), key);
}

test.afterAll(async () => {
  await resetUser();
});

test("E02 切图恢复各图标签与选中（桌面选择器 + localStorage 双通道）", async ({ page }) => {
  const { aId, bId } = await prepare();

  // A：开 function 标签页（会把选中带到 function），切回地图页签再点 algebra，
  // 使“标签”与“选中”取不同值（否则与 B 的选中撞车，断言无意义）。
  await openMap(page, aId);
  await openPageTab(page, "function", "函数");
  await page.locator('[data-testid="tab-item"][data-tab-id="map"]').click();
  await expect(page.locator('svg g[data-node-id="algebra"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="algebra"]').click();
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:map:${aId}:selectedNodeId`), {
      timeout: 15000,
    })
    .toContain("algebra");
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:ui:${aId}:tabs`), { timeout: 15000 })
    .toContain("intro.html");

  // B：开自有 function 标签页（标题“旧函数”以区分），选中即它。
  await switchMap(page, bId);
  await page.locator('svg g[data-node-id="function"]').click();
  await openPageTab(page, "function", "旧函数");
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:ui:${bId}:tabs`), { timeout: 15000 })
    .toContain("own.html");
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:map:${bId}:selectedNodeId`), {
      timeout: 15000,
    })
    .toContain("function");

  // 回 A：标签与选中恢复（UI + 存储双通道；不断言整串相等，tabs JSON 含不稳定字段）。
  await switchMap(page, aId);
  await expect(page.locator('[data-testid="tab-item"]').filter({ hasText: "函数" })).toHaveCount(1);
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:ui:${aId}:tabs`), { timeout: 15000 })
    .toContain("intro.html");
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:map:${aId}:selectedNodeId`), {
      timeout: 15000,
    })
    .toContain("algebra");

  // 再回 B：同样恢复。
  await switchMap(page, bId);
  await expect(page.locator('[data-testid="tab-item"]').filter({ hasText: "旧函数" })).toHaveCount(1);
  await expect
    .poll(async () => readLocalStorage(page, `knowledge-world:ui:${bId}:tabs`), { timeout: 15000 })
    .toContain("own.html");
});

test("E02 浏览器前进/后退切图 + 折叠按图隔离", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openMap(page, aId);

  // A 折叠 function（linear 隐藏），B 不折叠。
  await page.locator('svg g[data-node-id="function"] .expand-btn').click();
  await expect(page.locator('svg g[data-node-id="linear"]')).toHaveCount(0, { timeout: 10000 });
  const aCollapsed = await readLocalStorage(page, `knowledge-world:map:${aId}:collapsedNodeIds`);
  expect(aCollapsed).toContain("function");

  // 选择器切 B（pushState），再后退回 A、前进到 B。
  await switchMap(page, bId);
  expect(page.url()).toContain(`map=${bId}`);
  await page.goBack();
  await page.waitForURL((url) => url.searchParams.get("map") === aId, { timeout: 20000 });
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="algebra"]')).toBeVisible({ timeout: 20000 });
  // A 的折叠仍在（linear 仍隐藏）。
  await expect(page.locator('svg g[data-node-id="linear"]')).toHaveCount(0, { timeout: 10000 });
  await page.goForward();
  await page.waitForURL((url) => url.searchParams.get("map") === bId, { timeout: 20000 });
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  // B 未折叠过：collapsed 键空或不含 function。
  const bCollapsed = await readLocalStorage(page, `knowledge-world:map:${bId}:collapsedNodeIds`);
  expect(bCollapsed ?? "").not.toContain("function");
});

test("E02 手机布局切图入口 + 新建地图", async ({ page }) => {
  const { aId, bId } = await prepare();
  await page.setViewportSize({ width: 390, height: 844 });
  await openMap(page, aId);

  // 手机顶栏选择器切 B。
  await expect(page.getByTestId("map-selector-select")).toBeVisible({ timeout: 15000 });
  await switchMap(page, bId);
  expect(page.url()).toContain(`map=${bId}`);

  // 新建地图（站内输入弹窗）：自动切到新图。
  await page.getByTestId("map-create").click();
  await page.getByTestId("app-dialog-input").fill("E02 新图");
  await page.getByTestId("app-dialog-confirm").click();
  await page.waitForURL((url) => {
    const m = url.searchParams.get("map");
    return m !== null && m !== aId && m !== bId;
  }, { timeout: 20000 });
  const catalog = await (await fetch(`${API}/users/${USER}/maps`)).json() as MapsResponse;
  expect(catalog.maps.some((m) => m.name === "E02 新图" && m.status === "active")).toBe(true);
});
