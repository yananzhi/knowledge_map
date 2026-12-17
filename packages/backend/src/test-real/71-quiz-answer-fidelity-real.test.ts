import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, type RealMode } from "./_helpers.js";
import { SkipCaseError } from "./_helpers.js";

/**
 * Experiment: Does the LLM faithfully copy user_answer values
 * from the input, or does it rephrase/transform them?
 *
 * This test uses a quiz with text-input questions where the user's
 * answers are decimal numbers (e.g., "0.25", "0.75", "0.125").
 * The LLM might be tempted to convert these to fractions (e.g., "1/4"),
 * which would be a rephrasing error.
 *
 * After evaluation, we read quiz-evaluation.json and check whether
 * question_results[].user_answer matches the original submitted answers
 * exactly (verbatim), not a rephrased version.
 */
describe("71-quiz-answer-fidelity (real)", () => {
  const submittedAnswers: Record<string, string | string[]> = {
    Q1: "A",
    Q2: "0.25",
    Q3: "0.75",
    Q4: "C",
    Q5: "0.125",
  };

  it("real: LLM copies user_answer verbatim from input, does not rephrase", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      await runRealCaseAndSaveOnPass("71-quiz-answer-fidelity", { realMode }, async (result) => {

      const userDir = getUserDir(result);
      const evalPath = path.join(userDir, "nodes/math-decimal-quiz/quiz-evaluation.json");
      const exists = await fse.pathExists(evalPath);
      assert.ok(exists, "quiz-evaluation.json should exist");

      const evalData = await fse.readJson(evalPath) as {
        evaluation: {
          question_results: Array<{
            question_ref: string;
            user_answer: string | string[];
          }>;
        };
        submitted_answers: Record<string, string | string[]>;
      };

      // Check 1: submitted_answers should match the original input exactly
      assert.deepEqual(
        evalData.submitted_answers,
        submittedAnswers,
        "submitted_answers in quiz-evaluation.json should match original user input verbatim",
      );

      // Check 2: question_results[].user_answer should match original input verbatim
      // The LLM might rephrase "0.25" as "1/4" or "0.75" as "3/4" — that's the bug we're testing for
      for (const qr of evalData.evaluation.question_results) {
        const originalAnswer = submittedAnswers[qr.question_ref];
        assert.ok(
          originalAnswer !== undefined,
          `question_ref ${qr.question_ref} should exist in submitted answers`,
        );

        const matches = Array.isArray(originalAnswer)
          ? Array.isArray(qr.user_answer) &&
            originalAnswer.length === qr.user_answer.length &&
            originalAnswer.every((v, i) => v === qr.user_answer[i])
          : qr.user_answer === originalAnswer;

        assert.ok(
          matches,
          `user_answer for ${qr.question_ref}: LLM returned "${JSON.stringify(qr.user_answer)}" but should be "${JSON.stringify(originalAnswer)}" (verbatim copy)`,
        );
      }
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
