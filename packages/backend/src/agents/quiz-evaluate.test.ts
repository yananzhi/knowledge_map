import { describe, it, beforeEach, afterEach } from "node:test";
import { removeDirWithRetry } from "../_test-utils.js";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { executeQuizEvaluation, checkAnswerAgainstKey } from "./quiz-evaluate.js";
import { MapService } from "../services/map-service.js";
import { createMockModel } from "./mock-llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { extractJSONObject, stripMarkdownCodeFence } from "./llm-text-utils.js";

const TEST_DIR = path.join(process.cwd(), "data-test-quiz-evaluate");

describe("executeQuizEvaluation", () => {
  let mapService: MapService;
  const userId = "testuser";
  const now = "2026-06-05T14:30:00Z";

  /** Minimal valid quiz HTML with data-q-id and data-concepts attributes */
  const QUIZ_HTML = `
    <h1>Test Quiz</h1>
    <div class="question" data-q-id="Q1" data-concepts="addition">
      <h3>Q1. 1+1=?</h3>
      <label><input type="radio" name="Q1" value="A"> A. 2</label>
    </div>
    <div class="question" data-q-id="Q2" data-concepts="subtraction">
      <h3>Q2. 3-1=?</h3>
      <label><input type="radio" name="Q2" value="A"> A. 2</label>
    </div>
  `;

  /** Valid quiz evaluation JSON output */
  const VALID_EVAL_JSON = JSON.stringify({
    score: 50,
    correct_ratio: "1/2",
    summary: "You got one right!",
    question_results: [
      {
        question_ref: "Q1",
        user_answer: "A",
        is_correct: true,
        correct_answer: "A",
        analysis: "Correct",
        concepts: ["addition"],
        partial_score: 1,
      },
      {
        question_ref: "Q2",
        user_answer: "B",
        is_correct: false,
        correct_answer: "A",
        analysis: "Wrong",
        concepts: ["subtraction"],
        partial_score: 0,
      },
    ],
    weak_points: [{ concept: "subtraction", description: "Needs practice", question_refs: ["Q2"] }],
    strong_points: [{ concept: "addition", description: "Good", question_refs: ["Q1"] }],
    mastery_concepts: [
      { concept: "addition", status: "mastered", note: null, last_assessed_at: now, source_exam_node: "math-addition-quiz" },
      { concept: "subtraction", status: "weak", note: "needs practice", last_assessed_at: now, source_exam_node: "math-addition-quiz" },
    ],
    mastery_text: "Good at addition, needs work on subtraction",
  });

  /** Mock model that returns invalid LLM JSON output that will cause safeParse to fail */
  function createInvalidOutputModel(): LanguageModelV3 {
    // Return LLM output with score=999 (exceeds 0-100 range) → QuizEvaluationDataSchema.safeParse fails
    const invalidJson = JSON.stringify({
      score: 999,
      correct_ratio: "1/2",
      summary: "test",
      question_results: [
        {
          question_ref: "Q1",
          user_answer: "A",
          is_correct: true,
          correct_answer: "A",
          analysis: "ok",
          concepts: ["addition"],
          partial_score: 1,
        },
      ],
      weak_points: [],
      strong_points: [],
      mastery_concepts: [],
      mastery_text: "test",
    });
    return createMockModel({ text: invalidJson }) as unknown as LanguageModelV3;
  }

  /** Mock model that wraps JSON in markdown code fence */
  function createCodeFencedModel(): LanguageModelV3 {
    const fencedJson = "```json\n" + VALID_EVAL_JSON + "\n```";
    return createMockModel({ text: fencedJson }) as unknown as LanguageModelV3;
  }

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    mapService = new MapService(TEST_DIR);
    await mapService.initUser(userId, [
      { id: "math", label: "Math" },
    ]);

    // Build tree: math -> math-addition (knowledge node with >= 2 children for wrongbook mount)
    await mapService.addNode(userId, "math", {
      id: "math-addition",
      label: "Addition",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await mapService.addNode(userId, "math", {
      id: "math-subtraction",
      label: "Subtraction",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    // Add quiz node under math-addition
    await mapService.addNode(userId, "math-addition", {
      id: "math-addition-quiz",
      label: "Addition Quiz",
      parent: "math-addition",
      status: "unvisited",
      children: [],
      node_type: "page:quiz",
      html_files: ["math-addition-quiz.html"],
      relations: [],
      tags: [],
    });

    // Write quiz HTML file
    const nodeDir = mapService.nodeDir(userId, "math-addition-quiz");
    await fse.ensureDir(nodeDir);
    await fse.writeFile(path.join(nodeDir, "math-addition-quiz.html"), QUIZ_HTML, "utf-8");
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("safeParse failure aborts downstream — no writeQuizEvaluation, no writeNode, no writeWrongbook", async () => {
    const model = createInvalidOutputModel();

    // Record which mapService write methods get called
    let writeQuizEvalCalled = false;
    let writeNodeCalled = false;
    let writeWrongbookCalled = false;

    const origWriteQuizEval = mapService.writeQuizEvaluation.bind(mapService);
    const origWriteNode = mapService.writeNode.bind(mapService);
    const origWriteWrongbook = mapService.writeWrongbook.bind(mapService);

    mapService.writeQuizEvaluation = async (...args: Parameters<typeof mapService.writeQuizEvaluation>) => {
      writeQuizEvalCalled = true;
      return origWriteQuizEval(...args);
    };
    mapService.writeNode = async (...args: Parameters<typeof mapService.writeNode>) => {
      writeNodeCalled = true;
      return origWriteNode(...args);
    };
    mapService.writeWrongbook = async (...args: Parameters<typeof mapService.writeWrongbook>) => {
      writeWrongbookCalled = true;
      return origWriteWrongbook(...args);
    };

    const result = await executeQuizEvaluation(
      {
        userId,
        nodeId: "math-addition-quiz",
        htmlFile: "math-addition-quiz.html",
        userAnswers: { Q1: "A", Q2: "A" },
        llmConfig: {},
        modelOverride: model,
      },
      mapService,
    );

    // The function should return early with an error display
    assert.ok(
      result.display.includes("数据校验失败") || result.display.includes("validation"),
      `display should indicate validation failure, got: ${result.display}`,
    );

    // No downstream side effects should have occurred
    assert.equal(writeQuizEvalCalled, false, "writeQuizEvaluation should NOT be called when safeParse fails");
    assert.equal(writeNodeCalled, false, "writeNode should NOT be called when safeParse fails");
    assert.equal(writeWrongbookCalled, false, "writeWrongbook should NOT be called when safeParse fails");

    // Verify no files were written
    const quizEvalPath = path.join(
      mapService.nodeDir(userId, "math-addition-quiz"), "quiz-evaluation.json",
    );
    assert.equal(await fse.pathExists(quizEvalPath), false, "quiz-evaluation.json should NOT exist after safeParse failure");

    // Verify parent node was NOT modified — concepts should still be the default empty array
    const parentNode = await mapService.readNode(userId, "math-addition");
    const parentMastery = (parentNode as any).concepts;
    assert.deepEqual(parentMastery, [], "parent node concepts should NOT be updated after safeParse failure");
  });

  it("BUG: JSON wrapped in markdown code fence should still be extracted", async () => {
    const model = createCodeFencedModel();

    const result = await executeQuizEvaluation(
      {
        userId,
        nodeId: "math-addition-quiz",
        htmlFile: "math-addition-quiz.html",
        userAnswers: { Q1: "A", Q2: "B" },
        llmConfig: {},
        modelOverride: model,
      },
      mapService,
    );

    // Before fix: code-fenced JSON was not properly extracted, causing "no JSON found" error
    // After fix: code fence is stripped, JSON is extracted and parsed successfully
    assert.ok(
      !result.display.includes("未返回有效的评估结果"),
      `code-fenced JSON should be extracted, but got error: ${result.display}`,
    );
    assert.ok(result.display.includes("考试评估结果"), `should have evaluation display, got: ${result.display}`);
    assert.equal(result.updated_nodes.length > 0, true, "should have updated nodes on success");
  });

  it("BUG: extractJSONObject handles code-fenced JSON", () => {
    const fencedJson = "```json\n" + VALID_EVAL_JSON + "\n```";
    const parsed = extractJSONObject(fencedJson);
    assert.ok(parsed !== null, "should extract JSON from code fence");
    assert.equal((parsed as any).score, 50, "score should be parsed correctly");
  });

  it("BUG: extractJSONObject handles code fence without language tag", () => {
    const fencedJson = "```\n" + VALID_EVAL_JSON + "\n```";
    const parsed = extractJSONObject(fencedJson);
    assert.ok(parsed !== null, "should extract JSON from code fence without language tag");
    assert.equal((parsed as any).score, 50);
  });

  it("BUG: stripMarkdownCodeFence handles open fence (truncated by reasoning model)", () => {
    const openFence = "```json\n" + VALID_EVAL_JSON;
    const stripped = stripMarkdownCodeFence(openFence);
    assert.ok(!stripped.startsWith("```"), `should strip opening fence, got: ${stripped.slice(0, 20)}`);
    // The JSON should still be valid after stripping
    const parsed = JSON.parse(stripped);
    assert.equal(parsed.score, 50);
  });

  describe("checkAnswerAgainstKey", () => {
    it("radio: exact match is correct", () => {
      assert.equal(checkAnswerAgainstKey("B", "B", "radio"), true);
    });

    it("radio: different answer is incorrect", () => {
      assert.equal(checkAnswerAgainstKey("A", "B", "radio"), false);
    });

    it("radio: empty answer is incorrect", () => {
      assert.equal(checkAnswerAgainstKey("", "B", "radio"), false);
    });

    it("checkbox: matching all options in any order is correct", () => {
      assert.equal(checkAnswerAgainstKey(["C", "A"], "A,C", "checkbox"), true);
    });

    it("checkbox: wrong option is incorrect", () => {
      assert.equal(checkAnswerAgainstKey(["A", "B"], "A,C", "checkbox"), false);
    });

    it("checkbox: empty array is incorrect", () => {
      assert.equal(checkAnswerAgainstKey([], "A,C", "checkbox"), false);
    });

    it("text: exact match is correct", () => {
      assert.equal(checkAnswerAgainstKey("0", "0", "text"), true);
    });

    it("text: different answer is incorrect", () => {
      assert.equal(checkAnswerAgainstKey("2", "0", "text"), false);
    });

    it("text: case-insensitive match", () => {
      assert.equal(checkAnswerAgainstKey("ABC", "abc", "text"), true);
    });

    it("text: pipe-separated alternatives", () => {
      assert.equal(checkAnswerAgainstKey("0.0", "0|0.0", "text"), true);
      assert.equal(checkAnswerAgainstKey("0", "0|0.0", "text"), true);
      assert.equal(checkAnswerAgainstKey("0.5", "0|0.0", "text"), false);
    });

    it("text: empty answer is incorrect", () => {
      assert.equal(checkAnswerAgainstKey("", "0", "text"), false);
    });

    it("BUG: LLM computes math answer instead of using answer key — user '2' vs key '0'", () => {
      // This is the exact scenario from test case 72:
      // LLM might compute lim(2n/(n+1))=2 and mark "2" as correct,
      // but the quiz HTML has data-answer="0" (for lim 1/n = 0)
      assert.equal(checkAnswerAgainstKey("2", "0", "text"), false);
    });

    it("textarea: substring match is correct", () => {
      assert.equal(checkAnswerAgainstKey("photosynthesis is the process", "photosynthesis", "textarea"), true);
    });

    it("textarea: no match is incorrect", () => {
      assert.equal(checkAnswerAgainstKey("respiration", "photosynthesis", "textarea"), false);
    });
  });
});
