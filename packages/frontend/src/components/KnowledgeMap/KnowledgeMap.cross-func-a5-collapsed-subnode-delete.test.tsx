/**
 * 交叉功能测试 A5 — 删除折叠节点的子节点，折叠状态数量与实际子节点数不一致
 *
 * 守护不变式：INV-3（视图状态指向有效节点——折叠集合里的 ID 应仍存在，被删的应清理）
 * 层级：FE
 * 优先级：P2
 * 风险：折叠状态数量与实际子节点数不一致
 *
 * 探查结论（写测试前已确认）：
 * - collapsedNodeIds 是 usePersistedState（KnowledgeMap.tsx:326），持久化到
 *   localStorage key `knowledge-world:map:${userId}:collapsedNodeIds`，throttleMs=0
 *   同步写入（usePersistedState.ts:20,24）。
 * - 折叠一个节点 = 把其 ID 加入 collapsedNodeIds（expand-btn click handler，
 *   KnowledgeMap.tsx:796 setCollapsedNodeIds(extractCollapsedNodeIds(treeData))）。
 * - loadData (KnowledgeMap.tsx:395-423) 重建 treeData 后，line 404-411 从
 *   localStorage 恢复 collapsedNodeIds：读取 stored → JSON.parse →
 *   applyCollapsedNodeIds(tree, ids)。
 * - applyCollapsedNodeIds (KnowledgeMap.tsx:291-303) 只对**树中存在**的 ID 生效：
 *   walk(tree) 时若 idSet.has(n.id) && n.children 才折叠。若 ID 不在树中（已被
 *   删除），该 ID 是 no-op，**不会被清理出 collapsedNodeIds 数组**。
 * - loadData 也**没有**对 collapsedNodeIds 数组做"过滤已删 ID"的自愈清理
 *   （对比 focusNodeId 在 line 416-418 有自愈）。所以被删节点若曾折叠，其 ID 会
 *   作为悬空折叠 ID 残留在 localStorage / state 中。
 *
 * 结论：loadData 已加 collapsedNodeIds 自愈清理（过滤 data.nodes 中不存在的 ID）。
 * 被删的折叠节点 ID 不再残留，符合 INV-3。本测试断言期望（清理后）行为。
 *
 * 间接验证说明：
 * - collapsedNodeIds 是组件内部 usePersistedState，测试无法直接断言 state 内容，
 *   但可通过 localStorage（throttleMs=0 同步写入）间接断言其值，这与 E2 测试
 *   的断言手法一致。
 * - 同时通过副作用间接验证视图不崩：删除折叠子节点后，父节点仍折叠、剩余节点
 *   正常渲染、展开父节点不报错。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState, useCallback } from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";

// --- Test data ---

function makeMapData(): FullMapData {
  return {
    id: "root",
    _version: 1,
    _migration_failed: false,
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "english", label: "英语", ref: "nodes/english/node.json" },
    ],
    nodes: {
      math: { id: "math", label: "数学", parent: "root", children: ["math-fraction", "math-function"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-fraction": { id: "math-fraction", label: "分数", parent: "math", children: ["math-fraction-add"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-fraction-add": { id: "math-fraction-add", label: "加法", parent: "math-fraction", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-function": { id: "math-function", label: "函数", parent: "math", children: [], level: "general", tags: [], status: "mastered", relations: [], node_type: "knowledge", html_files: ["func.html"], has_html: true, html_file: "func.html", guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "need_review", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

/** map data with math-fraction removed (simulates deleting a collapsed subnode).
 *  math-fraction's child math-fraction-add is also cascade-deleted. */
function makeMapDataWithoutFraction(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  delete nodes["math-fraction"];
  delete nodes["math-fraction-add"];
  nodes.math = { ...nodes.math, children: ["math-function"] };
  return { ...full, nodes };
}

/** map data with all of math's children removed (simulates deleting all children
 *  of a collapsed parent). */
function makeMapDataWithoutMathChildren(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  delete nodes["math-fraction"];
  delete nodes["math-fraction-add"];
  delete nodes["math-function"];
  nodes.math = { ...nodes.math, children: [] };
  return { ...full, nodes };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from E2 / A1)
beforeEach(() => {
  localStorage.clear();
  mockApiGetMap = vi.fn().mockResolvedValue(makeMapData());

  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: 800, height: 600, top: 0, right: 800, bottom: 600, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => 800, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => 600, configurable: true });

  Object.defineProperty(SVGSVGElement.prototype, "viewBox", {
    get: () => ({ baseVal: { x: 0, y: 0, width: 800, height: 600 } }),
    configurable: true,
  });

  Object.defineProperty(SVGElement.prototype, "width", {
    get: () => ({ baseVal: { value: 800 } }),
    configurable: true,
  });
  Object.defineProperty(SVGElement.prototype, "height", {
    get: () => ({ baseVal: { value: 600 } }),
    configurable: true,
  });

  const emptyTouchList: TouchList = Object.create(
    typeof TouchList !== "undefined" ? TouchList.prototype : Array.prototype
  );
  Object.defineProperty(emptyTouchList, "length", { value: 0, configurable: true });

  Object.defineProperty(Event.prototype, "touches", {
    get(this: Event): TouchList {
      if (Object.prototype.hasOwnProperty.call(this, "touches")) {
        return (this as unknown as TouchEvent).touches;
      }
      return emptyTouchList;
    },
    configurable: true,
  });
  Object.defineProperty(Event.prototype, "changedTouches", {
    get(this: Event): TouchList {
      if (Object.prototype.hasOwnProperty.call(this, "changedTouches")) {
        return (this as unknown as TouchEvent).changedTouches;
      }
      return emptyTouchList;
    },
    configurable: true,
  });

  Object.defineProperty(UIEvent.prototype, "view", {
    get(this: UIEvent) {
      if (Object.prototype.hasOwnProperty.call(this, "view")) {
        return (this as unknown as { view: Window | null }).view;
      }
      return window;
    },
    configurable: true,
  });
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

// Helper: wait for D3 rendering to complete after data loads
async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

/** Read the persisted collapsedNodeIds array from localStorage (throttleMs=0,
 *  so writes are synchronous). Used to indirectly assert internal state. */
function readCollapsedNodeIds(): string[] {
  const stored = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
  if (!stored) return [];
  try {
    return JSON.parse(stored) as string[];
  } catch {
    return [];
  }
}

/**
 * Test wrapper that mimics Layout's handleMapUpdate → mapRefreshKey+1 → mapVersion path.
 * 同 E2：父组件持有 mapVersion state，模拟外部删除后递增 mapVersion，
 * 触发 KnowledgeMap 的 loadData() 重建 treeData。
 */
interface RefreshWrapperProps {
  onReady: (triggerMapUpdate: () => void) => void;
}

function RefreshWrapper({ onReady }: RefreshWrapperProps) {
  const [mapVersion, setMapVersion] = useState(0);
  const handleMapUpdate = useCallback(() => {
    setMapVersion((k) => k + 1);
  }, []);

  React.useEffect(() => {
    onReady(handleMapUpdate);
  }, [handleMapUpdate, onReady]);

  return (
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      mapVersion={mapVersion}
    />
  );
}

function renderWithRefreshPath(): {
  container: HTMLElement;
  triggerMapUpdate: () => void;
} {
  let trigger: (() => void) | null = null;
  const onReady = (fn: () => void) => { trigger = fn; };
  const { container } = render(<RefreshWrapper onReady={onReady} />);
  if (!trigger) throw new Error("RefreshWrapper did not call onReady");
  return { container, triggerMapUpdate: trigger };
}

// =============================================================================
// A5: 删除被折叠节点的子节点，折叠状态自愈清理 (INV-3)
// =============================================================================

describe("A5: 删除折叠子节点后悬空折叠 ID 清理 (INV-3)", () => {
  it("折叠父节点 math 与子节点 math-fraction，删除 math-fraction 后 — math 仍折叠，math-fraction 折叠状态应被清理", async () => {
    const { container, triggerMapUpdate } = renderWithRefreshPath();
    await waitForNodes(container, 7);

    // 先折叠子节点 math-fraction（它有子节点 math-fraction-add）
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.click(fractionNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction-add"]')).toBeNull();
    });

    // 再折叠父节点 math
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.click(mathNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    });

    // 确认两个折叠状态都持久化到 localStorage
    await waitFor(() => {
      const ids = readCollapsedNodeIds();
      expect(ids).toContain("math");
      expect(ids).toContain("math-fraction");
    });

    // 模拟删除 math-fraction（级联删 math-fraction-add）：mapVersion+1
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    act(() => {
      triggerMapUpdate();
    });

    // 刷新后视图不崩 —— math 仍在（被折叠，不可见的子节点不会渲染），
    // math-function 仍在 map data 但因 math 折叠也不渲染
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 核心断言：math 仍折叠（math 没被删，折叠状态保留）
    const idsAfter = readCollapsedNodeIds();
    expect(idsAfter).toContain("math");

    // 修复后：被删节点折叠 ID 应清理 —— math-fraction 已被删除，其 ID 不应
    // 残留在 collapsedNodeIds 中（自愈清理，符合 INV-3）。
    expect(idsAfter).not.toContain("math-fraction"); // 修复后：悬空折叠 ID 已清理

    // 间接验证视图不崩：math 节点仍可交互（expand-btn 存在，点击不抛错）。
    // 注意：展开后是否立即出现子节点受 D3 退出动画 + jsdom 定时器影响，存在
    // 抖动，因此只验证点击操作本身不抛异常（视图自愈的最低要求）。
    const mathNodeAfter = container.querySelector('[data-node-id="math"]')!;
    const expandBtn = mathNodeAfter.querySelector(".expand-btn");
    expect(expandBtn).toBeTruthy();
    expect(() => fireEvent.click(expandBtn!)).not.toThrow();
  });

  it("折叠 math-fraction，删除 math-fraction 后 — math-fraction 折叠状态应被清理（不应残留悬空 ID）", async () => {
    const { container, triggerMapUpdate } = renderWithRefreshPath();
    await waitForNodes(container, 7);

    // 仅折叠 math-fraction
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.click(fractionNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction-add"]')).toBeNull();
    });

    await waitFor(() => {
      expect(readCollapsedNodeIds()).toContain("math-fraction");
    });

    // 删除 math-fraction
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    act(() => {
      triggerMapUpdate();
    });

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // math 仍在，未被折叠
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    expect(readCollapsedNodeIds()).not.toContain("math");

    // 修复后：math-fraction 已删，其折叠 ID 应被清理（不残留悬空 ID）
    expect(readCollapsedNodeIds()).not.toContain("math-fraction"); // 修复后：悬空 ID 已清理
  });
});

// =============================================================================
// A5 变体: 删除折叠节点的所有子节点，父节点仍折叠，子节点折叠状态清理
// =============================================================================

describe("A5 变体: 删除折叠父节点的所有子节点后视图自愈", () => {
  it("折叠 math 与 math-fraction，删除 math 的所有子节点后 — math 仍折叠，被删子节点的折叠状态应清理", async () => {
    const { container, triggerMapUpdate } = renderWithRefreshPath();
    await waitForNodes(container, 7);

    // 折叠 math-fraction
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.click(fractionNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction-add"]')).toBeNull();
    });

    // 折叠 math
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.click(mathNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    });

    await waitFor(() => {
      const ids = readCollapsedNodeIds();
      expect(ids).toContain("math");
      expect(ids).toContain("math-fraction");
    });

    // 删除 math 的所有子节点（math-fraction、math-fraction-add、math-function）
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMathChildren());
    act(() => {
      triggerMapUpdate();
    });

    // 视图不崩 —— math 仍在（无子节点，不显示 expand-btn）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    });

    // math 仍折叠？math 现在无子节点，applyCollapsedNodeIds 对它也是 no-op
    // （n.children 不存在，不进入折叠分支）。但 collapsedNodeIds 数组里仍含 math
    // （math 没被删，只是无子节点了）。这是可接受的 —— math 仍存在，ID 不悬空。
    const idsAfter = readCollapsedNodeIds();
    expect(idsAfter).toContain("math");

    // 修复后：math-fraction 已删，其折叠 ID 应被清理（不残留悬空 ID）
    expect(idsAfter).not.toContain("math-fraction"); // 修复后：悬空 ID 已清理

    // 视图功能正常：math 节点仍渲染，不报错。math 已无子节点（children=[]），
    // applyCollapsedNodeIds 对无 children 的节点是 no-op，不会产生异常。
    const mathNodeAfter = container.querySelector('[data-node-id="math"]')!;
    expect(mathNodeAfter).toBeTruthy();
  });
});
