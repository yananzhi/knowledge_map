import { describe, it, expect } from "vitest";
import { parseAskUserArgs } from "./ChatPanel.js";

describe("parseAskUserArgs timeout_mode", () => {
  it("缺省为 short（兼容旧事件）", () => {
    const ask = parseAskUserArgs("c1", { question: "选哪个？", options: ["a"] });
    expect(ask?.timeout_mode).toBe("short");
  });

  it("透传 none", () => {
    const ask = parseAskUserArgs("c1", { question: "Q1？", options: ["a"], timeout_mode: "none" });
    expect(ask?.timeout_mode).toBe("none");
  });
});

describe("parseAskUserArgs 空卡不弹（与后端 execute 校验同口径）", () => {
  it("无 options 又无自由文本 ⇒ null（不等后端 error，直接不弹）", () => {
    expect(parseAskUserArgs("c1", { question: "哪些页面类型？" })).toBeNull();
    expect(parseAskUserArgs("c1", { question: "哪些页面类型？", options: [] })).toBeNull();
    expect(
      parseAskUserArgs("c1", { question: "哪些页面类型？", options: [], allow_free_text: false }),
    ).toBeNull();
    // 非字符串选项被过滤后归零 ⇒ 同样视为空
    expect(parseAskUserArgs("c1", { question: "Q？", options: [1, null] })).toBeNull();
  });

  it("有选项或开自由文本 ⇒ 正常解析", () => {
    expect(
      parseAskUserArgs("c1", { question: "Q？", options: ["a", "b"] })?.options,
    ).toEqual(["a", "b"]);
    expect(
      parseAskUserArgs("c1", { question: "Q？", allow_free_text: true })?.allow_free_text,
    ).toBe(true);
  });
});
