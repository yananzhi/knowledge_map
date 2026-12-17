/**
 * html-adopt.test.ts — 认领（adopt）纯规划函数单测。
 *
 * 语义锚点（这是整个认领分支的地基）：
 *  - 认领 = 把"磁盘顶层有、html_files 没登记"的页面登记进 html_files；
 *  - 「是不是展示页」必须用**真实展示页**判断（有效绑定优先，失效/缺席才回落派生规则），
 *    不能用纯派生规则——否则"有效绑定 ≠ 派生规则"时会把备份页误判成展示页；
 *  - 写绑定只在**不换页**的前提下发生：展示页不在被认领清单里 ⇒ refused（fail-closed）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { planAdopt, planAdoptBinding } from "./html-adopt.js";

describe("planAdopt", () => {
  it("登记为空、磁盘单页 ⇒ 该页就是展示页（派生回落）", () => {
    const plan = planAdopt({
      files: ["weird.html"],
      nodeId: "demo",
      filename: "weird.html",
      registered: [],
    });
    assert.equal(plan.onDisk, true);
    assert.equal(plan.alreadyRegistered, false);
    assert.equal(plan.reachableName, true);
    assert.equal(plan.isDisplayPage, true);
  });

  it("同节点多页且都已登记 ⇒ 多余文件不是展示页", () => {
    const plan = planAdopt({
      files: ["demo.html", "demo-bak.html"],
      nodeId: "demo",
      filename: "demo-bak.html",
      registered: ["demo.html"],
    });
    assert.equal(plan.isDisplayPage, false);
  });

  it("有效绑定指向 b.html ⇒ 派生规则排序更靠前的 a.html 也不是展示页（绑定优先）", () => {
    const plan = planAdopt({
      files: ["a.html", "b.html"],
      nodeId: "demo",
      filename: "a.html",
      registered: ["b.html"],
      boundPrimary: "b.html",
    });
    assert.equal(plan.isDisplayPage, false, "绑定有效时展示页是 b.html，a.html 只是排在前面");
  });

  it("双后缀非法名 ⇒ reachableName=false（页面路由会 400）", () => {
    const plan = planAdopt({
      files: ["x.html.html"],
      nodeId: "demo",
      filename: "x.html.html",
      registered: [],
    });
    assert.equal(plan.reachableName, false);
    assert.equal(plan.onDisk, true);
  });

  it("文件不在磁盘 ⇒ onDisk=false 且不算展示页", () => {
    const plan = planAdopt({
      files: ["demo.html"],
      nodeId: "demo",
      filename: "ghost.html",
      registered: ["demo.html"],
    });
    assert.equal(plan.onDisk, false);
    assert.equal(plan.isDisplayPage, false);
  });
});

describe("planAdoptBinding", () => {
  it("auto：无有效绑定且展示页在被认领清单里 ⇒ 写绑定（把回落显式化，不改展示）", () => {
    const decision = planAdoptBinding({
      files: ["weird.html"],
      nodeId: "demo",
      adopted: ["weird.html"],
      boundPrimary: null,
    });
    assert.deepEqual(decision, { writeBinding: true, nextPrimary: "weird.html", refused: false });
  });

  it("auto：已有有效绑定 ⇒ 不写（认领第二页不动绑定）", () => {
    const decision = planAdoptBinding({
      files: ["a.html", "b.html"],
      nodeId: "demo",
      adopted: ["a.html"],
      boundPrimary: "b.html",
    });
    assert.deepEqual(decision, { writeBinding: false, nextPrimary: null, refused: false });
  });

  it("auto：展示页不在被认领清单里 ⇒ 不写", () => {
    const decision = planAdoptBinding({
      files: ["demo.html", "demo-bak.html"],
      nodeId: "demo",
      adopted: ["demo-bak.html"],
      boundPrimary: null,
    });
    assert.deepEqual(decision, { writeBinding: false, nextPrimary: null, refused: false });
  });

  it("setPrimary=true 且展示页被认领 ⇒ 写 nextPrimary=展示页", () => {
    const decision = planAdoptBinding({
      files: ["weird.html"],
      nodeId: "demo",
      adopted: ["weird.html"],
      boundPrimary: null,
      setPrimary: true,
    });
    assert.deepEqual(decision, { writeBinding: true, nextPrimary: "weird.html", refused: false });
  });

  it("setPrimary=true 但展示页不在清单里 ⇒ refused（认领永不换页）", () => {
    const decision = planAdoptBinding({
      files: ["a.html", "b.html"],
      nodeId: "demo",
      adopted: ["a.html"],
      boundPrimary: "b.html",
      setPrimary: true,
    });
    assert.equal(decision.refused, true);
    assert.equal(decision.writeBinding, false);
  });

  it("setPrimary=false ⇒ 永不写，即使当前无有效绑定", () => {
    const decision = planAdoptBinding({
      files: ["weird.html"],
      nodeId: "demo",
      adopted: ["weird.html"],
      boundPrimary: null,
      setPrimary: false,
    });
    assert.deepEqual(decision, { writeBinding: false, nextPrimary: null, refused: false });
  });
});
