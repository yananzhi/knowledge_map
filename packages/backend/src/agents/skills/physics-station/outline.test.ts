import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { validatePhysicsOutline } from "./outline.js";

const outline = {
  concept: "弹力与弹簧测力计",
  children: [
    { id: "elastic-shape", title: "弹性形变", objective: "认识形变与恢复", scope: "弹性形变现象" },
    { id: "elastic-force", title: "弹力的产生", objective: "判断弹力产生条件", scope: "接触与弹性形变" },
    { id: "spring-scale", title: "测力计使用", objective: "正确读数", scope: "量程、分度值与读数" },
  ],
};

describe("物理精讲纲要", () => {
  it("接受明确目标和范围的有序子节点并保留顺序", () => {
    const result = validatePhysicsOutline(outline);
    assert.equal(result.success, true);
    if (result.success) assert.deepEqual(result.outline.children.map((child) => child.id), ["elastic-shape", "elastic-force", "spring-scale"]);
  });

  it("拒绝单页、非法节点 ID、重复节点和缺少范围的纲要", () => {
    for (const children of [
      outline.children.slice(0, 1),
      [outline.children[0], { ...outline.children[1], id: "force-1" }],
      [outline.children[0], { ...outline.children[1], id: "elastic-shape" }],
      [outline.children[0], { ...outline.children[1], scope: " " }],
    ]) assert.equal(validatePhysicsOutline({ ...outline, children }).success, false);
  });
});
