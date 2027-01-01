import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-f05-directory.spec.ts — F05「从已有目录接入」真机验收。
 *
 * 验证链路（设计 02-地图生命周期与历史.md §F05）：
 *   管理地图 → 接入已有数据目录 → 预览统计 → 确认 → 复制升版发布
 *   → 打开新图 → 读到副本页面；源目录保持原样，共享设置不随迁。
 *
 * 边界（诚实声明）：
 *   · 验：真实 Fastify 后端 + 真实磁盘的 preview/import/发布、新图在清单中出现并可打开页面；
 *   · 验：源目录只读（map.json 字节不变、config.json/skills 仍在源），共享设置不复制进地图目录；
 *   · 不验：Electron 原生目录选择器（本用例走浏览器 window.prompt 分支）、重复来源提示、
 *     源目录活动检测与容量上限（当前实现尚未提供，见 04-验证与发布.md 的边界记录）；
 *   · 不验：真实 LLM 在副本里新生成一页（F05 接入不依赖模型；模型调用由既有 real 用例覆盖）。
 *
 * Preconditions: 后端 3001 已起（beforeAll 用真实 HTTP 建 V0 用户并触发布局迁移）；
 * 前端 5173 由 playwright webServer 拉起。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/**
 * 后端数据目录。默认取 DEV 环境（packages/backend/data）；隔离运行时用
 * `KW_F05_DATA_ROOT` 指向启动时给后端的同一个 DATA_DIR。
 */
const DATA_ROOT = path.resolve(
  process.env.KW_F05_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

/** 专用 e2e 用户：数据只落在它自己的空间，不碰 default。 */
const USER = "e2ef05import";
/** 后端 cwd 是 packages/backend，DATA_DIR 默认 ./data。 */
const MAP_FINGERPRINT = "KW_F05_IMPORTED_FINGERPRINT";
const SOURCE_ROOT = path.join(os.tmpdir(), "kw-f05-e2e-source");
const SOURCE = path.join(SOURCE_ROOT, "legacy-user-dir");
const SOURCE_LABEL = "旧物理图";

async function resetUser(): Promise<void> {
  await fse.remove(path.join(DATA_ROOT, USER));
  await fse.remove(path.join(DATA_ROOT, "_knowledge-maps", USER));
  await fse.remove(path.join(DATA_ROOT, "_knowledge-maps.migrations", `${USER}.json`));
}

/** 造一个 V0 旧用户目录；后端会对它执行真实的 V0→V1 迁移。 */
async function seedV0User(): Promise<void> {
  const userDir = path.join(DATA_ROOT, USER);
  await fse.ensureDir(path.join(userDir, "nodes", "math"));
  const defaultConfig = path.join(DATA_ROOT, "default", "config.json");
  if (await fse.pathExists(defaultConfig)) {
    await fse.copy(defaultConfig, path.join(userDir, "config.json"));
  }
  await fse.writeJson(
    path.join(userDir, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: "知识地图",
      children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    },
    { spaces: 2 },
  );
  await fse.writeJson(
    path.join(userDir, "nodes", "math", "node.json"),
    { _version: CURRENT_DATA_VERSION, id: "math", label: "数学" },
    { spaces: 2 },
  );
}

/** 造要接入的旧地图：一个带页面的节点 + 共享设置标记（不得被复制）。 */
async function seedLegacySource(): Promise<void> {
  await fse.remove(SOURCE_ROOT);
  await fse.ensureDir(path.join(SOURCE, "nodes", "fraction"));
  await fse.writeJson(
    path.join(SOURCE, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: SOURCE_LABEL,
      children: [{ id: "fraction", label: "分数", ref: "nodes/fraction/node.json" }],
    },
    { spaces: 2 },
  );
  await fse.writeJson(
    path.join(SOURCE, "nodes", "fraction", "node.json"),
    {
      _version: CURRENT_DATA_VERSION,
      id: "fraction",
      label: "分数",
      html_files: ["fraction.html"],
      primary_html_file: "fraction.html",
    },
    { spaces: 2 },
  );
  await fse.writeFile(
    path.join(SOURCE, "nodes", "fraction", "fraction.html"),
    `<html><body><h1>${MAP_FINGERPRINT}</h1></body></html>`,
    "utf-8",
  );
  // 共享设置：导入后必须继续用当前数据空间的配置，源盘保持原样。
  await fse.writeJson(path.join(SOURCE, "config.json"), {
    llm: { api_key: "SHOULD_NOT_BE_IMPORTED" },
  });
  await fse.ensureDir(path.join(SOURCE, "skills"));
  await fse.writeJson(path.join(SOURCE, "skills", "demo.json"), { name: "source-skill" });
}

test.beforeAll(async () => {
  await resetUser();
  await seedV0User();
  await seedLegacySource();

  // 触发真实布局迁移，让该用户拥有 V1 清单（接入的前置条件）。
  const res = await fetch(`${API}/users/${USER}/maps/migration/retry`, { method: "POST" });
  if (!res.ok) throw new Error(`layout migration failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { layout?: string };
  if (body.layout !== "v1") throw new Error(`expected v1 layout, got ${String(body.layout)}`);
});

test.afterAll(async () => {
  await fse.remove(SOURCE_ROOT);
});

test("接入旧目录：预览 → 确认 → 新图可打开页面，源目录不变", async ({ page }) => {
  const sourceMapBefore = await fse.readFile(path.join(SOURCE, "map.json"));

  await page.goto(`/?user=${USER}`);
  const selector = page.getByTestId("map-selector");
  await expect(selector).toBeVisible({ timeout: 20000 });

  await page.getByTestId("map-manage").click();
  await expect(page.getByTestId("map-manager")).toBeVisible();
  await page.getByTestId("map-manager-import").click();
  // 浏览器版用站内输入弹窗填路径、确认弹窗确认预览（桌面版走原生目录选择器）。
  await page.getByTestId("app-dialog-input").fill(SOURCE);
  await page.getByTestId("app-dialog-confirm").click();
  await expect(page.locator('[data-testid="app-dialog"][data-dialog-kind="confirm"]')).toBeVisible({ timeout: 15000 });
  await page.getByTestId("app-dialog-confirm").click();

  // 导入成功后 selectMap 切到新图（整页 reload + ?map=<newId>）。
  await page.waitForURL(/[?&]map=map-[a-z0-9-]+/, { timeout: 30000 });
  const select = page.getByTestId("map-selector-select");
  await expect(select.locator("option:checked")).toHaveText(SOURCE_LABEL, { timeout: 20000 });

  // 新图里能看到被接入的节点，并打开它的页面（iframe 直接读显式地图地址）。
  const node = page.locator('svg g[data-node-id="fraction"]');
  await expect(node).toBeVisible({ timeout: 20000 });
  await node.locator(".page-indicator-hit").click();
  await expect(page.locator('[data-testid="tab-item"]')).toHaveCount(2, { timeout: 20000 });

  const iframe = page.locator("iframe").first();
  await expect(iframe).toBeVisible({ timeout: 20000 });
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(MAP_FINGERPRINT, { timeout: 20000 });

  // 源目录只读：map.json 字节不变、共享设置仍在源目录。
  expect(await fse.readFile(path.join(SOURCE, "map.json"))).toEqual(sourceMapBefore);
  expect(await fse.pathExists(path.join(SOURCE, "config.json"))).toBe(true);
  expect(await fse.pathExists(path.join(SOURCE, "skills", "demo.json"))).toBe(true);

  // 目标空间：地图目录不含共享设置；共享 settings 仍存在；操作记录完成。
  const mapId = new URL(page.url()).searchParams.get("map");
  expect(mapId).toBeTruthy();
  const spaceDir = path.join(DATA_ROOT, "_knowledge-maps", USER);
  const mapDir = path.join(spaceDir, "maps", String(mapId));
  expect(await fse.pathExists(path.join(mapDir, "nodes", "fraction", "fraction.html"))).toBe(true);
  expect(await fse.pathExists(path.join(mapDir, "config.json"))).toBe(false);
  expect(await fse.pathExists(path.join(mapDir, "skills"))).toBe(false);
  expect(await fse.pathExists(path.join(spaceDir, "settings", "config.json"))).toBe(true);

  const operations = await fse.readdir(path.join(spaceDir, "operations"));
  const records = await Promise.all(
    operations
      .filter((name) => name.endsWith(".json"))
      .map(async (name) => fse.readJson(path.join(spaceDir, "operations", name))),
  );
  const imported = records.find(
    (record: { operation?: { type?: string; status?: string } }) =>
      record.operation?.type === "directory-import",
  ) as { operation?: { status?: string } } | undefined;
  expect(imported?.operation?.status).toBe("completed");
});
