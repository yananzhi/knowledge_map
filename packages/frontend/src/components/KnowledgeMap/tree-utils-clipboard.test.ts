import { describe, it, expect, beforeEach } from "vitest";
import {
  canCrossMapPaste,
  clipboardStorageKey,
  isCrossMapPaste,
  loadClipboard,
  saveClipboard,
} from "./tree-utils.js";
import type { MapNodeEntry } from "./tree-utils.js";

function entry(over: Record<string, unknown> = {}): MapNodeEntry {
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
  } as unknown as MapNodeEntry;
}

describe("cross-map clipboard (P2-2a)", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("storage key 按用户隔离", () => {
    expect(clipboardStorageKey("u1")).toBe("knowledge-world:clipboard:u1");
    expect(clipboardStorageKey("u2")).not.toBe(clipboardStorageKey("u1"));
  });

  it("save/load 往返（含来源地图）", () => {
    saveClipboard("u1", { mode: "copy", nodeIds: ["a", "b"], sourceMapId: "map-a" });
    expect(loadClipboard("u1")).toEqual({ mode: "copy", nodeIds: ["a", "b"], sourceMapId: "map-a" });
  });

  it("save null 清除；缺失/损坏返回 null", () => {
    expect(loadClipboard("u1")).toBeNull();
    saveClipboard("u1", { mode: "copy", nodeIds: ["a"], sourceMapId: "map-a" });
    saveClipboard("u1", null);
    expect(loadClipboard("u1")).toBeNull();
    sessionStorage.setItem(clipboardStorageKey("u1"), "{broken");
    expect(loadClipboard("u1")).toBeNull();
    sessionStorage.setItem(clipboardStorageKey("u1"), JSON.stringify({ mode: "nope", nodeIds: [] }));
    expect(loadClipboard("u1")).toBeNull();
  });

  it("isCrossMapPaste：异图 true，同图/V0 false", () => {
    const cb = { mode: "copy" as const, nodeIds: ["a"], sourceMapId: "map-a" };
    expect(isCrossMapPaste(cb, "map-b")).toBe(true);
    expect(isCrossMapPaste(cb, "map-a")).toBe(false);
    expect(isCrossMapPaste(cb, null)).toBe(false);
    expect(isCrossMapPaste(null, "map-b")).toBe(false);
    expect(isCrossMapPaste({ mode: "copy", nodeIds: ["a"] }, "map-b")).toBe(false);
  });

  it("canCrossMapPaste：root/普通节点 true，软链接/缺失 false", () => {
    const nodes = {
      topic: entry({ id: "topic" }),
      link: entry({ id: "link", link_target: "topic", is_link: true }),
    };
    expect(canCrossMapPaste("root", nodes)).toBe(true);
    expect(canCrossMapPaste("topic", nodes)).toBe(true);
    expect(canCrossMapPaste("link", nodes)).toBe(false);
    expect(canCrossMapPaste("missing", nodes)).toBe(false);
  });
});
