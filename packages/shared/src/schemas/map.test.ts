import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  KnowledgeNodeSchema,
  KnowledgeNodeV1Schema,
  KnowledgeNodeV15Schema,
  KnowledgeNodeV16Schema,
  MasterySchema,
  MasteryV3Schema,
  ConceptMasteryRecordSchema,
  MapRootSchema,
  TrashEntrySchema,
  TrashSchema,
  InboxSchema,
  OrphanEntrySchema,
  OrphanSchema,
  isValidTransition,
  ActionRecordSchema,
  NodeTypeSchema,
  NODE_TYPE_VALUES,
  GENERIC_NODE_TYPE_VALUES,
  USER_CREATABLE_NODE_TYPE_VALUES,
  CURRENT_DATA_VERSION,
  SUPPORTED_DATA_VERSIONS,
  LEGACY_NODE_STATUS_MAP,
  resolveNodeSchema,
  resolveMasterySchema,
} from "./map.js";

describe("KnowledgeNodeSchema (node.json)", () => {
  it("should parse a valid node with all fields", () => {
    const node = KnowledgeNodeSchema.parse({
      id: "math-fraction",
      label: "分数",
      parent: "math",
      children: [],
      level: "middle",
      grade: "7",
      tags: ["加减法", "基础运算"],
      status: "mastered",
      relations: ["math-decimal"],
    });
    assert.equal(node.id, "math-fraction");
    assert.equal(node.level, "middle");
    assert.equal(node.grade, "7");
    assert.deepEqual(node.tags, ["加减法", "基础运算"]);
    assert.equal(node.relations[0], "math-decimal");
  });

  it("should default status to unvisited, level to general, tags/relations/children to empty", () => {
    const node = KnowledgeNodeSchema.parse({
      id: "test",
      label: "Test",
    });
    assert.equal(node.status, "unvisited");
    assert.equal(node.level, "general");
    assert.deepEqual(node.children, []);
    assert.deepEqual(node.relations, []);
    assert.deepEqual(node.tags, []);
    assert.equal(node.grade, undefined);
  });

  it("should reject invalid status", () => {
    assert.throws(() =>
      KnowledgeNodeSchema.parse({
        id: "test",
        label: "Test",
        status: "invalid",
      })
    );
  });

  it("should reject invalid level", () => {
    assert.throws(() =>
      KnowledgeNodeSchema.parse({
        id: "test",
        label: "Test",
        level: "kindergarten",
      })
    );
  });

  it("should not contain pages or first_learn/last_review fields", () => {
    const result = KnowledgeNodeSchema.safeParse({
      id: "test",
      label: "Test",
      pages: [{ file: "test.html", title: "T", type: "exercise", created_at: "2026-05-15T10:15:00.000Z" }],
      first_learn: "2026-05-15T10:00:00.000Z",
    });
    // Zod strips unknown keys by default, so this passes but those fields are not in the output
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal("pages" in result.data, false);
      assert.equal("first_learn" in result.data, false);
    }
  });

  it("should default node_type to knowledge and html_files to empty", () => {
    const node = KnowledgeNodeSchema.parse({ id: "test", label: "Test" });
    assert.equal(node.node_type, "knowledge");
    assert.deepEqual(node.html_files, []);
  });

  it("should parse node_type page:intro", () => {
    const node = KnowledgeNodeSchema.parse({ id: "test", label: "Test", node_type: "page:intro" });
    assert.equal(node.node_type, "page:intro");
  });

  it("should parse all current page subtypes and reject removed page:exercise", () => {
    for (const subtype of ["page:intro", "page:review", "page:quiz", "page:reference", "page:other"]) {
      const node = KnowledgeNodeSchema.parse({ id: "test", label: "Test", node_type: subtype });
      assert.equal(node.node_type, subtype);
    }
    assert.equal(KnowledgeNodeSchema.safeParse({ id: "test", label: "Test", node_type: "page:exercise" }).success, false);
    assert.equal(resolveNodeSchema(18).safeParse({ id: "test", label: "Test", node_type: "page:exercise" }).success, true);
  });

  it("should reject invalid node_type", () => {
    assert.throws(() =>
      KnowledgeNodeSchema.parse({ id: "test", label: "Test", node_type: "invalid" })
    );
  });

  it("should parse html_files array", () => {
    const node = KnowledgeNodeSchema.parse({ id: "test", label: "Test", html_files: ["a.html", "b.html"] });
    assert.deepEqual(node.html_files, ["a.html", "b.html"]);
  });

  it("should include _version and default to 1", () => {
    const node = KnowledgeNodeSchema.parse({ id: "test", label: "Test" });
    assert.equal("_version" in node, true);
    assert.equal(node._version, 1);
  });
});

describe("Markdown note node schema", () => {
  const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
  const validNote = { id: "area-notes", label: "面积课笔记", node_type: "page:note", note_uid: noteUid };

  it("accepts a note with a UUID and the required note-only metadata", () => {
    const note = KnowledgeNodeSchema.parse(validNote);
    assert.equal(note.node_type, "page:note");
    assert.equal(note.note_uid, noteUid);
    assert.deepEqual(note.html_files, []);
    assert.equal(note.primary_html_file, null);
    assert.equal(note.link_target, null);
  });

  it("rejects missing or malformed note identity and HTML/link combinations", () => {
    assert.equal(KnowledgeNodeSchema.safeParse({ ...validNote, note_uid: undefined }).success, false);
    assert.equal(KnowledgeNodeSchema.safeParse({ ...validNote, note_uid: "not-a-uuid" }).success, false);
    assert.equal(KnowledgeNodeSchema.safeParse({ ...validNote, html_files: ["note.html"] }).success, false);
    assert.equal(KnowledgeNodeSchema.safeParse({ ...validNote, primary_html_file: "note.html" }).success, false);
    assert.equal(KnowledgeNodeSchema.safeParse({ ...validNote, link_target: "target-note" }).success, false);
    assert.equal(KnowledgeNodeSchema.safeParse({ id: "ordinary", label: "普通节点", note_uid: noteUid }).success, false);
  });

  it("keeps V15/V16 historical shapes closed to notes and does not inject note_uid", () => {
    const oldNode = { id: "triangle", label: "三角形", node_type: "knowledge" };
    for (const schema of [KnowledgeNodeV15Schema, KnowledgeNodeV16Schema]) {
      assert.equal(schema.safeParse({ ...oldNode, node_type: "page:note", note_uid: noteUid }).success, false);
      const parsed = schema.parse({ ...oldNode, _version: 16 });
      assert.equal("note_uid" in parsed, false);
    }
  });
});

describe("KnowledgeNodeV1Schema", () => {
  it("should accept status: learning", () => {
    const node = KnowledgeNodeV1Schema.parse({ id: "test", label: "Test", status: "learning" });
    assert.equal(node.status, "learning");
  });

  it("should include _version and default to 1", () => {
    const node = KnowledgeNodeV1Schema.parse({ id: "test", label: "Test" });
    assert.equal(node._version, 1);
  });
});

describe("resolveNodeSchema", () => {
  it("should return V1 schema for version 1", () => {
    const schema = resolveNodeSchema(1);
    const result = schema.safeParse({ id: "test", label: "Test", status: "learning" });
    assert.equal(result.success, true);
  });

  it("should return V2 (current) schema for version 2", () => {
    const schema = resolveNodeSchema(2);
    const result = schema.safeParse({ id: "test", label: "Test", status: "learning" });
    assert.equal(result.success, false);
  });
});

describe("Data version constants", () => {
  it("should export CURRENT_DATA_VERSION as 19", () => {
    assert.equal(CURRENT_DATA_VERSION, 19);
  });

  it("should export SUPPORTED_DATA_VERSIONS as [1..19]", () => {
    assert.deepEqual([...SUPPORTED_DATA_VERSIONS], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it("should export LEGACY_NODE_STATUS_MAP with learning→unvisited", () => {
    assert.equal(LEGACY_NODE_STATUS_MAP.learning, "unvisited");
  });

  it("resolveNodeSchema(13) 不注入 primary_html_file；(14) 默认 null 且保留显式值", () => {
    const base = { id: "n1", label: "节点" };

    const v13 = resolveNodeSchema(13).parse({ ...base, _version: 13 }) as Record<string, unknown>;
    assert.equal(
      "primary_html_file" in v13,
      false,
      "解析老版本节点不得凭空注入新字段（否则读一次再写回会静默升级数据）",
    );

    const v14Default = resolveNodeSchema(14).parse({ ...base, _version: 14 }) as Record<string, unknown>;
    assert.equal(v14Default.primary_html_file, null, "缺字段时默认 null = 未绑定");

    const v14Bound = resolveNodeSchema(14).parse({
      ...base,
      _version: 14,
      primary_html_file: "learn-decompose.html",
    }) as Record<string, unknown>;
    assert.equal(v14Bound.primary_html_file, "learn-decompose.html", "显式绑定值必须保留");
  });
});

describe("NodeTypeSchema", () => {
  it("should export NODE_TYPE_VALUES without removed page:exercise", () => {
    assert.ok(NODE_TYPE_VALUES.includes("knowledge"));
    assert.ok(NODE_TYPE_VALUES.includes("page:intro"));
    assert.ok(NODE_TYPE_VALUES.includes("page:review"));
    assert.ok(NODE_TYPE_VALUES.includes("page:quiz"));
    assert.ok(NODE_TYPE_VALUES.includes("page:wrongbook"));
    assert.ok(NODE_TYPE_VALUES.includes("page:reference"));
    assert.ok(NODE_TYPE_VALUES.includes("page:other"));
    assert.ok(NODE_TYPE_VALUES.includes("page:note"));
    assert.equal(NODE_TYPE_VALUES.includes("page:exercise"), false);
    assert.equal(NODE_TYPE_VALUES.length, 8);
    assert.equal(GENERIC_NODE_TYPE_VALUES.includes("page:note"), false);
    assert.equal(GENERIC_NODE_TYPE_VALUES.includes("page:wrongbook"), true);
    assert.equal(GENERIC_NODE_TYPE_VALUES.includes("page:exercise"), false);
    assert.equal(USER_CREATABLE_NODE_TYPE_VALUES.includes("page:note"), false);
    assert.equal(USER_CREATABLE_NODE_TYPE_VALUES.includes("page:wrongbook"), false);
    assert.equal(USER_CREATABLE_NODE_TYPE_VALUES.includes("page:exercise"), false);
  });
});

describe("MasterySchema (mastery.json)", () => {
  it("should parse a valid mastery object", () => {
    const mastery = MasterySchema.parse({
      mastery: "能做简单分数加减，未学乘除",
      last_topic: "分数通分与约分",
      first_learn: "2026-05-19T10:00:00Z",
      last_review: "2026-05-19T14:30:00Z",
    });
    assert.equal(mastery.mastery, "能做简单分数加减，未学乘除");
    assert.equal(mastery.last_topic, "分数通分与约分");
    assert.ok(mastery.first_learn);
    assert.ok(mastery.last_review);
  });

  it("should parse an empty mastery object", () => {
    const mastery = MasterySchema.parse({});
    assert.equal(mastery.mastery, undefined);
    assert.equal(mastery.last_topic, undefined);
  });

  it("should reject invalid datetime for first_learn", () => {
    assert.throws(() =>
      MasterySchema.parse({
        first_learn: "not-a-date",
      })
    );
  });
});

describe("MasteryV3Schema (V3 mastery.json)", () => {
  it("should extend MasterySchema with quiz fields and concepts", () => {
    const mastery = MasteryV3Schema.parse({
      mastery: "掌握了分子定义，但通分需要练习",
      quiz_count: 3,
      last_quiz_at: "2026-06-01T10:00:00Z",
      concepts: [
        {
          concept: "分子定义",
          status: "mastered",
          note: null,
          last_assessed_at: "2026-06-01T10:00:00Z",
          source_exam_node: "math-fraction-quiz1",
        },
        {
          concept: "通分",
          status: "weak",
          note: "能找到公分母但分子乘错",
          last_assessed_at: "2026-06-01T10:00:00Z",
          source_exam_node: "math-fraction-quiz1",
        },
      ],
    });
    assert.equal(mastery.quiz_count, 3);
    assert.equal(mastery.concepts.length, 2);
    assert.equal(mastery.concepts[0].concept, "分子定义");
    assert.equal(mastery.concepts[0].status, "mastered");
    assert.equal(mastery.concepts[1].status, "weak");
    assert.equal(mastery.concepts[1].note, "能找到公分母但分子乘错");
  });

  it("should default quiz_count to 0, concepts to [], _version to 3", () => {
    const mastery = MasteryV3Schema.parse({ mastery: "test" });
    assert.equal(mastery.quiz_count, 0);
    assert.deepEqual(mastery.concepts, []);
    assert.equal(mastery._version, 3);
    assert.equal(mastery.last_quiz_at, undefined);
  });

  it("should accept V2 mastery.json data (backward compatible)", () => {
    const result = MasteryV3Schema.safeParse({
      mastery: "能做简单分数加减",
      last_topic: "分数通分与约分",
      first_learn: "2026-05-19T10:00:00Z",
      last_review: "2026-05-19T14:30:00Z",
      _version: 1,
    });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.data.quiz_count, 0);
      assert.deepEqual(result.data.concepts, []);
      assert.equal(result.data._version, 1); // _version defaults to 3 but explicit 1 is preserved
    }
  });

  it("should reject invalid concept status", () => {
    assert.throws(() =>
      MasteryV3Schema.parse({
        concepts: [
          {
            concept: "test",
            status: "invalid",
            last_assessed_at: "2026-06-01T10:00:00Z",
            source_exam_node: "quiz1",
          },
        ],
      })
    );
  });

  it("should accept nullable note in ConceptMasteryRecord", () => {
    const record = ConceptMasteryRecordSchema.parse({
      concept: "test",
      status: "mastered",
      note: null,
      last_assessed_at: "2026-06-01T10:00:00Z",
      source_exam_node: "quiz1",
    });
    assert.equal(record.note, null);
  });
});

describe("resolveMasterySchema", () => {
  it("should return MasterySchema for version 1", () => {
    const schema = resolveMasterySchema(1);
    const result = schema.safeParse({ mastery: "test" });
    assert.equal(result.success, true);
    if (result.success) {
      // V1/V2 schema should NOT have quiz_count or concepts
      assert.equal("quiz_count" in result.data, false);
      assert.equal("concepts" in result.data, false);
    }
  });

  it("should return MasterySchema for version 2", () => {
    const schema = resolveMasterySchema(2);
    const result = schema.safeParse({ mastery: "test" });
    assert.equal(result.success, true);
  });

  it("should return MasteryV3Schema for version 3", () => {
    const schema = resolveMasterySchema(3);
    const result = schema.safeParse({ mastery: "test" });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.data.quiz_count, 0);
      assert.deepEqual(result.data.concepts, []);
    }
  });

  it("should return MasteryV3Schema for any version >= 3", () => {
    const schema = resolveMasterySchema(99);
    const result = schema.safeParse({ mastery: "test" });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal("quiz_count" in result.data, true);
    }
  });
});

describe("MapRootSchema", () => {
  it("should parse a valid map root", () => {
    const root = MapRootSchema.parse({
      id: "root",
      label: "知识地图",
      children: [
        { id: "math", label: "数学", ref: "nodes/math/node.json" },
        { id: "chinese", label: "语文", ref: "nodes/chinese/node.json" },
      ],
    });
    assert.equal(root.children.length, 2);
    assert.equal(root.children[0].id, "math");
  });

  it("should include _version field and default to 1", () => {
    const result = MapRootSchema.safeParse({
      id: "root",
      label: "知识地图",
      children: [
        { id: "math", label: "数学", ref: "nodes/math/node.json" },
      ],
    });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal("_version" in result.data, true);
      assert.equal(result.data._version, 1);
    }
  });

  it("should preserve explicit _version value", () => {
    const result = MapRootSchema.safeParse({
      id: "root",
      label: "知识地图",
      _version: 2,
      children: [
        { id: "math", label: "数学", ref: "nodes/math/node.json" },
      ],
    });
    assert.equal(result.success, true);
    if (result.success) {
      assert.equal(result.data._version, 2);
    }
  });

  it("should require ref on children", () => {
    assert.throws(() =>
      MapRootSchema.parse({
        id: "root",
        label: "知识地图",
        children: [
          { id: "math", label: "数学" },
        ],
      })
    );
  });
});

describe("TrashEntrySchema", () => {
  it("should parse a valid trash entry (no data field)", () => {
    const entry = TrashEntrySchema.parse({
      id: "math-fraction",
      label: "分数",
      deleted_at: "2026-05-17T10:00:00.000Z",
    });
    assert.equal(entry.id, "math-fraction");
    assert.equal("data" in entry, false);
  });

  it("should reject missing deleted_at", () => {
    assert.throws(() =>
      TrashEntrySchema.parse({
        id: "test",
        label: "Test",
      })
    );
  });
});

describe("TrashSchema", () => {
  it("should parse with entries", () => {
    const trash = TrashSchema.parse({
      entries: [],
    });
    assert.deepEqual(trash.entries, []);
  });

  it("should default entries to empty", () => {
    const trash = TrashSchema.parse({});
    assert.deepEqual(trash.entries, []);
  });
});

describe("InboxSchema", () => {
  it("should parse with KnowledgeNodeSchema entries", () => {
    const inbox = InboxSchema.parse({
      entries: [
        { id: "temp-topic", label: "临时主题", status: "unvisited", children: [], relations: [], tags: [], level: "general" },
      ],
    });
    assert.equal(inbox.entries.length, 1);
    assert.equal(inbox.entries[0].id, "temp-topic");
  });

  it("should default entries to empty", () => {
    const inbox = InboxSchema.parse({});
    assert.deepEqual(inbox.entries, []);
  });
});

describe("OrphanEntrySchema", () => {
  it("should parse a valid orphan entry", () => {
    const entry = OrphanEntrySchema.parse({
      id: "math-orphan",
      reason: "parent 'math-xxx' does not exist",
      detected_at: "2026-05-17T10:00:00.000Z",
    });
    assert.equal(entry.id, "math-orphan");
    assert.equal(entry.reason, "parent 'math-xxx' does not exist");
  });

  it("should reject missing reason", () => {
    assert.throws(() =>
      OrphanEntrySchema.parse({
        id: "test",
        detected_at: "2026-05-17T10:00:00.000Z",
      })
    );
  });
});

describe("OrphanSchema", () => {
  it("should default entries to empty", () => {
    const orphan = OrphanSchema.parse({});
    assert.deepEqual(orphan.entries, []);
  });
});

describe("isValidTransition (shared)", () => {
  it("allows all transitions (status system not yet finalized)", () => {
    assert.equal(isValidTransition("unvisited", "mastered"), true);
    assert.equal(isValidTransition("unvisited", "need_review"), true);
    assert.equal(isValidTransition("mastered", "need_review"), true);
    assert.equal(isValidTransition("need_review", "mastered"), true);
    assert.equal(isValidTransition("need_review", "unvisited"), true);
  });
});

describe("ActionRecordSchema", () => {
  it("should parse a valid action record", () => {
    const record = ActionRecordSchema.parse({
      ts: "2026-05-17T10:00:00.000Z",
      node_id: "math-fraction",
      action: "start_learn",
      detail: "开始学习分数",
    });
    assert.equal(record.node_id, "math-fraction");
    assert.equal(record.action, "start_learn");
  });

  it("should parse with score and session_id", () => {
    const record = ActionRecordSchema.parse({
      ts: "2026-05-17T10:00:00.000Z",
      node_id: "math",
      action: "quiz_result",
      score: 85,
      session_id: "s_20260517_100000",
    });
    assert.equal(record.score, 85);
    assert.equal(record.session_id, "s_20260517_100000");
  });

  it("should reject invalid action type", () => {
    assert.throws(() =>
      ActionRecordSchema.parse({
        ts: "2026-05-17T10:00:00.000Z",
        node_id: "math",
        action: "invalid",
      })
    );
  });

  it("should reject score out of range", () => {
    assert.throws(() =>
      ActionRecordSchema.parse({
        ts: "2026-05-17T10:00:00.000Z",
        node_id: "math",
        action: "quiz_result",
        score: 150,
      })
    );
  });
});
