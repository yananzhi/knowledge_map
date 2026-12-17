/**
 * 交叉功能测试 E2 — agent 新增节点，刷新后用户的折叠状态保持
 *
 * 守护不变式：INV-5（刷新不破坏本地视图状态，除非被删节点需清理）
 * 层级：FE
 * 优先级：P1
 * 风险：刷新（loadData 重建 treeData）把 collapsed 状态重置
 *
 * 探查结论：
 * - collapsedNodeIds 是 usePersistedState（KnowledgeMap.tsx:326），持久化到
 *   localStorage key `knowledge-world:map:${userId}:collapsedNodeIds`。折叠时
 *   throttleMs=0（默认），即同步写入 localStorage。
 * - loadData (KnowledgeMap.tsx:395-423) 重建 treeData 后，line 404-411 从
 *   localStorage 恢复 collapsedNodeIds：读取 stored → JSON.parse → applyCollapsedNodeIds(tree, ids)。
 *   applyCollapsedNodeIds 把 ids 中的节点的 children 转移到 _children，实现折叠。
 * - mapVersion 变化触发 loadData（line 431-437），agent onMapUpdate 走这条路径。
 * - 因此 agent 新增节点触发刷新后，折叠状态应从 localStorage 恢复，**不应重置**。
 *
 * 本测试用与 E1 相同的「父组件持有 mapVersion state + 模拟 agent 调 onMapUpdate 递增」
 * 范式，验证折叠状态在 agent 刷新后保持。
 *
 * 折叠操作通过点击 .expand-btn 触发（与 KnowledgeMap.test.tsx 的 "expand button"
 * describe 一致），不直接操作 localStorage，更接近真实用户行为。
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
      "math-fraction": { id: "math-fraction", label: "分数", parent: "math", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-function": { id: "math-function", label: "函数", parent: "math", children: [], level: "general", tags: [], status: "mastered", relations: [], node_type: "knowledge", html_files: ["func.html"], has_html: true, html_file: "func.html", guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "need_review", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

/** map data with a new child math-new under math (simulates agent add_node). */
function makeMapDataWithNewNode(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes.math = { ...nodes.math, children: ["math-fraction", "math-function", "math-new"] };
  nodes["math-new"] = {
    id: "math-new", label: "新节点", parent: "math", children: [],
    level: "general", tags: [], status: "unvisited", relations: [],
    node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1,
  };
  return { ...full, nodes };
}

/** map data with math node removed (simulates agent delete_node on a collapsed node). */
function makeMapDataWithoutMath(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  delete nodes["math"];
  delete nodes["math-fraction"];
  delete nodes["math-function"];
  return {
    ...full,
    children: full.children.filter((c) => c.id !== "math"),
    nodes,
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from E1 / KnowledgeMap.test.tsx)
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

/**
 * Test wrapper that mimics Layout's handleMapUpdate → mapRefreshKey+1 → mapVersion path.
 *
 * 同 E1：父组件持有 mapVersion state，模拟 agent 调 onMapUpdate 递增 mapVersion，
 * 触发 KnowledgeMap 的 loadData() 重建 treeData —— 即 agent 刷新路径。
 */
interface AgentRefreshWrapperProps {
  onReady: (triggerAgentMapUpdate: () => void) => void;
}

function AgentRefreshWrapper({ onReady }: AgentRefreshWrapperProps) {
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

function renderWithAgentPath(): {
  container: HTMLElement;
  triggerAgentMapUpdate: () => void;
} {
  let trigger: (() => void) | null = null;
  const onReady = (fn: () => void) => { trigger = fn; };
  const { container } = render(<AgentRefreshWrapper onReady={onReady} />);
  if (!trigger) throw new Error("AgentRefreshWrapper did not call onReady");
  return { container, triggerAgentMapUpdate: trigger };
}

// =============================================================================
// E2: agent 新增节点触发刷新后，用户折叠状态保持 (INV-5)
// =============================================================================

describe("E2: agent 新增节点刷新后折叠状态保持 (INV-5)", () => {
  it("折叠 math 后 agent 新增节点刷新 — math 仍折叠，子节点不可见，新节点存在于 map data", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 折叠 math：点击其 .expand-btn
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    const expandBtn = mathNode.querySelector(".expand-btn")!;
    fireEvent.click(expandBtn);

    // 断言 math 已折叠 —— 子节点不可见
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    });
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();

    // 确认折叠状态已持久化到 localStorage
    await waitFor(() => {
      const stored = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
      expect(stored).toBeTruthy();
      expect(JSON.parse(stored!)).toContain("math");
    });

    // 模拟 agent add_node：在 math 下新增 math-new，并触发 onMapUpdate 刷新
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithNewNode());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 刷新后：视图不崩，剩余节点正常渲染
    await waitForNodes(container, 1);

    // 核心断言：math 仍折叠 —— 折叠状态从 localStorage 恢复，未被刷新重置
    // math-fraction / math-function 仍不可见（折叠状态下不渲染）
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    });
    expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();

    // math-new 在新 map data 中存在（fetch 返回了带 math-new 的 data），但因 math 折叠
    // 也不会渲染到 DOM。通过 localStorage 的 collapsedNodeIds 仍含 math 验证刷新没清除折叠。
    const storedAfter = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
    expect(storedAfter).toBeTruthy();
    expect(JSON.parse(storedAfter!)).toContain("math");

    // 展开 math 后，三个子节点（含新增的 math-new）都应可见
    const mathNodeAfter = container.querySelector('[data-node-id="math"]')!;
    const expandBtnAfter = mathNodeAfter.querySelector(".expand-btn")!;
    fireEvent.click(expandBtnAfter);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-new"]')).toBeTruthy();
    });
  });

  it("折叠多个节点后 agent 刷新 — 多个折叠状态都保持", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 折叠 math
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.click(mathNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 折叠 english
    const englishNode = container.querySelector('[data-node-id="english"]')!;
    fireEvent.click(englishNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="en-words"]')).toBeNull();
    });

    // 确认两个折叠状态都持久化
    await waitFor(() => {
      const stored = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
      const parsed = JSON.parse(stored!);
      expect(parsed).toContain("math");
      expect(parsed).toContain("english");
    });

    // 模拟 agent 新增节点刷新（不改变结构，仅触发刷新）
    mockApiGetMap.mockResolvedValueOnce(makeMapData());
    act(() => {
      triggerAgentMapUpdate();
    });

    await waitForNodes(container, 1);

    // 核心断言：两个折叠状态都保持 —— 子节点仍不可见
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
    });
    expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    expect(container.querySelector('[data-node-id="en-words"]')).toBeNull();

    // localStorage 仍含两个折叠 id
    const storedAfter = localStorage.getItem("knowledge-world:map:test-user:collapsedNodeIds");
    const parsedAfter = JSON.parse(storedAfter!);
    expect(parsedAfter).toContain("math");
    expect(parsedAfter).toContain("english");
  });
});

// =============================================================================
// E2 变体: 折叠的节点被 agent 删除时，刷新后该折叠状态被清理 (INV-5 例外)
// =============================================================================

describe("E2 变体: agent 删除已折叠节点后刷新 (INV-5 例外)", () => {
  it("折叠 math 后 agent 删除 math 刷新 — 视图渲染剩余节点，不崩", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 折叠 math
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.click(mathNode.querySelector(".expand-btn")!);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 模拟 agent delete_node 删除 math（级联删子节点）
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 刷新后：视图不崩 —— english 仍渲染，math 及后代已删
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="en-words"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    });
  });
});
