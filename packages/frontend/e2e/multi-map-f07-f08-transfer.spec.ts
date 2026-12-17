import { test, expect } from "@playwright/test";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

/**
 * multi-map-f07-f08-transfer.spec.ts — F07 跨图复制 / F08 跨图移入 真机验收。
 *
 * 链路（设计讨论稿 E03/E04/E05/E08，03-ZIP与跨图整理.md §F07/§F08）：
 *   真实 Fastify 后端 + 真实前端 + 真实磁盘
 *   → 桌面右键「复制/移入到知识地图…」→ 预览 → 确认 / 取消
 *   → 复制副本 / 移入记录 / 撤销 → 两图结构与页面指纹断言。
 *
 * 诚实边界（务必随验收记录一起引用）：
 *   · 验：UI 右键入口、目标图/父节点选择、预览摘要、确认与取消、目标变化重预览提示、
 *     手机布局菜单入口；验两图真实磁盘结构、页面 HTML 指纹（浏览器 iframe 真实渲染）、
 *     个人学习记录随迁/不随迁、撤销后两图回归、操作记录状态机。
 *   · 不验：真实 LLM 生成/读取页面（F07/F08 不产生模型内容；设计要求的「真模型读指纹」
 *     由 test-real 覆盖：mm-f07-read-fingerprints / mm-f08-find-migrated / mm-f08-edit-blocks-undo，
 *     本文件内的指纹断言仍是浏览器真实渲染 + 磁盘字节，见 04-验证与发布.md）；
 *   · 不验：窗口剪贴板「复制→切图→粘贴」第二入口、操作详情面板的撤销按钮
 *     （当前实现只有右键入口 + 后端 copy-undo/move-undo handler，撤销在本用例走 HTTP）；
 *   · 不验：真实后台任务归属与两图发布故障恢复（R02/R04 由后端确定性用例覆盖并登记
 *     `scripts/test-multi-map.mjs release`）。
 *
 * Preconditions: 后端 3001 已起（`node scripts/test.mjs e2e` 会负责拉起），
 * 前端 5173 由 playwright webServer 拉起。隔离运行时用 `KW_TRANSFER_DATA_ROOT`
 * 指向启动时给后端的同一个 DATA_DIR。
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = path.resolve(
  process.env.KW_TRANSFER_DATA_ROOT ?? path.resolve(__dirname, "../../backend/data"),
);
const BACKEND_PORT = process.env.BACKEND_PORT ?? "3001";
const API = `http://127.0.0.1:${BACKEND_PORT}/api`;

/** 专用 e2e 用户：数据只落在它自己的空间，不碰 default。 */
const USER = "e2ef07transfer";
const MENU_TEXT = "复制/移入到知识地图…";
const FINGERPRINT_A = "KW_F07_A_FUNCTION_FINGERPRINT";
const FINGERPRINT_B = "KW_F07_B_FUNCTION_FINGERPRINT";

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
  await fse.remove(path.join(DATA_ROOT, "_knowledge-maps.migrations", `${USER}.json`));
}

/**
 * 造 V0 旧用户，后端会对它执行真实的 V0→V1 迁移。
 * A 的 function 子树带页面指纹、掌握度与错题本，供 F07/F08 分别断言随迁与否。
 */
async function seedV0User(): Promise<void> {
  const userDir = path.join(DATA_ROOT, USER);
  const defaultConfig = path.join(DATA_ROOT, "default", "config.json");
  if (await fse.pathExists(defaultConfig)) {
    await fse.copy(defaultConfig, path.join(userDir, "config.json"));
  }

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
    relations: ["algebra"],
    html_files: ["intro.html"],
    primary_html_file: "intro.html",
  });
  await fse.outputFile(
    path.join(userDir, "nodes", "function", "intro.html"),
    `<html><body><h1>${FINGERPRINT_A}</h1><a href="/api/pages/${USER}/linear/linear.html">next</a></body></html>`,
    "utf-8",
  );
  await fse.outputJson(path.join(userDir, "nodes", "function", "mastery.json"), {
    _version: 3,
    mastery: "learning",
  });
  await fse.outputJson(path.join(userDir, "nodes", "function", "wrongbook.json"), {
    _version: 1,
    entries: [{ question: "F07 源图错题" }],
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
    `<html><body><h1>${FINGERPRINT_A}-LINEAR</h1></body></html>`,
    "utf-8",
  );
  await writeNode({ id: "algebra", label: "代数" });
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

async function openSourceMap(page: import("@playwright/test").Page, aId: string): Promise<void> {
  await page.goto(`/?user=${USER}&map=${aId}`);
  await expect(page.getByTestId("map-selector")).toBeVisible({ timeout: 20000 });
  await expect(page.locator('svg g[data-node-id="function"]')).toBeVisible({ timeout: 20000 });
}

/** 桌面右键 → 复制/移入菜单 → 等待预览出现。 */
async function openTransferFromNode(
  page: import("@playwright/test").Page,
  nodeId = "function",
): Promise<void> {
  await page.locator(`svg g[data-node-id="${nodeId}"]`).click({ button: "right" });
  await page.getByText(MENU_TEXT, { exact: true }).first().click();
  await expect(page.getByTestId("transfer-preview")).toBeVisible({ timeout: 30000 });
}

async function confirmTransfer(page: import("@playwright/test").Page, label: string): Promise<void> {
  await page.getByRole("button", { name: label, exact: true }).click();
  await expect(page.getByTestId("transfer-preview")).toHaveCount(0, { timeout: 30000 });
}

/**
 * 切到移入模式后必须等「新预览」真正落地：按钮文案是本地 state 立刻变的，
 * 而预览请求有 250ms debounce；只等 preview 可见会读到上一份 copy 预览，
 * 点确认就把旧 copy 操作提交出去（真实踩过：源节点未被摘除、无 move 记录）。
 */
async function switchToMove(page: import("@playwright/test").Page): Promise<void> {
  await page.getByRole("button", { name: "移入", exact: true }).click();
  const preview = page.getByTestId("transfer-preview");
  await expect(preview).toContainText("移入", { timeout: 30000 });
  await expect(preview).toContainText("源图摘除", { timeout: 30000 });
  await expect(preview).toContainText("个人学习记录文件", { timeout: 30000 });
}

/** 从真实操作记录里取最近一条已完成的指定类型操作。 */
async function findCompletedOperation(type: string): Promise<string> {
  const operationsDir = path.join(SPACE_DIR, "operations");
  const names = (await fse.readdir(operationsDir)).filter((name) => name.endsWith(".json"));
  const records = await Promise.all(
    names.map(async (name) => fse.readJson(path.join(operationsDir, name))),
  );
  const matches = records
    .filter((record: { operation?: { type?: string; status?: string; created_at?: string } }) =>
      record.operation?.type === type && record.operation?.status === "completed",
    )
    .sort((left, right) =>
      String(right.operation?.created_at ?? "").localeCompare(
        String(left.operation?.created_at ?? ""),
      ),
    );
  const operationId = matches[0]?.operation?.operation_id as string | undefined;
  if (!operationId) throw new Error(`no completed ${type} operation found`);
  return operationId;
}

async function undoViaHttp(
  type: "copy-undo" | "move-undo",
  originalOperationId: string,
  seed: Seed,
) {
  // 撤销 handler 同样要求显式两图作用域（与 copy/move 共用 requireScopes）。
  const preview = await postJson<{
    preview?: { preview_token: string };
    operation?: { operation_id: string };
    code?: string;
  }>(`${API}/users/${USER}/maps/operations/preview`, {
    type,
    source_map_id: seed.aId,
    target_map_id: seed.bId,
    parent_id: "root",
    input: { original_operation_id: originalOperationId },
  });
  if (preview.status !== 201) {
    return { stage: "preview" as const, ...preview };
  }
  const confirm = await postJson<{ status?: string; code?: string }>(
    `${API}/users/${USER}/maps/operations/${preview.body.operation?.operation_id}/confirm`,
    { preview_token: preview.body.preview?.preview_token },
  );
  return { stage: "confirm" as const, ...confirm };
}

test.afterAll(async () => {
  await resetUser();
});

test("E03 桌面跨图复制：预览 → 确认 → B 独立副本，A 不变，学习记录从初始开始", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openSourceMap(page, aId);

  const sourceNodeBefore = await fse.readFile(nodeFile(aId, "function"));
  await openTransferFromNode(page);

  // 目标自动选中唯一其它活跃图 B；预览摘要说明闭合子树与同名冲突。
  await expect(page.getByTestId("transfer-target-map")).toHaveValue(bId);
  const previewText = await page.getByTestId("transfer-preview").innerText();
  expect(previewText).toContain("2 个节点");

  // 父子重复入选必须收敛成一棵闭合子树（UI 只传单根，这里用同一真实后端补验）：
  // function + linear 只算 2 个对象，不会因重复入选产生第二份副本。
  const dedup = await postJson<{
    preview?: { preview_token: string; objects?: { source_id: string }[] };
    operation?: { operation_id: string };
  }>(
    `${API}/users/${USER}/maps/operations/preview`,
    { type: "copy", source_map_id: aId, target_map_id: bId, parent_id: "root", input: { roots: ["function", "linear"] } },
  );
  expect(dedup.status, JSON.stringify(dedup.body)).toBe(201);
  expect(dedup.body.preview?.objects?.length).toBe(2);
  // 取消该补充预览，避免留下 prepared 记录干扰操作历史断言。
  await postJson(
    `${API}/users/${USER}/maps/operations/${dedup.body.operation?.operation_id}/cancel`,
    { preview_token: dedup.body.preview?.preview_token },
  );

  await confirmTransfer(page, "确认复制");

  // B：同名节点保留，副本用合法新 ID；闭合子树 2 个节点、页面 HTML 一起过去。
  expect(await fse.pathExists(nodeFile(bId, "function"))).toBe(true);
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);
  expect(await fse.pathExists(nodeFile(bId, "linear"))).toBe(true);
  const copy = await fse.readJson(nodeFile(bId, "function-n2"));
  expect(copy.id).toBe("function-n2");
  expect(copy.children).toEqual(["linear"]);
  // 包外关系默认断开：副本不能指到 B 里恰好同名的 algebra。
  expect(copy.relations ?? []).toEqual([]);

  // 复制不携带个人学习记录：B 的副本从初始状态开始。
  expect(await fse.pathExists(nodeFile(bId, "function-n2", "mastery.json"))).toBe(false);
  expect(await fse.pathExists(nodeFile(bId, "function-n2", "wrongbook.json"))).toBe(false);

  // A 源节点与学习记录字节不变。
  expect(await fse.readFile(nodeFile(aId, "function"))).toEqual(sourceNodeBefore);
  expect(await fse.pathExists(nodeFile(aId, "function", "mastery.json"))).toBe(true);

  // 浏览器真实渲染 B 的副本页面：能读到来自 A 的指纹（内容可用，按图隔离）。
  await page.goto(`/?user=${USER}&map=${bId}`);
  await expect(page.locator('svg g[data-node-id="function-n2"]')).toBeVisible({ timeout: 20000 });
  await page.locator('svg g[data-node-id="function-n2"] .page-indicator-hit').click();
  const frame = page.frameLocator("iframe").first();
  await expect(frame.locator("body")).toContainText(FINGERPRINT_A, { timeout: 20000 });

  // 操作记录落成 completed。
  expect(await findCompletedOperation("copy")).toBeTruthy();
});

test("E04 取消后源仍可用；移入后学习记录随迁、源节点与父索引移除", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openSourceMap(page, aId);

  // 先预览并取消，A 必须仍然可用。
  await openTransferFromNode(page);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await expect(page.getByTestId("transfer-preview")).toHaveCount(0, { timeout: 15000 });
  expect(await fse.pathExists(nodeFile(aId, "function"))).toBe(true);

  // 再切「移入」并确认。
  await openTransferFromNode(page);
  await switchToMove(page);
  await confirmTransfer(page, "确认移入");

  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);
  // 移入是「移动」：掌握度与错题本随迁到 B。
  expect(await fse.pathExists(nodeFile(bId, "function-n2", "mastery.json"))).toBe(true);
  expect(await fse.pathExists(nodeFile(bId, "function-n2", "wrongbook.json"))).toBe(true);
  const movedWrongbook = await fse.readJson(nodeFile(bId, "function-n2", "wrongbook.json"));
  expect(movedWrongbook.entries[0].question).toBe("F07 源图错题");

  // A：节点目录整体消失，root children 里也不再挂着它，但同名无关节点 algebra 仍在。
  await expect.poll(async () => fse.pathExists(nodeFile(aId, "function")), { timeout: 30000 }).toBe(false);
  const aMap = await fse.readJson(path.join(mapDir(aId), "map.json"));
  const aRootChildren = (aMap.children as { id: string }[]).map((child) => child.id);
  expect(aRootChildren).not.toContain("function");
  expect(aRootChildren).toContain("algebra");
  expect(await fse.pathExists(nodeFile(aId, "algebra"))).toBe(true);
});

test("E05 通过操作记录撤销：copy-undo 删除副本 / move-undo 恢复原 ID 与目录", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openSourceMap(page, aId);

  // 复制 → 撤销 → B 副本消失、A 毫发无损。
  await openTransferFromNode(page);
  await confirmTransfer(page, "确认复制");
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);
  const copyOperationId = await findCompletedOperation("copy");
  const undoCopy = await undoViaHttp("copy-undo", copyOperationId, { aId, bId });
  expect(undoCopy.status, JSON.stringify(undoCopy.body)).toBe(200);
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(false);
  expect(await fse.pathExists(nodeFile(aId, "function", "mastery.json"))).toBe(true);

  // 再来一次移入 → 撤销 → A 原 ID / 原目录 / 个人记录回归，B 副本移除。
  await openSourceMap(page, aId);
  await openTransferFromNode(page);
  await switchToMove(page);
  await confirmTransfer(page, "确认移入");
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);
  const moveOperationId = await findCompletedOperation("move");
  const undoMove = await undoViaHttp("move-undo", moveOperationId, { aId, bId });
  expect(undoMove.status, JSON.stringify(undoMove.body)).toBe(200);
  await expect.poll(async () => fse.pathExists(nodeFile(aId, "function")), { timeout: 30000 }).toBe(true);
  const restored = await fse.readJson(nodeFile(aId, "function"));
  expect(restored.id).toBe("function");
  expect(restored.children).toEqual(["linear"]);
  expect(await fse.readFile(nodeFile(aId, "function", "intro.html"), "utf-8")).toContain(FINGERPRINT_A);
  expect(await fse.pathExists(nodeFile(aId, "function", "mastery.json"))).toBe(true);
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(false);
  // B 自己原有的同名节点不能被撤销误删。
  expect(await fse.pathExists(nodeFile(bId, "function"))).toBe(true);
});

test("E08 预览后目标图发生变化：确认被拒并提示重新预览", async ({ page }) => {
  const { aId, bId } = await prepare();
  await openSourceMap(page, aId);
  await openTransferFromNode(page);

  // 目标图新增了与子树内节点同名的 ID，ID 分配结果变化必须让旧预览失效。
  await fse.outputJson(nodeFile(bId, "linear"), {
    _version: CURRENT_DATA_VERSION,
    id: "linear",
    label: "同名节点",
    parent: "function",
    children: [],
  });
  const bFunction = await fse.readJson(nodeFile(bId, "function"));
  bFunction.children = ["linear"];
  await fse.writeJson(nodeFile(bId, "function"), bFunction, { spaces: 2 });

  await page.getByRole("button", { name: "确认复制", exact: true }).click();
  const error = page.getByTestId("transfer-error");
  await expect(error).toBeVisible({ timeout: 30000 });
  await expect(error).toContainText("预览", { timeout: 10000 });

  // 拒写后两图都保持预览前状态，不能出现静默改写的副本。
  expect(await fse.pathExists(nodeFile(bId, "function-n2"))).toBe(false);
  expect(await fse.pathExists(nodeFile(aId, "function"))).toBe(true);

  // 直接走 HTTP 复核：stale 不改操作状态、不删预览，二次确认仍应被拒，
  // 且 differences 精确命中 target.id_map（ID 分配结果绑定）。
  const operationsDir = path.join(SPACE_DIR, "operations");
  const previewFiles = (await fse.readdir(operationsDir)).filter((name) =>
    name.endsWith(".preview.json"),
  );
  expect(previewFiles.length).toBeGreaterThan(0);
  const staleOpId = path.basename(previewFiles[0], ".preview.json");
  const previewFile = await fse.readJson(path.join(operationsDir, previewFiles[0]));
  const httpConfirm = await postJson<{ code?: string; differences?: { key: string }[] }>(
    `${API}/users/${USER}/maps/operations/${staleOpId}/confirm`,
    { preview_token: previewFile.preview.preview_token },
  );
  expect(httpConfirm.status, JSON.stringify(httpConfirm.body)).toBe(409);
  expect(httpConfirm.body.code).toBe("PREVIEW_STALE");
  expect(httpConfirm.body.differences?.some((d) => d.key === "target.id_map")).toBe(true);
});

test("手机布局：更多菜单提供跨图入口并能打开预览弹窗", async ({ page }) => {
  const { aId } = await prepare();
  await page.setViewportSize({ width: 390, height: 844 });
  await openSourceMap(page, aId);

  await page.locator('svg g[data-node-id="function"]').click({ button: "right" });
  await expect(page.getByText(MENU_TEXT, { exact: true }).first()).toBeVisible({ timeout: 15000 });
  await page.getByText(MENU_TEXT, { exact: true }).first().click();
  await expect(page.getByTestId("transfer-target-map")).toBeVisible({ timeout: 20000 });
  await expect(page.getByTestId("transfer-preview")).toBeVisible({ timeout: 30000 });
});

test("R04 运行中批次相交：移入预览被拦并提示，停止后重预览成功", async ({ page }) => {
  const { aId, bId } = await prepare();

  // 确定性批次文件（无真实 orchestrator 跑；预览检查只读文件。“停止”= 改 failed，
  // 语义同 cancel_batch 的 failed 结算；工具链路由由 test-real mm-r04 覆盖）。
  const batchPath = path.join(mapDir(aId), "tasks", "batch-e2e-r04.json");
  const now = new Date().toISOString();
  await fse.outputJson(batchPath, {
    _version: 1,
    batchId: "batch-e2e-r04",
    userRequest: "e2e 相交批次",
    parentSessionId: "e2e-r04-sess",
    status: "running",
    concurrency: 1,
    rootTaskId: "root",
    tasks: {
      root: {
        id: "root",
        parentId: null,
        type: "page-gen",
        spec: {
          type: "page-gen",
          description: "写 function 子页",
          acceptanceCriteria: [],
          inputs: { nodeId: "function" },
        },
        status: "running",
        childIds: [],
        attempt: 1,
        createdAt: now,
        startedAt: now,
      },
    },
    createdAt: now,
    updatedAt: now,
    traceId: "t_e2e_r04",
  });

  await openSourceMap(page, aId);
  await page.locator('svg g[data-node-id="function"]').click({ button: "right" });
  await page.getByText(MENU_TEXT, { exact: true }).first().click();
  await expect(page.getByTestId("transfer-target-map")).toBeVisible({ timeout: 20000 });
  // 切到移入：预览被拦（等报错而不是等预览）。
  await page.getByRole("button", { name: "移入", exact: true }).click();
  const error = page.getByTestId("transfer-error");
  await expect(error).toBeVisible({ timeout: 30000 });
  await expect(error).toContainText("批量任务", { timeout: 10000 });
  await expect(error).toContainText("重新预览", { timeout: 10000 });

  // HTTP 复核 code（E08 同形）。
  const blocked = await postJson<{ code?: string }>(`${API}/users/${USER}/maps/operations/preview`, {
    type: "move",
    source_map_id: aId,
    target_map_id: bId,
    parent_id: "root",
    input: { roots: ["function"] },
  });
  expect(blocked.status, JSON.stringify(blocked.body)).toBe(409);
  expect(blocked.body.code).toBe("BATCH_INTERSECT");

  // “停止”后重预览：关弹窗 → 批次改 failed → 重开 → 预览落地 → 确认移入成功。
  await page.getByRole("button", { name: "取消", exact: true }).click();
  const batch = await fse.readJson(batchPath);
  batch.status = "failed";
  batch.tasks.root.status = "failed";
  await fse.writeJson(batchPath, batch, { spaces: 2 });
  await openTransferFromNode(page);
  await switchToMove(page);
  await confirmTransfer(page, "确认移入");
  await expect.poll(async () => fse.pathExists(nodeFile(bId, "function-n2")), { timeout: 30000 }).toBe(true);
});
