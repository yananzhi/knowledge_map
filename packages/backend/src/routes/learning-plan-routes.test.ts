import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { learningPlanRoutes } from "./learning-plan-routes.js";
import { MapService } from "../services/map-service.js";
import { LearningPlanService } from "../services/learning-plan-service.js";
import { ConfigService } from "../services/config-service.js";

const TEST_DIR = path.join(process.cwd(), "data-test-learning-plan-api");

describe("Learning Plan API", () => {
  let app: Fastify.FastifyInstance;
  let mapService: MapService;
  let planService: LearningPlanService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    const testMapService = new MapService(TEST_DIR);
    app.decorate("mapService", testMapService);
    await app.register(learningPlanRoutes);
    await app.ready();

    mapService = new MapService(TEST_DIR);
    planService = new LearningPlanService(mapService);
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  /** 建一个带单概念单任务的进行中 plan，返回 planId */
  async function setupPlanWithTask(): Promise<string> {
    const plan = await planService.createPlan("testuser", {
      goal: "学会勾股定理",
      goal_concept: "勾股定理",
      overview: { purpose: "测量直角三角形边长", status: "pending" },
      prerequisites: [
        { id: "pre-1", concept: "直角三角形", ref: null, probe_type: "chat", status: "pending" },
      ],
      concepts: [
        {
          id: "c1",
          parent_id: null,
          concept: "勾股定理",
          mastery: "unknown",
          is_prerequisite: false,
          depends_on: [],
          status: "pending",
          tasks: [{ task_type: "intro", target_concept: "勾股定理", status: "pending" }],
        },
      ],
      applications: [],
    });
    return plan.id;
  }

  // --- GET /api/learning-plans/:userId ---

  describe("GET /api/learning-plans/:userId", () => {
    it("空数据 → 200 且返回 []", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const res = await app.inject({ method: "GET", url: "/api/learning-plans/testuser" });
      assert.equal(res.statusCode, 200);
      assert.deepEqual(res.json(), []);
    });

    it("默认只返回进行中计划（abandoned 不出现）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const keep = await setupPlanWithTask();
      const gone = await planService.createPlan("testuser", {
        goal: "旧目标",
        goal_concept: "旧目标",
        overview: { purpose: "", status: "pending" },
        prerequisites: [],
        concepts: [],
        applications: [],
      });
      await planService.advancePlan("testuser", gone.id, { type: "abandon" });

      const res = await app.inject({ method: "GET", url: "/api/learning-plans/testuser" });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.length, 1);
      assert.equal(body[0].id, keep);
      // 摘要形状：进度与 next 阶段（purpose 非空且 pending → 固定阶段序首位是 overview）
      assert.deepEqual(body[0].progress, { done_concepts: 0, total_concepts: 1 });
      assert.equal(body[0].next.phase, "overview");
    });

    it("?status= 单值过滤（abandoned）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      await setupPlanWithTask();
      const gone = await planService.createPlan("testuser", {
        goal: "旧目标",
        goal_concept: "旧目标",
        overview: { purpose: "", status: "pending" },
        prerequisites: [],
        concepts: [],
        applications: [],
      });
      await planService.advancePlan("testuser", gone.id, { type: "abandon" });

      const res = await app.inject({ method: "GET", url: "/api/learning-plans/testuser?status=abandoned" });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.length, 1);
      assert.equal(body[0].goal, "旧目标");
    });

    it("?status= 多值过滤（逗号分隔）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      await setupPlanWithTask();
      const res = await app.inject({
        method: "GET",
        url: "/api/learning-plans/testuser?status=probing,paused",
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().length, 1);
    });

    it("?status= 含非法枚举值 → 400", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const res = await app.inject({
        method: "GET",
        url: "/api/learning-plans/testuser?status=probing,bogus",
      });
      assert.equal(res.statusCode, 400);
    });

    it("?status= 重复键（querystring 解析为数组）→ 归一化后正常过滤，不 500", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      await setupPlanWithTask();
      const res = await app.inject({
        method: "GET",
        url: "/api/learning-plans/testuser?status=probing&status=paused",
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().length, 1);
    });

    it("?status= 空值 → 400；非空值中的空白条目被容忍（按剩余条目过滤）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      await setupPlanWithTask();
      const empty = await app.inject({ method: "GET", url: "/api/learning-plans/testuser?status=" });
      assert.equal(empty.statusCode, 400);
      const trailingBlank = await app.inject({
        method: "GET",
        url: "/api/learning-plans/testuser?status=probing,%20",
      });
      assert.equal(trailingBlank.statusCode, 200);
      assert.equal(trailingBlank.json().length, 1);
    });

    it("非法 userId → 400", async () => {
      const res = await app.inject({ method: "GET", url: "/api/learning-plans/user%20name" });
      assert.equal(res.statusCode, 400);
    });
  });

  // --- GET /api/learning-plans/:userId/:planId ---

  describe("GET /api/learning-plans/:userId/:planId", () => {
    it("命中 → 200 完整结构（骨架四段齐全）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const res = await app.inject({ method: "GET", url: `/api/learning-plans/testuser/${planId}` });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.id, planId);
      assert.equal(body.goal, "学会勾股定理");
      // 2026-10-03 隐式前置探测：createPlan 会用内置图并集补全前置，
      // 故长度不再恒为 1；改为断言**传入的那条被保留**（接口仍回传完整四段结构）。
      assert.ok(
        Array.isArray(body.prerequisites) && body.prerequisites.some((p: { concept: string }) => p.concept === "直角三角形"),
        `prerequisites 应含传入的「直角三角形」，实际=[${JSON.stringify(body.prerequisites)}]`,
      );
      assert.ok(Array.isArray(body.concepts) && body.concepts[0].tasks.length === 1);
      assert.ok(Array.isArray(body.applications));
      assert.equal(body.overview.purpose, "测量直角三角形边长");
    });

    it("未命中 → 404", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const res = await app.inject({ method: "GET", url: "/api/learning-plans/testuser/no-such-plan" });
      assert.equal(res.statusCode, 404);
    });

    it("非法 userId → 400", async () => {
      const res = await app.inject({ method: "GET", url: "/api/learning-plans/user%20name/p1" });
      assert.equal(res.statusCode, 400);
    });
  });

  // --- POST /api/learning-plans/:userId/:planId/advance ---

  describe("POST /api/learning-plans/:userId/:planId/advance", () => {
    it("task_done 合法 → 200 返回 {plan,next} 且落盘生效（再 GET 验证）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const res = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "task_done", concept_id: "c1" } },
      });
      assert.equal(res.statusCode, 200);
      const body = res.json();
      assert.equal(body.plan.concepts[0].tasks[0].status, "done");
      assert.ok("next" in body, "响应含 next");

      const verify = await app.inject({ method: "GET", url: `/api/learning-plans/testuser/${planId}` });
      assert.equal(verify.json().concepts[0].tasks[0].status, "done", "落盘生效");
    });

    it("start：probing → active", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const res = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "start" } },
      });
      assert.equal(res.statusCode, 200);
      assert.equal(res.json().plan.status, "active");
    });

    it("非法转移（probing + pause）→ 400", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const res = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "pause" } },
      });
      assert.equal(res.statusCode, 400);
    });

    it("终态锁定（abandoned + task_done）→ 400", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      await planService.advancePlan("testuser", planId, { type: "abandon" });
      const res = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "task_done", concept_id: "c1" } },
      });
      assert.equal(res.statusCode, 400);
    });

    it("plan 不存在 → 404", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const res = await app.inject({
        method: "POST",
        url: "/api/learning-plans/testuser/no-such-plan/advance",
        payload: { action: { type: "start" } },
      });
      assert.equal(res.statusCode, 404);
    });

    it("prebuild 不进状态机 → 400 且指明走预构建通道（禁静默 no-op 成功）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const before = await app.inject({ method: "GET", url: `/api/learning-plans/testuser/${planId}` });
      const res = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "prebuild", scope: "full" } },
      });
      assert.equal(res.statusCode, 400);
      assert.match(res.json().error, /prebuild/, "错误信息须指名 prebuild，而非含糊的 Invalid advance action");
      const after = await app.inject({ method: "GET", url: `/api/learning-plans/testuser/${planId}` });
      assert.equal(after.json().updated_at, before.json().updated_at, "拒绝推进不得落盘写回");
    });

    it("action 未知 type / 缺 type → 400（zod 拒绝）", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const bad1 = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "explode" } },
      });
      assert.equal(bad1.statusCode, 400);
      const bad2 = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: {} },
      });
      assert.equal(bad2.statusCode, 400);
    });

    it("set_prerequisite_status 子实体不存在 → 404", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const res = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "set_prerequisite_status", prerequisite_id: "ghost", status: "done" } },
      });
      assert.equal(res.statusCode, 404);
    });

    it("缺 action 字段 → 400；非法 userId → 400", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      const planId = await setupPlanWithTask();
      const noAction = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: {},
      });
      assert.equal(noAction.statusCode, 400);
      const badUser = await app.inject({
        method: "POST",
        url: "/api/learning-plans/user%20name/p1/advance",
        payload: { action: { type: "start" } },
      });
      assert.equal(badUser.statusCode, 400);
    });
  });

  // --- Step 5 S6b（与既有不一致，Phase6）：计划面板路由独立于 agent 装配 ---
  // LearningPlanPanel 通过本路由直查 LearningPlanService，不经过 agent 工具注册。
  // Phase6 后 agent 恒 Skill 路；面板查看/推进既有计划必须不受影响。
  describe("计划面板独立于 agent 装配（Phase6）", () => {
    it("S6b: 默认配置下，计划列表/详情/推进全部正常", async () => {
      await mapService.initUser("testuser", [{ id: "math", label: "数学" }]);
      // 写一份默认 content_gen（产品默认态）
      const configService = new ConfigService(TEST_DIR);
      await configService.updateContentGen("testuser", {
        intro_generation_mode: "simple",
        review_animation_mode: "auto",
        page_generation_style: "diagram",
        self_check_mode: "auto",
      });
      const planId = await setupPlanWithTask();

      // 列表
      const list = await app.inject({ method: "GET", url: "/api/learning-plans/testuser" });
      assert.equal(list.statusCode, 200);
      assert.equal(list.json().length, 1, "列表返回 1 个进行中计划");

      // 详情
      const detail = await app.inject({ method: "GET", url: `/api/learning-plans/testuser/${planId}` });
      assert.equal(detail.statusCode, 200);
      assert.equal(detail.json().goal, "学会勾股定理");

      // 推进（start：probing → active）
      const advance = await app.inject({
        method: "POST",
        url: `/api/learning-plans/testuser/${planId}/advance`,
        payload: { action: { type: "start" } },
      });
      assert.equal(advance.statusCode, 200);
      assert.equal(advance.json().plan.status, "active");

      // 推进后再查列表，状态已落盘
      const list2 = await app.inject({ method: "GET", url: "/api/learning-plans/testuser" });
      assert.equal(list2.json()[0].status, "active", "推进落盘生效");
    });
  });
});
