/**
 * plan-discipline.test.ts — 学科归属解析单测（DEV 力学事故根因回归）。
 *
 * 事故：计划 goal_concept=力学，母节点却没进「科学」，反而挂到了数学下的摸底测验页。
 * 本模块是那个错误的修复入口：概念 → 学科（物理/化学/生物/数学/语文/英语）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolveDisciplineForConcept, describeDisciplineTarget } from "./plan-discipline.js";

describe("resolveDisciplineForConcept（概念 → 学科归属）", () => {
  it("力学 → 科学/物理（DEV 事故主体）", () => {
    const t = resolveDisciplineForConcept("力学", "系统学习初中物理力学（含小学科学基础）");
    assert.equal(t?.subjectId, "science");
    assert.deepEqual(t?.discipline, { id: "physics", label: "物理" });
  });

  it("goal_concept 优先于 goal 文本", () => {
    // goal 里出现「物理」但 goal_concept 是数学概念 → 认数学
    const t = resolveDisciplineForConcept("正比例", "为学物理做准备的数学基础");
    assert.equal(t?.subjectId, "math");
    assert.equal(t?.discipline, null);
  });

  it("goal_concept 认不出时回落 goal 文本", () => {
    const t = resolveDisciplineForConcept("未知词", "系统学习初中化学");
    assert.equal(t?.subjectId, "science");
    assert.deepEqual(t?.discipline, { id: "chemistry", label: "化学" });
  });

  it("取最长关键词（「力」不误伤「力学」所在规则）", () => {
    // 「分子」比「分数」更能定位化学；含「分子」的文本应认化学
    const t = resolveDisciplineForConcept("分子与原子", "");
    assert.equal(t?.discipline?.label, "化学");
  });

  it("语文 / 英语 挂学科本身（无二级学科节点）", () => {
    assert.equal(resolveDisciplineForConcept("古诗鉴赏")?.subjectId, "chinese");
    assert.equal(resolveDisciplineForConcept("英语时态")?.subjectId, "english");
    assert.equal(resolveDisciplineForConcept("古诗鉴赏")?.discipline, null);
  });

  it("物理域内多概念都落到物理", () => {
    for (const c of ["重力与质量", "二力平衡与牛顿第一定律", "密度", "压强", "浮力与阿基米德原理", "杠杆与滑轮", "功与能初步"]) {
      const t = resolveDisciplineForConcept(c, "");
      assert.equal(t?.discipline?.id, "physics", `${c} 应归物理`);
    }
  });

  it("完全认不出 → null（调用方回落旧锚点策略）", () => {
    assert.equal(resolveDisciplineForConcept("随便一个词", "随便一句话"), null);
  });

  it("describeDisciplineTarget 打出可读链（日志/断言用）", () => {
    const t = resolveDisciplineForConcept("力学", "");
    assert.ok(t);
    assert.match(describeDisciplineTarget(t), /^science > physics（.*力学.*）$/);
  });
});
