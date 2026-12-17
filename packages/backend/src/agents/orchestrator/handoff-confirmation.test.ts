import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { confirmationQuestion, isConfirmedAnswer, isManualResolutionAnswer } from "./handoff-confirmation.js";

describe("交接用户确认", () => {
  it("只有明确选择确认且问题、选项均匹配时记录确认", () => {
    const question = confirmationQuestion("batch-a", "delete", "old", ["link-b", "link-a"]);
    assert.match(question, /batch-a/);
    assert.match(question, /link-a/);
    const args = { question, options: ["确认删除", "取消"], option_mode: "single" };
    assert.equal(isConfirmedAnswer(args, { success: true, data: { selected_options: ["确认删除"], timed_out: false } }, question), true);
    assert.equal(isConfirmedAnswer(args, { success: true, data: { selected_options: ["取消"], timed_out: false } }, question), false);
    assert.equal(isConfirmedAnswer(args, { success: true, data: { selected_options: ["确认删除"], timed_out: true } }, question), false);
    assert.equal(isConfirmedAnswer({ ...args, question: "其他问题" }, { success: true, data: { selected_options: ["确认删除"] } }, question), false);
    assert.equal(isConfirmedAnswer({ ...args, options: ["确认删除"] }, { success: true, data: { selected_options: ["确认删除"] } }, question), false);
  });

  it("人工完成确认仅接受精确选项及未超时的肯定答案", () => {
    const args = { question: "请核对", options: ["确认已人工完成", "取消"], option_mode: "single" };
    assert.equal(isManualResolutionAnswer(args, { success: true, data: { selected_options: ["确认已人工完成"], timed_out: false } }), true);
    assert.equal(isManualResolutionAnswer(args, { success: true, data: { selected_options: ["取消"], timed_out: false } }), false);
    assert.equal(isManualResolutionAnswer(args, { success: true, data: { selected_options: ["确认已人工完成"], timed_out: true } }), false);
    assert.equal(isManualResolutionAnswer({ ...args, options: ["确认删除", "取消"] }, { success: true, data: { selected_options: ["确认删除"], timed_out: false } }), false);
  });
});
