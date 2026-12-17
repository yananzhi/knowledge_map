import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { compareAnswer } from "./quiz-answer-compare.js";

describe("compareAnswer", () => {
  // --- Radio (single choice) ---
  describe("radio: single choice", () => {
    it("returns true when user answer matches data-answer", () => {
      assert.equal(compareAnswer("B", "B", "radio"), true);
    });

    it("returns false when user answer does not match data-answer", () => {
      assert.equal(compareAnswer("A", "B", "radio"), false);
    });

    it("returns false when user answer is empty", () => {
      assert.equal(compareAnswer("", "B", "radio"), false);
    });

    it("trims whitespace before comparing", () => {
      assert.equal(compareAnswer(" B ", "B", "radio"), true);
    });
  });

  // --- Checkbox (multi-select) ---
  describe("checkbox: multi-select", () => {
    it("returns true when user selections match (sorted)", () => {
      assert.equal(compareAnswer(["A", "C"], "A,C", "checkbox"), true);
    });

    it("returns true regardless of input order", () => {
      assert.equal(compareAnswer(["C", "A"], "A,C", "checkbox"), true);
    });

    it("returns false when partial match (missing selection)", () => {
      assert.equal(compareAnswer(["A"], "A,C", "checkbox"), false);
    });

    it("returns false when extra selection", () => {
      assert.equal(compareAnswer(["A", "C", "D"], "A,C", "checkbox"), false);
    });

    it("returns false when wrong selection", () => {
      assert.equal(compareAnswer(["B", "D"], "A,C", "checkbox"), false);
    });

    it("returns false when empty selection", () => {
      assert.equal(compareAnswer([], "A,C", "checkbox"), false);
    });

    it("handles data-answer with spaces around commas", () => {
      assert.equal(compareAnswer(["A", "C"], "A , C", "checkbox"), true);
    });
  });

  // --- Text (fill-in-the-blank) ---
  describe("text: fill-in-the-blank", () => {
    it("returns true for exact match", () => {
      assert.equal(compareAnswer("5/6", "5/6", "text"), true);
    });

    it("returns true ignoring case", () => {
      assert.equal(compareAnswer("abc", "ABC", "text"), true);
    });

    it("returns true after trimming whitespace", () => {
      assert.equal(compareAnswer(" 5/6 ", "5/6", "text"), true);
    });

    it("returns true for pipe-delimited alternative", () => {
      assert.equal(compareAnswer("5_6", "5/6|5_6", "text"), true);
    });

    it("returns true for first pipe-delimited alternative", () => {
      assert.equal(compareAnswer("5/6", "5/6|5_6", "text"), true);
    });

    it("returns false when no alternative matches", () => {
      assert.equal(compareAnswer("7/6", "5/6|5_6", "text"), false);
    });

    it("returns false when user answer is empty", () => {
      assert.equal(compareAnswer("", "5/6", "text"), false);
    });

    it("returns false when user answer is whitespace only", () => {
      assert.equal(compareAnswer("   ", "5/6", "text"), false);
    });

    it("returns false when user answer is wrong", () => {
      assert.equal(compareAnswer("3/5", "5/6", "text"), false);
    });
  });

  // --- Edge cases ---
  describe("edge cases", () => {
    it("returns false for empty data-answer attribute (treated as no answer key)", () => {
      // data-answer="" means "no answer key available" → pending, not "empty is correct"
      assert.equal(compareAnswer("", "", "radio"), false);
    });

    it("returns true for checkbox single-item data-answer", () => {
      assert.equal(compareAnswer(["A"], "A", "checkbox"), true);
    });
  });
});
