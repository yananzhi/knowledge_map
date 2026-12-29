import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isExplicitWholeNoteRewriteRequest,
  isWholeNoteRewriteConfirmedByAskUser,
  resolveMessageNoteIntent,
} from "./note-rewrite-intent.js";

describe("note rewrite intent: 用户原文解析", () => {
  it("识别明确要求整篇重写/覆盖原文的说法", () => {
    const positives = [
      "整个当前的笔记好像很多都是总结的、追加的，缺少总体的逻辑结构。你读完整篇笔记，按照逻辑顺序把内容再组织一下，去掉重复的内容，注意不要丢失公式和图片。你组织一下直接覆盖到原来文档吧。",
      "请整篇重写当前笔记，并覆盖原文。",
      "把这篇笔记重写一遍，直接覆盖原文件",
      "全文重排后覆盖原来的笔记",
      "帮我重新整理整篇笔记，然后覆盖保存",
      "整份笔记重新组织一下，覆盖原稿",
      "把原来文档覆盖掉",
      "Rewrite the entire note and overwrite the original document.",
      "Please overwrite this note with the reorganized version",
      "please reorganize the whole note and rewrite it",
    ];
    for (const text of positives) {
      assert.equal(isExplicitWholeNoteRewriteRequest(text), true, `应识别为整篇重写：${text}`);
    }
  });

  it("不把否定或局部修改误判为整篇重写", () => {
    const negatives = [
      "帮我优化一下这篇笔记的结构和表达。",
      "不要整篇重写，只追加最后一段",
      "先别覆盖原文，帮我把新内容追加到末尾",
      "不要覆盖原文，只在末尾追加",
      "请局部替换，不要重写整篇",
      "不要用新稿覆盖原来的文档，先给我看看",
      "不用局部改，直接整篇覆盖", // 对照：这句其实要整篇覆盖（下面单独断言）
      "只改写第二段，别动其他内容",
      "整篇笔记的第三段重写一下",
      "把整篇笔记的其中一段改写一下",
      "Do not rewrite the whole note; just append a section.",
      "不要重写了，保留原样",
    ];
    for (const text of negatives) {
      if (text === "不用局部改，直接整篇覆盖") {
        assert.equal(isExplicitWholeNoteRewriteRequest(text), true, "含两层否定时仍应识别“直接整篇覆盖”");
        continue;
      }
      assert.equal(isExplicitWholeNoteRewriteRequest(text), false, `不应识别为整篇重写：${text}`);
    }
  });

  it("仅把页面级 append 升级为 rewrite，不改动选区意图", () => {
    const msg = "请整篇重写这篇笔记并覆盖原文";
    assert.equal(resolveMessageNoteIntent("append", msg), "rewrite");
    assert.equal(resolveMessageNoteIntent("append", "帮我优化表达"), "append");
    assert.equal(resolveMessageNoteIntent("replace-selection", msg), "replace-selection");
    assert.equal(resolveMessageNoteIntent("create", msg), "create");
  });
});

describe("note rewrite intent: AskUser 确认", () => {
  const question = "整篇重写会覆盖当前笔记的全部正文，是否确认？";

  it("用户选确认整篇覆盖的选项 → 授权", () => {
    assert.equal(
      isWholeNoteRewriteConfirmedByAskUser(question, {
        selected_options: ["确认，按上述方式重写并覆盖全文"],
        free_text: "",
      }),
      true,
    );
    assert.equal(
      isWholeNoteRewriteConfirmedByAskUser("是否用整理后的全文覆盖《相对论笔记》？", {
        selected_options: ["覆盖全文"],
        free_text: "",
      }),
      true,
    );
  });

  it("问题在问整篇重写且用户肯定作答（无重写字样）→ 授权", () => {
    assert.equal(
      isWholeNoteRewriteConfirmedByAskUser(question, { selected_options: ["可以"], free_text: "" }),
      true,
    );
    assert.equal(
      isWholeNoteRewriteConfirmedByAskUser(question, { selected_options: [], free_text: "好的，按你说的来" }),
      true,
    );
  });

  it("取消/否定/跳过/超时/无关问题一律不授权", () => {
    const cases = [
      { question, answer: { selected_options: ["暂不覆盖，先保留原文"], free_text: "" } },
      { question, answer: { selected_options: [], free_text: "不用了，只追加" } },
      { question, answer: { selected_options: [], free_text: "确认，但不要覆盖原文" } },
      { question, answer: { selected_options: ["确认，按上述方式重写并覆盖全文"], free_text: "", skipped: true } },
      { question, answer: { selected_options: ["确认，按上述方式重写并覆盖全文"], free_text: "", timed_out: true } },
      { question: "要一起改标题吗？", answer: { selected_options: ["确认"], free_text: "" } },
      { question, answer: { selected_options: [], free_text: "" } },
    ];
    for (const { question: q, answer } of cases) {
      assert.equal(
        isWholeNoteRewriteConfirmedByAskUser(q, answer),
        false,
        `不应授权：${JSON.stringify({ q, answer })}`,
      );
    }
  });
});
