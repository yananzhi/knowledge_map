/**
 * G2 画像可写维度覆盖测试（orthogonal: plan/tmp/2026-09-01-profile-writable-tool-orthogonal.md）
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { ProfileService } from "../services/profile-service.js";
import { createAgentTools } from "./tools.js";
import { makeProfileTools } from "./tools/profile-tools.js";

let TEST_DIR = "";
const USER = "user1";
const NOW = "2026-08-23T12:00:00.000Z";

function makeTools(): ReturnType<typeof createAgentTools> {
  return createAgentTools(USER, TEST_DIR);
}

describe("profile-tools writable（G2）", () => {
  let mapService: MapService;
  let profileService: ProfileService;

  beforeEach(async () => {
    const { createTestDir } = await import("./test-context.js");
    TEST_DIR = createTestDir();
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
    profileService = new ProfileService(mapService, { nowFn: () => NOW });
    await mapService.addNode(USER, "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: [],
      _version: 1,
    } as never);
    await mapService.addNode(USER, "math-fraction", {
      id: "math-fraction-tongfen",
      label: "通分",
      parent: "math-fraction",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      node_type: "knowledge",
      html_files: [],
      _version: 1,
    } as never);
  });

  afterEach(async () => {
    const { removeDirWithRetry } = await import("../_test-utils.js");
    await removeDirWithRetry(TEST_DIR);
  });

  it("T1 update_student_profile 合法字段 level/grade/self_description", async () => {
    const tools = makeTools();
    const r = await tools.update_student_profile.execute!({ level: "middle", grade: "初二", self_description: "数学薄弱" });
    assert.equal(r.success, true);
    const profile = await profileService.getProfile(USER, { depth: 1 });
    assert.equal((profile.student as Record<string, unknown>).level, "middle");
    assert.equal((profile.student as Record<string, unknown>).grade, "初二");
  });

  it("T2 self_description 超长 >500 -> success:false", async () => {
    const tools = makeTools();
    const long = "a".repeat(501);
    const r = await tools.update_student_profile.execute!({ self_description: long });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("失败"));
  });

  it("T3 空 patch / 空白归一 不写盘 仍 success", async () => {
    const tools = makeTools();
    const r = await tools.update_student_profile.execute!({ grade: "   ", self_description: "   " });
    assert.equal(r.success, true);
    assert.ok(String(r.display).includes("无变更"));
  });

  it("T4 数组字段 effective_explanations/struggle_topics", async () => {
    const tools = makeTools();
    const r = await tools.update_student_profile.execute!({ effective_explanations: ["举例子", "画图"], struggle_topics: ["通分"] });
    assert.equal(r.success, true);
    const profile = await profileService.getProfile(USER, { depth: 1 });
    const student = profile.student as Record<string, unknown>;
    assert.deepEqual(student.effective_explanations, ["举例子", "画图"]);
  });

  it("T5 非法 level 枚举 -> success:false", async () => {
    const tools = makeTools();
    const r = await tools.update_student_profile.execute!({ level: "invalid" });
    assert.equal(r.success, false);
  });

  it("T6 set_concept_mastery 命中单级 mastered", async () => {
    const tools = makeTools();
    // 确保画像已 reconcile
    await profileService.getProfile(USER, { depth: 2 });
    const r = await tools.set_concept_mastery.execute!({ subject: "数学", path: "分数", mastery: "mastered", reason: "用户自述已会" });
    assert.equal(r.success, true);
    const profile = await profileService.getProfile(USER, { depth: 2 });
    const math = (profile.subjects as unknown as Array<Record<string, unknown>>).find((s) => s.name === "数学") as Record<string, unknown>;
    const tree = math.knowledge_tree as Array<Record<string, unknown>>;
    const node = tree.find((n) => n.name === "分数") as Record<string, unknown>;
    assert.equal(node.mastery, "mastered");
    assert.equal(node.overridden, true);
  });

  it("T7 未命中 path -> error", async () => {
    const tools = makeTools();
    const r = await tools.set_concept_mastery.execute!({ subject: "数学", path: "不存在.通分", mastery: "mastered" });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("未找到"));
  });

  it("T8 subject 空串 -> 缺参数 error", async () => {
    const tools = makeTools();
    const r = await tools.set_concept_mastery.execute!({ subject: "   ", path: "分数", mastery: "mastered" });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("subject"));
  });

  it("T9 mastery 非法 -> error", async () => {
    const tools = makeTools();
    const r = await tools.set_concept_mastery.execute!({ subject: "数学", path: "分数", mastery: "unknown" as never });
    assert.equal(r.success, false);
  });

  it("T10 clear_concept_mastery 清覆盖回派生", async () => {
    const tools = makeTools();
    await tools.set_concept_mastery.execute!({ subject: "数学", path: "分数", mastery: "weak", reason: "测试" });
    const before = await profileService.getProfile(USER, { depth: 2 });
    const mathBefore = (before.subjects as unknown as Array<Record<string, unknown>>).find((s) => s.name === "数学") as Record<string, unknown>;
    assert.equal((mathBefore.knowledge_tree as Array<Record<string, unknown>>).find((n) => n.name === "分数")!.overridden, true);
    const r = await tools.clear_concept_mastery.execute!({ subject: "数学", path: "分数" });
    assert.equal(r.success, true);
    const after = await profileService.getProfile(USER, { depth: 2 });
    const mathAfter = (after.subjects as unknown as Array<Record<string, unknown>>).find((s) => s.name === "数学") as Record<string, unknown>;
    assert.equal((mathAfter.knowledge_tree as Array<Record<string, unknown>>).find((n) => n.name === "分数")!.overridden, false);
  });

  it("T11 clear 未命中 -> error", async () => {
    const tools = makeTools();
    const r = await tools.clear_concept_mastery.execute!({ subject: "数学", path: "不存在" });
    assert.equal(r.success, false);
  });

  it("T12 ttl 自定义 60s", async () => {
    const tools = makeTools();
    const r = await tools.set_concept_mastery.execute!({ subject: "数学", path: "分数", mastery: "learning", ttlSeconds: 60 });
    assert.equal(r.success, true);
    const raw = await fse.readJson(path.join(TEST_DIR, USER, "profile.json"));
    const math = (raw.subjects as Array<Record<string, unknown>>).find((s) => s.name === "数学") as Record<string, unknown>;
    const tree = math.knowledge_tree as Array<Record<string, unknown>>;
    const node = tree.find((n) => n.name === "分数") as Record<string, unknown>;
    assert.equal((node.override as Record<string, unknown>).ttl_seconds, 60);
  });

  it("T13 工具元属性 write 非 readOnly/silent", async () => {
    const tools = makeTools();
    assert.equal(tools.update_student_profile.readOnly, undefined);
    assert.equal(tools.set_concept_mastery.readOnly, undefined);
    assert.equal(tools.clear_concept_mastery.readOnly, undefined);
    assert.equal(tools.update_student_profile.silent, undefined);
  });

  it("T14 rawArgs null 防御", async () => {
    const tools = makeTools();
    const r1 = await tools.update_student_profile.execute!(null as unknown as Record<string, unknown>);
    assert.equal(r1.success, true); // 空 patch 视为无变更
    const r2 = await tools.set_concept_mastery.execute!(null as unknown as Record<string, unknown>);
    assert.equal(r2.success, false);
  });

  it("T15 profileService 缺失 优雅 error", async () => {
    const tools = makeProfileTools({ userId: USER, dataDir: TEST_DIR, mapService } as never);
    const r = await tools.update_student_profile.execute!({ grade: "初二" });
    assert.equal(r.success, false);
    const r2 = await tools.set_concept_mastery.execute!({ subject: "数学", path: "分数", mastery: "mastered" });
    assert.equal(r2.success, false);
  });

  it("T16 常驻：画像写工具恒注册（Phase6：旧开关已删）", async () => {
    const off = createAgentTools(USER, TEST_DIR);
    assert.ok(off.update_student_profile);
    assert.ok(off.set_concept_mastery);
    assert.ok(off.clear_concept_mastery);
    assert.ok(off.get_profile);
  });

  it("T17 多级 path 点分命中（分数.通分）", async () => {
    const tools = makeTools();
    const r = await tools.set_concept_mastery.execute!({ subject: "数学", path: "分数.通分", mastery: "weak", reason: "约分薄弱" });
    assert.equal(r.success, true);
    const profile = await profileService.getProfile(USER, { depth: 3, scope: { subject: "数学", topic: "通分" } });
    // depth3 聚焦通分应命中
    const math = (profile.subjects as unknown as Array<Record<string, unknown>>).find((s) => s.name === "数学") as Record<string, unknown>;
    const tree = math.knowledge_tree as Array<Record<string, unknown>>;
    // 聚焦后树应含通分
    const found = tree[0]?.name === "通分" ? tree[0] : tree.find((n) => n.name === "通分");
    assert.ok(found);
    assert.equal(found!.mastery, "weak");
  });
});
