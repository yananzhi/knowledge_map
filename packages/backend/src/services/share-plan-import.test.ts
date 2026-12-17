import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import archiver from "archiver";
import AdmZip from "adm-zip";
import { Writable } from "node:stream";
import { MapService } from "./map-service.js";
import { ShareService } from "./share-service.js";
import { LearningPlanService } from "./learning-plan-service.js";
import { CURRENT_DATA_VERSION, NODE_ID_RE, PlanImportPreviewSchema, PlanForkResultSchema } from "@knowledge-world/shared";
import { CURRENT_FORMAT_VERSION } from "./share-migrators.js";
import type { LearningPlan } from "@knowledge-world/shared";

/**
 * 计划导入服务层正交用例 P/V/I 组（子任务 1）。
 * 用例矩阵见 plan/tmp/2026-09-26-plan-import-backend-orthogonal.md §3.1/§3.2/§3.4/§3.5。
 *
 * 全部进程内临时目录 + 前后清理；时钟注入 ⇒ 可重复。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-share-plan-import");
const USER = "user1";
const NOW = "2026-09-26T00:00:00.000Z";

let mapService: MapService;
let planService: LearningPlanService;
let shareService: ShareService;

beforeEach(async () => {
  await removeDirWithRetry(TEST_DIR);
  mapService = new MapService(TEST_DIR);
  await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
  planService = new LearningPlanService(new MapService(TEST_DIR), { nowFn: () => NOW });
  shareService = new ShareService(new MapService(TEST_DIR), { nowFn: () => NOW });
});

afterEach(async () => {
  await removeDirWithRetry(TEST_DIR);
});

// ---------------------------------------------------------------------------
// 测试夹具
// ---------------------------------------------------------------------------

function nodeJson(id: string, label: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id, label, status: "unvisited", children: [], relations: [], tags: [],
    level: "general", node_type: "knowledge", html_files: [], ...extra,
  });
}

/** 标准计划：前置→page-a，概念 c1→page-b，c1 的任务→page-c，应用→page-b（重复） */
function standardPlan(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    _version: 1,
    id: "plan-src",
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    overview: { purpose: "测量", status: "pending" },
    prerequisites: [{ id: "pre-1", concept: "直角三角形", node_id: "page-a", ref: null, probe_type: "chat", status: "pending" }],
    concepts: [
      {
        id: "c1", parent_id: null, concept: "勾股定理", mastery: "unknown",
        is_prerequisite: false, depends_on: [], status: "pending", node_id: "page-b",
        tasks: [{ task_type: "intro", target_concept: "勾股定理", status: "pending", node_id: "page-c" }],
      },
    ],
    applications: [{ id: "app-1", title: "实际测量", involves: [], status: "pending", node_id: "page-b" }],
    extensions: [],
    ...overrides,
  };
}

interface ZipSpec {
  manifest?: unknown;
  planJson?: string;
  /** 路径 → 内容（相对包根，如 `nodes/page-a/node.json`） */
  files?: Record<string, string>;
  omitManifest?: boolean;
}

/** 手工构造计划包 ZIP */
async function buildPlanZip(spec: ZipSpec): Promise<Buffer> {
  const kind = (spec.manifest as { kind?: string } | undefined)?.kind ?? "plan";
  const manifest = spec.manifest ?? {
    format_version: CURRENT_FORMAT_VERSION,
    data_version: CURRENT_DATA_VERSION,
    root_id: "plan:plan-src",
    kind,
    plan_id: "plan-src",
    ...(kind === "plan-with-pages" ? { page_ids: ["page-a", "page-b", "page-c"] } : {}),
    exported_at: NOW,
  };

  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) { chunks.push(chunk); cb(); },
  });
  archive.pipe(sink);
  if (!spec.omitManifest) {
    archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  }
  if (spec.planJson !== undefined) {
    archive.append(spec.planJson, { name: "plan.json" });
  }
  for (const [name, content] of Object.entries(spec.files ?? {})) {
    archive.append(content, { name });
  }
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

/** 完整的含页面计划包：page-a / page-b 带 html，page-c 只有结构 */
async function fullPlanWithPagesZip(extraManifest: Record<string, unknown> = {}): Promise<Buffer> {
  return buildPlanZip({
    manifest: {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      root_id: "plan:plan-src",
      kind: "plan-with-pages",
      plan_id: "plan-src",
      page_ids: ["page-a", "page-b", "page-c"],
      exported_at: NOW,
      ...extraManifest,
    },
    planJson: JSON.stringify(standardPlan(), null, 2),
    files: {
      "nodes/page-a/node.json": nodeJson("page-a", "直角三角形"),
      "nodes/page-a/a.html": "<h1>A</h1><a href=\"/api/pages/user1/page-b/\">b</a>",
      "nodes/page-b/node.json": nodeJson("page-b", "勾股定理"),
      "nodes/page-b/b.html": "<h1>B</h1>",
      "nodes/page-c/node.json": nodeJson("page-c", "勾股定理介绍"),
    },
  });
}

async function addPage(id: string, label: string): Promise<void> {
  await mapService.addNode(USER, "math", {
    id, label, parent: "math", children: [], status: "unvisited",
    relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
  });
  await mapService.addHtmlFile(USER, id, `${id}.html`, `<h1>${label}</h1>`);
}

async function readPlan(id: string): Promise<LearningPlan | null> {
  return planService.getPlan(USER, id);
}

// ---------------------------------------------------------------------------
// P：解析
// ---------------------------------------------------------------------------

describe("parsePlanPackage 解析（P01–P12）", () => {
  it("P01 kind=plan：解析出计划全量且零节点", async () => {
    const zip = await buildPlanZip({ planJson: JSON.stringify(standardPlan(), null, 2) });
    const pkg = await shareService.parsePlanPackage(zip);

    assert.equal(pkg.manifest.kind, "plan");
    assert.equal(pkg.plan.id, "plan-src");
    assert.equal(pkg.plan.concepts.length, 1);
    assert.equal(pkg.nodes.size, 0);
  });

  it("P02 kind=plan-with-pages：节点与 page_ids 都在", async () => {
    const pkg = await shareService.parsePlanPackage(await fullPlanWithPagesZip());

    assert.equal(pkg.manifest.kind, "plan-with-pages");
    assert.deepEqual(pkg.manifest.page_ids, ["page-a", "page-b", "page-c"]);
    assert.equal(pkg.nodes.size, 3);
    assert.equal(pkg.nodes.get("page-a")!.htmlFiles.get("a.html"), "<h1>A</h1><a href=\"/api/pages/user1/page-b/\">b</a>");
  });

  it("P03 子树包仍走 parsePackage 且仍要求至少一个节点（零回归）", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "math", exported_at: NOW,
      },
      files: {},
    });
    await assert.rejects(() => shareService.parsePackage(zip), /contains no nodes/);
  });

  it("P04 缺 manifest.json → 可读错误", async () => {
    const zip = await buildPlanZip({ omitManifest: true, planJson: "{}" });
    await assert.rejects(() => shareService.parsePlanPackage(zip), /missing manifest\.json/);
  });

  it("P05 缺 plan.json → 中文可读错误", async () => {
    const zip = await buildPlanZip({});
    await assert.rejects(() => shareService.parsePlanPackage(zip), /缺少 plan\.json/);
  });

  it("P06 plan.json 坏 JSON → 中文可读错误", async () => {
    const zip = await buildPlanZip({ planJson: "{ not json" });
    await assert.rejects(() => shareService.parsePlanPackage(zip), /不是合法 JSON/);
  });

  it("P07 plan.json 缺关键字段（无 goal）→ schema 拒绝且点名字段", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify({ id: "p", goal_concept: "x", status: "active" }),
    });
    await assert.rejects(() => shareService.parsePlanPackage(zip), /goal/);
  });

  it("P08 未来 format_version → 拒绝（路由转中文升级提示）", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION + 1, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan", plan_id: "plan-src", exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
    });
    await assert.rejects(() => shareService.parsePlanPackage(zip), /upgrade required/);
  });

  it("P09 未来 data_version → 服务层英文原文（中文只在路由 classifier 统一转）", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION + 1,
        root_id: "plan:plan-src", kind: "plan", plan_id: "plan-src", exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
    });
    await assert.rejects(() => shareService.parsePlanPackage(zip), /upgrade required/);
  });

  it("C32 plan.json 未来 _version → 服务层英文原文拒绝（计划版本门）", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify({ ...standardPlan(), _version: 99 }),
    });
    await assert.rejects(() => shareService.parsePlanPackage(zip), /upgrade required/);
  });

  it("P10 kind=plan-with-pages 但包里没有节点 → 有效类型降级为 plan", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: [], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
    });
    const pkg = await shareService.parsePlanPackage(zip);
    assert.equal(pkg.manifest.kind, "plan-with-pages", "清单原文不动");
    assert.equal((await shareService.previewPlanImport(USER, zip)).kind, "plan", "有效类型降级");
  });

  it("P11 包内多余目录（非白名单顶层文件/多层目录）被忽略且不报错", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify(standardPlan()),
      files: {
        "viz/chart.json": "{}",
        "nodes/page-a/node.json": nodeJson("page-a", "A"),
        "nodes/page-a/archive/old.html": "<p>old</p>",
        "nodes/page-a/notes.md": "hello",
      },
    });
    const pkg = await shareService.parsePlanPackage(zip);
    assert.equal(pkg.nodes.size, 1);
    assert.equal(pkg.nodes.get("page-a")!.htmlFiles.size, 0, "多层目录/非白名单文件都不算页面");
  });

  it("P12 page_ids 声明了包内不存在的 id → 以实际包内节点为准", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: ["page-a", "ghost-page"], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
      files: { "nodes/page-a/node.json": nodeJson("page-a", "A") },
    });
    const preview = await shareService.previewPlanImport(USER, zip);
    assert.equal(preview.node_count, 1, "只算实际存在的");
    assert.equal(preview.proposed_id_map["ghost-page"], undefined);
  });
});

// ---------------------------------------------------------------------------
// V：预览（只读）
// ---------------------------------------------------------------------------

describe("previewPlanImport 预览（V13–V20）", () => {
  it("V13 kind=plan 的预览字段齐全", async () => {
    const zip = await buildPlanZip({ planJson: JSON.stringify(standardPlan()) });
    const preview = await shareService.previewPlanImport(USER, zip);

    assert.equal(preview.kind, "plan");
    assert.equal(preview.node_count, 0);
    assert.equal(preview.html_count, 0);
    assert.equal(preview.plan_goal, "学习勾股定理");
    assert.equal(preview.plan_status, "active");
    assert.equal(preview.plan_concept_count, 1);
    assert.equal(preview.root_label, "勾股定理");
  });

  it("V14 plan-with-pages 的节点数与 html 数", async () => {
    const preview = await shareService.previewPlanImport(USER, await fullPlanWithPagesZip());

    assert.equal(preview.kind, "plan-with-pages");
    assert.equal(preview.node_count, 3);
    assert.equal(preview.html_count, 2);
    assert.equal(preview.root_id, "plan-plan-src", "中文概念名 sanitize 后为空 ⇒ 回退 plan-{编号前8}");
  });

  it("V15 无同名进行中计划 → plan_id_action=reuse-id", async () => {
    const preview = await shareService.previewPlanImport(USER, await fullPlanWithPagesZip());
    assert.equal(preview.plan_id_action, "reuse-id");
  });

  it("V16 同 goal 进行中 → plan_id_action=new-id", async () => {
    await planService.createPlan(USER, {
      goal: "学习勾股定理", goal_concept: "勾股定理",
      overview: { purpose: "", status: "pending" },
      prerequisites: [], concepts: [], applications: [],
    });
    const preview = await shareService.previewPlanImport(USER, await fullPlanWithPagesZip());
    assert.equal(preview.plan_id_action, "new-id");
  });

  it("V17 id 相撞但 goal 不同 → 同样 new-id", async () => {
    await planService.createPlan(USER, {
      goal: "完全不同的主题", goal_concept: "别的",
      overview: { purpose: "", status: "pending" },
      prerequisites: [], concepts: [], applications: [],
      status: "probing",
    });
    // 再直接把盘上 id 改成包里的 id，制造"id 撞但 goal 不同"
    const file = path.join(TEST_DIR, USER, "learning-plan.json");
    const data = await fse.readJson(file);
    data.plans[0].id = "plan-src";
    await fse.writeJson(file, data, { spaces: 2 });

    const preview = await shareService.previewPlanImport(USER, await fullPlanWithPagesZip());
    assert.equal(preview.plan_id_action, "new-id");
  });

  it("V18 预览不写盘：地图与计划文件字节不变", async () => {
    await addPage("existing", "已有节点");
    await planService.createPlan(USER, {
      goal: "已有计划", goal_concept: "已有",
      overview: { purpose: "", status: "pending" },
      prerequisites: [], concepts: [], applications: [],
    });
    const mapFile = path.join(TEST_DIR, USER, "map.json");
    const planFile = path.join(TEST_DIR, USER, "learning-plan.json");
    const beforeMap = await fse.readFile(mapFile, "utf-8");
    const beforePlan = await fse.readFile(planFile, "utf-8");
    const nodesBefore = await fse.readdir(path.join(TEST_DIR, USER, "nodes"));

    await shareService.previewPlanImport(USER, await fullPlanWithPagesZip());

    assert.equal(await fse.readFile(mapFile, "utf-8"), beforeMap, "map.json 不得被预览改动");
    assert.equal(await fse.readFile(planFile, "utf-8"), beforePlan, "learning-plan.json 不得被预览改动");
    assert.deepEqual(await fse.readdir(path.join(TEST_DIR, USER, "nodes")), nodesBefore, "不得新建节点目录");
  });

  it("V19 页面编号冲突 → conflicts 与 proposed_id_map 给出改名", async () => {
    await addPage("page-a", "已占用");
    const preview = await shareService.previewPlanImport(USER, await fullPlanWithPagesZip());

    assert.ok(preview.conflicts.includes("page-a"));
    assert.equal(preview.proposed_id_map["page-a"], "page-a-n2");
    assert.equal(preview.proposed_id_map["page-b"], "page-b");
  });

  it("V20 root_label 用 goal_concept 且超长截断", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify(standardPlan({ goal_concept: "概".repeat(40) })),
    });
    const preview = await shareService.previewPlanImport(USER, zip);
    assert.equal(preview.root_label.length, 31);
    assert.ok(preview.root_label.endsWith("…"));
  });
});

// ---------------------------------------------------------------------------
// I：导入写入
// ---------------------------------------------------------------------------

describe("importPlanPackage 写入（I30–I42）", () => {
  it("I30 挂到根：容器进 map.children，children 顺序 = 计划顺序", async () => {
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");

    assert.equal(result.kind, "plan-with-pages");
    assert.equal(result.container_id, "plan-plan-src");
    assert.deepEqual(result.root_labels, ["勾股定理"]);
    assert.equal(result.imported_count, 4, "容器 + 3 个页面");

    const map = await mapService.readMap(USER);
    assert.ok(map.children.some((c) => c.id === "plan-plan-src"), "容器应挂在根下");

    const container = await mapService.readNode(USER, "plan-plan-src");
    assert.deepEqual(container.children, ["page-a", "page-b", "page-c"]);
    assert.equal(container.parent, undefined, "根下的容器没有 parent");
    assert.equal(container.label, "勾股定理");
    assert.equal(container.status, "unvisited");
  });

  it("I31 挂到已存在的知识节点 → 父 children 追加容器", async () => {
    await addPage("math-branch", "数学分支");
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "math-branch");

    const parent = await mapService.readNode(USER, "math-branch");
    assert.ok(parent.children.includes(result.container_id!));
    const container = await mapService.readNode(USER, result.container_id!);
    assert.equal(container.parent, "math-branch");
    const map = await mapService.readMap(USER);
    assert.ok(!map.children.some((c) => c.id === result.container_id), "不该同时挂到根");
  });

  it("I32 父不存在 → 回退根并告知", async () => {
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "no-such-parent");

    assert.equal(result.parent_fallback, true);
    const map = await mapService.readMap(USER);
    assert.ok(map.children.some((c) => c.id === result.container_id));
  });

  it("I33 逐页：parent=容器、status=unvisited、node.json 落盘", async () => {
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");
    const containerId = result.container_id!;

    for (const pageId of ["page-a", "page-b", "page-c"]) {
      const node = await mapService.readNode(USER, pageId);
      assert.equal(node.parent, containerId, `${pageId} 应挂在容器下`);
      assert.equal(node.status, "unvisited");
      assert.ok(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", pageId, "node.json")));
    }
  });

  it("I34 HTML 落盘且页面内链接改成导入方 user + 新 id", async () => {
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");
    assert.equal(result.html_count, 2);

    const html = await fse.readFile(path.join(TEST_DIR, USER, "nodes", "page-a", "a.html"), "utf-8");
    assert.match(html, /\/api\/pages\/user1\/page-b\//, "链接应指向导入方 user 与新 id");
  });

  it("I35 HTML 里指向包外节点的链接保持不动", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: ["page-a"], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
      files: {
        "nodes/page-a/node.json": nodeJson("page-a", "A"),
        "nodes/page-a/a.html": "<a href=\"/api/pages/alice/outside-node/\">x</a><a href=\"/api/pages/alice/page-a/\">self</a>",
      },
    });
    await shareService.importPlanPackage(USER, zip, "root");

    const html = await fse.readFile(path.join(TEST_DIR, USER, "nodes", "page-a", "a.html"), "utf-8");
    assert.match(html, /\/api\/pages\/alice\/outside-node\//, "包外链接不得被改写");
    assert.match(html, /\/api\/pages\/user1\/page-a\//, "包内自链接改成导入方");
  });

  it("I36 extra json（wrongbook.json）不随计划包导入（F06）", async () => {
    const wrongbook = JSON.stringify({
      parent_node_id: "page-a",
      entries: [{ source_exam_nodes: ["page-b"], wrong_records: [{ exam_node_id: "page-c" }] }],
    });
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: ["page-a", "page-b", "page-c"], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
      files: {
        "nodes/page-a/node.json": nodeJson("page-a", "A"),
        "nodes/page-a/wrongbook.json": wrongbook,
        "nodes/page-b/node.json": nodeJson("page-b", "B"),
        "nodes/page-c/node.json": nodeJson("page-c", "C"),
      },
    });
    await shareService.importPlanPackage(USER, zip, "root");

    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "page-a", "wrongbook.json")),
      false,
      "wrongbook.json must not be written by plan package import",
    );
  });

  it("I38 包内编号互撞 → 逐个后缀且全过 NODE_ID_RE；容器与页面不互撞", async () => {
    // 包里有 "Page A"（大写+空格）与 "page-a" 两个 id，sanitize 后都会变成 page-a
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: ["Page A", "page-a"], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
      files: {
        "nodes/Page A/node.json": nodeJson("Page A", "A"),
        "nodes/page-a/node.json": nodeJson("page-a", "a"),
      },
    });
    const result = await shareService.importPlanPackage(USER, zip, "root");

    const resolved = Object.values(result.id_map);
    assert.equal(new Set(resolved).size, resolved.length, "解析后的编号必须互不相同");
    for (const id of resolved) {
      assert.match(id, /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/, `${id} 应满足 NODE_ID_RE`);
    }
    assert.ok(!resolved.includes(result.container_id!), "容器编号不得与页面相同");
  });

  it("I39 id_prefix 拼出非法编号 → 被 sanitize 救回成合法编号（不拒绝，但必须条条合法且不互撞）", async () => {
    const zip = await fullPlanWithPagesZip();
    const result = await shareService.importPlanPackage(USER, zip, "root", { id_prefix: "9" });

    const resolved = Object.values(result.id_map);
    for (const id of resolved) {
      assert.match(id, /^[a-z][a-z0-9]*(-[a-z][a-z0-9]*)*$/, `${id} 应满足 NODE_ID_RE`);
    }
    assert.equal(new Set(resolved).size, resolved.length);
  });

  it("I39b 包内编号 sanitize 后为空 → 抛中文「不符合格式要求」提示", async () => {
    // "!!!" 过 sanitize 之后是空串，无法救回 ⇒ 走最终校验的 fail-fast 分支
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: ["!!!"], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
      files: { "nodes/!!!/node.json": nodeJson("!!!", "坏编号") },
    });
    await assert.rejects(
      () => shareService.importPlanPackage(USER, zip, "root"),
      /不符合格式要求/,
    );
  });

  it("I40 同 goal 进行中 → 计划新建编号 + goal 后缀，页面仍照常导入", async () => {
    await planService.createPlan(USER, {
      goal: "学习勾股定理", goal_concept: "勾股定理",
      overview: { purpose: "", status: "pending" },
      prerequisites: [], concepts: [], applications: [],
    });

    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");

    assert.notEqual(result.plan_id, "plan-src");
    assert.match(result.plan_id!, /-import-/);
    // 固定时钟：ShareService nowFn 已透传给内部 LearningPlanService（I55），此处断言注入时间 09-26，跨天稳定。
    assert.match(result.plan_goal!, /（导入09-26）/);
    assert.ok(await readPlan("plan-src") === null || (await readPlan("plan-src"))!.goal !== "学习勾股定理", "原计划不被覆盖");
    assert.ok(await readPlan(result.plan_id!));
  });

  it("I41 depends_on 成环/悬空 → 落盘计划已剔边（sanitizeConcepts 生效）", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify(standardPlan({
        concepts: [
          { id: "c1", parent_id: null, concept: "A", mastery: "unknown", is_prerequisite: false, depends_on: ["c2"], status: "pending", tasks: [], node_id: "page-a" },
          { id: "c2", parent_id: null, concept: "B", mastery: "unknown", is_prerequisite: false, depends_on: ["c1"], status: "pending", tasks: [] },
          { id: "c3", parent_id: null, concept: "C", mastery: "unknown", is_prerequisite: false, depends_on: ["ghost"], status: "pending", tasks: [] },
        ],
      })),
    });
    const result = await shareService.importPlanPackage(USER, zip, "root");
    const stored = await readPlan(result.plan_id!);

    assert.ok(stored);
    const deps = stored!.concepts.flatMap((c) => c.depends_on);
    assert.ok(!deps.includes("ghost"), "悬空依赖应被剔除");
    const c1 = stored!.concepts.find((c) => c.id === "c1")!;
    const c2 = stored!.concepts.find((c) => c.id === "c2")!;
    assert.ok(!(c1.depends_on.includes("c2") && c2.depends_on.includes("c1")), "成环边应被剔除");
  });

  it("I42 relates_to 悬空 → 被过滤", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify(standardPlan({
        extensions: [{
          id: "e1", title: "外接圆", kind: "variant", why: "w",
          relates_to: ["c1", "ghost"], outside: [], status: "pending",
        }],
      })),
    });
    const result = await shareService.importPlanPackage(USER, zip, "root");
    const stored = await readPlan(result.plan_id!);

    assert.deepEqual(stored!.extensions[0]!.relates_to, ["c1"]);
  });
});

describe("importPlanPackage 边界（I43–I48）", () => {
  it("I43 目标计划文件损坏 → 备份 .corrupt-* 后插入成功", async () => {
    const planFile = path.join(TEST_DIR, USER, "learning-plan.json");
    await fse.writeFile(planFile, "{ broken ", "utf-8");

    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");

    assert.ok(await readPlan(result.plan_id!), "损坏后仍应插入成功");
    const entries = await fse.readdir(path.join(TEST_DIR, USER));
    assert.ok(entries.some((f) => f.startsWith("learning-plan.json.corrupt-")), "损坏内容应被备份");
  });

  it("I44 终态 completed 原样保留（不走 createPlan 的拒绝逻辑）", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify(standardPlan({ status: "completed" })),
    });
    const result = await shareService.importPlanPackage(USER, zip, "root");

    assert.equal((await readPlan(result.plan_id!))!.status, "completed");
  });

  it("I44b 纯计划包（无页面）导入：计划入库，所有链接变纯文本", async () => {
    const zip = await buildPlanZip({ planJson: JSON.stringify(standardPlan()) });
    const result = await shareService.importPlanPackage(USER, zip, "root");

    assert.equal(result.kind, "plan");
    assert.equal(result.dead_links, 4, "5 处里带 node_id 的条目共 4 条（application 与 concept 同指 page-b，按条目计）");
    const stored = await readPlan(result.plan_id!);
    assert.equal(stored!.prerequisites[0]!.node_id, undefined);
    assert.equal(stored!.concepts[0]!.node_id, undefined);
    assert.equal(stored!.concepts[0]!.tasks[0]!.node_id, undefined);
    assert.equal(stored!.applications[0]!.node_id, undefined);
  });

  it("I45 两阶段部分成功：计划写入失败时错误诚实说明「页面已导入」，容器仍在", async () => {
    const failing = new ShareService(new MapService(TEST_DIR), {
      nowFn: () => NOW,
      learningPlanService: {
        getPlan: async () => null,
        readAllPlans: async () => [],
        importPlan: async () => { throw new Error("disk full"); },
      },
    });

    const zip = await fullPlanWithPagesZip();
    await assert.rejects(
      () => failing.importPlanPackage(USER, zip, "root"),
      (err: Error) => {
        assert.match(err.message, /页面已导入/);
        assert.match(err.message, /disk full/);
        assert.match(err.message, /纯计划包/);
        return true;
      },
    );

    // 页面确实留下了（不做跨文件事务，如实告知而非假装回滚）
    assert.ok(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "page-a", "node.json")));
    const container = await mapService.readNode(USER, "plan-plan-src");
    assert.equal(container.children.length, 3);
  });

  it("I47 删除导入的容器 → 计划 5 处链接全清（变纯文本）", async () => {
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");
    const stored = await readPlan(result.plan_id!);
    assert.equal(stored!.prerequisites[0]!.node_id, "page-a", "导入后链接应指向新页面");

    await planService.detachNodesFromPlans(USER, Object.values(result.id_map));

    const after = await readPlan(result.plan_id!);
    assert.equal(after!.prerequisites[0]!.node_id, undefined);
    assert.equal(after!.concepts[0]!.node_id, undefined);
    assert.equal(after!.concepts[0]!.tasks[0]!.node_id, undefined);
    assert.equal(after!.applications[0]!.node_id, undefined);
    assert.equal(after!.extensions.length, 0);
  });

  it("I48 重复导入同一包 → 容器/页面/计划三者各自再后缀新建，不覆盖", async () => {
    const zip = await fullPlanWithPagesZip();
    const first = await shareService.importPlanPackage(USER, zip, "root");
    const second = await shareService.importPlanPackage(USER, zip, "root");

    assert.notEqual(first.container_id, second.container_id);
    assert.notEqual(first.plan_id, second.plan_id);
    assert.notEqual(first.id_map["page-a"], second.id_map["page-a"]);

    const map = await mapService.readMap(USER);
    assert.equal(map.children.filter((c) => c.id.startsWith("plan-plan-src")).length, 2);
  });
});

describe("importPlanPackage 评审回归（I45b/I48b/I49–I52）", () => {
  it("I48b 同一天导入同一包 3 次 → 三个计划编号互不相同（回归：派生编号撞车产生重复 id）", async () => {
    const zip = await fullPlanWithPagesZip();
    await shareService.importPlanPackage(USER, zip, "root");
    await shareService.importPlanPackage(USER, zip, "root");
    await shareService.importPlanPackage(USER, zip, "root");

    const ids = (await planService.readAllPlans(USER)).map((p) => p.id);
    assert.equal(new Set(ids).size, ids.length, `落盘计划编号必须唯一，实际 ${JSON.stringify(ids)}`);
    assert.equal(ids.length, 3);
  });

  it("I45b 阶段二失败也要推 revision（页面已落盘，不能瞒着轮询客户端）", async () => {
    const before = mapService.getRevision(USER);
    const failing = new ShareService(mapService, {
      nowFn: () => NOW,
      learningPlanService: {
        getPlan: async () => null,
        readAllPlans: async () => [],
        importPlan: async () => { throw new Error("disk full"); },
      },
    });

    const zip = await fullPlanWithPagesZip();
    await assert.rejects(() => failing.importPlanPackage(USER, zip, "root"), /页面已导入/);

    assert.ok(mapService.getRevision(USER) > before, "页面已落盘，revision 应递增");
  });

  it("I49 node.json 的 id 与 ZIP 目录名不一致 → 按目录名（id_map 键）落盘，容器 children 不悬空", async () => {
    const zip = await buildPlanZip({
      manifest: {
        format_version: CURRENT_FORMAT_VERSION, data_version: CURRENT_DATA_VERSION,
        root_id: "plan:plan-src", kind: "plan-with-pages", plan_id: "plan-src",
        page_ids: ["page-a"], exported_at: NOW,
      },
      planJson: JSON.stringify(standardPlan()),
      files: {
        // 目录是 page-a，但 node.json 自称 node-inner（手工/损坏包）
        "nodes/page-a/node.json": nodeJson("node-inner", "内在"),
        "nodes/page-a/a.html": "<h1>A</h1>",
      },
    });

    const result = await shareService.importPlanPackage(USER, zip, "root");

    const container = await mapService.readNode(USER, result.container_id!);
    assert.deepEqual(container.children, ["page-a"], "容器 children 应指向目录名对应的最终 id");
    for (const childId of container.children) {
      assert.ok(
        await fse.pathExists(path.join(TEST_DIR, USER, "nodes", childId, "node.json")),
        `${childId} 应有 node.json 落盘`,
      );
    }
    const page = await mapService.readNode(USER, "page-a");
    assert.equal(page.parent, result.container_id);
    assert.equal(page.id, "page-a");
  });

  it("I50 空 goal_concept 的包 → 容器回退 plan-{前8}，导入成功且链接变纯文本", async () => {
    const zip = await buildPlanZip({
      planJson: JSON.stringify(standardPlan({ goal_concept: "", goal: "学习勾股定理" })),
    });

    const result = await shareService.importPlanPackage(USER, zip, "root");

    assert.equal(result.kind, "plan");
    assert.equal(result.container_id, "plan-plan-src");
    assert.ok(NODE_ID_RE.test(result.container_id!));
    const stored = await readPlan(result.plan_id!);
    assert.ok(stored);
    assert.equal(stored!.goal_concept, "");
    assert.equal(stored!.prerequisites[0]!.node_id, undefined);
  });

  it("I51 并发导入同一包 → 两次的容器/页面/计划编号互不相同，计划文件无重复 id", async () => {
    const zip = await fullPlanWithPagesZip();
    const [a, b] = await Promise.all([
      shareService.importPlanPackage(USER, zip, "root"),
      shareService.importPlanPackage(USER, zip, "root"),
    ]);

    assert.notEqual(a.container_id, b.container_id);
    assert.notEqual(a.plan_id, b.plan_id);
    assert.notEqual(a.id_map["page-a"], b.id_map["page-a"]);

    const ids = (await planService.readAllPlans(USER)).map((p) => p.id);
    assert.equal(ids.length, 2);
    assert.equal(new Set(ids).size, 2, `并发导入不得产生重复计划 id：${JSON.stringify(ids)}`);

    const map = await mapService.readMap(USER);
    assert.equal(map.children.filter((c) => c.id.startsWith("plan-plan-src")).length, 2);
  });

  it("I52 有 html 的页面导入后 primary_html_file 已回填（V14 顺序：先写文件再回填）", async () => {
    await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");

    const raw = await fse.readJson(path.join(TEST_DIR, USER, "nodes", "page-a", "node.json"));
    assert.equal(raw.primary_html_file, "a.html", "导入旧包后应冻结展示页为派生主文件");
  });

  it("I53 预览/导入结果满足共享契约 schema（防手写对象与 schema 漂移）", async () => {
    const zip = await fullPlanWithPagesZip();
    const preview = await shareService.previewPlanImport(USER, zip);
    assert.doesNotThrow(() => PlanImportPreviewSchema.parse(preview), "预览结果应满足 PlanImportPreviewSchema");

    const result = await shareService.importPlanPackage(USER, zip, "root");
    assert.doesNotThrow(() => PlanForkResultSchema.parse(result), "导入结果应满足 PlanForkResultSchema");
  });

  it("I32b 父不存在回退根时容器自身无 parent，不产生悬空 parent 字段", async () => {
    const result = await shareService.importPlanPackage(USER, await fullPlanWithPagesZip(), "ghost-parent");

    assert.equal(result.parent_fallback, true);
    const container = await mapService.readNode(USER, result.container_id!);
    assert.equal(container.parent, undefined, "回退到根的容器不得留着已不存在的 parent");
  });
});

describe("评审回归：预览与时钟一致性（I54–I55）", () => {
  it("I54 previewPlanImport 透传 id_prefix：带前缀预览与带前缀导入编号一致", async () => {
    const zip = await fullPlanWithPagesZip();
    const preview = await shareService.previewPlanImport(USER, zip, { id_prefix: "9" });
    const result = await shareService.importPlanPackage(USER, zip, "root", { id_prefix: "9" });
    assert.deepEqual(result.id_map, preview.proposed_id_map);
  });

  it("I55 ShareService nowFn 透传给计划后缀：固定时钟导入冲突包后缀取注入时间", async () => {
    const fixed = new ShareService(new MapService(TEST_DIR), { nowFn: () => "2026-01-02T00:00:00.000Z" });
    const fixedPlans = new LearningPlanService(new MapService(TEST_DIR), { nowFn: () => "2026-01-02T00:00:00.000Z" });
    await fixedPlans.createPlan(USER, {
      goal: "学习勾股定理", goal_concept: "勾股定理",
      overview: { purpose: "", status: "pending" },
      prerequisites: [], concepts: [], applications: [],
    });
    const result = await fixed.importPlanPackage(USER, await fullPlanWithPagesZip(), "root");
    assert.match(result.plan_goal!, /01-02/);
  });
});

describe("评审回归：预览死链完整性（I56–I57）", () => {
  it("I56 previewPlanImport 返回 dead_links 且与导入一致", async () => {
    // 纯计划包：全部链接变纯文本
    const pureZip = await buildPlanZip({ planJson: JSON.stringify(standardPlan()) });
    const purePreview = await shareService.previewPlanImport(USER, pureZip);
    const pureResult = await shareService.importPlanPackage(USER, pureZip, "root");
    assert.equal(purePreview.dead_links, pureResult.dead_links);
    assert.equal(pureResult.dead_links, 4);
    // 含页全好包：零死链
    const fullZip = await fullPlanWithPagesZip();
    const fullPreview = await shareService.previewPlanImport(USER, fullZip);
    assert.equal(fullPreview.dead_links, 0);
  });

  it("I57 空串 node_id 不计 dead 且不抛", async () => {
    const plan = standardPlan({
      prerequisites: [{ id: "pre-1", concept: "直角三角形", node_id: "", ref: null, probe_type: "chat", status: "pending" }],
      concepts: [
        {
          id: "c1", parent_id: null, concept: "勾股定理", mastery: "unknown",
          is_prerequisite: false, depends_on: [], status: "pending", node_id: "page-a",
          tasks: [],
        },
      ],
      applications: [],
    });
    const zip = await buildPlanZip({ planJson: JSON.stringify(plan) });
    const preview = await shareService.previewPlanImport(USER, zip);
    assert.equal(preview.dead_links, 1);
    const result = await shareService.importPlanPackage(USER, zip, "root");
    assert.equal(result.dead_links, 1);
  });
});

describe("评审回归：阶段一原子性（I58–I59）", () => {
  it("I58 阶段一第二页写失败 → 诚实文案含部分写入且 revision 已推", async () => {
    const rMap = new MapService(TEST_DIR);
    const before = rMap.getRevision(USER);
    const origAddHtml = rMap.addHtmlFiles.bind(rMap);
    let calls = 0;
    rMap.addHtmlFiles = (async (
      u: string,
      nodeId: string,
      files: ReadonlyArray<{ filename: string; content: string | Buffer }>,
      opts?: { allowBindingChange?: boolean },
    ) => {
      calls++;
      if (calls === 2) throw new Error("disk full");
      return origAddHtml(u, nodeId, files, opts);
    }) as typeof rMap.addHtmlFiles;
    const failing = new ShareService(rMap, { nowFn: () => NOW });
    await assert.rejects(
      async () => failing.importPlanPackage(USER, await fullPlanWithPagesZip(), "root"),
      /已部分写入.+1\/3 页/,
    );
    assert.ok(rMap.getRevision(USER) > before, "半截落盘不能瞒着轮询客户端");
  });

  it("I59 挂载前父被删 → 回退根而非 400", async () => {
    const rMap = new MapService(TEST_DIR);
    await rMap.writeNode(USER, {
      id: "victim", label: "V", parent: "math", children: [], status: "unvisited",
      relations: [], tags: [], node_type: "knowledge", level: "general", html_files: [],
    } as never);
    const origRead = rMap.readNode.bind(rMap);
    rMap.readNode = (async (u: string, id: string) => {
      if (id === "victim") throw new Error("ENOENT: no such file or directory");
      return origRead(u, id);
    }) as typeof rMap.readNode;
    const svc = new ShareService(rMap, { nowFn: () => NOW });
    const result = await svc.importPlanPackage(USER, await fullPlanWithPagesZip(), "victim");
    assert.equal(result.parent_fallback, true);
    const container = await rMap.readNode(USER, result.container_id!);
    assert.equal(container.parent, undefined);
  });
});

describe("评审回归：编号上限（I60）", () => {
  it("I60 页面后缀 -n2…-n999 占满 → 中文抛错且不覆盖 -n1000", async () => {
    const rMap = new MapService(TEST_DIR);
    const origFull = rMap.readFullMap.bind(rMap);
    rMap.readFullMap = (async (u: string) => {
      const m = await origFull(u);
      const nodes = { ...m.nodes };
      const template = m.nodes["math"];
      for (let i = 2; i <= 999; i++) nodes[`page-a-n${i}`] = template;
      nodes["page-a"] = template;
      return { ...m, nodes };
    }) as typeof rMap.readFullMap;
    const svc = new ShareService(rMap, { nowFn: () => NOW });
    await assert.rejects(
      async () => svc.importPlanPackage(USER, await fullPlanWithPagesZip(), "root"),
      /占满/,
    );
    await assert.rejects(() => rMap.readNode(USER, "page-a-n1000"));
  });
});
