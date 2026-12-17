import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-f03-archive.spec.ts — F03 归档与恢复真机验收（E02 归档部分）。
 *
 * 链路：真实 Fastify 后端 + 真实前端 + 真实磁盘
 *   → 管理面板归档 B → 原地址见恢复入口 → 归档图写入被拒（409）→ 恢复 → 标签历史可开。
 *
 * 诚实边界：
 *   · 验：管理面板归档/恢复、原地址 map-blocked 入口、归档写入 409、恢复后标签恢复与历史可开。
 *   · 归档写入拒绝走 HTTP（精确 code），UI toast 不断言；“最后一张图保护”走 mock（后端单测）。
 *   · 不验：归档图的后台任务终态（R04 覆盖）。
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
const USER = "e2ef03archive";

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

async function seedV0User(): Promise<void> {
  const userDir = path.join(DATA_ROOT, USER);
  await fse.outputJson(
    path.join(userDir, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: "数学",
      children: [{ id: "function", label: "函数", ref: "nodes/function/node.json" }],
    },
    { spaces: 2 },
  );
  await fse.outputJson(path.join(userDir, "nodes", "function", "node.json"), {
    _version: CURRENT_DATA_VERSION,
    id: "function",
    label: "函数",
    children: [],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "function", "intro.html"),
    "<html><body><h1>KW_F03_A</h1></body></html>",
    "utf-8",
  );
}

async function seedTargetMap(bId: string): Promise<void> {
  const bMapPath = path.join(mapDir(bId), "map.json");
  const bMap = await fse.readJson(bMapPath);
  bMap.children = [{ id: "topic", label: "专题页", ref: "nodes/topic/node.json" }];
  await fse.writeJson(bMapPath, bMap, { spaces: 2 });
  await fse.outputJson(nodeFile(bId, "topic"), {
    _version: CURRENT_DATA_VERSION,
    id: "topic",
    label: "专题页",
    children: [],
    html_files: ["topic.html"],
    primary_html_file: "topic.html",
  });
  await fse.outputFile(
    nodeFile(bId, "topic", "topic.html"),
    "<html><body><h1>KW_F03_B</h1></body></html>",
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
}

test.afterAll(async () => {
  await resetUser();
});

test("E02 归档 B 后原地址见恢复入口，写入被拒 409", async ({ page }) => {
  const { bId } = await prepare();
  await openMap(page, bId);

  // B 开一页（留标签，供恢复后断言）。
  await page.locator('svg g[data-node-id="topic"] .page-indicator-hit').dispatchEvent("click");
  await expect(page.locator('[data-testid="tab-item"]').filter({ hasText: "专题页" })).toHaveCount(1, {
    timeout: 20000,
  });

  // 管理面板归档 B（confirm 对话框接受）。
  // 注：归档的是当前图，完成后应用切 blocked 横幅，管理弹窗随之自动消失
  //（MapSelector blocked 分支 early-return，不渲染弹窗——预期行为，非 bug）。
  // 关弹窗只处理“归档非当前图”时弹窗仍在的情形。
  await page.getByTestId("map-manage").click();
  await expect(page.getByTestId("map-manager")).toBeVisible({ timeout: 15000 });
  const bRow = page.getByTestId("map-manager").locator("div", { hasText: "函数专题" }).last();
  page.once("dialog", (dialog) => void dialog.accept());
  await bRow.getByRole("button", { name: "归档", exact: true }).click();
  // 等归档真正落盘（API 轮询，避免读到飞行中状态）。
  await expect
    .poll(
      async () =>
        ((await (await fetch(`${API}/users/${USER}/maps`)).json()) as MapsResponse).maps.find(
          (m) => m.id === bId,
        )?.status,
      { timeout: 30000 },
    )
    .toBe("archived");
  // 关弹窗（若归档当前图后弹窗已随 blocked 切换自动消失则跳过；两种行为都接受，
  // 弹窗存续语义不属 E02 范围）。
  const manager = page.getByTestId("map-manager");
  if ((await manager.count()) > 0) {
    await manager.getByRole("button", { name: "关闭" }).click({ timeout: 5000 }).catch(() => undefined);
  }
  await expect(manager).toHaveCount(0, { timeout: 15000 });

  const catalog = await (await fetch(`${API}/users/${USER}/maps`)).json() as MapsResponse;
  expect(catalog.maps.find((m) => m.id === bId)?.status).toBe("archived");

  // 原地址打开 B → 恢复入口。
  await page.goto(`/?user=${USER}&map=${bId}`);
  await expect(page.getByTestId("map-blocked")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("map-blocked-restore")).toBeVisible();

  // 归档图写入被拒（HTTP 精确 code；显式地址形如 /api/users/U/maps/M/map/nodes）。
  const write = await postJson<{ code?: string }>(
    `${API}/users/${USER}/maps/${bId}/map/nodes`,
    { parentId: "root", node: { id: "sneak", label: "偷渡节点" } },
  );
  expect(write.status).toBe(409);
  expect(write.body.code).toBe("MAP_ARCHIVED");
  expect(await fse.pathExists(nodeFile(bId, "sneak"))).toBe(false);
});

test("E02 恢复 B 后标签与历史仍可打开", async ({ page }) => {
  const { bId } = await prepare();
  await openMap(page, bId);

  // 先开一页留下标签（同一 context 内验证归档不清除视图状态）。
  await page.locator('svg g[data-node-id="topic"] .page-indicator-hit').dispatchEvent("click");
  await expect(page.locator('[data-testid="tab-item"]').filter({ hasText: "专题页" })).toHaveCount(1, {
    timeout: 20000,
  });

  // 经 API 归档（UI 归档链路上一条已覆盖）。
  const archived = await postJson<{ map?: { status?: string } }>(
    `${API}/users/${USER}/maps/${bId}/archive`,
    {},
  );
  expect(archived.status).toBe(200);

  // 原地址恢复入口点恢复（整页重载，标签应从 localStorage 恢复，无需重开）。
  await page.goto(`/?user=${USER}&map=${bId}`);
  await expect(page.getByTestId("map-blocked")).toBeVisible({ timeout: 20000 });
  await page.getByTestId("map-blocked-restore").click();
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  const catalog = await (await fetch(`${API}/users/${USER}/maps`)).json() as MapsResponse;
  expect(catalog.maps.find((m) => m.id === bId)?.status).toBe("active");
  await expect(page.locator('[data-testid="tab-item"]').filter({ hasText: "专题页" })).toHaveCount(1, {
    timeout: 20000,
  });

  // 历史面板可开。
  await page.getByRole("button", { name: "历史管理" }).click();
  await expect(page.getByText("历史管理", { exact: true }).first()).toBeVisible({ timeout: 15000 });
});
