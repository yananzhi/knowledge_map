import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  EvidenceRefSchema,
  ConceptOverrideSchema,
  KnowledgePointNodeSchema,
  SubjectStatsSchema,
  SubjectRecordSchema,
  StudentSchema,
  UserProfileSchema,
  emptyProfile,
  MAX_EVIDENCE_PER_LEAF,
  OVERRIDE_TTL_DAYS,
} from "./profile.js";
import type { KnowledgePointNode } from "./profile.js";

describe("EvidenceRefSchema", () => {
  it("解析合法证据点", () => {
    const ev = EvidenceRefSchema.parse({
      source: "quiz",
      source_label: "分数测验",
      at: "2026-08-01T10:00:00.000Z",
      signal: "mastered",
    });
    assert.equal(ev.source, "quiz");
    assert.equal(ev.source_label, "分数测验");
    assert.equal(ev.signal, "mastered");
    assert.equal(ev.note, null);
  });

  it("非法 source 被拒绝", () => {
    assert.throws(() => EvidenceRefSchema.parse({
      source: "chat_history",
      source_label: "x",
      at: "2026-08-01T10:00:00.000Z",
      signal: "mastered",
    }));
  });

  it("非法 signal 被拒绝", () => {
    assert.throws(() => EvidenceRefSchema.parse({
      source: "mastery",
      source_label: "x",
      at: "2026-08-01T10:00:00.000Z",
      signal: "unknown",
    }));
  });

  it("非 ISO 时间被拒绝", () => {
    assert.throws(() => EvidenceRefSchema.parse({
      source: "mastery",
      source_label: "x",
      at: "2026-08-01",
      signal: "mastered",
    }));
  });

  it("source=probe（前置诊断问卷）解析通过", () => {
    const ev = EvidenceRefSchema.parse({
      source: "probe",
      source_label: "前置诊断：勾股定理",
      at: "2026-08-22T10:30:00.000Z",
      signal: "learning",
      note: "自述未学",
    });
    assert.equal(ev.source, "probe");
    assert.equal(ev.note, "自述未学");
  });

  it("REVIEW: 枚举扩展未松动——非法 source（\"diagnostic\"）仍被拒绝", () => {
    assert.throws(() => EvidenceRefSchema.parse({
      source: "diagnostic",
      source_label: "x",
      at: "2026-08-22T10:30:00.000Z",
      signal: "weak",
    }));
  });
});

describe("ConceptOverrideSchema", () => {
  it("ttl_seconds 默认 = 30 天", () => {
    const ov = ConceptOverrideSchema.parse({
      mastery: "mastered",
      set_at: "2026-08-01T10:00:00.000Z",
    });
    assert.equal(ov.ttl_seconds, OVERRIDE_TTL_DAYS * 86400);
    assert.equal(ov.reason, undefined);
  });

  it("显式 ttl_seconds 保留", () => {
    const ov = ConceptOverrideSchema.parse({
      mastery: "weak",
      reason: "用户手动标记",
      set_at: "2026-08-01T10:00:00.000Z",
      ttl_seconds: 86400,
    });
    assert.equal(ov.ttl_seconds, 86400);
    assert.equal(ov.reason, "用户手动标记");
  });

  it("非正 ttl_seconds 被拒绝", () => {
    assert.throws(() => ConceptOverrideSchema.parse({
      mastery: "mastered",
      set_at: "2026-08-01T10:00:00.000Z",
      ttl_seconds: 0,
    }));
  });

  it("非法 mastery 被拒绝", () => {
    assert.throws(() => ConceptOverrideSchema.parse({
      mastery: "unknown",
      set_at: "2026-08-01T10:00:00.000Z",
    }));
  });
});

describe("KnowledgePointNodeSchema（递归树）", () => {
  it("解析叶子默认值：unknown / 空 evidence / 无 override / source=map", () => {
    const leaf = KnowledgePointNodeSchema.parse({ name: "通分" });
    assert.equal(leaf.name, "通分");
    assert.equal(leaf.mastery, "unknown");
    assert.equal(leaf.overridden, false);
    assert.equal(leaf.note, null);
    assert.equal(leaf.last_assessed_at, null);
    assert.deepEqual(leaf.evidence, []);
    assert.equal(leaf.override, null);
    assert.equal(leaf.source, "map");
    assert.deepEqual(leaf.children, []);
  });

  it("解析嵌套子树（递归）", () => {
    const root = KnowledgePointNodeSchema.parse({
      name: "分数",
      children: [{ name: "通分" }, { name: "约分" }],
    });
    assert.equal(root.children.length, 2);
    assert.equal(root.children[0].name, "通分");
    assert.equal(root.children[0].mastery, "unknown");
    assert.deepEqual(root.children[0].evidence, []);
  });

  it("叶子携带 evidence/override 保留", () => {
    const leaf = KnowledgePointNodeSchema.parse({
      name: "通分",
      mastery: "mastered",
      overridden: true,
      evidence: [{ source: "quiz", source_label: "测验", at: "2026-08-01T10:00:00.000Z", signal: "mastered" }],
      override: { mastery: "mastered", set_at: "2026-08-01T10:00:00.000Z", ttl_seconds: 86400 },
      source: "history",
    });
    assert.equal(leaf.mastery, "mastered");
    assert.equal(leaf.overridden, true);
    assert.equal(leaf.evidence.length, 1);
    assert.equal(leaf.override?.ttl_seconds, 86400);
    assert.equal(leaf.source, "history");
  });

  it("非法 source 被拒绝", () => {
    assert.throws(() => KnowledgePointNodeSchema.parse({ name: "x", source: "deleted" }));
  });

  it("source=probe（探测产生的虚拟叶，map 无对应节点）解析通过", () => {
    const leaf = KnowledgePointNodeSchema.parse({
      name: "直角三角形",
      source: "probe",
      evidence: [{ source: "probe", source_label: "前置诊断：勾股定理", at: "2026-08-22T10:30:00.000Z", signal: "weak" }],
    });
    assert.equal(leaf.source, "probe");
    assert.equal(leaf.evidence[0].source, "probe");
  });

  it("REVIEW: 节点非法 source（\"diagnostic\"）仍被拒绝（枚举未松动为 string）", () => {
    assert.throws(() => KnowledgePointNodeSchema.parse({ name: "x", source: "diagnostic" }));
  });

  it("REVIEW: 整档案 round-trip——UserProfileSchema 含 probe 叶 + probe 证据解析通过且 source 保留", () => {
    const p = UserProfileSchema.parse({
      subjects: [{
        name: "数学",
        knowledge_tree: [{
          name: "直角三角形",
          source: "probe",
          mastery: "weak",
          evidence: [{ source: "probe", source_label: "前置诊断：勾股定理", at: "2026-08-22T10:30:00.000Z", signal: "weak" }],
        }],
      }],
    });
    assert.equal(p.subjects[0].knowledge_tree[0].source, "probe");
    assert.equal(p.subjects[0].knowledge_tree[0].evidence[0].source, "probe");
  });
});

describe("SubjectStatsSchema / SubjectRecordSchema", () => {
  it("stats 默认全 0", () => {
    const stats = SubjectStatsSchema.parse({});
    assert.deepEqual(stats, { node_count: 0, learned_count: 0, weak_count: 0, quizzes: 0 });
  });

  it("subject 默认 stats + 空树；mastery_summary 可选", () => {
    const rec = SubjectRecordSchema.parse({ name: "数学" });
    assert.equal(rec.name, "数学");
    assert.equal(rec.mastery_summary, undefined);
    assert.deepEqual(rec.knowledge_tree, []);
    assert.deepEqual(rec.stats, { node_count: 0, learned_count: 0, weak_count: 0, quizzes: 0 });
  });

  it("mastery_summary 保留", () => {
    const rec = SubjectRecordSchema.parse({ name: "数学", mastery_summary: "掌握良好" });
    assert.equal(rec.mastery_summary, "掌握良好");
  });
});

describe("StudentSchema", () => {
  it("空对象解析（全可选 + 数组默认空）", () => {
    const s = StudentSchema.parse({});
    assert.equal(s.level, undefined);
    assert.equal(s.grade, undefined);
    assert.deepEqual(s.effective_explanations, []);
    assert.deepEqual(s.struggle_topics, []);
    assert.deepEqual(s.common_mistakes, []);
  });

  it("非法学段被拒绝", () => {
    assert.throws(() => StudentSchema.parse({ level: "graduate" }));
  });

  it("非法偏好难度被拒绝", () => {
    assert.throws(() => StudentSchema.parse({ preferred_difficulty: "expert" }));
  });
});

describe("UserProfileSchema / emptyProfile", () => {
  it("空 profile 解析", () => {
    const p = UserProfileSchema.parse({});
    assert.equal(p._version, 1);
    assert.deepEqual(p.student, { effective_explanations: [], struggle_topics: [], common_mistakes: [] });
    assert.deepEqual(p.subjects, []);
    assert.equal(p.reconcile_at, null);
    assert.equal(p.updated_at, null);
  });

  it("emptyProfile() 返回合法默认", () => {
    const p = emptyProfile();
    const reparsed = UserProfileSchema.parse(p);
    assert.equal(reparsed.subjects.length, 0);
  });

  it("完整 profile 往返解析", () => {
    const p = UserProfileSchema.parse({
      _version: 1,
      student: { level: "middle", grade: "初二" },
      subjects: [
        { name: "数学", stats: { node_count: 3, learned_count: 2, weak_count: 1, quizzes: 1 } },
      ],
      reconcile_at: "2026-08-18T00:00:00.000Z",
      updated_at: "2026-08-18T00:00:00.000Z",
    });
    const reparsed = UserProfileSchema.parse(p);
    assert.equal(reparsed.student.level, "middle");
    assert.equal(reparsed.subjects[0].stats.node_count, 3);
  });

  it("非法 field 被拒绝（非宽松模式）", () => {
    assert.throws(() => UserProfileSchema.parse({ subjects: "not-array" }));
  });
});

// 常量契约（实现依赖这些值，防止被无意改动）
describe("Profile 常量契约", () => {
  it("MAX_EVIDENCE_PER_LEAF = 8", () => {
    assert.equal(MAX_EVIDENCE_PER_LEAF, 8);
  });
  it("OVERRIDE_TTL_DAYS = 30", () => {
    assert.equal(OVERRIDE_TTL_DAYS, 30);
  });
  it("递归树类型可反推（compile-time guard）", () => {
    const node: KnowledgePointNode = { name: "n", children: [{ name: "c" }] };
    assert.equal(node.children[0].name, "c");
  });
});