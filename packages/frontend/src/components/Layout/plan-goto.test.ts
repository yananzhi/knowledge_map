import { describe, it, expect } from "vitest";
import { resolveOpenableNode, type GotoNodes } from "./plan-goto.js";

function nodes(): GotoNodes {
  return {
    seg: { label: "线段", children: ["seg-intro"], has_html: false },
    "seg-intro": { label: "线段介绍", children: [], has_html: true, html_file: "seg.html" },
    angle: { label: "角", children: [], has_html: false },
    tri: { label: "三角形", children: ["tri-mid"], has_html: false },
    "tri-mid": { label: "三角形分类", children: ["tri-deep"], has_html: false },
    "tri-deep": { label: "三角形分类页", children: [], has_html: true, html_file: "deep.html" },
    both: { label: "双页", children: ["both-a", "both-intro"], has_html: false },
    "both-a": { label: "练习", children: [], has_html: true, html_file: "a.html" },
    "both-intro": { label: "介绍", children: [], has_html: true, html_file: "intro.html" },
    loop: { label: "环", children: ["loop"], has_html: false },
  };
}

describe("resolveOpenableNode", () => {
  it("自带页 → 自己", () => {
    expect(resolveOpenableNode(nodes(), "seg-intro")).toEqual({ id: "seg-intro", label: "线段介绍", htmlFile: "seg.html" });
  });

  it("无页但子 intro 有页 → intro 子节点（线段→线段介绍，当前线上真实结构）", () => {
    expect(resolveOpenableNode(nodes(), "seg")).toEqual({ id: "seg-intro", label: "线段介绍", htmlFile: "seg.html" });
  });

  it("深层后代有页 → 找到深层节点", () => {
    expect(resolveOpenableNode(nodes(), "tri")).toEqual({ id: "tri-deep", label: "三角形分类页", htmlFile: "deep.html" });
  });

  it("多个后代有页 → 优先 -intro", () => {
    expect(resolveOpenableNode(nodes(), "both")).toEqual({ id: "both-intro", label: "介绍", htmlFile: "intro.html" });
  });

  it("无页可开 → null（只高亮，不开页）", () => {
    expect(resolveOpenableNode(nodes(), "angle")).toBeNull();
  });

  it("未知节点 → null", () => {
    expect(resolveOpenableNode(nodes(), "ghost")).toBeNull();
  });

  it("自环不死循环 → null", () => {
    expect(resolveOpenableNode(nodes(), "loop")).toBeNull();
  });
});
