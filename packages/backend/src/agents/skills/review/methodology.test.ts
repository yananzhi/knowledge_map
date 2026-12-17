/**
 * methodology.test.ts — B2 单源锁。
 *
 * ① methodology拼装与 reviewSpec 渲染三变体逐字节一致（逐字搬运证明）；
 * ② 步数表三值与 spec maxSteps 一致（经 thin agent 跑 raw-log 已覆盖，此处只锁常量）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildReviewSystemPrompt,
  REVIEW_TYPE_MAX_STEPS,
  type ReviewType,
} from "./methodology.js";
import { reviewSpec } from "../../sub-agent/review-spec.js";

const TYPES: ReviewType[] = ["animation", "quiz", "full-page"];

describe("B2 review methodology 单源", () => {
  it("三变体拼装与 reviewSpec.buildSystemPrompt 逐字节一致", () => {
    for (const t of TYPES) {
      const fromMethod = buildReviewSystemPrompt(t);
      const fromSpec = reviewSpec.buildSystemPrompt({
        inputs: { constraints: { reviewType: t } },
      } as never);
      assert.equal(fromMethod, fromSpec, `${t} 变体漂移：methodology 与 spec 不一致`);
      assert.ok(fromMethod.length > 1000, `${t} 文本过短，可能搬运丢失`);
    }
  });

  it("步数表 maxSteps 一致（10/10/18）", () => {
    assert.deepEqual(REVIEW_TYPE_MAX_STEPS, { animation: 10, quiz: 10, "full-page": 18 });
    for (const t of TYPES) {
      const steps = (reviewSpec.maxSteps as (input: never) => number)({
        inputs: { constraints: { reviewType: t } },
      } as never);
      assert.equal(steps, REVIEW_TYPE_MAX_STEPS[t], `${t} 步数分裂`);
    }
  });
});
