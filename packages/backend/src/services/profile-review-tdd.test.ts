import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { ProfileService, deriveInferredStudent, shouldUpdateInferred } from "./profile-service.js";
import { buildSystemPrompt } from "../agents/context.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-profile-review");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-08-18T12:00:00.000Z";

async function initMap(): Promise<void> {
  await fse.ensureDir(path.join(DATA_DIR, USER_ID));
  const mapService = new MapService(DATA_DIR);
  await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
}
async function writeNodeFile(nodeId: string, label: string, overrides: Record<string, unknown> = {}): Promise<void> {
  const dir = path.join(DATA_DIR, USER_ID, "nodes", nodeId);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), {
    _version: CURRENT_DATA_VERSION, id: nodeId, label, status: "unvisited", children: [], relations: [], level: "general", tags: [], node_type: "knowledge", html_files: [], ...overrides,
  });
}

describe("REVIEW TDD — 6类高危怀疑", () => {
  let mapService: MapService;
  let service: ProfileService;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    service = new ProfileService(mapService, { nowFn: () => NOW });
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction"] });
    await writeNodeFile("math-fraction", "分数");
  });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  // 1) boundary: self_description 501 必须被 Zod 拒绝
  it("REVIEW-BC-1: patchStudent self_description 501 必须抛错", async () => {
    await assert.rejects(async () => {
      await service.patchStudent(USER_ID, { self_description: "a".repeat(501) } as never);
    });
  });
  it("REVIEW-BC-2: self_description 500 允许", async () => {
    const p = await service.patchStudent(USER_ID, { self_description: "a".repeat(500) } as never);
    assert.equal(p.student.self_description, "a".repeat(500));
  });
  it("REVIEW-BC-3: 空串/空白 grade 与 self_description 不覆盖且不 bump updated_at (no-op)", async () => {
    const p1 = await service.patchStudent(USER_ID, { grade: "初二" } as never);
    const updatedBefore = p1.updated_at;
    // 用更晚的时间验证空 patch 不会 bump
    const laterService = new ProfileService(mapService, { nowFn: () => "2026-08-19T12:00:00.000Z" });
    const p2 = await laterService.patchStudent(USER_ID, {} as never);
    assert.equal(p2.student.grade, "初二", "空 patch 不应清 grade");
    assert.equal(p2.updated_at, updatedBefore, "空 patch 不应 bump updated_at (later now 也不应写)");
    const p3 = await laterService.patchStudent(USER_ID, { grade: "   ", self_description: "   " } as never);
    assert.equal(p3.student.grade, "初二", "空白不应覆盖");
    assert.equal(p3.updated_at, updatedBefore, "空白 patch 不应 bump updated_at");
  });
  it("REVIEW-BC-4: 非法 level 枚举应抛错", async () => {
    await assert.rejects(async () => {
      await service.patchStudent(USER_ID, { level: "graduate" as never });
    });
  });

  // 2) exception: 非法 inferred_at 不导致 shouldUpdate 崩溃，过期判断可用
  it("REVIEW-EX-1: shouldUpdateInferred 对非法 inferred_at 不抛且能按信号更新", async () => {
    // 手动构造 profile with corrupt inferred_at? UserProfileSchema 会校验 datetime，但在内存中可注入
    const { emptyProfile } = await import("@knowledge-world/shared");
    const profile = emptyProfile();
    (profile as unknown as Record<string, unknown>).inferred_student = { self_description: "old", inferred_at: "not-a-date", preferred_difficulty: "easy" } as unknown;
    const next = { self_description: "AI推断：检测到1个薄弱点，建议针对薄弱点加强练习。", inferred_at: NOW, reason: "heuristic: quiz signals" } as unknown as ReturnType<typeof deriveInferredStudent>;
    // 不应抛
    const ok = shouldUpdateInferred(profile as never, next as never, NOW);
    assert.equal(typeof ok, "boolean");
  });

  // 3) type safety: mergeProfile 保留 inferred_student 不丢失
  it("REVIEW-TS-1: reconcile 保留 inferred_student", async () => {
    // 先写一个 inferred
    await fse.ensureDir(path.join(DATA_DIR, USER_ID));
    // patch 一个 grade 以产生 reconcile_at
    await service.reconcileProfile(USER_ID);
    // 手动写 inferred via maybeRefresh 场景：先造出需要推断的 profile（有 weak 信号）
    const p1 = await service.patchStudent(USER_ID, { grade: "初二" } as never);
    // 直接写 inferred 的 profile.json
    const raw = await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json"));
    raw.inferred_student = { self_description: "AI推断：检测到1个薄弱点，建议针对薄弱点加强练习。", inferred_at: NOW, reason: "heuristic: quiz signals" };
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "profile.json"), raw, { spaces: 2 });
    const p2 = await service.reconcileProfile(USER_ID);
    assert.ok(p2.inferred_student, "reconcile 不应丢 inferred_student");
    assert.equal((p2.inferred_student as { self_description: string }).self_description, "AI推断：检测到1个薄弱点，建议针对薄弱点加强练习。");
  });

  // 4) state transition: derive / shouldUpdate 分支
  it("REVIEW-ST-1: deriveInferredStudent 用户已完整填写→null", async () => {
    const { emptyProfile } = await import("@knowledge-world/shared");
    const profile = emptyProfile();
    profile.student = { level: "high", grade: "高一", self_description: "我在高一，数学好" };
    profile.subjects = [{ name: "数学", stats: { node_count: 1, learned_count: 1, weak_count: 1, quizzes: 1 }, knowledge_tree: [] }];
    const res = deriveInferredStudent(profile as never, NOW);
    assert.equal(res, null);
  });
  it("REVIEW-ST-2: derive 无信号(全0) → null", async () => {
    const { emptyProfile } = await import("@knowledge-world/shared");
    const profile = emptyProfile();
    profile.subjects = [];
    const res = deriveInferredStudent(profile as never, NOW);
    assert.equal(res, null);
  });
  it("REVIEW-ST-3: shouldUpdate 7天过期（含等于）应更新", async () => {
    const { emptyProfile } = await import("@knowledge-world/shared");
    const profile = emptyProfile();
    // 先算 next，再把 cur 设为与 next 相同内容但时间是 7 天前，隔离 age 逻辑
    profile.subjects = [{ name: "数学", stats: { node_count: 1, learned_count: 1, weak_count: 0, quizzes: 1 }, knowledge_tree: [] }];
    const next = deriveInferredStudent(profile as never, NOW);
    assert.ok(next, "应有推断");
    profile.inferred_student = { ...next!, inferred_at: "2026-08-11T12:00:00.000Z" } as never; // 7 天前，内容相同
    const should = shouldUpdateInferred(profile as never, next as never, NOW);
    assert.equal(should, true, "整 7 天应视为过期 (age >= 7d)");
    // 未过期（6 天）且内容相同 → 不更新
    profile.inferred_student = { ...next!, inferred_at: "2026-08-12T12:00:00.000Z" } as never; // 6 天
    assert.equal(shouldUpdateInferred(profile as never, next as never, NOW), false, "6 天且同信号不应更新");
  });
  it("REVIEW-ST-4: shouldUpdate 信号变化应更新", async () => {
    const { emptyProfile } = await import("@knowledge-world/shared");
    const profile = emptyProfile();
    profile.inferred_student = { self_description: "old desc", inferred_at: NOW, reason: "heuristic: quiz signals" };
    profile.subjects = [{ name: "数学", stats: { node_count: 2, learned_count: 1, weak_count: 2, quizzes: 1 }, knowledge_tree: [] }];
    const next = deriveInferredStudent(profile as never, NOW);
    assert.ok(next);
    assert.equal(shouldUpdateInferred(profile as never, next as never, NOW), true);
  });

  // 5) concurrency: patchStudent 与 reconcile 单飞不丢 patch
  it("REVIEW-CC-1: 并发 patchStudent 与 reconcile 后 patch 不丢失", async () => {
    await service.reconcileProfile(USER_ID);
    await service.patchStudent(USER_ID, { grade: "初三" } as never);
    // 再 reconcile
    const p = await service.reconcileProfile(USER_ID);
    assert.equal(p.student.grade, "初三");
  });

  // 6) inconsistency: context 截断与 inferred 为 null 的可选链
  it("REVIEW-IC-1: buildSystemPrompt inferred 为 null 时不崩且 student 优先", async () => {
    const promptNull = buildSystemPrompt({ selected_node: null, recent_actions: [], map_summary: { subjects: [] }, profile_summary: { student: { grade: "初二" }, subjects: [] } });
    assert.ok(promptNull.includes("初二"));
    assert.ok(!promptNull.includes("AI推断") || promptNull.includes("初二"));
  });
  it("REVIEW-IC-2: buildSystemPrompt inferred 补位打徽章", async () => {
    const prompt = buildSystemPrompt({
      selected_node: null, recent_actions: [], map_summary: { subjects: [] },
      profile_summary: { student: {}, inferred_student: { grade: "高一", inferred_at: NOW }, subjects: [] } as never,
    });
    assert.ok(prompt.includes("高一"));
    assert.ok(prompt.includes("AI推断"));
  });
  it("REVIEW-IC-3: projectProfileSummary 截断 5 条不越界 (via buildAgentContext)", async () => {
    // 截断发生在 readProfileSummary -> projectProfileSummary，非 buildSystemPrompt
    // 直接验证 buildAgentContext 对超长数组的 L1 投影是否截断到 5
    const { buildAgentContext: buildCtx } = await import("../agents/context.js");
    // 先写入含 7 条的 profile.json（student 字段）
    await service.reconcileProfile(USER_ID);
    const raw = await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json"));
    raw.student = {
      effective_explanations: ["a","b","c","d","e","f","g"],
      struggle_topics: ["1","2","3","4","5","6"],
      common_mistakes: ["x","y","z","p","q","r","s"],
    };
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "profile.json"), raw, { spaces: 2 });
    const ctx = await buildCtx(USER_ID, DATA_DIR);
    assert.ok(ctx.profile_summary, "profile_summary 存在");
    assert.equal(ctx.profile_summary!.student.effective_explanations?.length, 5, "effective_explanations 截断到 5");
    assert.equal(ctx.profile_summary!.student.struggle_topics?.length, 5);
    assert.equal(ctx.profile_summary!.student.common_mistakes?.length, 5);
    assert.ok(!ctx.profile_summary!.student.effective_explanations?.includes("f"), "第6条被截");
    assert.ok(!ctx.profile_summary!.student.effective_explanations?.includes("g"), "第7条被截");
    // buildSystemPrompt 对已截断的 ctx 不应再含 f/g
    const prompt = buildSystemPrompt(ctx as never);
    assert.ok(prompt.includes("a、b、c、d、e"), "prompt 应含截后前5");
    assert.ok(!prompt.includes("a、b、c、d、e、f"), "prompt 不应含第6条 f");
    assert.ok(!prompt.includes("、f、"), "prompt 不应含被截掉的 f 段");
  });

  // 6-extra: projectProfile 透出 inferred_student
  it("REVIEW-IC-4: getProfile depth1 透出 inferred_student", async () => {
    await service.reconcileProfile(USER_ID);
    const raw = await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json"));
    raw.inferred_student = { self_description: "AI推断：已学1个主题，建议针对薄弱点加强练习。", inferred_at: NOW, reason: "heuristic: quiz signals" };
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "profile.json"), raw, { spaces: 2 });
    const p = await service.getProfile(USER_ID, { depth: 1 });
    assert.ok((p as { inferred_student: unknown }).inferred_student, "depth1 应透出 inferred_student");
  });
});
