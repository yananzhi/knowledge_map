import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "./map-service.js";
import { GitStateService } from "./git-state-service.js";
import { ProfileService } from "./profile-service.js";
import {
  deriveSignalFromRecentResults,
  deriveMastery,
  isOverrideExpired,
  applyOverride,
  dedupeAndCapEvidence,
  conceptEquals,
} from "./profile-derivations.js";
import { CURRENT_DATA_VERSION, emptyProfile, MAX_EVIDENCE_PER_LEAF, UserProfileSchema } from "@knowledge-world/shared";
import type { UserProfile, KnowledgePointNode } from "@knowledge-world/shared";
import type { EvidenceRef } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-profile");
const DATA_DIR = path.join(TEST_DIR, "data");
const USER_ID = "default";
const NOW = "2026-08-18T12:00:00.000Z";

// ---------------------------------------------------------------------------
// 测试数据构造 helper（直接写文件，像 content-search 测试那样）
// ---------------------------------------------------------------------------

interface ConceptRec {
  concept: string;
  status: "mastered" | "learning" | "weak";
  last_assessed_at: string;
  note?: string | null;
  source_exam_node?: string;
}

async function initMap(): Promise<void> {
  await fse.ensureDir(path.join(DATA_DIR, USER_ID));
  const mapService = new MapService(DATA_DIR);
  await mapService.initUser(USER_ID, [{ id: "math", label: "数学" }]);
}

async function writeNodeFile(
  nodeId: string,
  label: string,
  overrides: Record<string, unknown> = {},
): Promise<void> {
  const dir = path.join(DATA_DIR, USER_ID, "nodes", nodeId);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), {
    _version: CURRENT_DATA_VERSION,
    id: nodeId,
    label,
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [],
    ...overrides,
  });
}

async function writeMasteryConcepts(nodeId: string, concepts: ConceptRec[]): Promise<void> {
  await fse.writeJson(path.join(DATA_DIR, USER_ID, "nodes", nodeId, "mastery.json"), {
    _version: 3,
    quiz_count: 0,
    concepts: concepts.map((c) => ({
      concept: c.concept,
      status: c.status,
      last_assessed_at: c.last_assessed_at,
      note: c.note ?? null,
      source_exam_node: c.source_exam_node ?? "exam-node",
    })),
  });
}

interface QuizQuestion {
  question_ref: string;
  concepts: string[];
  recent_results: boolean[];
}

async function writeQuizEval(nodeId: string, takenAt: string, questions: QuizQuestion[]): Promise<void> {
  await fse.writeJson(path.join(DATA_DIR, USER_ID, "nodes", nodeId, "quiz-evaluation.json"), {
    _version: 1,
    parent_node_id: nodeId,
    html_file: "quiz.html",
    evaluation: {
      score: 60,
      correct_ratio: "3/5",
      summary: "s",
      question_results: questions.map((q) => ({
        question_ref: q.question_ref,
        user_answer: "A",
        is_correct: true,
        correct_answer: "A",
        analysis: "a",
        concepts: q.concepts,
        partial_score: 1,
        recent_results: q.recent_results,
      })),
      weak_points: [],
      strong_points: [],
    },
    submitted_answers: {},
    taken_at: takenAt,
    attempt_count: 1,
  });
}

async function writeWrongbook(nodeId: string, entries: Array<{ concept: string; last_wrong_at: string }>): Promise<void> {
  await fse.writeJson(path.join(DATA_DIR, USER_ID, "nodes", nodeId, "wrongbook.json"), {
    _version: 1,
    parent_node_id: nodeId,
    entries: entries.map((e, i) => ({
      entry_id: `wb-${i}`,
      concept_category: "分数",
      concept: e.concept,
      wrong_records: [],
      wrong_count: 1,
      first_wrong_at: e.last_wrong_at,
      last_wrong_at: e.last_wrong_at,
      last_reviewed_at: null,
      status: "active" as const,
      source_exam_nodes: [],
    })),
  });
}

/** 标准地图：数学 → 分数，分数下挂 concept「通分」mastered 的 mastery 记录 */
async function setupStandardMap(): Promise<void> {
  await initMap();
  await writeNodeFile("math", "数学", { children: ["math-fraction"] });
  await writeNodeFile("math-fraction", "分数");
  await writeMasteryConcepts("math-fraction", [
    { concept: "通分", status: "mastered", last_assessed_at: "2026-08-10T09:00:00.000Z", note: null },
  ]);
}

function findByName(nodes: KnowledgePointNode[], name: string): KnowledgePointNode | null {
  for (const n of nodes) {
    if (n.name === name) return n;
    const hit = findByName(n.children, name);
    if (hit) return hit;
  }
  return null;
}

function stripMeta(p: UserProfile): Omit<UserProfile, "reconcile_at" | "updated_at"> {
  return { _version: p._version, student: p.student, subjects: p.subjects };
}

describe("profile-derivations（B1 近五次窗口）", () => {
  it("空窗口 → null（无历史不产生点）", () => {
    assert.equal(deriveSignalFromRecentResults([]), null);
  });
  it("latest=false → weak（最新一次答错）", () => {
    assert.equal(deriveSignalFromRecentResults([true, true, false]), "weak");
  });
  it("[F,F,F,F,T] → learning（4 错后 1 对，覆盖'一次答对掩盖反复错'）", () => {
    assert.equal(deriveSignalFromRecentResults([false, false, false, false, true]), "learning");
  });
  it("latest=true & false≥2 → learning", () => {
    assert.equal(deriveSignalFromRecentResults([false, false, true, true, true]), "learning");
    assert.equal(deriveSignalFromRecentResults([true, false, false, true, true]), "learning");
  });
  it("latest=true & false<2 → mastered（近 5 次基本都对）", () => {
    assert.equal(deriveSignalFromRecentResults([false, true, true, true, true]), "mastered");
    assert.equal(deriveSignalFromRecentResults([true, true, true, true, true]), "mastered");
  });
});

describe("profile-derivations（B2 派生 mastery）", () => {
  const ev = (day: string, signal: "mastered" | "learning" | "weak" = "mastered"): EvidenceRef =>
    ({ source: "mastery", source_label: "分数", at: `${day}T00:00:00.000Z`, signal, note: null });
  it("证据空 → unknown / lastAssessedAt=null", () => {
    assert.deepEqual(deriveMastery([]), { mastery: "unknown", lastAssessedAt: null });
  });
  it("latest=weak → weak", () => {
    const r = deriveMastery([ev("2026-08-01", "mastered"), ev("2026-08-02", "weak")]);
    assert.equal(r.mastery, "weak");
  });
  it("latest=learning → learning", () => {
    const r = deriveMastery([{ ...ev("2026-08-01"), signal: "mastered" }, { ...ev("2026-08-02"), signal: "learning" }]);
    assert.equal(r.mastery, "learning");
    assert.equal(r.lastAssessedAt, "2026-08-02T00:00:00.000Z");
  });
  it("latest=mastered & prev=null（唯一证据）→ mastered", () => {
    const r = deriveMastery([ev("2026-08-01")]);
    assert.equal(r.mastery, "mastered");
  });
  it("latest=mastered & prev=weak → learning（刚答对但之前错 → 巩固期）", () => {
    const r = deriveMastery([ev("2026-08-01", "weak"), ev("2026-08-02")]);
    assert.equal(r.mastery, "learning");
  });
  it("latest=mastered & prev=mastered → mastered（连续正向）", () => {
    const r = deriveMastery([ev("2026-08-01"), ev("2026-08-02"), ev("2026-08-03")]);
    assert.equal(r.mastery, "mastered");
  });
  it("latest=mastered & prev=learning → mastered（LLM 评估过 + 最近答对）", () => {
    const r = deriveMastery([ev("2026-08-01", "learning"), ev("2026-08-02")]);
    assert.equal(r.mastery, "mastered");
  });
  it("输入乱序也能正确派生（内部按 at 升序）", () => {
    const r = deriveMastery([ev("2026-08-03"), ev("2026-08-01")]); // 乱序，最新 mastered + prev mastered → mastered
    assert.equal(r.mastery, "mastered");
    assert.equal(r.lastAssessedAt, "2026-08-03T00:00:00.000Z");
  });
});

describe("profile-derivations（B3 override 弱覆盖）", () => {
  const derived = { mastery: "learning" as const, lastAssessedAt: "2026-08-10T00:00:00.000Z" };
  const override = { mastery: "mastered" as const, set_at: "2026-08-01T00:00:00.000Z", ttl_seconds: 86400 * 30 };
  it("override=null → 派生值 + overridden=false", () => {
    assert.deepEqual(applyOverride(derived, null, NOW), { ...derived, overridden: false });
  });
  it("有效期内 → override.mastery 完胜 + overridden=true", () => {
    assert.deepEqual(applyOverride(derived, override, "2026-08-15T00:00:00.000Z"), { mastery: "mastered", lastAssessedAt: derived.lastAssessedAt, overridden: true });
  });
  it("已过期 → 派生值回归 + overridden=false", () => {
    assert.deepEqual(applyOverride(derived, override, "2026-09-02T00:00:00.000Z"), { ...derived, overridden: false });
  });
  it("now == 到期时刻 → 视为过期（>=）", () => {
    assert.equal(isOverrideExpired(override, "2026-08-31T00:00:00.000Z"), true);
  });
  it("now < 到期时刻 → 未过期", () => {
    assert.equal(isOverrideExpired(override, "2026-08-30T23:59:59.000Z"), false);
  });
});

describe("profile-derivations（证据去重 + cap）", () => {
  const ev = (source: EvidenceRef["source"], label: string, at: string): EvidenceRef => ({ source, source_label: label, at, signal: "mastered", note: null });
  it("同 source+label+at 视为同一条（去重）", () => {
    const out = dedupeAndCapEvidence([ev("quiz", "测验", "2026-08-01T00:00:00.000Z"), ev("quiz", "测验", "2026-08-01T00:00:00.000Z")]);
    assert.equal(out.length, 1);
  });
  it("cap 到 MAX_EVIDENCE_PER_LEAF，最新在前", () => {
    const points = Array.from({ length: 12 }, (_, i) => ev("mastery", "分数", `2026-08-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`));
    const out = dedupeAndCapEvidence(points);
    assert.equal(out.length, MAX_EVIDENCE_PER_LEAF);
    assert.ok(out[0].at > out[out.length - 1].at, "最新在前");
  });
  it("conceptEquals：去空白 + 精确", () => {
    assert.equal(conceptEquals(" 通分 ", "通分"), true);
    assert.equal(conceptEquals("通分", "约分"), false);
  });
});

describe("profile-service reconcile（C 证据采集/茎叶/派生）", () => {
  let mapService: MapService;
  let service: ProfileService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    service = new ProfileService(mapService, { nowFn: () => NOW });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("茎叶分层：分数(茎) 下挂 通分(虚拟叶)，mastery 证据派生 mastered", async () => {
    await setupStandardMap();
    const profile = await service.reconcileProfile(USER_ID);
    const subject = profile.subjects.find((s) => s.name === "数学")!;
    const fenShu = findByName(subject.knowledge_tree, "分数")!;
    assert.ok(fenShu, "树上有分数节点");
    const tongFen = findByName(fenShu.children, "通分")!;
    assert.ok(tongFen, "分数下有通分虚拟叶");
    assert.equal(tongFen.source, "map");
    assert.equal(tongFen.mastery, "mastered");
    assert.equal(tongFen.evidence.length, 1);
    assert.equal(tongFen.evidence[0].source, "mastery");
    assert.equal(tongFen.evidence[0].source_label, "分数");
    assert.equal(tongFen.last_assessed_at, "2026-08-10T09:00:00.000Z");
  });

  it("相遇规则：concept 名 == 某 map 节点 label → 并入该节点（不新建虚拟叶）", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction"] });
    await writeNodeFile("math-fraction", "分数");
    await writeMasteryConcepts("math-fraction", [
      { concept: "分数", status: "mastered", last_assessed_at: "2026-08-10T09:00:00.000Z", note: null },
    ]);
    const profile = await service.reconcileProfile(USER_ID);
    const fenShu = findByName(profile.subjects[0].knowledge_tree, "分数")!;
    assert.equal(fenShu.evidence.length, 1, "分数节点本身作为叶子挂证据");
    assert.equal(fenShu.children.length, 0, "不再新建同名的通分虚拟叶");
  });

  it("quiz 证据：recent_results 近五次窗口决定 signal", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-quiz"] });
    await writeNodeFile("math-fraction", "分数");
    await writeNodeFile("math-fraction-quiz", "分数测验", { node_type: "page:quiz" });
    await writeQuizEval("math-fraction-quiz", "2026-08-15T10:00:00.000Z", [
      { question_ref: "Q1", concepts: ["通分"], recent_results: [false, false, false, false, true] }, // → learning
      { question_ref: "Q2", concepts: ["约分"], recent_results: [] }, // 无历史 → 不产生点
    ]);
    const profile = await service.reconcileProfile(USER_ID);
    const tongFen = findByName(profile.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.mastery, "learning", "[F,F,F,F,T] → learning");
    assert.equal(tongFen.evidence[0].source, "quiz");
    assert.equal(tongFen.evidence[0].signal, "learning");
    const yueFen = findByName(profile.subjects[0].knowledge_tree, "约分");
    assert.ok(!yueFen, "recent_results 空不产生叶");
  });

  it("quiz 多题考同一概念且信号不同：每题一个点都保留（不被同 at 去重折叠）", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-quiz"] });
    await writeNodeFile("math-fraction", "分数");
    await writeNodeFile("math-fraction-quiz", "分数测验", { node_type: "page:quiz" });
    // 同一测验、同一 taken_at：Q1 最新错(weak)，Q2 最新对且错<2(mastered)
    await writeQuizEval("math-fraction-quiz", "2026-08-15T10:00:00.000Z", [
      { question_ref: "Q1", concepts: ["通分"], recent_results: [true, false] },          // weak
      { question_ref: "Q2", concepts: ["通分"], recent_results: [true, true, true] },      // mastered
    ]);
    const profile = await service.reconcileProfile(USER_ID);
    const tongFen = findByName(profile.subjects[0].knowledge_tree, "通分")!;
    assert.ok(tongFen, "通分叶存在");
    assert.equal(tongFen.evidence.length, 2, "两题两个证据点（不同信号不可折叠）");
    // 同时刻：按题目顺序，最新=Q2 mastered、前=Q1 weak → 巩固期 learning
    assert.equal(tongFen.mastery, "learning", "最新 mastered + 前一条 weak → learning");
  });

  it("quiz 多题同概念同信号：去重为一个点且二次 reconcile 幂等", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-quiz"] });
    await writeNodeFile("math-fraction", "分数");
    await writeNodeFile("math-fraction-quiz", "分数测验", { node_type: "page:quiz" });
    await writeQuizEval("math-fraction-quiz", "2026-08-15T10:00:00.000Z", [
      { question_ref: "Q1", concepts: ["通分"], recent_results: [true, true, true] },
      { question_ref: "Q2", concepts: ["通分"], recent_results: [false, true, true] }, // false<2 → mastered
    ]);
    const p1 = await service.reconcileProfile(USER_ID);
    const leaf1 = findByName(p1.subjects[0].knowledge_tree, "通分")!;
    assert.equal(leaf1.evidence.length, 1, "同信号同时刻去重为一个点");
    const p2 = await service.reconcileProfile(USER_ID);
    const leaf2 = findByName(p2.subjects[0].knowledge_tree, "通分")!;
    assert.equal(leaf2.evidence.length, 1, "二次 reconcile 幂等");
    assert.equal(leaf2.mastery, "mastered");
  });

  it("wrongbook 证据：匹配 concept → weak", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-wrongbook"] });
    await writeNodeFile("math-fraction", "分数");
    await writeNodeFile("math-fraction-wrongbook", "分数错题本", { node_type: "page:wrongbook" });
    await writeWrongbook("math-fraction-wrongbook", [{ concept: "通分", last_wrong_at: "2026-08-12T10:00:00.000Z" }]);
    const profile = await service.reconcileProfile(USER_ID);
    const tongFen = findByName(profile.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.mastery, "weak");
    assert.equal(tongFen.evidence[0].source, "wrongbook");
    assert.equal(tongFen.evidence[0].signal, "weak");
    assert.equal(tongFen.evidence[0].source_label, "分数错题本");
  });

  it("树不交叉：跨节点重复 concept 合并到同一叶", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-extra"] });
    await writeNodeFile("math-fraction", "分数");
    await writeNodeFile("math-fraction-extra", "分数练习");
    await writeMasteryConcepts("math-fraction", [
      { concept: "通分", status: "mastered", last_assessed_at: "2026-08-10T09:00:00.000Z", note: null },
    ]);
    await writeMasteryConcepts("math-fraction-extra", [
      { concept: "通分", status: "weak", last_assessed_at: "2026-08-11T09:00:00.000Z", note: null },
    ]);
    const profile = await service.reconcileProfile(USER_ID);
    const leaves = profile.subjects[0].knowledge_tree;
    // 递归找所有名为通分的节点
    const hits: string[] = [];
    const walk = (ns: KnowledgePointNode[]) => { for (const n of ns) { if (n.name === "通分") hits.push(n.name); walk(n.children); } };
    walk(leaves);
    assert.equal(hits.length, 1, "只有一个通分叶（树不交叉）");
    const leaf = findByName(leaves, "通分")!;
    assert.equal(leaf.evidence.length, 2, "两处证据合并到同一叶");
    // 最新证据 weak（08-11）→ 派生 weak
    assert.equal(leaf.mastery, "weak");
  });

  it("map 删节点后 reconcile：旧叶保留为 history（additive），证据不丢", async () => {
    await setupStandardMap();
    const p1 = await service.reconcileProfile(USER_ID);
    assert.equal(findByName(p1.subjects[0].knowledge_tree, "通分")?.source, "map");

    // 从 map 删除分数节点（把 math 的子节点清空）
    await writeNodeFile("math", "数学", { children: [] });
    await fse.remove(path.join(DATA_DIR, USER_ID, "nodes", "math-fraction"));

    const p2 = await service.reconcileProfile(USER_ID);
    const tongFen = findByName(p2.subjects[0].knowledge_tree, "通分")!;
    assert.ok(tongFen, "旧叶保留");
    assert.equal(tongFen.source, "history");
    assert.equal(tongFen.evidence.length, 1, "历史证据不丢");
    assert.equal(tongFen.mastery, "mastered");
  });

  it("whole subject 从 map 移除后保留为 history 学科", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction"] });
    await writeNodeFile("math-fraction", "分数");
    await writeMasteryConcepts("math-fraction", [
      { concept: "通分", status: "mastered", last_assessed_at: "2026-08-10T09:00:00.000Z", note: null },
    ]);
    const p1 = await service.reconcileProfile(USER_ID);
    assert.equal(p1.subjects.length, 1);

    // 地图改成只有英语学科
    await writeNodeFile("english", "英语", {});
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "map.json"), {
      _version: CURRENT_DATA_VERSION, id: "root", label: "root",
      children: [{ id: "english", label: "英语", ref: "nodes/english/node.json" }],
    });
    const p2 = await service.reconcileProfile(USER_ID);
    const math = p2.subjects.find((s) => s.name === "数学")!;
    assert.ok(math, "数学学科整体保留");
    assert.equal(findByName(math.knowledge_tree, "通分")?.source, "history");
  });

  it("学科整体从 map 删除后：history 学科 stats 中 map 派生计数归零（node_count/learned_count/quizzes）", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-quiz"] });
    await writeNodeFile("math-fraction", "分数", { status: "mastered" });
    await writeNodeFile("math-fraction-quiz", "分数测验", { node_type: "page:quiz" });
    await writeQuizEval("math-fraction-quiz", "2026-08-15T10:00:00.000Z", [
      { question_ref: "Q1", concepts: ["通分"], recent_results: [true, true, true] },
    ]);
    const p1 = await service.reconcileProfile(USER_ID);
    assert.equal(p1.subjects[0].stats.node_count, 3);

    // 地图改成只有英语学科 → 数学变 history
    await writeNodeFile("english", "英语", {});
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "map.json"), {
      _version: CURRENT_DATA_VERSION, id: "root", label: "root",
      children: [{ id: "english", label: "英语", ref: "nodes/english/node.json" }],
    });
    const p2 = await service.reconcileProfile(USER_ID);
    const math = p2.subjects.find((s) => s.name === "数学")!;
    assert.ok(math, "数学学科保留为 history");
    assert.equal(math.stats.node_count, 0, "history 学科无当前 map 节点 → node_count=0");
    assert.equal(math.stats.learned_count, 0, "history 学科 learned_count=0");
    assert.equal(math.stats.quizzes, 0, "history 学科 quizzes=0");
  });

  it("stats：node_count / learned_count / quizzes 按当前 map 计算", async () => {
    await initMap();
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-quiz"] });
    await writeNodeFile("math-fraction", "分数", { status: "mastered" });
    await writeNodeFile("math-fraction-quiz", "分数测验", { node_type: "page:quiz" });
    await writeQuizEval("math-fraction-quiz", "2026-08-15T10:00:00.000Z", [
      { question_ref: "Q1", concepts: ["通分"], recent_results: [true, true, true, true, true] },
    ]);
    const p = await service.reconcileProfile(USER_ID);
    const math = p.subjects.find((s) => s.name === "数学")!;
    assert.equal(math.stats.node_count, 3, "含 math 自身 + 分数 + 分数测验");
    assert.equal(math.stats.learned_count, 1, "只有分数 mastered ≠ unvisited");
    assert.equal(math.stats.quizzes, 1, "分数测验有 quiz-evaluation.json");
  });

  it("幂等：同输入两次 reconcile 输出完全一致（注入时钟恒定 → 含 reconcile_at 也一致）", async () => {
    await setupStandardMap();
    const p1 = await service.reconcileProfile(USER_ID);
    const p2 = await service.reconcileProfile(USER_ID);
    assert.deepEqual(p1, p2);
    assert.deepEqual(stripMeta(p1), stripMeta(p2));
  });

  it("单飞并发：并行 reconcile 复用同一 promise，结果一致且文件合法", async () => {
    await setupStandardMap();
    const [a, b] = await Promise.all([
      service.reconcileProfile(USER_ID),
      service.reconcileProfile(USER_ID),
    ]);
    assert.deepEqual(stripMeta(a), stripMeta(b));
    const onDisk = await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json"));
    assert.ok(onDisk.subjects !== undefined);
    assert.ok(!(await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json.tmp"))), "无 tmp 残留");
  });

  it("失败不阻断：损坏的 profile.json 不 throw，重建默认 profile", async () => {
    await setupStandardMap();
    await fse.writeFile(path.join(DATA_DIR, USER_ID, "profile.json"), "{ not valid json !!!", "utf-8");
    const profile = await service.reconcileProfile(USER_ID);
    assert.equal(profile.subjects[0].name, "数学"); // 从 map 重建
  });

  it("student 字段 reconcile 不覆盖（用户编辑保留）", async () => {
    await setupStandardMap();
    await service.patchStudent(USER_ID, { grade: "初二", level: "middle" });
    await service.reconcileProfile(USER_ID);
    const p = await service.reconcileProfile(USER_ID);
    assert.equal(p.student.grade, "初二");
    assert.equal(p.student.level, "middle");
  });

  it("override 有效期内 reconcile 保留并生效；过期后派生值回归但残留字段保留", async () => {
    await setupStandardMap();
    // 初期派生 mastered
    await service.setOverride(USER_ID, { subject: "数学", path: "分数.通分", mastery: "weak", ttlSeconds: 1 });

    const expiredService = new ProfileService(mapService, { nowFn: () => "2026-08-18T12:00:02.000Z" }); // set_at=12:00:00 + 1s → 已过期
    const p = await expiredService.reconcileProfile(USER_ID);
    const tongFen = findByName(p.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.overridden, false, "过期后 overridden=false");
    assert.equal(tongFen.mastery, "mastered", "过期后派生值回归（evidence 是 mastered）");
    assert.ok(tongFen.override, "残留 override 字段不自动清理");
  });

  it("same-run 有效期内 override 完胜（不因新证据降权）", async () => {
    await setupStandardMap();
    await service.setOverride(USER_ID, { subject: "数学", path: "分数.通分", mastery: "mastered", ttlSeconds: 86400 });
    // 添加 quiz 错误证据（weak 信号）但 override 有效期内
    await writeNodeFile("math-fraction-quiz", "分数测验", { node_type: "page:quiz" });
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-fraction-quiz"] });
    await writeQuizEval("math-fraction-quiz", "2026-08-17T10:00:00.000Z", [
      { question_ref: "Q1", concepts: ["通分"], recent_results: [false] },
    ]);
    const p = await service.reconcileProfile(USER_ID);
    const tongFen = findByName(p.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.overridden, true);
    assert.equal(tongFen.mastery, "mastered", "override 有效期内完胜");
    assert.equal(tongFen.evidence.length, 2, "证据仍被记录");
  });
});

describe("profile-service getProfile（D1 按需加载）", () => {
  let mapService: MapService;
  let service: ProfileService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    service = new ProfileService(mapService, { nowFn: () => NOW });
    await setupStandardMap();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("depth1：student + 学科名/统计（无树、无 summary）", async () => {
    const p = await service.getProfile(USER_ID, { reconcile: true, depth: 1 });
    const math = p.subjects![0];
    assert.ok(Array.isArray(math.knowledge_tree) && math.knowledge_tree.length === 0, "无树");
    assert.equal(math.mastery_summary, undefined);
    assert.ok(math.stats.node_count >= 1);
  });

  it("depth2+scope.subject：学科有 summary + 主题名（无 evidence）", async () => {
    const p = await service.getProfile(USER_ID, { reconcile: true, depth: 2, scope: { subject: "数学" } });
    const math = p.subjects!.find((s) => s.name === "数学")!;
    const fenShu = findByName(math.knowledge_tree, "分数")!;
    assert.ok(fenShu);
    assert.deepEqual(fenShu.evidence, [], "depth2 不带 evidence");
    assert.deepEqual(fenShu.children[0]?.evidence ?? [], [], "子树也不带 evidence");
  });

  it("depth3+scope.subject+topic：topic 子树完整展开（含 evidence）", async () => {
    const p = await service.getProfile(USER_ID, { reconcile: true, depth: 3, scope: { subject: "数学", topic: "分数" } });
    const math = p.subjects!.find((s) => s.name === "数学")!;
    assert.equal(math.knowledge_tree.length, 1, "只聚焦分数子树");
    const fenShu = math.knowledge_tree[0];
    assert.equal(fenShu.name, "分数");
    const tongFen = findByName(fenShu.children, "通分")!;
    assert.ok(tongFen);
    assert.ok(tongFen.evidence.length >= 1, "depth3 含 evidence");
    assert.equal(tongFen.evidence[0].source, "mastery");
  });

  it("topic 未命中 → 回退 depth2 形状（不抛错）", async () => {
    const p = await service.getProfile(USER_ID, { reconcile: true, depth: 3, scope: { subject: "数学", topic: "不存在" } });
    const math = p.subjects!.find((s) => s.name === "数学")!;
    assert.ok(math.knowledge_tree.length >= 1);
    assert.deepEqual(findByName(math.knowledge_tree, "分数")?.evidence ?? [], [], "未命中不展开详情");
  });

  it("惰性兜底：reconcile_at 超阈值 → getProfile 后台刷新", async () => {
    await service.reconcileProfile(USER_ID); // reconcile_at = NOW
    const staleService = new ProfileService(mapService, { nowFn: () => "2026-08-19T12:00:00.000Z", staleMs: 0 });
    await staleService.getProfile(USER_ID);
    // 等待后台刷新落盘（fire-and-forget，轮询确认）
    const target = path.join(DATA_DIR, USER_ID, "profile.json");
    for (let i = 0; i < 50; i++) {
      const raw = await fse.readJson(target);
      if (raw.reconcile_at === "2026-08-19T12:00:00.000Z") return;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("后台刷新未在 1s 内更新 reconcile_at");
  });
});

describe("profile-service 写入接口（D2/D3/D4）", () => {
  let mapService: MapService;
  let service: ProfileService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    service = new ProfileService(mapService, { nowFn: () => NOW });
    await setupStandardMap();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("patchStudent：merges patch + 持久化", async () => {
    const p = await service.patchStudent(USER_ID, { grade: "初一", preferred_difficulty: "medium" });
    assert.equal(p.student.grade, "初一");
    assert.equal(p.student.preferred_difficulty, "medium");
    const reload = await service.getProfile(USER_ID, { reconcile: true, depth: 1 });
    assert.equal(reload.student!.grade, "初一");
  });

  it("patchStudent：非法枚举值被拒绝", async () => {
    await assert.rejects(async () => {
      await service.patchStudent(USER_ID, { level: "graduate" as never });
    });
  });

  it("setOverride：叶子 mastery 立即生效 + overridden=true + 持久化", async () => {
    const p = await service.setOverride(USER_ID, { subject: "数学", path: "分数.通分", mastery: "learning", reason: "手感不好" });
    const tongFen = findByName(p.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.mastery, "learning");
    assert.equal(tongFen.overridden, true);
    assert.equal(tongFen.override?.reason, "手感不好");
    const reload = await service.getProfile(USER_ID, { reconcile: true, depth: 3, scope: { subject: "数学", topic: "分数" } });
    const rt = findByName(reload.subjects![0].knowledge_tree, "通分")!;
    assert.equal(rt.overridden, true);
  });

  it("setOverride：路径不存在 → throw", async () => {
    await assert.rejects(
      () => service.setOverride(USER_ID, { subject: "数学", path: "分数.不存在", mastery: "mastered" }),
      /not found/,
    );
  });

  it("setOverride：非法 mastery → throw", async () => {
    await assert.rejects(
      () => service.setOverride(USER_ID, { subject: "数学", path: "分数.通分", mastery: "unknown" as never }),
      /illegal override mastery/,
    );
  });

  it("clearOverride：置 null，回派生值", async () => {
    await service.setOverride(USER_ID, { subject: "数学", path: "分数.通分", mastery: "weak", ttlSeconds: 86400 });
    const p = await service.clearOverride(USER_ID, { subject: "数学", path: "分数.通分" });
    const tongFen = findByName(p.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.override, null);
    assert.equal(tongFen.overridden, false);
    assert.equal(tongFen.mastery, "mastered", "回派生值（evidence mastered）");
  });

  it("clearOverride：路径不存在 → throw", async () => {
    await assert.rejects(
      () => service.clearOverride(USER_ID, { subject: "数学", path: "分数.不存在" }),
      /not found/,
    );
  });

  it("setOverride/clearOverride 作用于无直接证据的茎节点（相遇规则：概念名==节点 label）", async () => {
    // setupStandardMap：分数(茎) 下有 通分 叶；分数自身无证据 → 派生 unknown
    await service.setOverride(USER_ID, { subject: "数学", path: "分数", mastery: "weak", ttlSeconds: 86400 });
    const p1 = await service.reconcileProfile(USER_ID);
    const fenShu = findByName(p1.subjects[0].knowledge_tree, "分数")!;
    assert.equal(fenShu.mastery, "weak", "茎节点 override 生效");
    assert.equal(fenShu.overridden, true);
    assert.equal(fenShu.evidence.length, 0, "茎节点本身仍无证据");

    const p2 = await service.clearOverride(USER_ID, { subject: "数学", path: "分数" });
    const fs2 = findByName(p2.subjects[0].knowledge_tree, "分数")!;
    assert.equal(fs2.override, null);
    assert.equal(fs2.mastery, "unknown", "撤销后无证据 → unknown");
    assert.equal(fs2.overridden, false);
  });
});

describe("profile-service E2：per-user git 跟踪 profile.json（现有行为守护）", () => {
  let mapService: MapService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    await setupStandardMap();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("reconcile 写盘后 profile.json 被 per-user git 自动跟踪（GITIGNORE 不含它）", async () => {
    const service = new ProfileService(mapService, { nowFn: () => NOW });
    await service.reconcileProfile(USER_ID);

    const git = new GitStateService(DATA_DIR);
    await git.ensureRepo(USER_ID);
    await git.autoCommit(USER_ID, "profile snapshot");
    const files = await git.listFilesAtCommit(USER_ID, "HEAD");
    assert.ok(files.includes("profile.json"), `profile.json 应被跟踪，实际: ${files.join(",")}`);
    assert.ok(files.includes("map.json"), "map.json 仍被跟踪（回归）");
    const content = await git.readFileAtCommit(USER_ID, "HEAD", "profile.json");
    assert.ok(content && content.includes('"subjects"'), "HEAD 中 profile.json 有内容");
  });
});

// 显式使用 emptyProfile 以保持 import 有效（编译期 guard）
describe("emptyProfile guard", () => {
  it("usable", () => {
    assert.deepEqual(emptyProfile().subjects, []);
  });
});

// ---------------------------------------------------------------------------
// recordProbeEvidence（增量 1：probe 证据底座，docs/profile/09 §6.3/§9）
// ---------------------------------------------------------------------------
describe("profile-service recordProbeEvidence（probe 证据底座）", () => {
  let mapService: MapService;
  let service: ProfileService;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(DATA_DIR);
    service = new ProfileService(mapService, { nowFn: () => NOW });
    await setupStandardMap();
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("命中已有叶：probe weak 追加到 mastery 叶 → mastery 翻 weak、evidence[0]=probe（最新在前）、last_assessed_at=at", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "通分", signal: "weak", note: "问卷第1题未答对" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const tongFen = findByName(p.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.mastery, "weak", "最新 probe weak 覆盖旧 mastered");
    assert.equal(tongFen.evidence.length, 2, "mastery + probe 两条证据");
    assert.equal(tongFen.evidence[0].source, "probe");
    assert.equal(tongFen.evidence[0].at, "2026-08-22T10:30:00.000Z", "最新在前");
    assert.equal(tongFen.evidence[0].note, "问卷第1题未答对");
    assert.equal(tongFen.last_assessed_at, "2026-08-22T10:30:00.000Z");
  });

  it("命中茎（相遇规则）：concept=分数 → 证据挂茎节点本身，子叶不受影响", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "分数", signal: "learning" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const fenShu = findByName(p.subjects[0].knowledge_tree, "分数")!;
    assert.equal(fenShu.evidence.length, 1);
    assert.equal(fenShu.evidence[0].source, "probe");
    assert.equal(fenShu.mastery, "learning");
    const tongFen = findByName(fenShu.children, "通分")!;
    assert.equal(tongFen.evidence.length, 1, "子叶原有 mastery 证据不动");
  });

  it("未命中：学科根新建虚拟叶 source=probe，单证据派生 mastery", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const leaf = p.subjects[0].knowledge_tree.find((n) => n.name === "直角三角形")!;
    assert.ok(leaf, "虚拟叶挂在学科根");
    assert.equal(leaf.source, "probe");
    assert.equal(leaf.mastery, "weak", "唯一证据 weak → weak");
    assert.equal(leaf.evidence.length, 1);
    assert.equal(leaf.children.length, 0);
  });

  it("学科未命中：新建学科 + probe 叶，stats.weak_count 计入 weak", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "物理",
      entries: [{ concept: "光的反射", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    assert.equal(p.subjects.length, 2, "数学 + 新建物理");
    const physics = p.subjects.find((s) => s.name === "物理")!;
    assert.equal(physics.knowledge_tree[0].name, "光的反射");
    assert.equal(physics.knowledge_tree[0].source, "probe");
    assert.equal(physics.stats.weak_count, 1);
  });

  it("weak_count 只计 weak：learning 信号不计入", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "learning", note: "自述未学" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    assert.equal(p.subjects[0].stats.weak_count, 0, "learning 不进薄弱统计");
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.note, null, "note 存证据上而非节点 note");
    assert.equal(leaf.evidence[0].note, "自述未学");
  });

  it("空白归一：' 直角三角形 '（带空白）命中同名叶", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "  直角三角形  ", signal: "weak" }],
      at: "2026-08-22T11:00:00.000Z",
    });
    const leaves = p.subjects[0].knowledge_tree.filter((n) => conceptEqualsTrim(n.name, "直角三角形"));
    assert.equal(leaves.length, 1, "不因空白差异新建第二个叶");
    assert.equal(leaves[0].evidence.length, 2);
  });

  it("幂等去重：同 entry 两次调用 → 证据仍 1 条（source+label+at+signal 相同）", async () => {
    const opts = {
      subject: "数学",
      entries: [{ concept: "直角三角形" as const, signal: "weak" as const }],
      at: "2026-08-22T10:30:00.000Z",
    };
    await service.recordProbeEvidence(USER_ID, opts);
    const p = await service.recordProbeEvidence(USER_ID, opts);
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.evidence.length, 1);
  });

  it("cap：连续多次不同 at 的 probe 证据 → 最多 MAX_EVIDENCE_PER_LEAF 条、最新在前", async () => {
    for (let i = 0; i < 10; i++) {
      await service.recordProbeEvidence(USER_ID, {
        subject: "数学",
        entries: [{ concept: "直角三角形", signal: "weak" }],
        at: `2026-08-${String(13 + i).padStart(2, "0")}T10:00:00.000Z`, // 08-13 ~ 08-22
      });
    }
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [],
    });
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.evidence.length, MAX_EVIDENCE_PER_LEAF, "cap 到上限");
    assert.equal(leaf.evidence[0].at, "2026-08-22T10:00:00.000Z", "最新在前");
    assert.equal(leaf.last_assessed_at, "2026-08-22T10:00:00.000Z");
  });

  it("override 有效期内完胜：probe weak 不改 mastery，但证据仍记录", async () => {
    await service.setOverride(USER_ID, { subject: "数学", path: "分数.通分", mastery: "mastered" });
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "通分", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const tongFen = findByName(p.subjects[0].knowledge_tree, "通分")!;
    assert.equal(tongFen.mastery, "mastered", "override 完胜");
    assert.equal(tongFen.overridden, true);
    assert.equal(tongFen.evidence.length, 2, "probe 证据仍被记录");
  });

  it("reconcile 存活①：概念不在 map → 叶保留且 source 仍为 probe（修复点：原被误标 history）", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const p = await service.reconcileProfile(USER_ID);
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.ok(leaf, "probe 叶跨 reconcile 保留");
    assert.equal(leaf.source, "probe", "source 保持 probe（不再误标 history）");
    assert.equal(leaf.evidence.length, 1, "证据不丢");
    assert.equal(leaf.mastery, "weak");
  });

  it("reconcile 存活②：概念后来成为 map 节点 label → 并入茎、source 回归 map、probe 证据保留", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-right-tri"] });
    await writeNodeFile("math-right-tri", "直角三角形");
    const p = await service.reconcileProfile(USER_ID);
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.source, "map", "并入 map 茎后来源回归 map");
    assert.equal(leaf.evidence.length, 1, "probe 证据随叶合并保留");
    assert.equal(leaf.evidence[0].source, "probe");
  });

  it("reconcile 存活③：整学科从 map 移除 → markHistory 不误标 probe 叶（修复点）", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    // 地图改成只有英语学科 → 数学整体走 markHistory 保留路径
    await writeNodeFile("english", "英语", {});
    await fse.writeJson(path.join(DATA_DIR, USER_ID, "map.json"), {
      _version: CURRENT_DATA_VERSION, id: "root", label: "root",
      children: [{ id: "english", label: "英语", ref: "nodes/english/node.json" }],
    });
    const p = await service.reconcileProfile(USER_ID);
    const math = p.subjects.find((s) => s.name === "数学")!;
    assert.ok(math, "数学学科整体保留");
    const fenShu = findByName(math.knowledge_tree, "分数")!;
    assert.equal(fenShu.source, "history", "map 来源茎正常降级 history");
    const probeLeaf = findByName(math.knowledge_tree, "直角三角形")!;
    assert.equal(probeLeaf.source, "probe", "probe 来源叶不误标 history");
    assert.equal(probeLeaf.evidence.length, 1, "证据不丢");
  });

  it("空 entries no-op：不写盘、updated_at 不变", async () => {
    await service.reconcileProfile(USER_ID); // updated_at = NOW
    const laterService = new ProfileService(mapService, { nowFn: () => "2026-08-25T00:00:00.000Z" });
    await laterService.recordProbeEvidence(USER_ID, { subject: "数学", entries: [] });
    const raw = await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json"));
    assert.equal(raw.updated_at, NOW, "未写盘（若写盘 updated_at 会变成 08-25）");
  });

  it("空 subject → throw", async () => {
    await assert.rejects(
      () => service.recordProbeEvidence(USER_ID, { subject: "  ", entries: [{ concept: "通分", signal: "weak" }] }),
      /subject/,
    );
  });

  it("空 concept 跳过：其余 entry 正常生效", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [
        { concept: "   ", signal: "weak" },
        { concept: "直角三角形", signal: "weak" },
      ],
      at: "2026-08-22T10:30:00.000Z",
    });
    const probeLeaves = p.subjects[0].knowledge_tree.filter((n) => n.source === "probe");
    assert.equal(probeLeaves.length, 1, "只建了直角三角形一个 probe 叶");
    assert.equal(probeLeaves[0].name, "直角三角形");
  });

  it("冷启动：无 profile.json 直接 record → 落盘成功且后续 reconcile 保留", async () => {
    assert.equal(await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json")), false);
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    assert.equal(p.subjects[0].name, "数学");
    assert.ok(await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json")));
    const p2 = await service.reconcileProfile(USER_ID);
    const leaf = findByName(p2.subjects[0].knowledge_tree, "直角三角形")!;
    assert.ok(leaf, "reconcile 后 probe 叶保留");
    assert.equal(leaf.source, "probe");
  });

  it("原子写：写入后无 .tmp 残留", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    assert.ok(!(await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json.tmp"))));
  });

  // -------------------------------------------------------------------------
  // REVIEW（隔离评审 TDD）：以下用例断言"期望行为"——修复前失败即为真 bug，
  // 通过则保留为回归用例。按怀疑维度分组：边界 / 异常 / 类型 / 状态转移 / 并发。
  // -------------------------------------------------------------------------

  it("REVIEW(边界): 同批重复 concept 不同 signal → 两条证据都保留且派生确定（latest=mastered & prev=weak → learning）", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [
        { concept: "直角三角形", signal: "weak", note: "第1题答错" },
        { concept: "直角三角形", signal: "mastered", note: "第2题答对" },
      ],
      at: "2026-08-22T10:30:00.000Z",
    });
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.evidence.length, 2, "同批两条不同 signal 不可折叠");
    assert.equal(leaf.mastery, "learning", "latest=mastered + prev=weak → 巩固期 learning");
  });

  it("REVIEW(边界): 空 entries 且无 profile.json → 返回空档案且不落盘", async () => {
    const p = await service.recordProbeEvidence(USER_ID, { subject: "数学", entries: [] });
    assert.deepEqual(p.subjects, []);
    assert.equal(await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json")), false, "不创建文件");
  });

  it("REVIEW(边界): subject 输入带空白 → trim 归一命中既有学科，不新建重复学科", async () => {
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "  数学  ",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    assert.equal(p.subjects.length, 1, "不出现重复学科");
    assert.equal(p.subjects[0].name, "数学");
  });

  it("REVIEW(异常): profile.json 损坏时 record → 不抛错，重建档案并落盘 probe 证据", async () => {
    await service.reconcileProfile(USER_ID);
    await fse.writeFile(path.join(DATA_DIR, USER_ID, "profile.json"), "{ broken !!!", "utf-8");
    const p = await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.ok(leaf, "损坏档案重建后 probe 叶存在");
    const onDisk = UserProfileSchema.parse(await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json")));
    assert.ok(findByName(onDisk.subjects[0].knowledge_tree, "直角三角形"), "磁盘落盘成功");
  });

  it("REVIEW(异常): at 非 ISO datetime（缺时间部分）→ 拒绝且磁盘不落该证据、既有档案不破坏", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    await assert.rejects(() =>
      service.recordProbeEvidence(USER_ID, {
        subject: "数学",
        entries: [{ concept: "乘方", signal: "weak" }],
        at: "2026-08-22",
      })
    );
    const onDisk = UserProfileSchema.parse(await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json")));
    assert.ok(!findByName(onDisk.subjects[0].knowledge_tree, "乘方"), "非法 at 的证据未落盘");
    assert.ok(findByName(onDisk.subjects[0].knowledge_tree, "直角三角形"), "既有 probe 证据未被破坏");
  });

  it("REVIEW(类型): signal 非法值（unknown 渗入）→ 运行时拒绝且不落盘", async () => {
    await assert.rejects(() =>
      service.recordProbeEvidence(USER_ID, {
        subject: "数学",
        entries: [{ concept: "乘方", signal: "unknown" as never }],
        at: "2026-08-22T10:30:00.000Z",
      })
    );
    if (await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json"))) {
      const onDisk = UserProfileSchema.parse(await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json")));
      const math = onDisk.subjects.find((s) => s.name === "数学");
      assert.ok(!findByName(math?.knowledge_tree ?? [], "乘方"), "非法 signal 的证据未落盘");
    }
  });

  it("REVIEW(状态转移): probe 证据挂茎（相遇规则命中“分数”）→ 跨 reconcile 存活于茎、子叶不受影响", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "分数", signal: "learning" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    const p = await service.reconcileProfile(USER_ID);
    const fenShu = findByName(p.subjects[0].knowledge_tree, "分数")!;
    assert.equal(fenShu.evidence.length, 1, "茎上的 probe 证据跨 reconcile 保留");
    assert.equal(fenShu.evidence[0].source, "probe");
    assert.ok(findByName(fenShu.children, "通分"), "子叶不受影响");
  });

  it("REVIEW(状态转移): probe→map→map 删除：source 三值流转收敛 history，probe 证据全程保留", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    // map 出现同名节点 → 并入茎、source 回归 map
    await writeNodeFile("math", "数学", { children: ["math-fraction", "math-right-tri"] });
    await writeNodeFile("math-right-tri", "直角三角形");
    const p1 = await service.reconcileProfile(USER_ID);
    assert.equal(findByName(p1.subjects[0].knowledge_tree, "直角三角形")?.source, "map");
    // map 再删除该节点 → 曾为 map 节点 → 降级 history
    await writeNodeFile("math", "数学", { children: ["math-fraction"] });
    await fse.remove(path.join(DATA_DIR, USER_ID, "nodes", "math-right-tri"));
    const p2 = await service.reconcileProfile(USER_ID);
    const leaf = findByName(p2.subjects[0].knowledge_tree, "直角三角形")!;
    assert.ok(leaf, "叶保留");
    assert.equal(leaf.source, "history", "曾是 map 节点 → 删除后降级 history");
    assert.equal(leaf.evidence.length, 1, "probe 证据不丢");
    assert.equal(leaf.mastery, "weak");
  });

  it("REVIEW(状态转移): probe 叶上的 override 跨 reconcile 保留且有效期内完胜 probe 证据", async () => {
    await service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    await service.setOverride(USER_ID, { subject: "数学", path: "直角三角形", mastery: "mastered", ttlSeconds: 86400 });
    const p = await service.reconcileProfile(USER_ID);
    const leaf = findByName(p.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.source, "probe");
    assert.ok(leaf.override, "override 随 probe 叶保留");
    assert.equal(leaf.mastery, "mastered", "有效期内完胜 probe weak 证据");
    assert.equal(leaf.overridden, true);
  });

  it("REVIEW(并发): record 写盘窗口内并发 reconcile 不得丢 probe 证据（丢更新竞态）", async () => {
    await service.reconcileProfile(USER_ID); // 基线（闸门安装前，不计序）
    const gate = installWriteGate(service, [1, 2]); // #0=record 内部 reconcile；#1=record 自身写；#2=并发 reconcile 写
    const recordP = service.recordProbeEvidence(USER_ID, {
      subject: "数学",
      entries: [{ concept: "直角三角形", signal: "weak" }],
      at: "2026-08-22T10:30:00.000Z",
    });
    assert.ok(await gate.waitFor(1), "record 应卡在写盘门口");
    const reconP = service.reconcileProfile(USER_ID); // 交错：并发 reconcile
    const staleWriteArrived = await gate.waitFor(2, 1000); // 修复前：读到旧档的写在 record 落盘前已到门口；修复后：排队等 record，1s 内不会到
    gate.release(1); // record 写盘落盘
    await recordP;
    assert.ok(await gate.waitFor(2), "并发 reconcile 的写盘最终到达");
    gate.release(2);
    const reconned = await reconP;
    void staleWriteArrived; // 诊断信息：修复前 true / 修复后 false
    // 最终磁盘：probe 叶必须存活（修复前：并发 reconcile 基于旧档重算后写覆盖 → probe 丢失）
    const onDisk = UserProfileSchema.parse(await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json")));
    const leaf = findByName(onDisk.subjects[0].knowledge_tree, "直角三角形");
    assert.ok(leaf, "磁盘上 probe 叶存活（丢更新已修复）");
    assert.equal(leaf.evidence.length, 1);
    const leafInRecon = findByName(reconned.subjects[0].knowledge_tree, "直角三角形");
    assert.ok(leafInRecon, "并发 reconcile 的返回值也包含 probe 叶");
  });

  it("REVIEW(并发): 两条 recordProbeEvidence 并发（不同 at）→ 串行落盘，两条证据都保留且无 tmp 残留", async () => {
    const [, second] = await Promise.all([
      service.recordProbeEvidence(USER_ID, {
        subject: "数学",
        entries: [{ concept: "直角三角形", signal: "weak" }],
        at: "2026-08-22T10:00:00.000Z",
      }),
      service.recordProbeEvidence(USER_ID, {
        subject: "数学",
        entries: [{ concept: "直角三角形", signal: "mastered" }],
        at: "2026-08-22T11:00:00.000Z",
      }),
    ]);
    const onDisk = UserProfileSchema.parse(await fse.readJson(path.join(DATA_DIR, USER_ID, "profile.json")));
    assert.equal(onDisk.subjects.filter((s) => s.name === "数学").length, 1, "无双学科");
    const leaf = findByName(onDisk.subjects[0].knowledge_tree, "直角三角形")!;
    assert.equal(leaf.evidence.length, 2, "两次判定证据都保留");
    assert.equal(leaf.mastery, "learning", "latest(11:00)=mastered + prev(10:00)=weak → learning");
    assert.equal(second.subjects.length, onDisk.subjects.length, "返回值与磁盘一致");
    assert.ok(!(await fse.pathExists(path.join(DATA_DIR, USER_ID, "profile.json.tmp"))), "无 tmp 残留");
  });
});

/** 测试内联 helper：trim 后名字相等（避免与 service 内 conceptEquals 循环依赖） */
function conceptEqualsTrim(a: string, b: string): boolean {
  return a.trim() === b.trim();
}

/** REVIEW 专用：给服务实例装"写盘闸门"——第 idx∈holdAt 次写盘挂起直到 release(idx)。
 *  用于确定性制造 recordProbeEvidence 写盘窗口与并发 reconcile 的交错（不靠运气碰竞态）。 */
interface WriteGate {
  /** 已到达写盘门口的序号（按调用顺序从 0 计） */
  arrived: number[];
  /** 等第 idx 次写盘到达门口，超时返回 false */
  waitFor(idx: number, timeoutMs?: number): Promise<boolean>;
  /** 放行第 idx 次写盘 */
  release(idx: number): void;
}

function installWriteGate(service: ProfileService, holdAt: number[]): WriteGate {
  const target = service as unknown as {
    atomicWrite: (userId: string, profile: UserProfile) => Promise<void>;
  };
  const orig = target.atomicWrite;
  const arrived: number[] = [];
  const releasers = new Map<number, () => void>();
  let counter = 0;
  target.atomicWrite = async (userId: string, profile: UserProfile) => {
    const idx = counter++;
    arrived.push(idx);
    if (holdAt.includes(idx)) {
      await new Promise<void>((resolve) => releasers.set(idx, resolve));
    }
    return orig.call(service, userId, profile);
  };
  return {
    arrived,
    async waitFor(idx: number, timeoutMs = 2000): Promise<boolean> {
      for (let elapsed = 0; elapsed < timeoutMs && !arrived.includes(idx); elapsed += 10) {
        await new Promise((r) => setTimeout(r, 10));
      }
      return arrived.includes(idx);
    },
    release(idx: number): void {
      releasers.get(idx)?.();
    },
  };
}