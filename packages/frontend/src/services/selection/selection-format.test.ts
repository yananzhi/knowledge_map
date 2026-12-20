import { describe, it, expect } from "vitest";
import type { SelectionContext } from "@knowledge-world/shared";
import {
  composePresetPrompt,
  describeSelectionLocation,
  describeSelectionSource,
  resolveSendPrompt,
} from "./selection-format.js";

const t = (key: string, opts?: Record<string, unknown>) => {
  const map: Record<string, string> = {
    "selection.untitledPage": "未命名页面",
    "selection.source.page": "学习页面《{{title}}》",
    "selection.source.note": "笔记《{{title}}》",
    "selection.source.wrongbook": "错题本 · {{title}}",
    "selection.source.wrongbookFallback": "错题本",
    "selection.questionIndex": "第 {{index}} 题",
    "selection.field.question": "题目",
    "selection.field.answer": "答案",
    "selection.field.explanation": "解析",
    "selection.charRange": "第 {{start}}–{{end}} 字符",
    "selection.viewportRatio": "页面约 {{percent}}% 处",
    "selection.defaultPrompt": "请基于以下选中的内容帮我解答。",
  };
  let value = map[key] ?? key;
  for (const [k, v] of Object.entries(opts ?? {})) {
    value = value.replaceAll(`{{${k}}}`, String(v));
  }
  return value;
};

const pageContext: SelectionContext = {
  text: "选中的文字",
  truncated: false,
  source: { type: "page", nodeId: "n1", pageTitle: "大气压强" },
  location: { headingPath: ["大气压强", "一、大气压强的存在"], startOffset: 10, endOffset: 20, viewportRatio: 0.38 },
};

describe("selection-format", () => {
  it("composes preset prompt with optional user requirement", () => {
    expect(composePresetPrompt("请解释", "")).toBe("请解释");
    expect(composePresetPrompt("请解释", " 用初中生能听懂的话 ")).toBe("请解释\n用初中生能听懂的话");
  });

  it("resolves send-to-chat prompt with fallback", () => {
    expect(resolveSendPrompt("  我的问题 ", t)).toBe("我的问题");
    expect(resolveSendPrompt("   ", t)).toBe("请基于以下选中的内容帮我解答。");
  });

  it("describes page / note / wrongbook sources", () => {
    expect(describeSelectionSource(pageContext.source, t)).toBe("学习页面《大气压强》");
    expect(describeSelectionSource({ type: "page" }, t)).toBe("学习页面《未命名页面》");
    expect(describeSelectionSource({
      type: "note", nodeId: "n", noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced", noteTitle: "我的笔记",
    }, t)).toBe("笔记《我的笔记》");
    expect(describeSelectionSource({ type: "wrongbook", nodeId: "wb", questionIndex: 1 }, t)).toBe("错题本 · 第 2 题");
    expect(describeSelectionSource({ type: "wrongbook", nodeId: "wb" }, t)).toBe("错题本");
  });

  it("describes location", () => {
    expect(describeSelectionLocation(pageContext, t)).toBe("大气压强 › 一、大气压强的存在 · 第 10–20 字符 · 页面约 38% 处");
    expect(describeSelectionLocation({
      text: "x",
      truncated: false,
      source: { type: "wrongbook", nodeId: "wb" },
      location: { headingPath: [], field: "explanation" },
    }, t)).toBe("解析");
  });
});
