import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { runRealCaseAndSaveOnPass, getUserDir, type RealMode } from "./_helpers.js";
import { assertFileExists, assertJsonFileFields } from "../test-cases/_runner/matchers.js";
import { assertHasToolCall } from "../test-cases/_runner/matchers.js";
import { getFullText } from "../agents/sse-helpers.js";
import { SkipCaseError } from "./_helpers.js";

describe("70-quiz-two-step (real)", () => {
  it("real: user submits quiz with data-answer HTML, agent evaluates and writes quiz-evaluation.json", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("70-quiz-two-step", { realMode }, async (result) => {

      const events = result.steps[0].sseEvents;
      const userDir = getUserDir(result);

      // Tool call assertions
      assertHasToolCall(events, "evaluate_quiz_answers", "success");

      // quiz-evaluation.json file assertions (fuzzy — LLM determines actual values)
      await assertFileExists(userDir, "nodes/math-fraction-quiz/quiz-evaluation.json");
      await assertJsonFileFields(userDir, "nodes/math-fraction-quiz/quiz-evaluation.json", {
        "_version": { "gte": 1 },
        "attempt_count": { "gte": 1 },
        "parent_node_id": "math-fraction",
      });

      // AI text should mention evaluation
      const fullText = getFullText(events);
      assert.ok(
        fullText.length > 0,
        "AI should produce some text response"
      );
      });
    } catch (err) {
      if (err instanceof SkipCaseError) {
        t.skip(err.message);
        return;
      }
      throw err;
    }
  });
});
