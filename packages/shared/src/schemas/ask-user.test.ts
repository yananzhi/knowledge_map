import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  AskUserArgsSchema,
  AskUserPayloadSchema,
} from "./ask-user.js";

describe("AskUserArgsSchema timeout_mode", () => {
  it("缺省为 short（老调用行为不变）", () => {
    const parsed = AskUserArgsSchema.parse({ question: "选哪个？", options: ["a", "b"] });
    assert.equal(parsed.timeout_mode, "short");
  });

  it("none 合法（永不超时档）", () => {
    const parsed = AskUserArgsSchema.parse({
      question: "Q1？",
      options: ["a", "b"],
      timeout_mode: "none",
    });
    assert.equal(parsed.timeout_mode, "none");
  });

  it("short 显式合法", () => {
    const parsed = AskUserArgsSchema.parse({
      question: "选哪个？",
      options: ["a"],
      timeout_mode: "short",
    });
    assert.equal(parsed.timeout_mode, "short");
  });

  it("非法值被拒", () => {
    const r = AskUserArgsSchema.safeParse({ question: "选哪个？", options: ["a"], timeout_mode: "forever" });
    assert.equal(r.success, false);
  });
});

describe("AskUserPayloadSchema timeout_mode", () => {
  it("缺省为 short（兼容旧 SSE 事件）", () => {
    const parsed = AskUserPayloadSchema.parse({
      ask_id: "a1",
      call_id: "c1",
      question: "选哪个？",
    });
    assert.equal(parsed.timeout_mode, "short");
  });

  it("透传 none", () => {
    const parsed = AskUserPayloadSchema.parse({
      ask_id: "a1",
      call_id: "c1",
      question: "Q1？",
      timeout_mode: "none",
    });
    assert.equal(parsed.timeout_mode, "none");
  });
});
