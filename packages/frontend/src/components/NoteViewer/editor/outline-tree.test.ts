import { describe, expect, it } from "vitest";
import {
  applyCollapseToLevel,
  applyExpandNext,
  applyExpandSubtree,
  applyToggleCollapse,
  buildOutlineTree,
  flattenVisible,
  locateFocusState,
  type OutlineHeadingInput,
} from "./outline-tree.js";

function heading(
  id: string,
  level: number,
  text: string,
  order: number,
): OutlineHeadingInput {
  // 合成 heading：每个标题块 nodeSize = text 长度 + 2（文档位置仅用于顺序与焦点归属）
  return { id, level, text, pos: order * 100, nodeSize: text.length + 2 };
}

const mixedHeadings: OutlineHeadingInput[] = [
  heading("root-a", 1, "根A", 0),
  heading("sec-a1", 2, "节A1", 1),
  heading("sub-a1a", 3, "小节A1a", 2),
  heading("leaf-a1a", 4, "细A1a", 3),
  heading("sec-a2", 2, "节A2", 4),
  heading("sub-a2a", 3, "小节A2a", 5),
  heading("root-b", 1, "根B", 6),
  heading("sec-b1", 2, "节B1", 7),
];

describe("outline tree build", () => {
  it("builds a hierarchy using absolute heading levels without placeholders when H1 exists", () => {
    const tree = buildOutlineTree(mixedHeadings);
    expect(tree).toHaveLength(2);
    expect(tree[0]).toMatchObject({ kind: "heading", level: 1, text: "根A" });
    expect(tree[0]?.children.map((n) => n.text)).toEqual(["节A1", "节A2"]);
    expect(tree[0]?.children[0]?.children.map((n) => n.text)).toEqual(["小节A1a"]);
    expect(tree[0]?.children[0]?.children[0]?.children.map((n) => n.text)).toEqual(["细A1a"]);
    expect(tree[1]).toMatchObject({ kind: "heading", level: 1, text: "根B" });
    expect(tree.some((n) => n.kind === "virtual")).toBe(false);
  });

  it("adds one virtual H1 placeholder when the document starts with H2", () => {
    const tree = buildOutlineTree([
      heading("h2a", 2, "二级A", 0),
      heading("h3a", 3, "三级a", 1),
      heading("h2b", 2, "二级B", 2),
    ]);
    expect(tree).toHaveLength(1);
    const virtual1 = tree[0]!;
    expect(virtual1.kind).toBe("virtual");
    expect(virtual1.level).toBe(1);
    expect(virtual1.children.map((n) => n.text)).toEqual(["二级A", "二级B"]);
    expect(virtual1.children[0]?.children.map((n) => n.text)).toEqual(["三级a"]);
  });

  it("adds two nested placeholder levels when the document starts with H3", () => {
    const tree = buildOutlineTree([
      heading("h3a", 3, "三级A", 0),
      heading("h3b", 3, "三级B", 1),
    ]);
    expect(tree).toHaveLength(1);
    const v1 = tree[0]!;
    const v2 = v1.children[0]!;
    expect(v1.kind).toBe("virtual");
    expect(v1.level).toBe(1);
    expect(v2.kind).toBe("virtual");
    expect(v2.level).toBe(2);
    expect(v2.children.map((n) => n.text)).toEqual(["三级A", "三级B"]);
  });

  it("wraps only the leading H2 headings with a placeholder when a real H1 appears later", () => {
    const tree = buildOutlineTree([
      heading("leading-h2", 2, "开头二级", 0),
      heading("real-h1", 1, "真正一级", 1),
      heading("child-h2", 2, "一级下的二级", 2),
    ]);
    expect(tree).toHaveLength(2);
    expect(tree[0]!.kind).toBe("virtual");
    expect(tree[0]!.children.map((n) => n.text)).toEqual(["开头二级"]);
    expect(tree[1]).toMatchObject({ kind: "heading", level: 1, text: "真正一级" });
    expect(tree[1]!.children.map((n) => n.text)).toEqual(["一级下的二级"]);
  });
});

describe("outline visibility and collapse operations", () => {
  const tree = buildOutlineTree(mixedHeadings);

  it("hides descendants of a collapsed node and keeps inner collapse state on re-expand", () => {
    const secA1 = tree[0]!.children[0]!;
    let collapsed = applyToggleCollapse(secA1, new Set());
    expect(flattenVisible(tree, collapsed).map((r) => r.node.text)).not.toContain("小节A1a");
    collapsed = applyToggleCollapse(tree[0]!, collapsed); // 再折叠根A
    collapsed = applyToggleCollapse(tree[0]!, collapsed); // 展开根A（下一级）
    const visible = flattenVisible(tree, collapsed).map((r) => r.node.text);
    expect(visible).toContain("节A1");
    expect(visible).not.toContain("小节A1a");
  });

  it("expand next level reveals only direct children, expand subtree recursively opens all", () => {
    const rootA = tree[0]!;
    const collapsedAllRoot = applyCollapseToLevel(tree, 1);
    let next = applyExpandNext(rootA, collapsedAllRoot);
    let visible = flattenVisible(tree, next).map((r) => r.node.text);
    expect(visible).toContain("节A1");
    expect(visible).toContain("节A2");
    expect(visible).not.toContain("小节A1a");

    const all = applyExpandSubtree(rootA, collapsedAllRoot);
    visible = flattenVisible(tree, all).map((r) => r.node.text);
    expect(visible).toContain("小节A1a");
    expect(visible).toContain("细A1a");
    expect(visible).not.toContain("节B1");

    expect(flattenVisible(tree, applyCollapseToLevel(tree, 3)).map((r) => r.node.text)).not.toContain("细A1a");
  });

  it("absolute-level collapse hides deeper headings even across skipped levels", () => {
    const skipped = buildOutlineTree([
      heading("h1", 1, "一级", 0),
      heading("h3", 3, "跳级三级", 1),
    ]);
    const collapsed = applyCollapseToLevel(skipped, 2);
    expect(flattenVisible(skipped, collapsed).map((r) => r.node.text)).toEqual(["一级"]);
  });
});

describe("origin locate target resolution", () => {
  const tree = buildOutlineTree(mixedHeadings);

  it("focus on a heading expands only its ancestors", () => {
    const collapsed = applyCollapseToLevel(tree, 1);
    const targetHeading = mixedHeadings.find((h) => h.id === "sec-a1")!;
    const result = locateFocusState(tree, mixedHeadings, targetHeading.pos + 1, collapsed);
    expect(result?.targetKey).toBe(tree[0]!.children[0]!.key);
    const visible = flattenVisible(tree, result!.collapsedKeys).map((r) => r.node.text);
    expect(visible).toContain("节A1");
    expect(visible).not.toContain("小节A1a");
    expect(visible).not.toContain("节B1");
  });

  it("focus in body text expands the containing heading subtree to the deepest level only", () => {
    const collapsed = applyCollapseToLevel(tree, 1);
    const secA1 = mixedHeadings.find((h) => h.id === "sec-a1")!;
    const bodyPos = secA1.pos + secA1.nodeSize + 5; // 节A1 后的正文段落
    const result = locateFocusState(tree, mixedHeadings, bodyPos, collapsed);
    const visible = flattenVisible(tree, result!.collapsedKeys).map((r) => r.node.text);
    expect(visible).toContain("节A1");
    expect(visible).toContain("小节A1a");
    expect(visible).toContain("细A1a");
    expect(visible).toContain("节A2"); // 同祖先下兄弟条目恢复为可见（根A已展开），但其子树保持原折叠
    expect(visible).not.toContain("小节A2a");
    expect(visible).not.toContain("节B1");
  });

  it("returns null before the first heading", () => {
    const result = locateFocusState(tree, mixedHeadings, 0, new Set());
    expect(result).toBeNull();
  });
});