import { describe, it, expect } from "vitest";
import { canPaste, buildTree } from "./tree-utils.js";
import type { FullMapData } from "../../services/api/index.js";

function node(over: Record<string, unknown> = {}) {
  return {
    id: "x",
    label: "X",
    children: [],
    status: "unvisited",
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [],
    guidance: null,
    primary_html_file: null,
    link_target: null,
    _version: 15,
    has_html: false,
    is_link: false,
    ...over,
  } as never;
}

const mapWithLink = {
  id: "root",
  label: "root",
  _version: 15,
  children: [{ id: "pressure", label: "固体压强", ref: "nodes/pressure/node.json" }],
  nodes: {
    density: node({ id: "density", label: "密度", has_html: true, html_file: "density.html", html_files: ["density.html"] }),
    pressure: node({ id: "pressure", label: "固体压强", children: ["density-link"] }),
    "density-link": node({
      id: "density-link",
      label: "前置：密度",
      parent: "pressure",
      link_target: "density",
      has_html: true,
      html_file: "density.html",
      html_files: ["density.html"],
      is_link: true,
      target_label: "密度",
    }),
  },
} as unknown as FullMapData;

describe("canPaste V15 link 叶子禁粘", () => {
  it("粘贴目标是 link → false", () => {
    expect(
      canPaste("density-link", { mode: "copy", nodeIds: ["density"] }, mapWithLink.nodes),
    ).toBe(false);
  });

  it("粘贴目标是真节点 → 沿用原有环检测（true）", () => {
    expect(canPaste("pressure", { mode: "copy", nodeIds: ["density"] }, mapWithLink.nodes)).toBe(true);
  });

  it("空剪切板 → false", () => {
    expect(canPaste("pressure", null, mapWithLink.nodes)).toBe(false);
  });
});

describe("buildTree 透传 link 视图字段", () => {
  it("TreeNode 带 is_link/target_label", () => {
    const tree = buildTree(mapWithLink);
    const pressure = (tree.children ?? []).find((c) => c.id === "pressure");
    const link = pressure?.children?.find((c) => c.id === "density-link");
    expect(link?.is_link).toBe(true);
    expect(link?.target_label).toBe("密度");
  });
});
