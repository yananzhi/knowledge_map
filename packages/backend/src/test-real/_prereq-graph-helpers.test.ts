/**
 * _prereq-graph-helpers.test.ts — 判据工具的纯函数单测（零 LLM、零 IO）。
 *
 * 重点锁 `findInventedPrereqMention` 的**否定感知**：
 * 基础节点场景下模型的正确说法是「没有更底层必须先学的，可以直接开学」，
 * 朴素的 `includes("必须先学")` 会把它误判成"编造前置"（2026-10-03 实测踩到，
 * 一次完全正确的行为被判红，且因此没写进录制）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { findInventedPrereqMention } from "./_prereq-graph-helpers.js";

describe("findInventedPrereqMention（编造前置信号，否定感知）", () => {
  it("真正的编造断言 → 命中", () => {
    assert.equal(findInventedPrereqMention("学它之前必须先学加法。"), "必须先学");
    assert.equal(findInventedPrereqMention("你需要先掌握以下内容：分数、约分。"), "需要先掌握以下");
    assert.equal(findInventedPrereqMention("前置知识有：整数运算。"), "前置知识有");
    assert.equal(findInventedPrereqMention("首先你得会数数。"), "首先你得会");
  });

  it("否定句 → **不**命中（基础节点的标准正确说法）", () => {
    assert.equal(findInventedPrereqMention("分子热运动是基础节点，没有更底层必须先学的，可以直接开学。"), null);
    assert.equal(findInventedPrereqMention("它没有必须先学的内容。"), null);
    assert.equal(findInventedPrereqMention("无需先掌握以下知识即可开始。"), null);
    assert.equal(findInventedPrereqMention("不存在前置知识有遗漏的情况。"), null);
    assert.equal(findInventedPrereqMention("不用先学会加法，我们直接讲。"), null);
    assert.equal(findInventedPrereqMention("谈不上必须先学什么。"), null);
  });

  it("同段里既有否定又有肯定断言 → 仍命中（不要把整段豁免掉）", () => {
    const text = "它本身没有前置；但你要学分数乘法，必须先学约分。";
    assert.equal(findInventedPrereqMention(text), "必须先学");
  });

  it("窗口外的否定不豁免（否定必须紧邻信号词之前）", () => {
    // "没有" 与信号词之间隔着句读/较长文字，不足以豁免
    const text = "这个知识点本身没有登记的前置条目，不过按照一般的学习规律来看，你学它之前必须先学基础运算。";
    assert.equal(findInventedPrereqMention(text), "必须先学");
  });

  it("干净的正常回答 → 不命中", () => {
    assert.equal(findInventedPrereqMention("依据内置依赖树，它的前置是：倒数、约分。"), null);
    assert.equal(findInventedPrereqMention(""), null);
  });
});
