import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import archiver from "archiver";

import { Writable } from "node:stream";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { CURRENT_FORMAT_VERSION } from "../services/share-migrators.js";

/**
 * 计划包导入端点正交用例（子任务 1 · 路由层）。
 *
 * 覆盖：包类型分派（计划包 / 子树包零回归）、preview 与 import 两个入口、
 * 错误映射（400 中文可读）、以及**写入前的 Git 快照接线**（快照失败必须拒绝写入）。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-share-import-plan-api");
const USER = "user1";
const NOW = "2026-09-26T00:00:00.000Z";

/**
 * 路由模块在加载时就 `new GitStateService(config.dataDir)`，所以要把 dataDir 指到临时目录，
 * 必须在 import shareRoutes **之前**改掉 `config.dataDir` —— 于是这里用动态 import：
 * 先取 config 改值，再加载路由，快照才会落在临时目录里（否则会写进开发数据目录）。
 * （node --test 每个测试文件独立进程，改全局 config 不会污染别的套件。）
 */
const { config } = await import("../config.js");
config.dataDir = TEST_DIR;
const { shareRoutes } = await import("./share.js");

let app: Fastify.FastifyInstance;
let mapService: MapService;
let planService: LearningPlanService;

async function buildZip(manifest: unknown, files: Record<string, string>): Promise<Buffer> {
  const archive = archiver("zip", { zlib: { level: 6 } });
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) { chunks.push(chunk); cb(); },
  });
  archive.pipe(sink);
  archive.append(JSON.stringify(manifest, null, 2), { name: "manifest.json" });
  for (const [name, content] of Object.entries(files)) archive.append(content, { name });
  await archive.finalize();
  await new Promise<void>((resolve) => {
    if (sink.writableEnded) resolve();
    else sink.on("finish", () => resolve());
  });
  return Buffer.concat(chunks);
}

function nodeJson(id: string, label: string): string {
  return JSON.stringify({
    id, label, status: "unvisited", children: [], relations: [], tags: [],
    level: "general", node_type: "knowledge", html_files: [],
  });
}

function srcPlan(): string {
  return JSON.stringify({
    _version: 1,
    id: "plan-src",
    goal: "学习勾股定理",
    goal_concept: "勾股定理",
    status: "active",
    created_at: NOW,
    updated_at: NOW,
    overview: { purpose: "测量", status: "pending" },
    prerequisites: [],
    concepts: [{
      id: "c1", parent_id: null, concept: "勾股定理", mastery: "unknown",
      is_prerequisite: false, depends_on: [], status: "pending", node_id: "page-a",
      tasks: [],
    }],
    applications: [],
    extensions: [],
  });
}

const PLAN_MANIFEST = {
  format_version: CURRENT_FORMAT_VERSION,
  data_version: CURRENT_DATA_VERSION,
  root_id: "plan:plan-src",
  kind: "plan-with-pages",
  plan_id: "plan-src",
  page_ids: ["page-a"],
  exported_at: NOW,
};

async function planZip(): Promise<Buffer> {
  return buildZip(PLAN_MANIFEST, {
    "plan.json": srcPlan(),
    "nodes/page-a/node.json": nodeJson("page-a", "勾股定理"),
    "nodes/page-a/a.html": "<h1>A</h1>",
  });
}

async function subtreeZip(): Promise<Buffer> {
  return buildZip(
    {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      root_id: "algebra",
      exported_at: NOW,
    },
    { "nodes/algebra/node.json": nodeJson("algebra", "代数") },
  );
}

beforeEach(async () => {
  await removeDirWithRetry(TEST_DIR);
  await fse.ensureDir(TEST_DIR);

  app = Fastify();
  app.register(cors, { origin: true });
  app.addContentTypeParser("application/zip", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(shareRoutes);
  await app.ready();

  mapService = new MapService(TEST_DIR);
  await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
  planService = new LearningPlanService(new MapService(TEST_DIR), { nowFn: () => NOW });
});

afterEach(async () => {
  await app.close();
  await removeDirWithRetry(TEST_DIR);
});

function post(url: string, payload: Buffer) {
  return app.inject({
    method: "POST",
    url,
    headers: { "content-type": "application/zip" },
    payload,
  });
}

describe("POST /api/share/:userId/preview 计划包分派", () => {
  it("计划包 → 返回带 kind 的计划预览（不写盘）", async () => {
    const planFile = path.join(TEST_DIR, USER, "learning-plan.json");
    const mapFile = path.join(TEST_DIR, USER, "map.json");
    const beforeMap = await fse.readFile(mapFile, "utf-8");

    const res = await post(`/api/share/${USER}/preview`, await planZip());

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.kind, "plan-with-pages");
    assert.equal(body.plan_goal, "学习勾股定理");
    assert.equal(body.node_count, 1);
    assert.equal(body.html_count, 1);
    assert.equal(body.plan_id_action, "reuse-id");
    assert.equal(await fse.readFile(mapFile, "utf-8"), beforeMap, "预览不得写盘");
    assert.equal(await fse.pathExists(planFile), false, "预览不得建计划文件");
  });

  it("子树包仍走老路（零回归）：返回不带计划字段的既有预览", async () => {
    const res = await post(`/api/share/${USER}/preview`, await subtreeZip());

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.root_label, "代数");
    assert.equal(body.kind, undefined, "子树预览不该凭空多出 kind 字段");
    assert.equal(body.plan_goal, undefined);
  });

  it("坏包（缺 manifest）→ 400 可读错误", async () => {
    const zip = await buildZip({}, {});
    // buildZip 总会写 manifest；这里直接给一段非 zip 内容
    const res = await post(`/api/share/${USER}/preview`, Buffer.from("not a zip"));
    assert.equal(res.statusCode, 400);
    assert.ok(res.json().error.length > 0);

    const res2 = await post(`/api/share/${USER}/preview`, zip);
    assert.equal(res2.statusCode, 400);
    assert.match(res2.json().error, /root_id|exported_at|Required/i);
  });

  it("缺 plan.json → 400 中文错误", async () => {
    const zip = await buildZip(PLAN_MANIFEST, { "nodes/page-a/node.json": nodeJson("page-a", "A") });
    const res = await post(`/api/share/${USER}/preview`, zip);
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /缺少 plan\.json/);
  });

  it("未来 format_version → 400（路由把 upgrade required 转成中文升级提示）", async () => {
    const bad = { ...PLAN_MANIFEST, format_version: CURRENT_FORMAT_VERSION + 1 };
    const zip = await buildZip(bad, {
      "plan.json": srcPlan(),
      "nodes/page-a/node.json": nodeJson("page-a", "A"),
    });
    const res = await post(`/api/share/${USER}/preview`, zip);
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /请升级应用/);
  });

  it("空 body → 400", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/share/${USER}/preview`,
      headers: { "content-type": "application/zip" },
      payload: Buffer.alloc(0),
    });
    assert.equal(res.statusCode, 400);
  });

  it("R30 plan.json schema 失败 → 400 中文可读错误并点名字段（不甩 zod JSON）", async () => {
    const zip = await buildZip(PLAN_MANIFEST, {
      "plan.json": JSON.stringify({ id: "p", goal_concept: "x", status: "active" }),
      "nodes/page-a/node.json": nodeJson("page-a", "A"),
    });

    const res = await post(`/api/share/${USER}/preview`, zip);

    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /^无效计划包：/, "错误应以中文前缀开头");
    assert.match(res.json().error, /goal/, "应点名缺失字段");
    assert.ok(!res.json().error.trimStart().startsWith("["), "不得把 zod issues 原始 JSON 甩给用户");
  });

  it("R31 纯计划包预览带 dead_links 且与导入一致", async () => {
    const pureManifest = {
      format_version: CURRENT_FORMAT_VERSION,
      data_version: CURRENT_DATA_VERSION,
      root_id: "plan:plan-src",
      kind: "plan",
      plan_id: "plan-src",
      exported_at: NOW,
    };
    const zip = await buildZip(pureManifest, { "plan.json": srcPlan() });
    const preview = await post(`/api/share/${USER}/preview`, zip);
    assert.equal(preview.statusCode, 200);
    assert.equal(preview.json().dead_links, 1);
    const done = await post(`/api/share/${USER}/import?parent_id=root`, zip);
    assert.equal(done.statusCode, 200);
    assert.equal(done.json().dead_links, preview.json().dead_links);
  });

  it("R32 非法页面 ID 经路由 → 400 诚实文案且既有数据完好", async () => {
    await mapService.addNode(USER, "math", {
      id: "user-note", label: "用户笔记", parent: "math", children: [], status: "unvisited",
      relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
    });
    const bad = await buildZip(
      { ...PLAN_MANIFEST, page_ids: ["!!!"] },
      {
        "plan.json": srcPlan(),
        "nodes/!!!/node.json": nodeJson("!!!", "坏编号"),
      },
    );
    const res = await post(`/api/share/${USER}/import?parent_id=root`, bad);
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /不符合格式要求/);
    // 回滚/诚实路径不得误伤已提交的用户数据
    assert.equal((await mapService.readNode(USER, "user-note")).label, "用户笔记");
  });
});

describe("POST /api/share/:userId/import 计划包写入", () => {
  it("含页面计划包 → 200，容器 + 页面 + 计划三者齐全，且返回快照字段", async () => {
    const res = await post(`/api/share/${USER}/import?parent_id=root`, await planZip());

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.kind, "plan-with-pages");
    assert.equal(body.container_id, "plan-plan-src");
    assert.ok(body.plan_id);
    assert.equal(body.dead_links, 0);
    assert.equal(body.renamed_pages, 0);
    assert.ok("commit_hash" in body, "导入前快照的返回字段不得缺失");
    assert.ok("post_commit_hash" in body);

    const map = await mapService.readMap(USER);
    assert.ok(map.children.some((c) => c.id === body.container_id));
    const container = await mapService.readNode(USER, body.container_id);
    assert.deepEqual(container.children, ["page-a"]);
    assert.ok(await planService.getPlan(USER, body.plan_id));
  });

  it("纯计划包（无 nodes）→ 200，只有计划没有容器", async () => {
    const zip = await buildZip({ ...PLAN_MANIFEST, kind: "plan", page_ids: undefined }, {
      "plan.json": srcPlan(),
    });
    const res = await post(`/api/share/${USER}/import?parent_id=root`, zip);

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.kind, "plan");
    assert.equal(body.container_id, "plan-plan-src", "纯计划包仍建容器（计划要挂树）");
    assert.equal(body.dead_links, 1, "包内没有页面 ⇒ 概念的 node_id 变纯文本");
    assert.ok(await planService.getPlan(USER, body.plan_id));
  });

  it("plan-with-pages 但包里零节点 → 有效类型降级为 plan（不建空容器页）", async () => {
    const zip = await buildZip({ ...PLAN_MANIFEST, page_ids: [] }, { "plan.json": srcPlan() });
    const res = await post(`/api/share/${USER}/import?parent_id=root`, zip);

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().kind, "plan");
    const container = await mapService.readNode(USER, res.json().container_id);
    assert.deepEqual(container.children, []);
  });

  it("子树包仍走老路（零回归）：parent_id 挂载与 root_labels 语义不变", async () => {
    const res = await post(`/api/share/${USER}/import?parent_id=root`, await subtreeZip());

    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.deepEqual(body.root_labels, ["代数"]);
    assert.equal(body.kind, undefined, "子树结果不该多出计划字段");
    assert.ok(await mapService.readNode(USER, "algebra"));
  });

  it("缺 parent_id → 400（计划包同样要求，前端传 root）", async () => {
    const res = await post(`/api/share/${USER}/import`, await planZip());
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /parent_id/);
  });

  it("坏包 → 400 且**不落任何数据**（写入前就失败）", async () => {
    const res = await post(`/api/share/${USER}/import?parent_id=root`, Buffer.from("not a zip"));

    assert.equal(res.statusCode, 400);
    const entries = await fse.readdir(path.join(TEST_DIR, USER, "nodes"));
    assert.ok(!entries.includes("page-a"), "解析失败不得留下半截页面");
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "learning-plan.json")), false);
  });

  it("父节点不存在 → 回退根并如实告知", async () => {
    const res = await post(`/api/share/${USER}/import?parent_id=ghost-parent`, await planZip());

    assert.equal(res.statusCode, 200);
    assert.equal(res.json().parent_fallback, true);
    const map = await mapService.readMap(USER);
    assert.ok(map.children.some((c) => c.id === res.json().container_id));
  });

  it("重复导入同一包 → 第二次自动改名，不覆盖第一次", async () => {
    const zip = await planZip();
    const first = await post(`/api/share/${USER}/import?parent_id=root`, zip);
    const second = await post(`/api/share/${USER}/import?parent_id=root`, zip);

    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.notEqual(first.json().container_id, second.json().container_id);
    assert.notEqual(first.json().plan_id, second.json().plan_id);
    // 动态日期：plan_goal 后缀取真实当前时间的 MM-DD，写死 09-26 跨天必红。
    const _d = new Date();
    const _mm = String(_d.getMonth() + 1).padStart(2, "0");
    const _dd = String(_d.getDate()).padStart(2, "0");
    assert.match(second.json().plan_goal, new RegExp(`（导入${_mm}-${_dd}）`));
  });
});

describe("导入的 Git 快照契约（快照在写入之前）", () => {
  it("导入前快照记录的是「写之前」的状态，导入后快照含新计划；计划文件在快照跟踪范围内", async () => {
    const { GitStateService } = await import("../services/git-state-service.js");
    const git = new GitStateService(TEST_DIR);

    // 第一次导入：此时仓库刚初始化，工作树干净 ⇒ autoCommit 不产生空提交（既有语义）
    const first = await post(`/api/share/${USER}/import?parent_id=root`, await planZip());
    assert.equal(first.statusCode, 200);
    const firstContainer = first.json().container_id as string;

    // 制造一次"用户改动"，让下一次导入前的快照真的有内容可提交
    await mapService.addNode(USER, "math", {
      id: "user-note", label: "用户笔记", parent: "math", children: [], status: "unvisited",
      relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
    });

    const second = await post(`/api/share/${USER}/import?parent_id=root`, await planZip());
    assert.equal(second.statusCode, 200);
    const secondContainer = second.json().container_id as string;
    assert.notEqual(firstContainer, secondContainer);

    const commits = await git.getLog(USER);
    const messages = commits.map((c) => c.message);
    const preImport = commits.find((c) => c.message.includes("pre-import"));
    assert.ok(preImport, `应有导入前快照，实际：${messages.join(" | ")}`);
    assert.ok(messages.some((m) => m.includes("post-import")), `应有导入后快照，实际：${messages.join(" | ")}`);

    // 导入前快照 = 写之前：不含第二次导入的容器，但含第一次的
    const preFiles = await git.listFilesAtCommit(USER, preImport!.hash);
    assert.ok(
      !preFiles.includes(`nodes/${secondContainer}/node.json`),
      "导入前快照不该包含尚未导入的容器",
    );
    assert.ok(
      preFiles.includes(`nodes/${firstContainer}/node.json`),
      "导入前快照应保留此前已有的数据",
    );

    // 导入后快照含新容器与新计划；计划文件必须在跟踪集合内（否则回退退不回计划）
    const head = await git.getHeadCommit(USER);
    const headFiles = await git.listFilesAtCommit(USER, head.hash);
    assert.ok(headFiles.includes(`nodes/${secondContainer}/node.json`));
    assert.ok(headFiles.includes("learning-plan.json"), `快照应跟踪计划文件，实际：${headFiles.join(", ")}`);
    assert.ok(headFiles.includes("map.json"));
  });

  it("回退到导入前快照 → 导入的容器与计划一起消失（整快照粒度）", async () => {
    const { GitStateService } = await import("../services/git-state-service.js");
    const git = new GitStateService(TEST_DIR);

    const first = await post(`/api/share/${USER}/import?parent_id=root`, await planZip());
    const firstContainer = first.json().container_id as string;
    await mapService.addNode(USER, "math", {
      id: "user-note", label: "用户笔记", parent: "math", children: [], status: "unvisited",
      relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
    });
    const second = await post(`/api/share/${USER}/import?parent_id=root`, await planZip());
    const secondPlanId = second.json().plan_id as string;

    const preImport = (await git.getLog(USER)).find((c) => c.message.includes("pre-import"));
    assert.ok(preImport);
    await git.resetToCommit(USER, preImport!.hash);

    // 第二次导入的容器与计划都不在了；第一次导入的仍在（回退粒度 = 整快照）
    const files = await fse.readdir(path.join(TEST_DIR, USER, "nodes"));
    assert.ok(!files.includes(second.json().container_id as string), "第二次导入的容器应被回退掉");
    assert.ok(files.includes(firstContainer), "第一次导入的容器应保留");
    const plans = await fse.readJson(path.join(TEST_DIR, USER, "learning-plan.json")) as { plans: Array<{ id: string }> };
    assert.ok(!plans.plans.some((p) => p.id === secondPlanId), "第二次导入的计划应被回退掉");
  });

  it("快照阶段抛错 → 整个导入被拒且**不落任何数据**（不存在没快照却已落盘的裸写）", async () => {
    // 把用户的 .git 位置占成一个普通文件，git 命令必然失败 → autoCommitIfAvailable 抛错
    const userDir = path.join(TEST_DIR, USER);
    await fse.ensureDir(userDir);
    await fse.writeFile(path.join(userDir, ".git"), "not a repo", "utf-8");

    const res = await post(`/api/share/${USER}/import?parent_id=root`, await planZip());

    assert.equal(res.statusCode, 400, `快照失败应拒绝写入，实际 ${res.statusCode}`);
    // 关键断言：写入根本没发生
    assert.equal(
      await fse.pathExists(path.join(userDir, "nodes", "page-a", "node.json")),
      false,
      "快照失败时不得写入页面",
    );
    assert.equal(
      await fse.pathExists(path.join(userDir, "learning-plan.json")),
      false,
      "快照失败时不得写入计划",
    );
    const map = await mapService.readMap(USER);
    assert.equal(map.children.length, 1, "根下仍只有初始的 math，不得多出容器");
  });
});
