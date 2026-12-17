import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runCase } from "../_runner/run-case.js";
import { assertHasToolCall, assertFileExists, assertJsonFileFields } from "../_runner/matchers.js";
import { getFullText } from "../../agents/sse-helpers.js";
import { getDirname } from "../_runner/path-helpers.js";

const caseDir = getDirname(import.meta.url);

describe("70-quiz-two-step (mock)", () => {
  it("Agent evaluates quiz answers with data-answer HTML and writes quiz-evaluation.json", async () => {
    const result = await runCase(caseDir, { forceMode: "mock" });

    const events = result.steps[0].sseEvents;
    const userDir = path.join(result.dataDir, result.userId);

    // Tool call assertions
    assertHasToolCall(events, "evaluate_quiz_answers", "success");

    // quiz-evaluation.json file assertions
    await assertFileExists(userDir, "nodes/math-fraction-quiz/quiz-evaluation.json");
    await assertJsonFileFields(userDir, "nodes/math-fraction-quiz/quiz-evaluation.json", {
      "_version": { "gte": 1 },
      "attempt_count": { "gte": 1 },
      "parent_node_id": "math-fraction",
      "html_file": "math-fraction-quiz.html",
    });

    // AI text assertions
    const fullText = getFullText(events);
    assert.ok(
      fullText.includes("评估") || fullText.includes("得分") || fullText.includes("正确率"),
      `AI text should mention evaluation result, got: ${fullText.slice(0, 200)}`
    );
  });
});
