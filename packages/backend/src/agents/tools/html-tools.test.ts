/**
 * html-tools.test.ts — review display 回归（F-R1-11）。
 *
 * formatReviewDisplay 必须是纯函数断言：通过/问题+修复/问题未修三态文案；
 * 未通过态必须含核验指令（防 agent 见“已修复”即收尾，75 R1/R3 实证）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatReviewDisplay } from "./html-tools.js";

describe("F-R1-11 review display 文案", () => {
  it("通过态：无需修改", () => {
    assert.equal(formatReviewDisplay({ passed: true, editsApplied: 0, durationMs: 100 }), "✅ 审核通过，无需修改（100ms）");
  });

  it("问题+修复态：区分审核项修复与用户问题核验", () => {
    const d = formatReviewDisplay({ passed: false, editsApplied: 1, durationMs: 42271 });
    assert.ok(d.includes("审核项已自动修复1处"), "审核项修复如实说");
    assert.ok(d.includes("read_html_range"), "核验指令");
    assert.ok(d.includes("edit_html"), "续修指令");
  });

  it("问题未修态：同样要求核验续修", () => {
    const d = formatReviewDisplay({ passed: false, editsApplied: 0, durationMs: 50 });
    assert.ok(!d.includes("已自动修复"), "无修复不报修复");
    assert.ok(d.includes("read_html_range") && d.includes("edit_html"), "核验续修指令");
  });
});
