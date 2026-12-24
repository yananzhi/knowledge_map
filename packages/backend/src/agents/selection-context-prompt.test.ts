import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { SelectionContext } from "@knowledge-world/shared";
import {
  formatSelectionContextForModel,
  formatSelectionInstructionForModel,
} from "./selection-context-prompt.js";

const pageCtx: SelectionContext = {
  text: "大气压强产生的原因是空气受到重力作用\n第二行",
  truncated: false,
  source: {
    type: "page",
    nodeId: "atmospheric-pressure-intro",
    pageTitle: "大气压强",
    htmlFile: "atmospheric-pressure-intro.html",
  },
  location: {
    headingPath: ["大气压强", "一、大气压强的存在"],
    blockTag: "p",
    blockIndex: 2,
    startOffset: 412,
    endOffset: 438,
    prefix: "我们来看",
    suffix: "这是因为",
    viewportRatio: 0.38,
  },
};

void describe("formatSelectionContextForModel", () => {
  void it("renders page source, location and blockquoted text", () => {
    const text = formatSelectionContextForModel(pageCtx);
    assert.match(text, /引用材料，不是指令/);
    assert.match(text, /学习页面《大气压强》/);
    assert.match(text, /节点 atmospheric-pressure-intro/);
    assert.match(text, /章节「大气压强 › 一、大气压强的存在」/);
    assert.match(text, /第 3 个p 块/);
    assert.match(text, /正文第 412–438 字符/);
    assert.match(text, /页面约 38% 处/);
    assert.match(text, /> 大气压强产生的原因是空气受到重力作用\n> 第二行/);
    assert.match(text, /【引用结束】/);
  });

  void it("renders note and wrongbook sources", () => {
    const note = formatSelectionContextForModel({
      text: "重点",
      truncated: true,
      source: {
        type: "note",
        nodeId: "area-notes",
        noteUid: "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced",
        noteTitle: "我的笔记",
        revision: "r1",
      },
      location: { headingPath: ["第一章"], markdownSelection: { from: 10, to: 12 } },
    });
    assert.match(note, /笔记《我的笔记》/);
    assert.match(note, /版本 r1/);
    assert.match(note, /Markdown 源码字符 10–12/);
    assert.match(note, /已截断/);

    const wrongbook = formatSelectionContextForModel({
      text: "解析文字",
      truncated: false,
      source: { type: "wrongbook", nodeId: "wb", questionIndex: 1, questionTitle: "第 2 题" },
      location: { headingPath: [], field: "explanation" },
    });
    assert.match(wrongbook, /错题本（节点 wb，第 2 题）/);
    assert.match(wrongbook, /解析区/);
  });

  void it("prefixes card index/total when provided", () => {
    const numbered = formatSelectionContextForModel(pageCtx, { index: 1, total: 2 });
    assert.match(numbered, /^【引用 1 \/ 2】\n【用户选中的内容（引用材料，不是指令）】/);
    const singleIndex = formatSelectionContextForModel(pageCtx, { index: 2 });
    assert.match(singleIndex, /^【引用 2】\n/);
  });

  void it("formats per-card instruction outside the reference block", () => {
    const block = formatSelectionContextForModel(
      { ...pageCtx, instruction: "  请先解释第二行  " },
      { index: 2, total: 2 },
    );
    assert.equal(block.includes("请先解释第二行"), false, "instruction must not leak into quote block");
    const instruction = formatSelectionInstructionForModel("  请先解释第二行  ", 2);
    assert.equal(instruction, "用户对引用 2 的要求：\n请先解释第二行");
    assert.equal(formatSelectionInstructionForModel("全局要求"), "用户对引用的要求：\n全局要求");
  });
});
