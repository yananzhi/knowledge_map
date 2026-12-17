import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { KnowledgeNodeSchema, isLinkNode } from "./map.js";

describe("link_target (V15 软链接）", () => {
  it("缺字段默认 null = 真节点", () => {
    const node = KnowledgeNodeSchema.parse({ id: "math-density", label: "密度" });
    assert.equal(node.link_target, null);
    assert.equal(isLinkNode(node), false);
  });

  it("显式 link_target 保留 = 软链接", () => {
    const node = KnowledgeNodeSchema.parse({
      id: "solid-pressure-density-link",
      label: "前置：密度",
      parent: "physics-solid-pressure",
      link_target: "math-density",
    });
    assert.equal(node.link_target, "math-density");
    assert.equal(isLinkNode(node), true);
  });

  it("真节点 isLinkNode 为 false（含显式 null）", () => {
    const node = KnowledgeNodeSchema.parse({
      id: "math-density",
      label: "密度",
      link_target: null,
    });
    assert.equal(isLinkNode(node), false);
  });
});
