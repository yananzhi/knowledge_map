import { describe, it, before, after } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import type { LearningPlan } from "@knowledge-world/shared";

/**
 * 导出 → 导入 真实往返闭环（子任务 2 · E20）。
 *
 * 两个用户、走真实 HTTP 层（Fastify inject），不是 mock：
 *   A 建计划与页面 → A 导出「含页面包」 → B 预览 → B 导入 → 逐项比对 B 与 A 的一致性
 *   → B 的计划详情里链接可点（node_id 指向 B 自己地图里真实存在的节点）
 *   → B 再导出一次，包结构仍可解析（往返闭合）
 *
 * 为什么必须有这一条：分段单测各自绿，合起来仍可能"包是一次性摆设"——
 * 导出的包 B 读不了、或导进来后链接全是死链。只有真跑一遍 A→B 才能证伪。
 */

const TEST_DIR = path.join(process.cwd(), "data-test-plan-roundtrip");
const USER_A = "alice";
const USER_B = "bob";
const NOW = "2026-09-26T00:00:00.000Z";

/** 用一个专用的 dataDir 跑，避免动到别的套件 */
const { config } = await import("../config.js");
config.dataDir = TEST_DIR;
const { shareRoutes } = await import("../routes/share.js");
const { learningPlanRoutes } = await import("../routes/learning-plan-routes.js");

let app: Fastify.FastifyInstance;
let mapA: MapService;
let planA: LearningPlanService;

async function addPage(userId: string, parentId: string, id: string, label: string, html?: string): Promise<void> {
  const map = new MapService(TEST_DIR);
  await map.addNode(userId, parentId, {
    id, label, parent: parentId, children: [], status: "unvisited",
    relations: [], tags: [], html_files: [], node_type: "knowledge", level: "general",
  });
  if (html !== undefined) await map.addHtmlFile(userId, id, `${id}.html`, html);
}

before(async () => {
  await removeDirWithRetry(TEST_DIR);
  await fse.ensureDir(TEST_DIR);

  app = Fastify();
  app.register(cors, { origin: true });
  app.addContentTypeParser("application/zip", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(shareRoutes);
  await app.register(learningPlanRoutes);
  await app.ready();

  // --- A 侧数据：一个知识分支 + 三个页面 + 一份指向它们的计划 ---
  mapA = new MapService(TEST_DIR);
  await mapA.initUser(USER_A, [{ id: "math", label: "数学" }]);
  await addPage(USER_A, "math", "right-triangle", "直角三角形", "<h1>直角三角形</h1>");
  await addPage(USER_A, "math", "pythagoras", "勾股定理", "<h1>勾股定理</h1><a href=\"/api/pages/alice/right-triangle/\">前置</a>");
  await addPage(USER_A, "math", "pythagoras-app", "勾股定理应用", "<h1>应用</h1>");

  planA = new LearningPlanService(new MapService(TEST_DIR), { nowFn: () => NOW });
  await planA.createPlan(USER_A, {
    goal: "学习勾股定理",
    goal_concept: "pythagoras theorem",   // 英文概念名 ⇒ 容器 id 可读
    overview: { purpose: "测旗杆高度", status: "pending" },
    prerequisites: [{ id: "pre-1", concept: "直角三角形", node_id: "right-triangle", ref: null, probe_type: "chat", status: "pending" }],
    concepts: [{
      id: "c1", parent_id: null, concept: "勾股定理", mastery: "unknown", is_prerequisite: false,
      depends_on: [], status: "pending", node_id: "pythagoras",
      tasks: [{ task_type: "application", target_concept: "勾股定理", status: "pending", node_id: "pythagoras-app" }],
    }],
    applications: [{ id: "app-1", title: "实际测量", involves: [], status: "pending", node_id: "pythagoras-app" }],
    extensions: [],
    // 显式给 active：下面要断言"计划状态跨包保留"，得先有个非缺省（probing）的状态
    status: "active",
  });

  // --- B 侧：空白起步，只有一个根科目 ---
  const mapB = new MapService(TEST_DIR);
  await mapB.initUser(USER_B, [{ id: "math", label: "数学" }]);
});

after(async () => {
  await app.close();
  await removeDirWithRetry(TEST_DIR);
});

describe("导出 → 导入 真实往返（A 导出 · B 导入）", () => {
  let exportedZip: Buffer;
  let importedPlanId: string;
  let containerId: string;

  it("步骤 1：A 导出含页面包", async () => {
    const list = await app.inject({ method: "GET", url: `/api/learning-plans/${USER_A}` });
    assert.equal(list.statusCode, 200);
    const planId = list.json()[0].id as string;

    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER_A}/export-plan/${planId}?with_pages=1`,
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.headers["content-type"], "application/zip");
    exportedZip = res.rawPayload;
    assert.ok(exportedZip.length > 0);
  });

  it("步骤 2：B 预览 → 计数与 A 一致，且预览不写盘", async () => {
    const before = await fse.readdir(path.join(TEST_DIR, USER_B, "nodes"));

    const res = await app.inject({
      method: "POST",
      url: `/api/share/${USER_B}/preview`,
      headers: { "content-type": "application/zip" },
      payload: exportedZip,
    });

    assert.equal(res.statusCode, 200);
    const preview = res.json();
    assert.equal(preview.kind, "plan-with-pages");
    assert.equal(preview.plan_goal, "学习勾股定理");
    assert.equal(preview.plan_concept_count, 1);
    assert.equal(preview.plan_application_count, 1);
    assert.equal(preview.node_count, 3, "A 的三个页面都应进包");
    assert.equal(preview.html_count, 3);
    assert.equal(preview.plan_id_action, "reuse-id", "B 没有同名计划，不应改名");
    assert.equal(preview.root_label, "pythagoras theorem");

    assert.deepEqual(await fse.readdir(path.join(TEST_DIR, USER_B, "nodes")), before, "预览不得写盘");
  });

  it("步骤 3：B 导入 → 容器 + 页面 + 计划三者齐全", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/share/${USER_B}/import?parent_id=root`,
      headers: { "content-type": "application/zip" },
      payload: exportedZip,
    });

    assert.equal(res.statusCode, 200);
    const result = res.json();
    assert.equal(result.kind, "plan-with-pages");
    importedPlanId = result.plan_id;
    containerId = result.container_id;
    assert.equal(containerId, "pythagoras-theorem");
    assert.equal(result.dead_links, 0, "包内页面齐全 ⇒ 不应有失链");
    assert.equal(result.renamed_pages, 0, "B 是空白起步 ⇒ 不应有改名");

    const mapB = new MapService(TEST_DIR);
    const map = await mapB.readMap(USER_B);
    assert.ok(map.children.some((c) => c.id === containerId), "容器应挂在 B 的根下");

    const container = await mapB.readNode(USER_B, containerId);
    assert.deepEqual(
      container.children,
      ["right-triangle", "pythagoras", "pythagoras-app"],
      "容器子节点顺序应等于 A 的计划顺序",
    );
  });

  it("步骤 4：B 的每个页面与 A 逐字节一致，且页内链接改写成 B 自己的地址", async () => {
    for (const pageId of ["right-triangle", "pythagoras", "pythagoras-app"]) {
      const aHtml = await fse.readFile(path.join(TEST_DIR, USER_A, "nodes", pageId, `${pageId}.html`), "utf-8");
      const bHtml = await fse.readFile(path.join(TEST_DIR, USER_B, "nodes", pageId, `${pageId}.html`), "utf-8");

      if (pageId === "pythagoras") {
        // 该页含一条页内链接：user 段必须从 alice 改成 bob（否则 B 点开 404）
        assert.match(aHtml, /\/api\/pages\/alice\/right-triangle\//);
        assert.match(bHtml, /\/api\/pages\/bob\/right-triangle\//, "链接应指向 B 自己的 user 段");
        assert.doesNotMatch(bHtml, /\/api\/pages\/alice\//, "不得残留 A 的 user 段");
      } else {
        assert.equal(bHtml, aHtml, `${pageId} 无内链，内容应逐字节一致`);
      }
    }
  });

  it("步骤 5：B 的计划详情里链接**可点**（node_id 指向 B 地图里真实存在且有页的节点）", async () => {
    const res = await app.inject({ method: "GET", url: `/api/learning-plans/${USER_B}/${importedPlanId}` });

    assert.equal(res.statusCode, 200);
    const plan = res.json() as LearningPlan;
    assert.equal(plan.goal, "学习勾股定理");
    assert.equal(plan.status, "active", "A 的进行中状态应保留");

    const mapB = new MapService(TEST_DIR);
    const fullMap = await mapB.readFullMap(USER_B);

    // 5 处链接逐一核对：有 node_id、且该节点在 B 的地图里存在、且有点得开的页
    const links: Array<[string, string | undefined]> = [
      ["prerequisite", plan.prerequisites[0]?.node_id],
      ["concept", plan.concepts[0]?.node_id],
      ["task", plan.concepts[0]?.tasks[0]?.node_id],
      ["application", plan.applications[0]?.node_id],
    ];
    for (const [what, nodeId] of links) {
      assert.ok(nodeId, `${what} 的 node_id 应已被解析出来`);
      const node = fullMap.nodes[nodeId!];
      assert.ok(node, `${what} 的 node_id ${nodeId} 应在 B 的地图里存在`);
      assert.equal(node!.has_html, true, `${what} 指向的节点应有点得开的页`);
      assert.equal(node!.parent, containerId, `${what} 的页面应挂在容器下`);
    }
  });

  it("步骤 6：B 再导出一次 → 包结构仍可解析（往返闭合，包不是一次性摆设）", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/share/${USER_B}/export-plan/${importedPlanId}?with_pages=1`,
    });

    assert.equal(res.statusCode, 200);
    const preview = await app.inject({
      method: "POST",
      url: `/api/share/${USER_A}/preview`,
      headers: { "content-type": "application/zip" },
      payload: res.rawPayload,
    });

    assert.equal(preview.statusCode, 200);
    const body = preview.json();
    assert.equal(body.kind, "plan-with-pages");
    assert.equal(body.node_count, 3, "B 的包应同样带 3 个页面");
    assert.equal(body.plan_goal, "学习勾股定理");
  });

  it("步骤 7：B 删除容器 → 计划链接全部变纯文本（不残留死链）", async () => {
    const planB = new LearningPlanService(new MapService(TEST_DIR), { nowFn: () => NOW });
    const mapB = new MapService(TEST_DIR);
    const container = await mapB.readNode(USER_B, containerId);

    await planB.detachNodesFromPlans(USER_B, container.children);

    const plan = await planB.getPlan(USER_B, importedPlanId);
    assert.ok(plan);
    assert.equal(plan!.prerequisites[0]?.node_id, undefined);
    assert.equal(plan!.concepts[0]?.node_id, undefined);
    assert.equal(plan!.concepts[0]?.tasks[0]?.node_id, undefined);
    assert.equal(plan!.applications[0]?.node_id, undefined);
  });
});
