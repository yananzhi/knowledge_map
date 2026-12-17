import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  QuestionResultSchema,
  KnowledgePointDiagnosisSchema,
  QuizEvaluationDataSchema,
  QuizEvaluationFileSchema,
} from "./quiz-evaluation.js";

describe("QuestionResultSchema", () => {
  it("should parse a valid single-choice question result", () => {
    const result = QuestionResultSchema.parse({
      question_ref: "Q1",
      user_answer: "B",
      is_correct: true,
      correct_answer: "B",
      analysis: "通分后分子和分母同时乘以对方的分母",
      concepts: ["通分"],
      partial_score: 1,
    });
    assert.equal(result.question_ref, "Q1");
    assert.equal(result.user_answer, "B");
    assert.equal(result.is_correct, true);
    assert.equal(result.partial_score, 1);
    assert.equal(result.correct_count, 0);
    assert.equal(result.wrong_count, 0);
  });

  it("should parse a valid multi-choice question result with string[] answer", () => {
    const result = QuestionResultSchema.parse({
      question_ref: "Q2",
      user_answer: ["A", "C"],
      is_correct: true,
      correct_answer: ["A", "C"],
      analysis: "2和7都是质数",
      concepts: ["质数"],
      partial_score: 1,
    });
    assert.deepEqual(result.user_answer, ["A", "C"]);
    assert.deepEqual(result.correct_answer, ["A", "C"]);
  });

  it("should default correct_count and wrong_count to 0", () => {
    const result = QuestionResultSchema.parse({
      question_ref: "Q3",
      user_answer: "1/3",
      is_correct: false,
      correct_answer: "1",
      analysis: "3/4 + 1/4 = 1",
      concepts: ["分数加法"],
      partial_score: 0,
    });
    assert.equal(result.correct_count, 0);
    assert.equal(result.wrong_count, 0);
  });

  it("should reject partial_score > 1", () => {
    assert.throws(() =>
      QuestionResultSchema.parse({
        question_ref: "Q1",
        user_answer: "A",
        is_correct: true,
        correct_answer: "A",
        analysis: "ok",
        concepts: [],
        partial_score: 1.5,
      })
    );
  });

  it("should reject partial_score < 0", () => {
    assert.throws(() =>
      QuestionResultSchema.parse({
        question_ref: "Q1",
        user_answer: "A",
        is_correct: false,
        correct_answer: "B",
        analysis: "wrong",
        concepts: [],
        partial_score: -0.1,
      })
    );
  });

  it("recent_results: 无字段旧数据默认空数组（向后兼容）", () => {
    const result = QuestionResultSchema.parse({
      question_ref: "Q1",
      user_answer: "B",
      is_correct: true,
      correct_answer: "B",
      analysis: "ok",
      concepts: ["通分"],
      partial_score: 1,
    });
    assert.deepEqual(result.recent_results, []);
  });

  it("recent_results: 合法窗口原样保留（含 false，最新在后）", () => {
    const result = QuestionResultSchema.parse({
      question_ref: "Q1",
      user_answer: "B",
      is_correct: true,
      correct_answer: "B",
      analysis: "ok",
      concepts: ["通分"],
      partial_score: 1,
      recent_results: [false, false, false, false, true],
    });
    assert.deepEqual(result.recent_results, [false, false, false, false, true]);
  });

  it("recent_results: max(5) 边界——正好 5 条合法", () => {
    const result = QuestionResultSchema.parse({
      question_ref: "Q1",
      user_answer: "B",
      is_correct: false,
      correct_answer: "A",
      analysis: "ok",
      concepts: [],
      partial_score: 0,
      recent_results: [true, true, true, true, false],
    });
    assert.equal(result.recent_results.length, 5);
  });

  it("recent_results: max(5) 越界——6 条被拒绝（写路径必须 slice(-5)）", () => {
    assert.throws(() =>
      QuestionResultSchema.parse({
        question_ref: "Q1",
        user_answer: "B",
        is_correct: true,
        correct_answer: "B",
        analysis: "ok",
        concepts: [],
        partial_score: 1,
        recent_results: [true, true, true, true, true, false],
      })
    );
  });

  it("recent_results: 非布尔元素被拒绝", () => {
    assert.throws(() =>
      QuestionResultSchema.parse({
        question_ref: "Q1",
        user_answer: "B",
        is_correct: true,
        correct_answer: "B",
        analysis: "ok",
        concepts: [],
        partial_score: 1,
        recent_results: [true, "yes", false],
      })
    );
  });
});

describe("KnowledgePointDiagnosisSchema", () => {
  it("should parse a valid diagnosis", () => {
    const diag = KnowledgePointDiagnosisSchema.parse({
      concept: "通分",
      description: "能找到公分母但分子乘错",
      question_refs: ["Q2", "Q4"],
    });
    assert.equal(diag.concept, "通分");
    assert.equal(diag.description, "能找到公分母但分子乘错");
    assert.deepEqual(diag.question_refs, ["Q2", "Q4"]);
  });
});

describe("QuizEvaluationDataSchema", () => {
  it("should parse a valid evaluation data object", () => {
    const data = QuizEvaluationDataSchema.parse({
      score: 60,
      correct_ratio: "3/5",
      summary: "掌握了基础概念，但在通分方面需要加强练习",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "B",
          is_correct: true,
          correct_answer: "B",
          analysis: "正确",
          concepts: ["分子定义"],
          partial_score: 1,
        },
      ],
      weak_points: [
        { concept: "通分", description: "通分步骤出错", question_refs: ["Q2"] },
      ],
      strong_points: [
        { concept: "分子定义", description: "完全掌握", question_refs: ["Q1"] },
      ],
    });
    assert.equal(data.score, 60);
    assert.equal(data.correct_ratio, "3/5");
    assert.equal(data.question_results.length, 1);
    assert.equal(data.weak_points.length, 1);
    assert.equal(data.strong_points.length, 1);
  });

  it("should reject score > 100", () => {
    assert.throws(() =>
      QuizEvaluationDataSchema.parse({
        score: 150,
        correct_ratio: "3/5",
        summary: "test",
        question_results: [],
        weak_points: [],
        strong_points: [],
      })
    );
  });
});

describe("QuizEvaluationFileSchema", () => {
  it("should parse a valid quiz evaluation file", () => {
    const file = QuizEvaluationFileSchema.parse({
      _version: 1,
      parent_node_id: "math-fraction",
      html_file: "fraction-quiz1.html",
      evaluation: {
        score: 80,
        correct_ratio: "4/5",
        summary: "掌握良好",
        question_results: [],
        weak_points: [],
        strong_points: [],
      },
      submitted_answers: { Q1: "B", Q2: ["A", "C"] },
      taken_at: "2026-06-05T10:00:00Z",
      attempt_count: 1,
    });
    assert.equal(file._version, 1);
    assert.equal(file.parent_node_id, "math-fraction");
    assert.equal(file.html_file, "fraction-quiz1.html");
    assert.equal(file.evaluation.score, 80);
    assert.equal(file.attempt_count, 1);
  });

  it("should default _version to 1 and attempt_count to 1", () => {
    const file = QuizEvaluationFileSchema.parse({
      parent_node_id: "math-fraction",
      html_file: "quiz.html",
      evaluation: {
        score: 100,
        correct_ratio: "5/5",
        summary: "全对",
        question_results: [],
        weak_points: [],
        strong_points: [],
      },
      submitted_answers: {},
      taken_at: "2026-06-05T10:00:00Z",
    });
    assert.equal(file._version, 1);
    assert.equal(file.attempt_count, 1);
  });
});
