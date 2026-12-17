import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import { runRealCaseAndSaveOnPass, getUserDir, type RealMode } from "./_helpers.js";
import { SkipCaseError } from "./_helpers.js";

/**
 * Experiment: Does the LLM faithfully copy user_answer for fill-in-the-blank
 * questions, especially when the answer is a short number like "2" that the
 * LLM might "interpret" or rephrase?
 *
 * This uses the real sequence limit quiz HTML which has:
 * - Q1-Q9: radio (values like "A", "B", "C")
 * - Q10: fill-in-the-blank (text input), correct answer is "0",
 *        user answered "2"
 *
 * The LLM might rephrase user_answer "2" as something like "2 (错误)"
 * or describe it differently in analysis text but should keep "2" in
 * the user_answer field.
 */
describe("72-sequence-limit-fidelity (real)", () => {
  const submittedAnswers: Record<string, string | string[]> = {
    Q1: "B", Q2: "A", Q3: "A", Q4: "B", Q5: "B",
    Q6: "C", Q7: "B", Q8: "B", Q9: "B", Q10: "2",
  };

  it("real: LLM copies user_answer verbatim for fill-in-the-blank (Q10='2')", async (t) => {
    const realMode = (process.env.TEST_REAL_MODE ?? "mixed-cache-test") as RealMode;
    try {
      // 迁移（2026-10-16）：老 runRealCase 不写回 sidecar ⇒ sidecar 永远陈旧、refresh 治不了。
      await runRealCaseAndSaveOnPass("72-sequence-limit-fidelity", { realMode }, async (result) => {
        const userDir = getUserDir(result);
        const evalPath = path.join(userDir, "nodes/math-calculus-limit-sequence-quiz/quiz-evaluation.json");
        const exists = await fse.pathExists(evalPath);
        assert.ok(exists, "quiz-evaluation.json should exist");

        const evalData = await fse.readJson(evalPath) as {
          evaluation: {
            question_results: Array<{
              question_ref: string;
              user_answer: string | string[];
              correct_answer: string | string[];
              is_correct: boolean;
            }>;
          };
          submitted_answers: Record<string, string | string[]>;
        };

        // Check every question's user_answer matches submitted answers verbatim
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
            `user_answer for ${qr.question_ref}: LLM returned "${JSON.stringify(qr.user_answer)}" but should be "${JSON.stringify(originalAnswer)}" (verbatim copy from input)`,
          );
        }

        // Extra focus: Q10 fill-in-the-blank with answer "2"
        // This is the most likely place LLM might rephrase
        const q10 = evalData.evaluation.question_results.find(qr => qr.question_ref === "Q10");
        assert.ok(q10, "Q10 should exist in question_results");
        assert.equal(q10.user_answer, "2", `Q10 user_answer must be "2" (verbatim), got "${JSON.stringify(q10.user_answer)}"`);
        assert.equal(q10.is_correct, false, "Q10 should be marked incorrect (correct answer is 0)");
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
