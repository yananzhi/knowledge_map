import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { profileRoutes } from "./profile.js";
import { MapService } from "../services/map-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-profile-api");

describe("Profile API", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    const testMapService = new MapService(TEST_DIR);
    app.decorate("mapService", testMapService);
    await app.register(profileRoutes);
    await app.ready();

    mapService = new MapService(TEST_DIR);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  /** 标准地图：数学 → 分数，分数下挂 concept「通分」mastered */
  async function setupStandardMap(): Promise<void> {
    await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
    await mapService.addNode("testuser", "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await fse.writeJson(path.join(TEST_DIR, "testuser", "nodes", "math-fraction", "mastery.json"), {
      _version: 3,
      quiz_count: 0,
      concepts: [{ concept: "通分", status: "mastered", last_assessed_at: "2026-08-10T09:00:00.000Z", note: null, source_exam_node: "exam-node" }],
    });
  }

  describe("GET /api/profile/:userId", () => {
    it("首次访问（无 profile.json）→ 200 且 reconcile 生成默认画像（U7/B2）", async () => {
      await setupStandardMap();
      const res = await app.inject({ method: "GET", url: "/api/profile/testuser" });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.ok(body.subjects, "subjects 存在");
      const math = body.subjects.find((s: { name: string }) => s.name === "数学");
      assert.ok(math, "数学学科存在");
    });

    it("depth1 形状：student + subjects[name, stats]，knowledge_tree 为空（U8/B1/C1）", async () => {
      await setupStandardMap();
      const res = await app.inject({ method: "GET", url: "/api/profile/testuser?depth=1" });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.ok(body.student !== undefined, "student 存在");
      const math = body.subjects.find((s: { name: string }) => s.name === "数学");
      assert.deepEqual(math.knowledge_tree, [], "depth1 不含树");
      assert.ok(math.stats !== undefined, "stats 存在");
    });

    it("depth2 参数生效：含主题名（分数）与 stats（U9/B1）", async () => {
      await setupStandardMap();
      const res = await app.inject({ method: "GET", url: "/api/profile/testuser?depth=2" });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      const math = body.subjects.find((s: { name: string }) => s.name === "数学");
      const fenShu = findByName(math.knowledge_tree, "分数");
      assert.ok(fenShu, "depth2 含主题名（分数）");
      assert.ok(math.stats !== undefined, "stats 存在");
    });

    it("非法 userId → 400（B3）", async () => {
      const res = await app.inject({ method: "GET", url: "/api/profile/user%20name" });
      assert.equal(res.statusCode, 400);
    });
  });

  describe("PATCH /api/profile/:userId/student", () => {
    it("合法 patch → 200 且 student 更新（U10）", async () => {
      await setupStandardMap();
      const res = await app.inject({
        method: "PATCH",
        url: "/api/profile/testuser/student",
        payload: { level: "primary", grade: "五年级" },
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.student.level, "primary");
      assert.equal(body.student.grade, "五年级");
    });

    it("非法值（level 不在枚举）→ 400（U10/B3）", async () => {
      await setupStandardMap();
      const res = await app.inject({
        method: "PATCH",
        url: "/api/profile/testuser/student",
        payload: { level: "invalid-level" },
      });

      assert.equal(res.statusCode, 400);
    });

    it("只读字段 patch 不生效（B5：stats / mastery_summary 只读）", async () => {
      await setupStandardMap();
      const before = await app.inject({ method: "GET", url: "/api/profile/testuser?depth=1" });
      const beforeBody = before.json();
      const beforeMath = beforeBody.subjects.find((s: { name: string }) => s.name === "数学");
      assert.ok(beforeMath.stats !== undefined, "stats 存在");

      const res = await app.inject({
        method: "PATCH",
        url: "/api/profile/testuser/student",
        payload: {
          grade: "初二",
          stats: { quiz_count: 999, mastered_count: 999, total_count: 999 },
          mastery_summary: { "数学": { 分数: { mastered: false } } },
        },
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.student.grade, "初二", "user-editable 字段生效");
      const math = body.subjects.find((s: { name: string }) => s.name === "数学");
      assert.deepEqual(math.stats, beforeMath.stats, "stats 未被 patch 改动（只读）");
      assert.ok(body.mastery_summary === undefined || Object.keys(body.mastery_summary).length === 0, "mastery_summary 未被 patch 写入");
    });
  });

  describe("PUT /api/profile/:userId/override", () => {
    it("合法 override → 200 且 mastery=override.mastery（U11）", async () => {
      await setupStandardMap();
      const res = await app.inject({
        method: "PUT",
        url: "/api/profile/testuser/override",
        payload: { subject: "数学", path: "分数.通分", mastery: "weak", reason: "老师说没掌握" },
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      const tongFen = findInSubjects(body.subjects, "通分");
      assert.ok(tongFen, "通分叶存在");
      assert.equal(tongFen.mastery, "weak");
      assert.equal(tongFen.overridden, true);
    });

    it("非法 mastery → 400（U11/B3）", async () => {
      await setupStandardMap();
      const res = await app.inject({
        method: "PUT",
        url: "/api/profile/testuser/override",
        payload: { subject: "数学", path: "分数.通分", mastery: "expert" },
      });

      assert.equal(res.statusCode, 400);
    });

    it("override 目标不存在 → 404（U11/B3）", async () => {
      await setupStandardMap();
      const res = await app.inject({
        method: "PUT",
        url: "/api/profile/testuser/override",
        payload: { subject: "数学", path: "分数.不存在的概念", mastery: "weak" },
      });

      assert.equal(res.statusCode, 404);
    });
  });

  describe("DELETE /api/profile/:userId/override", () => {
    it("清除 override → 200 且回派生值 overridden=false（U12）", async () => {
      await setupStandardMap();
      await app.inject({
        method: "PUT",
        url: "/api/profile/testuser/override",
        payload: { subject: "数学", path: "分数.通分", mastery: "weak" },
      });
      const res = await app.inject({
        method: "DELETE",
        url: "/api/profile/testuser/override",
        payload: { subject: "数学", path: "分数.通分" },
      });

      assert.equal(res.statusCode, 200);
      const body = res.json();
      const tongFen = findInSubjects(body.subjects, "通分");
      assert.equal(tongFen!.overridden, false);
      assert.equal(tongFen!.mastery, "mastered", "回派生值（evidence 是 mastered）");
    });

    it("override 目标不存在 → 404（B3）", async () => {
      await setupStandardMap();
      const res = await app.inject({
        method: "DELETE",
        url: "/api/profile/testuser/override",
        payload: { subject: "数学", path: "分数.不存在" },
      });

      assert.equal(res.statusCode, 404);
    });
  });
});

function findByName(
  nodes: Array<{ name: string; children?: unknown[] }>,
  name: string,
): { name: string; mastery?: string; overridden?: boolean } | null {
  for (const n of nodes) {
    if (n.name === name) return n as unknown as { name: string; mastery?: string; overridden?: boolean };
    if (n.children) {
      const hit = findByName(n.children as Array<{ name: string; children?: unknown[] }>, name);
      if (hit) return hit;
    }
  }
  return null;
}

function findInSubjects(
  subjects: Array<{ name: string; knowledge_tree: Array<{ name: string; children?: unknown[] }> }>,
  name: string,
): { name: string; mastery?: string; overridden?: boolean } | null {
  for (const s of subjects) {
    const hit = findByName(s.knowledge_tree, name);
    if (hit) return hit;
  }
  return null;
}
