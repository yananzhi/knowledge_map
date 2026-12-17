/**
 * report-render.test.ts — S7：`renderVisualReviewReport` 的产物断言。
 *
 * ## 为什么单独一个文件
 * S7 审查明确指出：**报告文本的 markdown 产物零断言**。
 * 而它是**用户唯一能看到的东西** —— 报告渲染错了，前面整条链路再对也白搭。
 * （既有用例只断言 `outcome` / `findings` 这些**结构化字段**，从没读过渲染结果。）
 *
 * 本文件不启浏览器、不调模型：直接喂 `VisualReviewResult` 给渲染函数。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { renderVisualReviewReport } from "./hook.js";
import type { VisualFinding, VisualReviewResult } from "./types.js";

function f(over: Partial<VisualFinding> = {}): VisualFinding {
  return {
    target: "anim-a",
    severity: "high",
    kind: "geometry",
    observed: "折射角画反了",
    expected: "折射角应小于入射角",
    suggestion: "调小角度",
    ...over,
  };
}

function res(over: Partial<VisualReviewResult> = {}): VisualReviewResult {
  return {
    nodeId: "n",
    outcome: "pass",
    findings: [],
    fixedFindings: [],
    fixRounds: 0,
    notes: [],
    durationMs: 1,
    ...over,
  };
}

describe("S7 / 报告渲染：pass", () => {
  it("pass 且无 findings ⇒ **空串**（不打扰用户）", () => {
    assert.equal(renderVisualReviewReport(res()), "");
  });

  it("pass 但有 low 观察 ⇒ 提一句，且**不谎报有问题**", () => {
    const t = renderVisualReviewReport(res({ findings: [f({ severity: "low" })] }));
    assert.ok(t.length > 0, "有观察就该说一句");
    assert.match(t, /轻微观察/);
    assert.ok(!/未解决|需修复/.test(t), "不该说成需要修的问题");
  });
});

describe("S7 / 报告渲染：fixed", () => {
  it("交代修了几个", () => {
    const t = renderVisualReviewReport(res({ outcome: "fixed", fixedFindings: [f(), f({ target: "b" })] }));
    assert.match(t, /2/);
    assert.match(t, /已自动修复|修复/);
  });

  it("【关键】fixed 时**不列**残留问题（一个都没剩）", () => {
    const t = renderVisualReviewReport(res({ outcome: "fixed", fixedFindings: [f()] }));
    assert.ok(!t.includes("折射角画反了"), "已修的不该再以'问题'形式列出");
  });
});

describe("S7 / 报告渲染：issues-remain", () => {
  it("列出未解决的问题（含严重度与期望值）", () => {
    const t = renderVisualReviewReport(
      res({ outcome: "issues-remain", findings: [f({ observed: "角度画反", expected: "应更小" })] }),
    );
    assert.match(t, /未解决/);
    assert.match(t, /角度画反/);
    assert.match(t, /应更小/);
    assert.match(t, /high/, "严重度要可见");
  });

  it("有已修 + 有残留 ⇒ 两个数字都出现（不能让用户以为全修好了）", () => {
    const t = renderVisualReviewReport(
      res({ outcome: "issues-remain", fixedFindings: [f()], findings: [f({ target: "b" }), f({ target: "c" })] }),
    );
    assert.match(t, /已修复/, "要说已修了几个");
    assert.match(t, /2/, "要说还剩几个");
  });

  it("【边界】findings 为空但 outcome=issues-remain ⇒ 不崩", () => {
    const t = renderVisualReviewReport(res({ outcome: "issues-remain", findings: [] }));
    assert.ok(typeof t === "string");
  });
});

describe("S7 / 报告渲染：skipped —— 必须说清「为什么没审」", () => {
  for (const [reason, expect] of [
    ["mode-off", /已关闭/],
    ["self-check-failed", /自检/],
    ["self-check-unknown", /自检|保守/],
    ["critic-unavailable", /勾选|支持图片/],
  ] as const) {
    it(`skipReason=${reason} ⇒ 给出可自救的说明`, () => {
      const t = renderVisualReviewReport(res({ outcome: "skipped", skipReason: reason }));
      assert.match(t, /未执行/);
      assert.match(t, expect);
    });
  }

  it("notes 也一并呈现（不能只靠 skipReason 表）", () => {
    const t = renderVisualReviewReport(
      res({ outcome: "skipped", skipReason: "mode-off", notes: ["补充说明 ABC"] }),
    );
    assert.match(t, /补充说明 ABC/);
  });
});

describe("S7 / 报告渲染：degraded —— 不许说「页面失败」", () => {
  it("说明未完成 + **页面本身不受影响**", () => {
    const t = renderVisualReviewReport(res({ outcome: "degraded", degradeReason: "capture-failed" }));
    assert.match(t, /未能完成/);
    assert.match(t, /页面本身不受影响/);
  });

  it("【关键】degraded 时**仍要列出 findings**（真实缺陷不能被吞掉）", () => {
    const t = renderVisualReviewReport(
      res({ outcome: "degraded", degradeReason: "verify-failed", findings: [f({ observed: "真缺陷XYZ" })] }),
    );
    assert.match(t, /真缺陷XYZ/);
    assert.match(t, /未经验证/, "要标明这些结论没被复验过");
  });

  it("【不变量】任何 outcome 的文本都不得出现「页面失败」", () => {
    for (const outcome of ["pass", "fixed", "issues-remain", "skipped", "degraded"] as const) {
      const t = renderVisualReviewReport(res({ outcome, degradeReason: "verify-failed" }));
      assert.ok(!/页面.{0,4}失败/.test(t), `outcome=${outcome} 的文本出现了"页面失败"`);
    }
  });
});

describe("S7 / 报告渲染：杂项", () => {
  it("覆盖全部 5 种 outcome，无一返回 undefined", () => {
    for (const outcome of ["pass", "fixed", "issues-remain", "skipped", "degraded"] as const) {
      const t = renderVisualReviewReport(res({ outcome }));
      assert.equal(typeof t, "string", `outcome=${outcome} 必须返回字符串`);
    }
  });

  it("多条 findings 都出现（不截断成一条）", () => {
    const t = renderVisualReviewReport(
      res({
        outcome: "issues-remain",
        findings: [f({ observed: "问题甲" }), f({ observed: "问题乙" }), f({ observed: "问题丙" })],
      }),
    );
    for (const s of ["问题甲", "问题乙", "问题丙"]) assert.match(t, new RegExp(s));
  });
});
