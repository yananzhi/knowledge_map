/**
 * G1 画像可读 get_profile 维度覆盖测试（orthogonal: plan/tmp/2026-09-01-profile-get-profile-tool-orthogonal.md）
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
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

describe("profile-tools get_profile（G1）", () => {
  let mapService: MapService;
  let profileService: ProfileService;

  beforeEach(async () => {
    const { createTestDir } = await import("./test-context.js");
    TEST_DIR = createTestDir();
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(USER, [{ id: "math", label: "数学" }]);
    profileService = new ProfileService(mapService, { nowFn: () => NOW });
  });

  afterEach(async () => {
    const { removeDirWithRetry } = await import("../_test-utils.js");
    await removeDirWithRetry(TEST_DIR);
  });

  async function primeProfileWithEvidence(): Promise<void> {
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
    // 写入一个 weak 证据以便 depth3 能看到 evidence
    await profileService.recordProbeEvidence(USER, {
      subject: "数学",
      entries: [{ concept: "通分", signal: "weak", note: "答错" }],
      at: NOW,
    });
    // patch student 供 L1 展示
    await profileService.patchStudent(USER, { grade: "四年级" });
  }

  it("T1 depth=1 返回 L1：student+stats，knowledge_tree 为空", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const r = await tools.get_profile.execute!({ depth: 1 });
    assert.equal(r.success, true);
    const profile = (r.data as Record<string, unknown>).profile as Record<string, unknown>;
    const subjects = profile.subjects as Array<Record<string, unknown>>;
    assert.ok(subjects.length >= 1);
    // depth1 空树
    for (const s of subjects) {
      assert.deepEqual((s as Record<string, unknown>).knowledge_tree, []);
    }
    assert.equal(tools.get_profile.readOnly, true);
    assert.equal(tools.get_profile.silent, true);
  });

  it("T2 depth=2 返回 L2：主题含 mastery 但去 evidence/override", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const r = await tools.get_profile.execute!({ depth: 2 });
    assert.equal(r.success, true);
    const profile = (r.data as Record<string, unknown>).profile as Record<string, unknown>;
    const subjects = profile.subjects as Array<Record<string, unknown>>;
    const math = subjects.find((s) => s.name === "数学") as Record<string, unknown>;
    assert.ok(math);
    const tree = math.knowledge_tree as Array<Record<string, unknown>>;
    assert.ok(tree.length > 0);
    // depth2 去 evidence
    for (const n of tree) {
      assert.deepEqual(n.evidence, []);
      assert.equal(n.override, null);
      // 但 mastery 保留
      assert.ok(typeof n.mastery === "string");
    }
  });

  it("T3 depth=3 subject+topic 命中 返回完整 evidence/override", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const r = await tools.get_profile.execute!({ depth: 3, subject: "数学", topic: "通分" });
    assert.equal(r.success, true);
    const profile = (r.data as Record<string, unknown>).profile as Record<string, unknown>;
    const subjects = profile.subjects as Array<Record<string, unknown>>;
    const math = subjects.find((s) => s.name === "数学") as Record<string, unknown>;
    const tree = math.knowledge_tree as Array<Record<string, unknown>>;
    // 聚焦通分单树
    assert.equal(tree.length, 1);
    assert.equal(tree[0].name, "通分");
    // 含 evidence
    assert.ok(Array.isArray(tree[0].evidence) && (tree[0].evidence as unknown[]).length > 0);
  });

  it("T4 depth=3 topic 未命中 回退 depth=2 形状", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const r = await tools.get_profile.execute!({ depth: 3, subject: "数学", topic: "不存在的主题" });
    assert.equal(r.success, true);
    const profile = (r.data as Record<string, unknown>).profile as Record<string, unknown>;
    const math = (profile.subjects as Array<Record<string, unknown>>).find((s) => s.name === "数学") as Record<string, unknown>;
    const tree = math.knowledge_tree as Array<Record<string, unknown>>;
    // 回退后为 depth2 去 evidence
    for (const n of tree) assert.deepEqual(n.evidence, []);
  });

  it("T5 空画像 depth=2/3 不抛，subjects 可能为空或仅统计", async () => {
    const tools = makeTools();
    const r2 = await tools.get_profile.execute!({ depth: 2 });
    assert.equal(r2.success, true);
    const r3 = await tools.get_profile.execute!({ depth: 3, subject: "数学", topic: "通分" });
    assert.equal(r3.success, true);
  });

  it("T6 subject 空串视为未传（不按空学科过滤）", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const r = await tools.get_profile.execute!({ depth: 2, subject: "   " });
    assert.equal(r.success, true);
    const subjects = ((r.data as Record<string, unknown>).profile as Record<string, unknown>).subjects as unknown[];
    assert.ok(subjects.length >= 1);
  });

  it("T7 depth 非法值 容错为 1（字符串 depth 也兼容）", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const rNum = await tools.get_profile.execute!({ depth: 5 });
    assert.equal(rNum.success, true);
    assert.equal((rNum.data as Record<string, unknown>).depth, 1);
    const rStr = await tools.get_profile.execute!({ depth: "2" as unknown as number });
    assert.equal(rStr.success, true);
    assert.equal((rStr.data as Record<string, unknown>).depth, 2);
  });

  it("T8 subject 不存在 depth=2 仍成功（过滤后空树不抛）", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const r = await tools.get_profile.execute!({ depth: 2, subject: "不存在学科" });
    assert.equal(r.success, true);
  });

  it("T9 工具元数据 readOnly/silent 且非 mapDirty", async () => {
    const tools = makeTools();
    assert.equal(tools.get_profile.readOnly, true);
    assert.equal(tools.get_profile.silent, true);
    assert.equal(tools.get_profile.mapDirty, undefined);
  });

  it("T10 幂等：同参两次调用结果一致", async () => {
    await primeProfileWithEvidence();
    const tools = makeTools();
    const a = await tools.get_profile.execute!({ depth: 2 });
    const b = await tools.get_profile.execute!({ depth: 2 });
    assert.deepEqual(a.data, b.data);
  });

  it("T11 profileService 缺失 优雅 error", async () => {
    const tools = makeProfileTools({ userId: USER, dataDir: TEST_DIR, mapService } as never);
    const r = await tools.get_profile.execute!({ depth: 1 });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("画像服务不可用"));
  });

  it("T12 常驻：画像读工具恒注册（Phase6：旧开关已删，恒为 run1 形状）", async () => {
    const tools = createAgentTools(USER, TEST_DIR);
    assert.ok(tools.get_profile, "默认即注册 get_profile");
  });
});
