import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../../_test-utils.js";
import assert from "node:assert/strict";
import path from "node:path";
import { MapService } from "../../services/map-service.js";
import { aggregateWrongbook, determineGraduation } from "../../agents/quiz-evaluate.js";
import type { QuizEvaluationData, MapRoot } from "@knowledge-world/shared";

const TEST_DIR = path.join(process.cwd(), "data-test-67-wrongbook");

describe("67-wrongbook-aggregation (unit)", () => {
  let mapService: MapService;
  const userId = "testuser";
  const now = "2026-06-05T14:30:00Z";

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(userId, [
      { id: "math", label: "数学" },
      { id: "chinese", label: "语文" },
    ]);

    // Build tree: math -> math-fraction, math-algebra (so math has >= 2 children for wrongbook mount)
    await mapService.addNode(userId, "math", {
      id: "math-fraction",
      label: "分数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await mapService.addNode(userId, "math", {
      id: "math-algebra",
      label: "代数",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    // Add quiz node under math-fraction
    await mapService.addNode(userId, "math-fraction", {
      id: "math-fraction-quiz",
      label: "分数测验",
      parent: "math-fraction",
      status: "unvisited",
      children: [],
      node_type: "page:quiz",
      html_files: ["math-fraction-quiz.html"],
      relations: [],
      tags: [],
    });

    // Write quiz-evaluation.json with one wrong answer (Q1 about 通分)
    await mapService.writeQuizEvaluation(userId, "math-fraction-quiz", {
      _version: 1,
      parent_node_id: "math-fraction",
      html_file: "math-fraction-quiz.html",
      evaluation: {
        score: 50,
        correct_ratio: "1/2",
        summary: "通分没掌握",
        question_results: [
          {
            question_ref: "Q1",
            user_answer: "2/5",
            is_correct: false,
            correct_answer: "5/6",
            analysis: "通分错误：1/2+1/3应先通分为3/6+2/6=5/6",
            concepts: ["通分"],
            partial_score: 0,
            correct_count: 0,
            wrong_count: 1,
          },
          {
            question_ref: "Q2",
            user_answer: "A",
            is_correct: true,
            correct_answer: "A",
            analysis: "正确",
            concepts: ["分子定义"],
            partial_score: 1,
            correct_count: 1,
            wrong_count: 0,
          },
        ],
        weak_points: [{ concept: "通分", description: "不会通分", question_refs: ["Q1"] }],
        strong_points: [{ concept: "分子定义", description: "掌握好", question_refs: ["Q2"] }],
      },
      submitted_answers: { Q1: "2/5", Q2: "A" },
      taken_at: now,
      attempt_count: 1,
    });
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("aggregateWrongbook creates wrongbook at math level with correct entries", async () => {
    const evalData: QuizEvaluationData = {
      score: 50,
      correct_ratio: "1/2",
      summary: "通分没掌握",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "2/5",
          is_correct: false,
          correct_answer: "5/6",
          analysis: "通分错误",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
        {
          question_ref: "Q2",
          user_answer: "A",
          is_correct: true,
          correct_answer: "A",
          analysis: "正确",
          concepts: ["分子定义"],
          partial_score: 1,
          correct_count: 1,
          wrong_count: 0,
        },
      ],
      weak_points: [{ concept: "通分", description: "不会通分", question_refs: ["Q1"] }],
      strong_points: [],
    };

    const updatedNodes = await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData, "分数", now, mapService,
    );

    // Should have created a wrongbook at math level
    assert.ok(updatedNodes.length > 0, "should return updated node IDs");
    const wrongbookNodeId = updatedNodes[0];
    assert.equal(wrongbookNodeId, "math-wrongbook", "wrongbook should be mounted at math level");

    // Verify wrongbook data
    const wrongbook = await mapService.readWrongbook(userId, wrongbookNodeId);
    assert.ok(wrongbook, "wrongbook.json should exist");
    assert.equal(wrongbook.entries.length, 1, "should have one entry for 通分");
    assert.equal(wrongbook.entries[0].concept, "通分");
    assert.equal(wrongbook.entries[0].wrong_count, 1);
    assert.equal(wrongbook.entries[0].status, "active");
    assert.equal(wrongbook.entries[0].concept_category, "分数");
    assert.equal(wrongbook.entries[0].wrong_records[0].exam_node_id, "math-fraction-quiz");
    assert.equal(wrongbook.entries[0].wrong_records[0].question_ref, "Q1");
    assert.equal(wrongbook.entries[0].wrong_records[0].user_answer, "2/5");
    assert.equal(wrongbook.entries[0].wrong_records[0].correct_answer, "5/6");

    // Verify wrongbook node structure
    const node = await mapService.readNode(userId, wrongbookNodeId);
    assert.equal(node.node_type, "page:wrongbook");
    assert.equal(node.parent, "math");
    assert.equal(node.label, "数学错题本");
  });

  it("aggregateWrongbook returns empty when all correct", async () => {
    const evalData: QuizEvaluationData = {
      score: 100,
      correct_ratio: "2/2",
      summary: "全对",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "5/6",
          is_correct: true,
          correct_answer: "5/6",
          analysis: "正确",
          concepts: ["通分"],
          partial_score: 1,
          correct_count: 1,
          wrong_count: 0,
        },
        {
          question_ref: "Q2",
          user_answer: "A",
          is_correct: true,
          correct_answer: "A",
          analysis: "正确",
          concepts: ["分子定义"],
          partial_score: 1,
          correct_count: 1,
          wrong_count: 0,
        },
      ],
      weak_points: [],
      strong_points: [],
    };

    const updatedNodes = await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData, "分数", now, mapService,
    );
    assert.deepEqual(updatedNodes, [], "no wrongbook update when all correct");
  });

  it("determineGraduation clears entry when correct_count >= 3", async () => {
    // Create wrongbook at math level
    const wrongbookId = await mapService.createWrongbookNode(userId, "math");

    // Update quiz-evaluation to have correct_count=3
    await mapService.writeQuizEvaluation(userId, "math-fraction-quiz", {
      _version: 1,
      parent_node_id: "math-fraction",
      html_file: "math-fraction-quiz.html",
      evaluation: {
        score: 75,
        correct_ratio: "3/4",
        summary: "进步了",
        question_results: [
          {
            question_ref: "Q1",
            user_answer: "5/6",
            is_correct: true,
            correct_answer: "5/6",
            analysis: "通分正确",
            concepts: ["通分"],
            partial_score: 1,
            correct_count: 3,
            wrong_count: 2,
          },
        ],
        weak_points: [],
        strong_points: [],
      },
      submitted_answers: { Q1: "5/6" },
      taken_at: now,
      attempt_count: 5,
    });

    const entry = {
      entry_id: "wq-1",
      concept_category: "分数",
      concept: "通分",
      wrong_records: [],
      wrong_count: 2,
      first_wrong_at: now,
      last_wrong_at: now,
      last_reviewed_at: null,
      status: "active" as const,
      source_exam_nodes: ["math-fraction-quiz"],
    };

    const fullMap = await mapService.readFullMap(userId);
    const graduated = await determineGraduation(userId, entry, "math", mapService, fullMap);
    assert.equal(graduated, true);
    assert.equal(entry.status, "cleared");
  });

  it("determineGraduation keeps entry active when correct_count < 3", async () => {
    const wrongbookId = await mapService.createWrongbookNode(userId, "math");

    const entry = {
      entry_id: "wq-1",
      concept_category: "分数",
      concept: "通分",
      wrong_records: [],
      wrong_count: 2,
      first_wrong_at: now,
      last_wrong_at: now,
      last_reviewed_at: null,
      status: "active" as const,
      source_exam_nodes: ["math-fraction-quiz"],
    };

    // correct_count=1, < 3
    const fullMap = await mapService.readFullMap(userId);
    const graduated = await determineGraduation(userId, entry, "math", mapService, fullMap);
    assert.equal(graduated, false);
    assert.equal(entry.status, "active");
  });

  it("concurrent aggregateWrongbook calls do not lose entries", async () => {
    // P1-5 TOCTOU race: concurrent aggregateWrongbook calls on the same wrongbook
    // should not lose entries. The fix uses withWriteLock to serialize the
    // entire read-modify-write sequence.

    // Two evaluations with different wrong concepts that should both land
    // in the same wrongbook at math level.
    const evalData1: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "通分全错",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "wrong",
          is_correct: false,
          correct_answer: "right",
          analysis: "错",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "通分", description: "不会通分", question_refs: ["Q1"] }],
      strong_points: [],
    };

    const evalData2: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "分子定义全错",
      question_results: [
        {
          question_ref: "Q2",
          user_answer: "wrong",
          is_correct: false,
          correct_answer: "right",
          analysis: "错",
          concepts: ["分子定义"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "分子定义", description: "不会分子定义", question_refs: ["Q2"] }],
      strong_points: [],
    };

    // Fire both concurrently (both will try to find-or-create + read-modify-write the same wrongbook)
    const [result1, result2] = await Promise.all([
      aggregateWrongbook(
        userId, "math-fraction-quiz", "math-fraction", evalData1, "分数", now, mapService,
      ),
      aggregateWrongbook(
        userId, "math-fraction-quiz", "math-fraction", evalData2, "分数", now, mapService,
      ),
    ]);

    // Both should report the wrongbook node as updated
    assert.ok(result1.length > 0, "first call should return updated node IDs");
    assert.ok(result2.length > 0, "second call should return updated node IDs");

    // Read the final wrongbook — both entries must be present (no lost updates)
    const wrongbook = await mapService.readWrongbook(userId, "math-wrongbook");
    assert.ok(wrongbook, "wrongbook should exist");

    const concepts = wrongbook!.entries.map((e) => e.concept);
    assert.ok(concepts.includes("通分"), "通分 entry should be present — not lost to race");
    assert.ok(concepts.includes("分子定义"), "分子定义 entry should be present — not lost to race");
    assert.equal(wrongbook!.entries.length, 2, "both entries should be present — no lost updates");
  });

  it("BUG: determineGraduation skips mount parent node that is page:quiz", async () => {
    // When the mount parent node itself is a page:quiz with correct_count >= 3
    // for a concept, that quiz-evaluation should be counted and the concept
    // should graduate. But the current code excludes mountParentNodeId from
    // collectExams, so the mount parent's quiz-evaluation is missed.
    const mountParentId = "math-fraction";
    // Change math-fraction to page:quiz type (simulate nested quiz scenario)
    const fractionNode = await mapService.readNode(userId, mountParentId);
    await mapService.writeNode(userId, {
      ...fractionNode,
      node_type: "page:quiz",
      html_files: ["math-fraction.html"],
    });

    // Write quiz-evaluation on the mount parent with correct_count=3 for 通分
    await mapService.writeQuizEvaluation(userId, mountParentId, {
      _version: 1,
      parent_node_id: "math",
      html_file: "math-fraction.html",
      evaluation: {
        score: 100,
        correct_ratio: "1/1",
        summary: "通分掌握了",
        question_results: [
          {
            question_ref: "Q1",
            user_answer: "5/6",
            is_correct: true,
            correct_answer: "5/6",
            analysis: "正确",
            concepts: ["通分"],
            partial_score: 1,
            correct_count: 3,
            wrong_count: 0,
          },
        ],
        weak_points: [],
        strong_points: [],
      },
      submitted_answers: { Q1: "5/6" },
      taken_at: now,
      attempt_count: 3,
    });

    const entry = {
      entry_id: "wq-1",
      concept_category: "分数",
      concept: "通分",
      wrong_records: [],
      wrong_count: 2,
      first_wrong_at: now,
      last_wrong_at: now,
      last_reviewed_at: null,
      status: "active" as const,
      source_exam_nodes: ["math-fraction-quiz"],
    };

    // The mount parent (math-fraction) is page:quiz with correct_count=3 for 通分,
    // so determineGraduation should find it and graduate the concept.
    const fullMap = await mapService.readFullMap(userId);
    const graduated = await determineGraduation(userId, entry, mountParentId, mapService, fullMap);
    assert.equal(graduated, true, "mount parent quiz should count for graduation");
    assert.equal(entry.status, "cleared", "concept should be cleared when mount parent has correct_count >= 3");
  });

  it("BUG: duplicate concepts do not cause double counting", async () => {
    // P2-9: If LLM returns concepts: ['通分', '通分'], the same WrongRecord
    // should NOT be pushed twice, and wrong_count should NOT be inflated.
    const evalData: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "全错",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "2/5",
          is_correct: false,
          correct_answer: "5/6",
          analysis: "通分错误",
          concepts: ["通分", "通分"], // duplicate!
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "通分", description: "不会通分", question_refs: ["Q1"] }],
      strong_points: [],
    };

    const updatedNodes = await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData, "分数", now, mapService,
    );

    assert.ok(updatedNodes.length > 0, "should return updated node IDs");
    const wrongbook = await mapService.readWrongbook(userId, "math-wrongbook");
    assert.ok(wrongbook, "wrongbook should exist");
    assert.equal(wrongbook!.entries.length, 1, "should have exactly one entry for 通分 (not two)");
    const entry = wrongbook!.entries[0];
    assert.equal(entry.concept, "通分");
    assert.equal(entry.wrong_count, 1, "wrong_count should be 1, not 2 (no double counting)");
    assert.equal(entry.wrong_records.length, 1, "should have exactly one wrong record (not two)");
  });

  it("BUG: empty concepts triggers logWarn and does not silently discard", async () => {
    // P2-10: If wq.concepts is an empty array [], the wrong question should
    // not be silently discarded — logWarn should be called.
    const evalData: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "全错",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "wrong",
          is_correct: false,
          correct_answer: "right",
          analysis: "错误",
          concepts: [], // empty!
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [],
      strong_points: [],
    };

    // Capture logWarn calls
    const warnCalls: Array<{ msg: string; ctx?: Record<string, unknown> }> = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      try {
        const parsed = JSON.parse(String(args[0]));
        if (parsed.level === 40) { // warn level
          warnCalls.push({ msg: parsed.msg, ctx: parsed });
        }
      } catch { /* not JSON, ignore */ }
      originalWarn.apply(console, args);
    };

    try {
      const updatedNodes = await aggregateWrongbook(
        userId, "math-fraction-quiz", "math-fraction", evalData, "分数", now, mapService,
      );

      // The wrongbook node may still be created/updated, but should have no entries
      // (no concept to track). The key fix is that logWarn is called — not silently discarded.
      const wrongbook = await mapService.readWrongbook(userId, "math-wrongbook");
      if (wrongbook) {
        assert.equal(wrongbook.entries.length, 0, "wrongbook should have no entries when all concepts empty");
      }

      // logWarn should have been called for the empty concepts
      assert.ok(
        warnCalls.some((w) => w.msg.includes("empty concepts")),
        `logWarn should mention "empty concepts", got: ${JSON.stringify(warnCalls.map((w) => w.msg))}`,
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("mountParentId is updated when wrongbook already exists at ancestor", async () => {
    // Build tree: math -> math-fraction, math-algebra
    //       math-fraction -> math-fraction-quiz (already in beforeEach)
    //       math-algebra   -> math-algebra-quiz (new)
    await mapService.addNode(userId, "math-algebra", {
      id: "math-algebra-quiz",
      label: "代数测验",
      parent: "math-algebra",
      status: "unvisited",
      children: [],
      node_type: "page:quiz",
      html_files: ["math-algebra-quiz.html"],
      relations: [],
      tags: [],
    });

    // First call: create wrongbook at math level (via math-fraction-quiz)
    const evalData1: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "全错",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "wrong",
          is_correct: false,
          correct_answer: "right",
          analysis: "错",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "通分", description: "不会通分", question_refs: ["Q1"] }],
      strong_points: [],
    };

    await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData1, "分数", now, mapService,
    );

    // Verify wrongbook exists at math level
    const wrongbookNodeId = await mapService.findWrongbookChild(userId, "math-fraction");
    assert.equal(wrongbookNodeId, "math-wrongbook", "wrongbook should be at math level");

    // Now write a quiz-evaluation for math-algebra-quiz with correct_count=3 for 通分
    // This quiz is in the sibling subtree math-algebra, which is only reachable
    // when mountParentId is correctly set to "math" (not "math-fraction")
    await mapService.writeQuizEvaluation(userId, "math-algebra-quiz", {
      _version: 1,
      parent_node_id: "math-algebra",
      html_file: "math-algebra-quiz.html",
      evaluation: {
        score: 100,
        correct_ratio: "1/1",
        summary: "通分掌握了",
        question_results: [
          {
            question_ref: "Q1",
            user_answer: "5/6",
            is_correct: true,
            correct_answer: "5/6",
            analysis: "正确",
            concepts: ["通分"],
            partial_score: 1,
            correct_count: 3,
            wrong_count: 0,
          },
        ],
        weak_points: [],
        strong_points: [{ concept: "通分", description: "掌握了", question_refs: ["Q1"] }],
      },
      submitted_answers: { Q1: "5/6" },
      taken_at: now,
      attempt_count: 3,
    });

    // Second call: aggregate another wrong answer on the SAME concept from
    // math-fraction-quiz. This triggers determineGraduation, which should
    // find the correct_count=3 from math-algebra-quiz (sibling subtree).
    const evalData2: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "又错了",
      question_results: [
        {
          question_ref: "Q2",
          user_answer: "wrong2",
          is_correct: false,
          correct_answer: "right2",
          analysis: "又错了",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "通分", description: "还是不会", question_refs: ["Q2"] }],
      strong_points: [],
    };

    await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData2, "分数", now, mapService,
    );

    // Read wrongbook and check graduation status
    const wrongbook = await mapService.readWrongbook(userId, "math-wrongbook");
    assert.ok(wrongbook, "wrongbook should exist");

    const tongfenEntry = wrongbook!.entries.find((e) => e.concept === "通分");
    assert.ok(tongfenEntry, "should have 通分 entry");

    // The entry should be "cleared" because math-algebra-quiz has correct_count=3
    // for 通分. If mountParentId were still "math-fraction", determineGraduation
    // would only traverse math-fraction's descendants (math-fraction-quiz only),
    // missing math-algebra-quiz, and the entry would stay "active".
    assert.equal(tongfenEntry!.status, "cleared",
      "通分 should be cleared — correct_count >= 3 in sibling subtree math-algebra");
  });

  // --- P3-13: readFullMap should not be called N times ---

  it("determineGraduation receives fullMap from caller (no redundant readFullMap)", async () => {
    // P3-13: determineGraduation should accept fullMap as a parameter rather than
    // calling readFullMap itself. This prevents O(N) redundant full-tree scans
    // when checking graduation for multiple entries.

    // First, create 2 wrong entries so we can test O(N) behavior
    const evalData1: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/2",
      summary: "全错",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "wrong1",
          is_correct: false,
          correct_answer: "right1",
          analysis: "错",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
        {
          question_ref: "Q2",
          user_answer: "wrong2",
          is_correct: false,
          correct_answer: "right2",
          analysis: "错",
          concepts: ["约分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [],
      strong_points: [],
    };

    await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData1, "分数", now, mapService,
    );

    // Now spy on readFullMap for the next call (which has 2 active entries)
    const originalReadFullMap = mapService.readFullMap.bind(mapService);
    let readFullMapCallCount = 0;
    mapService.readFullMap = async (...args) => {
      readFullMapCallCount++;
      return originalReadFullMap(...args);
    };

    try {
      // Second aggregation triggers graduation check for ALL existing entries
      const evalData2: QuizEvaluationData = {
        score: 0,
        correct_ratio: "0/1",
        summary: "又错了",
        question_results: [
          {
            question_ref: "Q3",
            user_answer: "wrong3",
            is_correct: false,
            correct_answer: "right3",
            analysis: "错",
            concepts: ["分子定义"],
            partial_score: 0,
            correct_count: 0,
            wrong_count: 1,
          },
        ],
        weak_points: [],
        strong_points: [],
      };

      await aggregateWrongbook(
        userId, "math-fraction-quiz", "math-fraction", evalData2, "分数", now, mapService,
      );

      const callsDuringAggregate = readFullMapCallCount;
      // With the fix, readFullMap should be called exactly once in aggregateWrongbook
      // (not once per entry). With 3 active entries, the bug would call it 3 times.
      assert.equal(callsDuringAggregate, 1,
        `readFullMap should be called once in aggregateWrongbook (not once per entry), got ${callsDuringAggregate}`);
    } finally {
      mapService.readFullMap = originalReadFullMap;
    }
  });

  // --- P3-14: entry_id generation ---

  it("entry_id does not duplicate even when cleared entries exist", async () => {
    // P3-14: If entries are cleared (effectively "deleted" from active count),
    // new entry_id should still be unique — not based on .length + 1.

    // First, create a wrongbook with one entry
    const evalData1: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "全错",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "wrong",
          is_correct: false,
          correct_answer: "right",
          analysis: "错",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "通分", description: "不会通分", question_refs: ["Q1"] }],
      strong_points: [],
    };

    await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData1, "分数", now, mapService,
    );

    // Manually set the entry to "cleared" (simulating graduation)
    const wrongbookNodeId = await mapService.findWrongbookChild(userId, "math-fraction");
    assert.ok(wrongbookNodeId);
    const wrongbook = await mapService.readWrongbook(userId, wrongbookNodeId!);
    assert.ok(wrongbook);
    wrongbook!.entries[0].status = "cleared";
    await mapService.writeWrongbook(userId, wrongbookNodeId!, wrongbook!);

    // Now add a new wrong answer with a different concept
    const evalData2: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "新概念全错",
      question_results: [
        {
          question_ref: "Q2",
          user_answer: "wrong2",
          is_correct: false,
          correct_answer: "right2",
          analysis: "错",
          concepts: ["约分"],
          partial_score: 0,
          correct_count: 0,
          wrong_count: 1,
        },
      ],
      weak_points: [{ concept: "约分", description: "不会约分", question_refs: ["Q2"] }],
      strong_points: [],
    };

    await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData2, "分数", now, mapService,
    );

    const wrongbookAfter = await mapService.readWrongbook(userId, wrongbookNodeId!);
    assert.ok(wrongbookAfter);

    // Should have 2 entries now
    assert.equal(wrongbookAfter!.entries.length, 2, "should have 2 entries after second aggregation");

    // The new entry should have a unique entry_id (not wq-1 again)
    const entryIds = wrongbookAfter!.entries.map((e) => e.entry_id);
    const uniqueIds = new Set(entryIds);
    assert.equal(uniqueIds.size, entryIds.length,
      `entry_ids should be unique, got: ${entryIds.join(", ")}`);

    // Specifically, the new entry should NOT reuse wq-1
    const newEntry = wrongbookAfter!.entries.find((e) => e.concept === "约分");
    assert.ok(newEntry, "should have 约分 entry");
    assert.notEqual(newEntry!.entry_id, "wq-1",
      `new entry_id should not reuse wq-1, got ${newEntry!.entry_id}`);
  });

  it("cumulative graduation: a cleared entry stays cleared after a new wrong answer", async () => {
    // Product decision 2026-12-25: graduation uses cumulative correct_count;
    // a new wrong answer does not reset progress, so a cleared entry stays cleared.
    const wrongbookId = await mapService.createWrongbookNode(userId, "math");
    await mapService.writeQuizEvaluation(userId, "math-fraction-quiz", {
      _version: 1,
      parent_node_id: "math-fraction",
      html_file: "math-fraction-quiz.html",
      evaluation: {
        score: 0,
        correct_ratio: "0/1",
        summary: "又错了",
        question_results: [{
          question_ref: "Q1",
          user_answer: "2/5",
          is_correct: false,
          correct_answer: "5/6",
          analysis: "错",
          concepts: ["通分"],
          partial_score: 0,
          correct_count: 3,
          wrong_count: 3,
        }],
        weak_points: [],
        strong_points: [],
      },
      submitted_answers: { Q1: "2/5" },
      taken_at: now,
      attempt_count: 4,
    });
    await mapService.writeWrongbook(userId, wrongbookId, {
      _version: 1,
      parent_node_id: "math",
      entries: [{
        entry_id: "wq-1",
        concept_category: "分数",
        concept: "通分",
        wrong_records: [{
          exam_node_id: "math-fraction-quiz",
          question_ref: "Q1",
          user_answer: "2/5",
          correct_answer: "5/6",
          analysis: "错",
          wrong_at: now,
          question_text: "",
          options: [],
        }],
        wrong_count: 3,
        first_wrong_at: now,
        last_wrong_at: now,
        last_reviewed_at: null,
        status: "cleared",
        source_exam_nodes: ["math-fraction-quiz"],
      }],
    });

    const evalData: QuizEvaluationData = {
      score: 0,
      correct_ratio: "0/1",
      summary: "新错题",
      question_results: [{
        question_ref: "Q1",
        user_answer: "2/5",
        is_correct: false,
        correct_answer: "5/6",
        analysis: "错",
        concepts: ["通分"],
        partial_score: 0,
        correct_count: 3,
        wrong_count: 3,
      }],
      weak_points: [],
      strong_points: [],
    };

    const updatedNodes = await aggregateWrongbook(
      userId, "math-fraction-quiz", "math-fraction", evalData, "分数", now, mapService,
    );
    const wrongbook = await mapService.readWrongbook(userId, updatedNodes[0]!);
    assert.ok(wrongbook);
    const entry = wrongbook.entries.find((item) => item.concept === "通分");
    assert.ok(entry);
    assert.equal(entry.status, "cleared", "cumulative graduation must not re-open on a new wrong answer");
    assert.equal(entry.wrong_count, 4);
    assert.equal(entry.wrong_records.length, 2);
  });
});
