/**
 * review-v2/definition.test.ts — P2: 新审核 Skill（通用子 Agent 经 skill=review-v2 加载）。
 *
 * 与老 methodology.ts 的区别：窄范围（动态图 JS + 示意图 LaTeX + 读视觉报告）+
 * 预算铁律（禁读整页/命中换词/留步写报告）+ 静态页 fast-path（N1：无 script 无题目
 * 不做代码深审）。老 methodology 单源锁（review/methodology.test.ts）继续锁老链路，
 * 与本 Skill 无关。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { REVIEW_V2_SKILL, REVIEW_V2_SKILL_NAME } from "./definition.js";

/** Skill 全文预算锁：超了就是范围 creep，回炉砍字。 */
const INSTRUCTIONS_BUDGET = 900;

describe("P2 review-v2 定义", () => {
  it("manifest 合法：kebab-case 名 / 非空 description / version 1", () => {
    assert.equal(REVIEW_V2_SKILL.manifest.name, REVIEW_V2_SKILL_NAME);
    assert.match(REVIEW_V2_SKILL_NAME, /^[a-z]+(-[a-z0-9]+)*$/);
    assert.ok(REVIEW_V2_SKILL.manifest.description.trim().length > 0);
    assert.equal(REVIEW_V2_SKILL.manifest.version, 1);
  });

  it("全文在预算内（窄范围的硬约束）", () => {
    const n = [...REVIEW_V2_SKILL.instructions].length;
    assert.ok(n <= INSTRUCTIONS_BUDGET, `instructions ${n} 字超预算 ${INSTRUCTIONS_BUDGET}：范围 creep，回炉`);
    assert.ok(n >= 300, `instructions ${n} 字过短，可能丢失关键段`);
  });

  it("三件事齐全：动态图代码 / 示意图 LaTeX / 读视觉报告", () => {
    const ins = REVIEW_V2_SKILL.instructions;
    for (const must of ["动态图", "裸选择器", "LaTeX", "read_visual_report", "NEED_VISUAL"]) {
      assert.ok(ins.includes(must), `缺必需段「${must}」`);
    }
    // 像素问题只信视觉报告，不靠代码猜（R5 flailing 的根治）。
    assert.ok(ins.includes("画得对不对"), "须写明代码不得判定画面对错");
  });

  it("预算铁律齐全：禁读整页 / 命中换词 / 留步写报告 / 范围外不修", () => {
    const ins = REVIEW_V2_SKILL.instructions;
    for (const must of ["禁读整页", "120 行", "换更具体的词", "第 5 步", "只记录不修"]) {
      assert.ok(ins.includes(must), `缺铁律「${must}」`);
    }
  });

  it("静态页 fast-path（N1）：无 script 无题目且 focus=all 直接通过", () => {
    const ins = REVIEW_V2_SKILL.instructions;
    for (const must of ["<script", "data-answer", "静态页", "focus=all"]) {
      assert.ok(ins.includes(must), `缺 fast-path「${must}」`);
    }
  });

  it("输出格式三态齐全", () => {
    const ins = REVIEW_V2_SKILL.instructions;
    for (const must of ["✅", "⚠️", "❌", "审核通过", "审核发现"]) {
      assert.ok(ins.includes(must), `缺输出格式「${must}」`);
    }
  });
});
