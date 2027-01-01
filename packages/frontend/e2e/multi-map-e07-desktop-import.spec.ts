import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-e07-desktop-import.spec.ts — E07 Electron 目录接入真机验收。
 *
 * 链路：真实 Fastify 后端 + 真实前端 + 真实磁盘 + 一次性 desktop 壳注入
 *   → 管理面板“接入已有数据目录”（Electron 分支：pickDirectory 打桩指向站外旧目录）
 *   → 预览确认 → 接入为副本 → 开页/开链/历史 → 归档恢复仍可用。
 *
 * 诚实边界：
 *   · 验：Electron 分支接线（isDesktopMode → pickDirectory，不走 prompt）、真实接入流程、
 *     源目录只读、副本含原页/软链/错题本/会话/Git 历史、旧链指向副本、归档恢复后可用。
 *   · 不验：原生 OS 弹窗本身（自动化不可达，打桩是标准做法）；真实 Electron 壳启动
 *     （packaged-e2e 覆盖壳，f05 覆盖浏览器 prompt 分支）。
 *   · 传输层双模式同为 HTTP（见 api/transport.ts），注入 electronAPI 不影响 API 调用。
 *   · 真实 LLM 在副本写页由 test-real mm-e07-replica-write 覆盖。
 *
 * Preconditions: 后端 3001 已起，前端 5173 由 playwright webServer 拉起；git 可用。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

/** 专用 e2e 用户：数据只落在它自己的空间，不碰 default。 */
const USER = "e2ee07desktop";
const FINGERPRINT = "KW_E07_UI";
/** 站外旧目录（空间之外，模拟另一块磁盘；后端只读它）。 */
const EXTERNAL_ROOT = path.join(DATA_ROOT, "external-e07-legacy");
const EXTERNAL_MAP_DIR = path.join(EXTERNAL_ROOT, "old-user");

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
  await fse.remove(EXTERNAL_ROOT);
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

/** 主用户最小 V0（仅兼容图）；副本走接入流程进来。 */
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
    "<html><body><h1>KW_E07_COMPAT_UI</h1></body></html>",
    "utf-8",
  );
}

/** 站外旧目录：V14 地图 + Git 历史 + 软链 + 错题本 + 会话。 */
async function seedExternalLegacy(): Promise<void> {
  await fse.outputJson(
    path.join(EXTERNAL_MAP_DIR, "map.json"),
    {
      _version: 14,
      _migration_failed: false,
      id: "root",
      label: "旧数学",
      children: [{ id: "function", label: "旧函数", ref: "nodes/function/node.json" }],
    },
    { spaces: 2 },
  );
  await fse.outputJson(path.join(EXTERNAL_MAP_DIR, "nodes", "function", "node.json"), {
    _version: CURRENT_DATA_VERSION,
    id: "function",
    label: "旧函数",
    children: ["function-link"],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    path.join(EXTERNAL_MAP_DIR, "nodes", "function", "intro.html"),
    `<html><body><h1>${FINGERPRINT}</h1></body></html>`,
    "utf-8",
  );
  await fse.outputJson(path.join(EXTERNAL_MAP_DIR, "nodes", "function", "wrongbook.json"), {
    _version: 1,
    parent_node_id: "function",
    entries: [{ entry_id: "e1", question: "旧盘错题" }],
  });
  await fse.outputJson(path.join(EXTERNAL_MAP_DIR, "nodes", "function-link", "node.json"), {
    _version: CURRENT_DATA_VERSION,
    id: "function-link",
    label: "旧函数链接",
    parent: "function",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [],
    guidance: null,
    primary_html_file: null,
    link_target: "function",
  });
  await fse.outputJson(path.join(EXTERNAL_MAP_DIR, "chat-sessions", "old-sess-1.json"), {
    _version: 1,
    id: "old-sess-1",
    title: "旧盘会话",
    messages: [{ role: "user", content: "旧盘你好" }],
  });
  execFileSync("git", ["init"], { cwd: EXTERNAL_MAP_DIR });
  execFileSync("git", ["add", "."], { cwd: EXTERNAL_MAP_DIR });
  execFileSync("git", ["-c", "user.email=e2e@test", "-c", "user.name=e2e", "commit", "-m", "旧盘初版"], {
    cwd: EXTERNAL_MAP_DIR,
  });
}

async function prepare(): Promise<Seed> {
  await resetUser();
  await seedV0User();
  await seedExternalLegacy();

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
  return { aId };
}

/** 一次性注入最小 desktop 壳（page.evaluate，不用 addInitScript）。
 *
 * 关键约束有二：① DeploymentModeContext 在模块加载时一次性读取 electronAPI，
 * 用 addInitScript 会让整应用以 desktop 启动（PageViewer 的 IPC 分支在
 * 浏览器里跑不起来，白屏）；② getUserId() 在 desktop 下恒返 "default"，会翻转用户。
 * 一次性注入只影响 isDesktopMode() 的直接调用方——导入分支（handleImportDirectory）
 * 与 open-in-browser；本用例只走前者，其余（HTTP 传输/用户/页面渲染）保持 server 真链路。
 * 导入后整页重载，注入即消失，后续步骤回到纯 server 态。 */
async function injectDesktopShell(
  page: import("@playwright/test").Page,
  pickedDir: string,
): Promise<void> {
  await page.evaluate((dir) => {
    (window as unknown as Record<string, unknown>).electronAPI = {
      deploymentMode: "desktop",
      pickDirectory: async () => dir,
    };
  }, pickedDir);
}

async function openMap(page: import("@playwright/test").Page, mapId: string): Promise<void> {
  await page.goto(`/?user=${USER}&map=${mapId}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
}

test.afterAll(async () => {
  await resetUser();
});

test("E07 桌面目录选择接入旧图为副本：源只读、副本含历史记录会话、旧链指向副本", async ({
  page,
}) => {
  const { aId } = await prepare();
  await openMap(page, aId);
  // 先加载（server 态正常启动），再一次性注入 desktop 壳。
  await injectDesktopShell(page, EXTERNAL_MAP_DIR);

  // 管理面板 → 接入已有数据目录（Electron 分支）→ 预览确认。
  await page.getByTestId("map-manage").click();
  await expect(page.getByTestId("map-manager")).toBeVisible({ timeout: 15000 });
  await page.getByTestId("map-manager-import").click();
  await expect(page.getByTestId("app-dialog-message")).toContainText("接入为一张新地图", { timeout: 15000 });
  await page.getByTestId("app-dialog-confirm").click();
  // 接入后自动切到副本（新 map id）。
  await page.waitForURL(
    (url) => {
      const m = url.searchParams.get("map");
      return m !== null && m !== aId;
    },
    { timeout: 60000 },
  );
  const replicaId = new URL(page.url()).searchParams.get("map") as string;

  // 副本页可开（指纹）。
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function"] .page-indicator-hit').dispatchEvent("click");
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(FINGERPRINT, { timeout: 30000 });

  // 旧链指向副本：右键链接 → 跳转原文 → 落到副本 function，再开页见副本指纹。
  await page.locator('[data-testid="tab-item"][data-tab-id="map"]').click();
  await expect(page.locator('svg g[data-node-id="function-link"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function-link"]').click({ button: "right" });
  await page.getByText("跳转原文", { exact: false }).first().click();
  const selectedAfterJump = await page.evaluate(
    (key) => window.localStorage.getItem(key),
    `knowledge-world:map:${replicaId}:selectedNodeId`,
  );
  // 精确相等（toContain 会把 function-link 误判为通过）。
  expect(JSON.parse(selectedAfterJump ?? "null")).toBe("function");
  await page.locator('svg g[data-node-id="function"] .page-indicator-hit').dispatchEvent("click");
  await expect(frame.locator("body")).toContainText(FINGERPRINT, { timeout: 30000 });

  // 源目录只读：map.json 仍在且版本未动；副本含错题本/会话/Git。
  expect((await fse.readJson(path.join(EXTERNAL_MAP_DIR, "map.json")))._version).toBe(14);
  expect(await fse.pathExists(nodeFile(replicaId, "function", "wrongbook.json"))).toBe(true);
  expect(
    await fse.pathExists(path.join(mapDir(replicaId), "chat-sessions", "old-sess-1.json")),
  ).toBe(true);
  expect(await fse.pathExists(path.join(mapDir(replicaId), ".git"))).toBe(true);

  // 副本有原历史提交。
  await page.getByRole("button", { name: "历史管理" }).click();
  await expect(page.getByText("旧盘初版")).toBeVisible({ timeout: 20000 });
});

test("E07 副本归档恢复后仍可用", async ({ page }) => {
  const { aId } = await prepare();
  await openMap(page, aId);
  await injectDesktopShell(page, EXTERNAL_MAP_DIR);

  // 复用 UI 接入拿副本 id（接入链路上一条已覆盖）。
  await page.getByTestId("map-manage").click();
  await expect(page.getByTestId("map-manager")).toBeVisible({ timeout: 15000 });
  await page.getByTestId("map-manager-import").click();
  await page.getByTestId("app-dialog-confirm").click();
  await page.waitForURL(
    (url) => {
      const m = url.searchParams.get("map");
      return m !== null && m !== aId;
    },
    { timeout: 60000 },
  );
  const replicaId = new URL(page.url()).searchParams.get("map") as string;

  // 归档 → 原地址恢复入口 → 恢复 → 开页仍可用。
  const archived = await postJson<{ map?: { status?: string } }>(
    `${API}/users/${USER}/maps/${replicaId}/archive`,
    {},
  );
  expect(archived.status).toBe(200);
  await page.goto(`/?user=${USER}&map=${replicaId}`);
  await expect(page.getByTestId("map-blocked")).toBeVisible({ timeout: 20000 });
  await page.getByTestId("map-blocked-restore").click();
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function"] .page-indicator-hit').dispatchEvent("click");
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(FINGERPRINT, { timeout: 30000 });
});
