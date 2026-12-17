import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AdmZip from "adm-zip";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-f06-zip.spec.ts — F06 ZIP 导入导出真机验收（E06）。
 *
 * 链路：真实 Fastify 后端 + 真实前端 + 真实磁盘
 *   → A 右键导出子树（UI 下载真 ZIP）→ 切 B → 导入弹窗预览 → 确认 → 打开导入页；
 *   → V1 旧包（含个人记录 + 包外引用/软链）预览过滤提示 → 确认 → 记录被滤、链接不断链。
 *
 * 诚实边界：
 *   · 验：导出 ZIP 不含个人记录（解包断言）；导入弹窗目标地图/忽略项/包外引用展示；
 *     确认后 B 得导入树、A 不变；旧包个人记录被过滤；包外软链 link_target 原样保留不断链。
 *   · 关于 E06“包外软链接不能连到 B 的同名节点”的口径：实现语义（share-link.test.ts
 *     测试 B 已钉）是“目标空间有同 id 则落盘即用”——导入不改写外部 target（原样保留），
 *     解析行为归 PageViewer/链接代理。本用例不断言解析结果，只钉：预览列出包外引用、
 *     落盘 link_target 与包内原文一致、B 自有同名页字节不变（无内容合并）。
 *   · 不验：真实 LLM 读导入页（由 test-real mm-e06-zip-read 覆盖）；计划包/整图包 UI
 *     （mock 覆盖）；ZIP 损坏/未来版本/容量错误（mock 覆盖）。
 *
 * Preconditions: 后端 3001 已起（`node scripts/test.mjs e2e` 会负责拉起），
 * 前端 5173 由 playwright webServer 拉起。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

/** 专用 e2e 用户：数据只落在它自己的空间，不碰 default。 */
const USER = "e2ef06zip";
const FINGERPRINT_A = "KW_F06_A_FUNCTION";
const FINGERPRINT_A_LINEAR = "KW_F06_A_LINEAR";
const FINGERPRINT_B = "KW_F06_B_OWN";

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
  return {
    status: res.status,
    body: (text ? JSON.parse(text) : {}) as T,
  };
}

/** A：function（含 linear 子页）+ 错题本（导出应被过滤）；B：自有 function 同名页。 */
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
  await fse.outputJson(path.join(userDir, "nodes", "function", "wrongbook.json"), {
    _version: 1,
    parent_node_id: "function",
    entries: [{ entry_id: "e1", question: "源图错题" }],
  });
  await writeNode({
    id: "linear",
    label: "一次函数",
    parent: "function",
    html_files: ["linear.html"],
    primary_html_file: "linear.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "linear", "linear.html"),
    `<html><body><h1>${FINGERPRINT_A_LINEAR}</h1></body></html>`,
    "utf-8",
  );
  await writeNode({ id: "algebra", label: "代数" });
}

/** B 由真实建图 API 创建，再写入与 A 同名的 function 节点。 */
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
}

/** 左侧栏打开导入弹窗。 */
async function openImportModal(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "导入知识节点" }).click();
  await expect(page.getByText("选择导出的 ZIP 文件来导入知识节点子树")).toBeVisible({ timeout: 15000 });
}

async function uploadZip(page: import("@playwright/test").Page, zipPath: string): Promise<void> {
  // accept 属性是导入弹窗独有的精确选择器（页内另有聊天/头像等 file input）。
  await page.locator('input[type="file"][accept=".zip,application/zip"]').setInputFiles(zipPath);
  await expect(page.getByTestId("import-target-map")).toBeVisible({ timeout: 30000 });
}

/** V1 脱敏旧包：wrongbook + quiz-evaluation（应被过滤）+ 包外 relation/HTML 链接 + 包外软链。 */
function buildOldV1Package(): Buffer {
  const zip = new AdmZip();
  zip.addFile(
    "manifest.json",
    Buffer.from(
      JSON.stringify({
        format_version: 1,
        data_version: CURRENT_DATA_VERSION,
        root_id: "a",
        exported_at: "2025-06-01T00:00:00.000Z",
      }),
    ),
  );
  zip.addFile(
    "nodes/a/node.json",
    Buffer.from(
      JSON.stringify({
        id: "a",
        label: "旧包根",
        children: ["b", "a-link"],
        relations: ["outside"],
        html_files: ["intro.html"],
        primary_html_file: "intro.html",
        _version: CURRENT_DATA_VERSION,
      }),
    ),
  );
  zip.addFile(
    "nodes/a/intro.html",
    Buffer.from(`<h1>KW_F06_OLD_A</h1><a href="/api/pages/${USER}/outside2/">out</a>`),
  );
  zip.addFile(
    "nodes/a/wrongbook.json",
    Buffer.from(
      JSON.stringify({
        _version: 1,
        parent_node_id: "a",
        entries: [{ entry_id: "e1", source_exam_nodes: ["a"] }],
      }),
    ),
  );
  zip.addFile(
    "nodes/a/quiz-evaluation.json",
    Buffer.from(JSON.stringify({ _version: 1, parent_node_id: "a" })),
  );
  zip.addFile(
    "nodes/b/node.json",
    Buffer.from(
      JSON.stringify({
        id: "b",
        label: "旧包子页",
        parent: "a",
        children: [],
        html_files: ["b.html"],
        primary_html_file: "b.html",
        _version: CURRENT_DATA_VERSION,
      }),
    ),
  );
  zip.addFile("nodes/b/b.html", Buffer.from("<h1>KW_F06_OLD_B</h1>"));
  // 包外软链：target "function" 不在包内；B 恰有同名 function——导入不断链、不重绑。
  zip.addFile(
    "nodes/a-link/node.json",
    Buffer.from(
      JSON.stringify({
        id: "a-link",
        label: "旧包软链",
        parent: "a",
        children: [],
        link_target: "function",
        _version: CURRENT_DATA_VERSION,
      }),
    ),
  );
  return zip.toBuffer();
}

test.afterAll(async () => {
  await resetUser();
});

test("E06 导出子树 ZIP 不含个人记录 → B 同名节点下导入 → 打开导入页", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openMap(page, aId);

  // A 右键导出 function 子树（UI 下载真 ZIP）。
  await page.locator('svg g[data-node-id="function"]').click({ button: "right" });
  await page.getByText("导出子树", { exact: true }).first().click();
  const [download] = await Promise.all([
    page.waitForEvent("download", { timeout: 30000 }),
    page.getByTestId("export-preview-confirm").click(),
  ]);
  const zipPath = path.join(
    await fse.mkdtemp(path.join(os.tmpdir(), "kw-f06-")),
    "function-share.zip",
  );
  await download.saveAs(zipPath);
  const zipBuffer = await fse.readFile(zipPath);
  const entries = new AdmZip(zipBuffer)
    .getEntries()
    .filter((entry) => !entry.isDirectory)
    .map((entry) => entry.entryName);
  expect(entries).toContain("nodes/function/node.json");
  expect(entries).toContain("nodes/function/intro.html");
  expect(entries).toContain("nodes/linear/linear.html");
  expect(entries.some((name) => name.endsWith("wrongbook.json"))).toBe(false);
  expect(entries.some((name) => name.endsWith("quiz-evaluation.json"))).toBe(false);
  expect(entries.some((name) => name.endsWith("mastery.json"))).toBe(false);

  // 切 B → 导入弹窗 → 传包 → 目标地图显示 B。
  await openMap(page, bId);
  await openImportModal(page);
  await uploadZip(page, zipPath);
  await expect(page.getByTestId("import-target-map")).toContainText("函数专题");

  // 在已有同名节点下导入。注意：切 parent 后弹窗 300ms 防抖重预览，
  // 必须等重预览落定再确认，否则旧 token + 新 parent 会 409 PREVIEW_STALE
  //（与 TransferModal 的 debounce 竞态同类，见 transfer spec 的 switchToMove 注释）。
  await page.getByTestId("import-parent-select").selectOption("function");
  await page.waitForResponse(
    (res) => res.url().includes("/preview") && res.request().method() === "POST",
    { timeout: 15000 },
  );
  await page.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect
    .poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 })
    .toBe(true);

  // 导入树挂在 B/function 下，两页指纹可读；A 不变。
  const bFunction = await fse.readJson(nodeFile(bId, "function"));
  expect(bFunction.children).toContain("function-n2");
  expect(await fse.readFile(nodeFile(bId, "function-n2", "intro.html"), "utf-8")).toContain(
    FINGERPRINT_A,
  );
  expect(await fse.readFile(nodeFile(bId, "linear", "linear.html"), "utf-8")).toContain(
    FINGERPRINT_A_LINEAR,
  );
  expect(await fse.readFile(nodeFile(aId, "function", "intro.html"), "utf-8")).toContain(
    FINGERPRINT_A,
  );

  // 在 B 打开导入页（真渲染指纹）。
  await page.goto(`/?user=${USER}&map=${bId}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function-n2"]').click();
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(FINGERPRINT_A, { timeout: 30000 });
});

test("E06 V1 旧包：预览提示过滤个人记录与包外引用 → 确认后记录被滤、软链不断链", async ({
  page,
}) => {
  const { bId } = await prepare();
  const zipPath = path.join(
    await fse.mkdtemp(path.join(os.tmpdir(), "kw-f06-old-")),
    "old-v1.zip",
  );
  await fse.writeFile(zipPath, buildOldV1Package());

  await openMap(page, bId);
  await openImportModal(page);
  await uploadZip(page, zipPath);

  // 预览提示：忽略的个人记录 + 包外引用（只显示计数：outside 系 + 包外软链 target）。
  await expect(page.getByTestId("import-ignored-personal")).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId("import-ignored-personal")).toContainText("2");
  await expect(page.getByTestId("import-external-refs")).toBeVisible({ timeout: 15000 });
  await expect(page.getByTestId("import-external-refs")).toContainText("包外引用");
  await expect(page.getByTestId("import-external-refs")).toContainText("3");

  await page.getByRole("button", { name: "确认导入", exact: true }).click();
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "a")), { timeout: 30000 }).toBe(true);

  // 个人记录被过滤。
  expect(await fse.pathExists(nodeFile(bId, "a", "wrongbook.json"))).toBe(false);
  expect(await fse.pathExists(nodeFile(bId, "a", "quiz-evaluation.json"))).toBe(false);
  expect(await fse.readFile(nodeFile(bId, "a", "intro.html"), "utf-8")).toContain("KW_F06_OLD_A");

  // 包外软链：link_target 原样保留（不断链、不重绑到 B 的同名节点 id 空间外之物）；
  // B 自有同名页字节不变（无内容合并）。
  const linkNode = await fse.readJson(nodeFile(bId, "a-link"));
  expect(linkNode.link_target).toBe("function");
  expect(await fse.readFile(nodeFile(bId, "function", "own.html"), "utf-8")).toContain(
    FINGERPRINT_B,
  );
});
