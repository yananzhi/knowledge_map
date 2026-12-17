/**
 * multi-map fixtures — 多知识地图测试的统一数据构造器（I01.2）。
 *
 * 目标：功能测试（node --test / Playwright / 真实后端）用同一套样本，
 * 避免每个用例各写一份「看起来差不多」的假数据。
 *
 * 样本：
 *   · legacy V0：`DATA_DIR/<userId>/`（可指定业务版本 1/14/15、损坏、未来版本、有无 Git）
 *   · two-maps V1：同一数据空间两张图，A/B 都有同名节点 `function` 与页面 `intro.html`，
 *     页面内容带可区分指纹 `KW_A_FUNCTION` / `KW_B_FUNCTION`
 *   · corrupt / future：布局迁移失败路径
 *
 * 所有函数只创建目录与文件，不启动服务；调用方负责临时根目录的创建与清理。
 */

import fse from "fs-extra";
import path from "node:path";
import { simpleGit } from "simple-git";
import {
  CURRENT_DATA_VERSION,
  MapCatalogSchema,
  MapRootSchema,
  KnowledgeNodeSchema,
  MasterySchema,
  type MapCatalog,
} from "@knowledge-world/shared";
import { ensureCatalog, registerMap } from "../../../services/knowledge-maps/catalog-service.js";
import { resolveDataSpace, resolveLayout } from "../../../services/knowledge-maps/paths.js";

export const FIXTURE_USER = "default";
export const FIXTURE_MAP_A = "map-a";
export const FIXTURE_MAP_B = "map-b";
export const FIXTURE_NODE_ID = "function";
export const FIXTURE_PAGE_A = "KW_A_FUNCTION";
export const FIXTURE_PAGE_B = "KW_B_FUNCTION";
export const FIXTURE_PAGE_E01_LEGACY = "KW_E01_LEGACY";
export const FIXTURE_PAGE_E01_B = "KW_E01_B";
export const FIXTURE_PAGE_ZIP_LINEAR = "KW_ZIP_LINEAR";
export const FIXTURE_PAGE_E07_COMPAT = "KW_E07_COMPAT";
export const FIXTURE_PAGE_E07_LEGACY = "KW_E07_LEGACY";
export const FIXTURE_REPLICA_NAME = "接入副本";
export const FIXTURE_PAGE_E09_SPLIT = "KW_E09_SPLIT";
export const FIXTURE_E09_NODE_ID = "split-fingerprint";

export interface LegacyFixtureOptions {
  readonly root: string;
  readonly userId?: string;
  /** map.json `_version`；null = 缺少 _version（按 V1 对待）。 */
  readonly dataVersion?: number | null;
  readonly fingerprint?: string;
  readonly withGit?: boolean;
}

export interface LegacyFixturePaths {
  readonly userId: string;
  readonly dir: string;
  readonly mapPath: string;
  readonly nodePath: string;
  readonly pagePath: string;
}

function v15Node(fingerprint: string): Record<string, unknown> {
  return {
    id: FIXTURE_NODE_ID,
    label: "函数",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "page:intro",
    html_files: ["intro.html"],
    guidance: null,
    primary_html_file: "intro.html",
    link_target: null,
    _version: CURRENT_DATA_VERSION,
  };
}

function buildMapJson(label: string, children: { id: string; label: string }[]): Record<string, unknown> {
  return {
    id: "root",
    label,
    _version: CURRENT_DATA_VERSION,
    _migration_failed: false,
    children: children.map((c) => ({
      id: c.id,
      label: c.label,
      ref: `nodes/${c.id}/node.json`,
    })),
  };
}

/** 旧布局（V0）样本：默认 V15，可下调到 V14/V1 或去掉 `_version`。 */
export async function createLegacyV0(options: LegacyFixtureOptions): Promise<LegacyFixturePaths> {
  const userId = options.userId ?? FIXTURE_USER;
  const dir = path.join(options.root, userId);
  const mapPath = path.join(dir, "map.json");
  const nodePath = path.join(dir, "nodes", FIXTURE_NODE_ID, "node.json");
  const pagePath = path.join(dir, "nodes", FIXTURE_NODE_ID, "intro.html");

  const map: Record<string, unknown> = buildMapJson("知识地图", [
    { id: FIXTURE_NODE_ID, label: "函数" },
  ]);
  if (options.dataVersion === null) {
    delete map._version;
  } else if (options.dataVersion !== undefined) {
    map._version = options.dataVersion;
  }
  await fse.outputJson(mapPath, map, { spaces: 2 });
  await fse.outputJson(nodePath, v15Node(options.fingerprint ?? FIXTURE_PAGE_A), { spaces: 2 });
  await fse.outputFile(
    pagePath,
    `<html><body><h1>${options.fingerprint ?? FIXTURE_PAGE_A}</h1></body></html>`,
  );
  await fse.outputJson(
    path.join(dir, "mastery.json"),
    { mastery: "learning", last_topic: "函数", _version: CURRENT_DATA_VERSION },
    { spaces: 2 },
  );
  await fse.outputJson(
    path.join(dir, "config.json"),
    {
      llms: {
        default: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
          api_key: "sk-fixture",
        },
      },
      active_llm: "default",
    },
    { spaces: 2 },
  );
  await fse.outputFile(path.join(dir, "skills", "demo", "SKILL.md"), "# fixture skill");
  await fse.outputFile(path.join(dir, "dependency-graph", "math.json"), "{}");

  if (options.withGit) {
    const git = simpleGit(dir);
    await git.init();
    await git.addConfig("user.name", "Fixture");
    await git.addConfig("user.email", "fixture@example.com");
    await git.add("-A");
    await git.commit("fixture: legacy v0");
  }

  return { userId, dir, mapPath, nodePath, pagePath };
}

/** 损坏的旧布局：map.json 不是合法 JSON。 */
export async function createCorruptLegacy(root: string, userId = FIXTURE_USER): Promise<string> {
  const dir = path.join(root, userId);
  await fse.ensureDir(dir);
  await fse.writeFile(path.join(dir, "map.json"), "{not-json");
  return dir;
}

/** 未来版本旧布局：布局迁移应明确拒绝。 */
export async function createFutureLegacy(
  root: string,
  version = 99,
  userId = FIXTURE_USER,
): Promise<string> {
  const dir = path.join(root, userId);
  await fse.outputJson(path.join(dir, "map.json"), {
    id: "root",
    label: "知识地图",
    _version: version,
    children: [],
  });
  return dir;
}

export interface TwoMapsFixturePaths {
  readonly userId: string;
  readonly catalogPath: string;
  readonly spaceRoot: string;
  readonly mapA: { id: string; dir: string; pagePath: string };
  readonly mapB: { id: string; dir: string; pagePath: string };
  readonly sharedConfigPath: string;
}

/**
 * V1 双图样本：A/B 同名节点 + 同名页面 + 独立会话/任务 + 共享 config。
 * 指纹（KW_A_FUNCTION / KW_B_FUNCTION）用于断言读到的确实是目标图。
 */
export async function createTwoMapsV1(root: string, userId = FIXTURE_USER): Promise<TwoMapsFixturePaths> {
  const layout = resolveLayout(root);
  await ensureCatalog({
    layout,
    userId,
    firstMap: { id: FIXTURE_MAP_A, name: "数学", legacy: true },
    now: "2026-01-01T00:00:00.000Z",
  });
  await registerMap(layout, userId, {
    name: "函数专题",
    requestedId: FIXTURE_MAP_B,
  });
  const space = resolveDataSpace(layout, userId);

  for (const [mapId, label, fingerprint] of [
    [FIXTURE_MAP_A, "数学", FIXTURE_PAGE_A],
    [FIXTURE_MAP_B, "函数专题", FIXTURE_PAGE_B],
  ] as const) {
    const mapDir = space.mapDirOf(mapId);
    await fse.outputJson(
      path.join(mapDir, "map.json"),
      buildMapJson(label, [{ id: FIXTURE_NODE_ID, label: "函数" }]),
      { spaces: 2 },
    );
    const node = v15Node(fingerprint);
    // A/B 各自独立掌握度，防止读到另一张图
    await fse.outputJson(path.join(mapDir, "nodes", FIXTURE_NODE_ID, "node.json"), node, {
      spaces: 2,
    });
    await fse.outputFile(
      path.join(mapDir, "nodes", FIXTURE_NODE_ID, "intro.html"),
      `<html><body><h1>${fingerprint}</h1></body></html>`,
    );
    await fse.outputJson(
      path.join(mapDir, "nodes", FIXTURE_NODE_ID, "mastery.json"),
      { mastery: mapId === FIXTURE_MAP_A ? "mastered" : "need_review", _version: CURRENT_DATA_VERSION },
      { spaces: 2 },
    );
    await fse.outputJson(
      path.join(mapDir, "sessions", "session-1.json"),
      { id: "session-1", map: mapId, title: `${label} 会话` },
      { spaces: 2 },
    );
    await fse.outputJson(
      path.join(mapDir, "tasks", "batch-1.json"),
      { id: "batch-1", map: mapId, status: "paused" },
      { spaces: 2 },
    );
  }

  await fse.outputJson(
    path.join(space.settingsDir, "config.json"),
    {
      llms: {
        default: {
          protocol: "openai",
          provider: "deepseek",
          model: "deepseek-chat",
          base_url: "https://api.deepseek.com",
          api_key: "sk-shared",
        },
      },
      active_llm: "default",
    },
    { spaces: 2 },
  );

  return {
    userId,
    catalogPath: space.catalogPath,
    spaceRoot: space.spaceRoot,
    mapA: {
      id: FIXTURE_MAP_A,
      dir: space.mapDirOf(FIXTURE_MAP_A),
      pagePath: path.join(space.mapDirOf(FIXTURE_MAP_A), "nodes", FIXTURE_NODE_ID, "intro.html"),
    },
    mapB: {
      id: FIXTURE_MAP_B,
      dir: space.mapDirOf(FIXTURE_MAP_B),
      pagePath: path.join(space.mapDirOf(FIXTURE_MAP_B), "nodes", FIXTURE_NODE_ID, "intro.html"),
    },
    sharedConfigPath: space.settingsConfigPath,
  };
}

/** 读取并校验清单（测试断言用）。 */
export async function readFixtureCatalog(catalogPath: string): Promise<MapCatalog> {
  return MapCatalogSchema.parse(await fse.readJson(catalogPath));
}

/**
 * V1 双图 + move 确认：A/function（含 `KW_A_FUNCTION` 页与随迁 mastery）移入 B 根。
 *
 * B 已有同名 `function`，迁入页确定性分配得 `function-n2`。确认走与路由同一条
 * `createOperationPreview` + `confirmOperationPreview` 全链路（含图级快照记录），
 * 供 E04（在 B 找迁入页）/ E05（编辑后撤销阻塞）的真机用例做种子。
 *
 * Fail-loud：确认后任一 snapshot 非 `recorded` 直接抛错。E05 的阻塞语义依赖
 * git HEAD 比对，git 缺失/身份缺失时不许静默降级为 pending，否则前提不成立。
 */
export async function createTwoMapsMove(
  root: string,
  userId = FIXTURE_USER,
): Promise<TwoMapsFixturePaths & { operationId: string }> {
  const base = await createTwoMapsV1(root, userId);
  const layout = resolveLayout(root);
  const space = resolveDataSpace(layout, userId);

  const { GitStateService } = await import("../../../services/git-state-service.js");
  const git = new GitStateService(space.mapsDir);
  await git.ensureRepo(FIXTURE_MAP_A);
  await git.autoCommit(FIXTURE_MAP_A, "seed: map-a baseline");
  await git.ensureRepo(FIXTURE_MAP_B);
  await git.autoCommit(FIXTURE_MAP_B, "seed: map-b baseline");

  const { ensureTransferHandlers } = await import("../../../services/map-transfer/transfer-service.js");
  const { createOperationPreview, confirmOperationPreview } = await import(
    "../../../services/knowledge-maps/preview-service.js"
  );
  ensureTransferHandlers();
  const { preview, operation } = await createOperationPreview(layout, userId, {
    type: "move",
    source_map_id: FIXTURE_MAP_A,
    target_map_id: FIXTURE_MAP_B,
    parent_id: "root",
    input: { roots: [FIXTURE_NODE_ID] },
  });
  const confirmed = await confirmOperationPreview(layout, userId, operation.operation_id, {
    preview_token: preview.preview_token,
  });
  if (confirmed.status !== "completed") {
    throw new Error(`seed move 未完成：${confirmed.status} ${JSON.stringify(confirmed.differences)}`);
  }
  const final = confirmed.operation;
  if (final.source_snapshot?.status !== "recorded" || final.target_snapshot?.status !== "recorded") {
    throw new Error(
      `seed move 快照未 recorded（E05 前提不成立）：` +
        `source=${final.source_snapshot?.status ?? "缺失"} target=${final.target_snapshot?.status ?? "缺失"}`,
    );
  }
  return { ...base, operationId: operation.operation_id };
}

/**
 * P2-3d：崩溃中段种子。two-maps 基线 + 一次 copy 发布到 committing（内容已落盘，
 * finalize 未跑——模拟 finalize 前崩溃）。恢复入口：recoverOperation（resumed）+
 * finalizePublish（completed）。返回 operationId 供用例断言状态机。
 */
export async function createTwoMapsCrash(
  root: string,
  userId = FIXTURE_USER,
): Promise<TwoMapsFixturePaths & { operationId: string }> {
  const base = await createTwoMapsV1(root, userId);
  const layout = resolveLayout(root);
  const space = resolveDataSpace(layout, userId);

  const { resolveMapScope } = await import("../../../services/knowledge-maps/map-scope.js");
  const { buildTransferChanges, buildTransferPreview, ensureTransferHandlers } = await import(
    "../../../services/map-transfer/transfer-service.js"
  );
  const { createPreviewRecord } = await import("../../../services/knowledge-maps/preview-service.js");
  const { commitPublish } = await import("../../../services/knowledge-maps/publish-service.js");
  ensureTransferHandlers();

  const source = await resolveMapScope(layout, userId, FIXTURE_MAP_A);
  const target = await resolveMapScope(layout, userId, FIXTURE_MAP_B);
  const ctx = {
    layout,
    space,
    userId,
    type: "copy" as const,
    sourceMapId: FIXTURE_MAP_A,
    targetMapId: FIXTURE_MAP_B,
    parentId: "root",
    input: { roots: [FIXTURE_NODE_ID] },
    sourceScope: source,
    targetScope: target,
  };
  const draft = await buildTransferPreview(ctx, "copy");
  const created = await createPreviewRecord(space, {
    type: "copy",
    sourceMapId: FIXTURE_MAP_A,
    targetMapId: FIXTURE_MAP_B,
    parentId: "root",
    summary: draft.summary,
    effects: draft.effects ?? [],
    facts: draft.facts ?? [],
    warnings: draft.warnings ?? [],
    handlerInput: draft.handler_input,
    objects: draft.objects ?? [],
  });
  const changes = await buildTransferChanges(ctx, created.preview, "copy");
  const committed = await commitPublish(space, {
    operationId: created.operation.operation_id,
    changes,
  });
  if (committed.status !== "completed") {
    throw new Error(`seed 发布未完成：${committed.status}`);
  }
  // 到此“崩溃”：内容已落盘，操作记录仍是 committing，finalize 未跑。
  return { ...base, operationId: created.operation.operation_id };
}

/** 读取并校验 map.json / node.json / mastery.json。 */export async function readValidatedMap(mapDir: string): Promise<{
  map: ReturnType<typeof MapRootSchema.parse>;
  node: ReturnType<typeof KnowledgeNodeSchema.parse>;
  mastery: ReturnType<typeof MasterySchema.parse>;
}> {
  return {
    map: MapRootSchema.parse(await fse.readJson(path.join(mapDir, "map.json"))),
    node: KnowledgeNodeSchema.parse(
      await fse.readJson(path.join(mapDir, "nodes", FIXTURE_NODE_ID, "node.json")),
    ),
    mastery: MasterySchema.parse(
      await fse.readJson(path.join(mapDir, "nodes", FIXTURE_NODE_ID, "mastery.json")),
    ),
  };
}

export interface MigratedV0FixturePaths {
  readonly userId: string;
  readonly spaceRoot: string;
  readonly compatMapId: string;
  readonly mapB: string;
  readonly legacyDir: string;
}

/**
 * V0（V14 + Git）旧目录 → 真实迁移 → V1 兼容图 + 新建 B 图（含同名异义节点）。
 *
 * 供 E01（兼容图读写 + B 同名区分）/ R01（兼容图写指纹）的真机用例做种子。
 * 兼容图 ID 固定 `map-legacy`（布局迁移写定）；B 图复用 `map-b`。
 * Fail-loud：迁移未完成（migrated=false）直接抛错。
 */
export async function createMigratedV0(
  root: string,
  userId = FIXTURE_USER,
): Promise<MigratedV0FixturePaths> {
  const legacy = await createLegacyV0({
    root,
    userId,
    dataVersion: 14,
    fingerprint: FIXTURE_PAGE_E01_LEGACY,
    withGit: true,
  });
  const { migrateUserLayout, LEGACY_MAP_ID } = await import(
    "../../../services/knowledge-maps/layout-migration.js"
  );
  const migrated = await migrateUserLayout({ dataRoot: root, userId });
  if (!migrated.migrated) {
    throw new Error(`migrated-v0 种子迁移未完成：status=${JSON.stringify(migrated.status)}`);
  }
  const layout = resolveLayout(root);
  const space = resolveDataSpace(layout, userId);
  await registerMap(layout, userId, { name: "函数专题", requestedId: FIXTURE_MAP_B });
  const mapBDir = space.mapDirOf(FIXTURE_MAP_B);
  await fse.outputJson(
    path.join(mapBDir, "map.json"),
    buildMapJson("函数专题", [{ id: FIXTURE_NODE_ID, label: "函数" }]),
    { spaces: 2 },
  );
  const node = v15Node(FIXTURE_PAGE_E01_B);
  await fse.outputJson(path.join(mapBDir, "nodes", FIXTURE_NODE_ID, "node.json"), node, { spaces: 2 });
  await fse.outputFile(
    path.join(mapBDir, "nodes", FIXTURE_NODE_ID, "intro.html"),
    `<html><body><h1>${FIXTURE_PAGE_E01_B}</h1></body></html>`,
  );
  return {
    userId,
    spaceRoot: space.spaceRoot,
    compatMapId: LEGACY_MAP_ID,
    mapB: FIXTURE_MAP_B,
    legacyDir: legacy.dir,
  };
}

export interface ZipImportFixturePaths extends TwoMapsFixturePaths {
  readonly importedCount: number;
}

/**
 * V1 双图 + ZIP 导出导入：A/function 子树（function + 新增 linear 子页）导出为 ZIP，
 * 再导入 B 根。B 已有同名 function，迁入页确定性改名（-n2 后缀）。
 *
 * 供 E06（B 读导入页指纹 + 包内导航）的真机用例做种子。走与路由相同的
 * `exportSubtree` + `forkSubtree` 服务（不走预览绑定 ceremony——绑定由 mock 与 e2e 覆盖）。
 * Fail-loud：导入数不足 2 直接抛错。
 */
export async function createZipImport(
  root: string,
  userId = FIXTURE_USER,
): Promise<ZipImportFixturePaths> {
  const base = await createTwoMapsV1(root, userId);
  const layout = resolveLayout(root);
  const space = resolveDataSpace(layout, userId);
  const mapADir = space.mapDirOf(FIXTURE_MAP_A);

  // A/function 下加 linear 子页（包内第二页，供“包内导航”断言）。
  await fse.outputJson(path.join(mapADir, "nodes", "linear", "node.json"), {
    id: "linear",
    label: "一次函数",
    parent: FIXTURE_NODE_ID,
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "page:intro",
    html_files: ["linear.html"],
    guidance: null,
    primary_html_file: "linear.html",
    link_target: null,
    _version: CURRENT_DATA_VERSION,
  });
  await fse.outputFile(
    path.join(mapADir, "nodes", "linear", "linear.html"),
    `<html><body><h1>${FIXTURE_PAGE_ZIP_LINEAR}</h1></body></html>`,
  );
  const functionNode = await fse.readJson(path.join(mapADir, "nodes", FIXTURE_NODE_ID, "node.json"));
  functionNode.children = ["linear"];
  await fse.outputJson(path.join(mapADir, "nodes", FIXTURE_NODE_ID, "node.json"), functionNode, {
    spaces: 2,
  });

  const { MapService } = await import("../../../services/map-service.js");
  const { ShareService } = await import("../../../services/share-service.js");
  const shareService = new ShareService(new MapService(space.mapsDir));
  const zip = await shareService.exportSubtree(FIXTURE_MAP_A, FIXTURE_NODE_ID);
  const result = await shareService.forkSubtree(FIXTURE_MAP_B, zip, "root", {});
  if (result.imported_count < 2) {
    throw new Error(`zip-import 种子导入不足 2 页：${JSON.stringify(result)}`);
  }
  return { ...base, importedCount: result.imported_count };
}

export interface LegacyImportFixturePaths {
  readonly userId: string;
  readonly spaceRoot: string;
  readonly compatMapId: string;
  readonly replicaName: string;
  readonly replicaMapId: string;
  readonly externalDir: string;
}

/**
 * V0 主用户迁移（兼容图）+ 站外旧目录接入为副本。
 *
 * 站外旧目录放在用例数据根下、空间之外（`<root>/external-legacy-disk/old-user`），
 * 模拟另一块磁盘：V14 + Git 历史 + 软链节点 + 错题本 + 会话文件。
 * 供 E07（副本读写 + 旧链指向副本）的真机用例做种子。
 * 副本 id 随机生成，显示名固定 `FIXTURE_REPLICA_NAME`，用例以 `@名称` 别名引用。
 * Fail-loud：迁移/接入任一步失敗直接抛错。
 */
export async function createLegacyImport(
  root: string,
  userId = FIXTURE_USER,
): Promise<LegacyImportFixturePaths> {
  await createLegacyV0({
    root,
    userId,
    dataVersion: 14,
    fingerprint: FIXTURE_PAGE_E07_COMPAT,
    withGit: false,
  });
  const { migrateUserLayout, LEGACY_MAP_ID } = await import(
    "../../../services/knowledge-maps/layout-migration.js"
  );
  const migrated = await migrateUserLayout({ dataRoot: root, userId });
  if (!migrated.migrated) {
    throw new Error(`legacy-import 种子迁移未完成：status=${JSON.stringify(migrated.status)}`);
  }

  const externalRoot = path.join(root, "external-legacy-disk");
  const external = await createLegacyV0({
    root: externalRoot,
    userId: "old-user",
    dataVersion: 14,
    fingerprint: FIXTURE_PAGE_E07_LEGACY,
    withGit: true,
  });
  const { MapService } = await import("../../../services/map-service.js");
  const externalSvc = new MapService(externalRoot) as unknown as {
    addLinkNode: (userId: string, parentId: string, link: { id: string; label: string; link_target: string }) => Promise<unknown>;
  };
  await externalSvc.addLinkNode("old-user", "function", {
    id: "function-link",
    label: "函数链接",
    link_target: "function",
  });
  await fse.outputJson(path.join(external.dir, "nodes", "function", "wrongbook.json"), {
    _version: 1,
    parent_node_id: "function",
    entries: [{ entry_id: "e1", question: "旧盘错题" }],
  });
  await fse.outputJson(path.join(external.dir, "chat-sessions", "old-sess-1.json"), {
    _version: 1,
    id: "old-sess-1",
    title: "旧盘会话",
    messages: [{ role: "user", content: "旧盘你好" }],
  });

  const { importLegacyMap } = await import("../../../services/knowledge-maps/legacy-import.js");
  const imported = await importLegacyMap({
    dataRoot: root,
    userId,
    sourceDir: external.dir,
    name: FIXTURE_REPLICA_NAME,
  });
  const layout = resolveLayout(root);
  const space = resolveDataSpace(layout, userId);
  return {
    userId,
    spaceRoot: space.spaceRoot,
    compatMapId: LEGACY_MAP_ID,
    replicaName: FIXTURE_REPLICA_NAME,
    replicaMapId: imported.map.id,
    externalDir: external.dir,
  };
}

export interface PerfSplitFixturePaths {
  readonly userId: string;
  readonly spaceRoot: string;
  readonly compatMapId: string;
  readonly mapB: string;
  readonly nodeCountA: number;
  readonly nodeCountB: number;
  /** 拆出子树根（subject-0）的节点 id。 */
  readonly splitRootId: string;
}

/** 计数 → 3 字母 base26（aaa…），拼 node id 用（id 只允许小写字母与连字符）。 */
function toLetters(n: number): string {
  let out = "";
  let x = n;
  for (let i = 0; i < 3; i++) {
    out = String.fromCharCode(97 + (x % 26)) + out;
    x = Math.floor(x / 26);
  }
  return out;
}

/**
 * E09 性能样本：V0 下直写约 2210 节点 A（10 学科 × 20 主题 × 10 页面）→ 真迁移 →
 * 建 B → 把 subject-0 子树（221 节点，含指纹页）复制到 B。
 *
 * 供 E09（大规模打开/切换/真模型读已迁页）做种子。复制走 transfer-service 真链路
 *（preview + confirm），B 无冲突故 id 原样保留，指纹节点 id 固定
 * `FIXTURE_E09_NODE_ID`。
 * Fail-loud：迁移未完成 / 复制数不足 200 直接抛错。
 */
export async function createPerfSplit(
  root: string,
  userId = FIXTURE_USER,
): Promise<PerfSplitFixturePaths> {
  const userDir = path.join(root, userId);
  const SUBJECTS = 10;
  const TOPICS = 20;
  const PAGES = 10;
  let counter = 0;
  const nextId = (): string => `n-${toLetters(counter++)}`;

  const children: Array<{ id: string; label: string; ref: string }> = [];
  const subjectIds: string[] = [];
  for (let s = 0; s < SUBJECTS; s++) {
    const subjectId = nextId();
    subjectIds.push(subjectId);
    const topicIds: string[] = [];
    for (let t = 0; t < TOPICS; t++) {
      const topicId = nextId();
      topicIds.push(topicId);
      const pageIds: string[] = [];
      for (let p = 0; p < PAGES; p++) {
        // subject-0 的首主题首页用固定指纹 id（复制后 B 内可按 id 直达）。
        const pageId = s === 0 && t === 0 && p === 0 ? FIXTURE_E09_NODE_ID : nextId();
        pageIds.push(pageId);
        const h1 = pageId === FIXTURE_E09_NODE_ID ? FIXTURE_PAGE_E09_SPLIT : `节点-${pageId}`;
        await fse.outputJson(path.join(userDir, "nodes", pageId, "node.json"), {
          _version: CURRENT_DATA_VERSION,
          id: pageId,
          label: `页面-${pageId}`,
          parent: topicId,
          status: "unvisited",
          children: [],
          relations: [],
          level: "general",
          tags: [],
          node_type: "page:intro",
          html_files: ["intro.html"],
          guidance: null,
          primary_html_file: "intro.html",
          link_target: null,
        });
        await fse.outputFile(
          path.join(userDir, "nodes", pageId, "intro.html"),
          `<html><body><h1>${h1}</h1></body></html>`,
        );
      }
      await fse.outputJson(path.join(userDir, "nodes", topicId, "node.json"), {
        _version: CURRENT_DATA_VERSION,
        id: topicId,
        label: `主题-${topicId}`,
        parent: subjectId,
        status: "unvisited",
        children: pageIds,
        relations: [],
        level: "general",
        tags: [],
        node_type: "knowledge",
        html_files: ["intro.html"],
        guidance: null,
        primary_html_file: "intro.html",
        link_target: null,
      });
      await fse.outputFile(
        path.join(userDir, "nodes", topicId, "intro.html"),
        `<html><body><h1>节点-${topicId}</h1></body></html>`,
      );
    }
    await fse.outputJson(path.join(userDir, "nodes", subjectId, "node.json"), {
      _version: CURRENT_DATA_VERSION,
      id: subjectId,
      label: `学科-${subjectId}`,
      status: "unvisited",
      children: topicIds,
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: ["intro.html"],
      guidance: null,
      primary_html_file: "intro.html",
      link_target: null,
    });
    await fse.outputFile(
      path.join(userDir, "nodes", subjectId, "intro.html"),
      `<html><body><h1>节点-${subjectId}</h1></body></html>`,
    );
    children.push({ id: subjectId, label: `学科-${subjectId}`, ref: `nodes/${subjectId}/node.json` });
  }
  await fse.outputJson(
    path.join(userDir, "map.json"),
    {
      _version: CURRENT_DATA_VERSION,
      _migration_failed: false,
      id: "root",
      label: "大数学",
      children,
    },
    { spaces: 2 },
  );

  const { migrateUserLayout, LEGACY_MAP_ID } = await import(
    "../../../services/knowledge-maps/layout-migration.js"
  );
  const migrated = await migrateUserLayout({ dataRoot: root, userId });
  if (!migrated.migrated) {
    throw new Error(`perf-split 种子迁移未完成：status=${JSON.stringify(migrated.status)}`);
  }
  const layout = resolveLayout(root);
  const space = resolveDataSpace(layout, userId);
  await registerMap(layout, userId, { name: "拆出专题", requestedId: FIXTURE_MAP_B });

  const { ensureTransferHandlers } = await import(
    "../../../services/map-transfer/transfer-service.js"
  );
  const { createOperationPreview, confirmOperationPreview } = await import(
    "../../../services/knowledge-maps/preview-service.js"
  );
  ensureTransferHandlers();
  const { preview, operation } = await createOperationPreview(layout, userId, {
    type: "copy",
    source_map_id: LEGACY_MAP_ID,
    target_map_id: FIXTURE_MAP_B,
    parent_id: "root",
    input: { roots: [subjectIds[0]] },
  });
  const confirmed = await confirmOperationPreview(layout, userId, operation.operation_id, {
    preview_token: preview.preview_token,
  });
  if (confirmed.status !== "completed") {
    throw new Error(`perf-split 种子复制未完成：${confirmed.status}`);
  }

  const countNodes = async (mapId: string): Promise<number> =>
    (await fse.readdir(path.join(space.mapDirOf(mapId), "nodes"))).length;
  const nodeCountB = await countNodes(FIXTURE_MAP_B);
  if (nodeCountB < 200) {
    throw new Error(`perf-split 种子 B 节点不足 200：${nodeCountB}`);
  }
  return {
    userId,
    spaceRoot: space.spaceRoot,
    compatMapId: LEGACY_MAP_ID,
    mapB: FIXTURE_MAP_B,
    nodeCountA: await countNodes(LEGACY_MAP_ID),
    nodeCountB,
    splitRootId: subjectIds[0],
  };
}
