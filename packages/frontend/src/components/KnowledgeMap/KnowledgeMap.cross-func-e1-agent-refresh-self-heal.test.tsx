/**
 * 交叉功能测试 E1 — agent 删除当前 focus 节点，onMapUpdate 刷新后视图自愈
 *
 * 守护不变式：INV-3（视图状态指向有效节点）+ INV-5（刷新不破坏本地视图状态，除非被删节点需清理）
 * 层级：FE+I
 * 优先级：P0
 * 风险：agent 删了节点后刷新，前端 focus 悬空（同 A1 但触发方是 agent + onMapUpdate 刷新路径）
 *
 * 探查结论：
 * - Layout 的 handleMapUpdate (Layout.tsx:358) 在 agent 工具完成后被 ChatPanel 调用，
 *   它做两件事：setMapRefreshKey(k => k+1) + setHighlightNodeIds(updatedNodeIds)。
 *   mapRefreshKey 作为 mapVersion prop 传给 KnowledgeMap (Layout.tsx:889/1078)。
 * - KnowledgeMap 的 useEffect (KnowledgeMap.tsx:424-431) 监听 mapVersion 变化 → 调 loadData()
 *   重新 fetch map data 并重建 treeData。
 * - 因此 agent onMapUpdate 触发的刷新路径，与 A1 用 rerender 改 mapVersion 走的是
 *   **同一个 loadData 重建路径**。focusNodeId 是内部 usePersistedState，loadData 重建后
 *   没有 useEffect 校验其是否仍存在 → focus 悬空 bug 与 A1 完全一致。
 *
 * E1 与 A1 的区别仅在触发方（agent onMapUpdate 回调 vs 用户删除后 rerender）。
 * 本测试用「父组件持有 mapVersion state + 模拟 agent 调 onMapUpdate 递增」的方式，
 * 忠实还原 Layout.handleMapUpdate → mapVersion+1 → KnowledgeMap.loadData 这条 agent 路径，
 * 验证该路径同样命中 focus 悬空 bug。
 *
 * Bug 标记：与 A1 一致，用 BUG: 前缀复现当前行为（按钮残留），不重复修复组件代码。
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

/** map data with math-fraction removed (simulates agent delete_node on focus node) */
function makeMapDataWithoutFraction(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  delete nodes["math-fraction"];
  nodes.math = { ...nodes.math, children: ["math-function"] };
  return { ...full, nodes };
}

/** map data with math removed (simulates agent delete_node on focus node's ancestor).
 *  Deleting math cascades to its descendants (math-fraction, math-function). */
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

// Mock SVG layout APIs that jsdom doesn't support (copied from A1 / KnowledgeMap.test.tsx)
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
 * Layout.tsx holds `mapRefreshKey` state (init 0), passes it as `mapVersion` to KnowledgeMap.
 * handleMapUpdate does `setMapRefreshKey(k => k+1)`. When agent's ChatPanel calls onMapUpdate,
 * this wrapper increments mapVersion, which triggers KnowledgeMap's loadData() — the exact
 * agent refresh path we want to test.
 *
 * `onMapUpdate` is the callback the test invokes to simulate "agent finished a tool that
 * modified the map" (e.g. delete_node). Before invoking, the test sets mockApiGetMap to
 * return the post-deletion map data, so the refresh fetches the new (deleted) state.
 */
interface AgentRefreshWrapperProps {
  /** Called with the function that simulates agent onMapUpdate (increments mapVersion). */
  onReady: (triggerAgentMapUpdate: () => void) => void;
}

function AgentRefreshWrapper({ onReady }: AgentRefreshWrapperProps) {
  const [mapVersion, setMapVersion] = useState(0);
  // Mimic Layout.handleMapUpdate: just bump the key. (We omit highlightNodeIds/tab logic
  // because KnowledgeMap focus self-heal is independent of those.)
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

/** Render the wrapper and resolve the agent-trigger function. */
function renderWithAgentPath(): {
  container: HTMLElement;
  triggerAgentMapUpdate: () => void;
} {
  let trigger: (() => void) | null = null;
  const onReady = (fn: () => void) => { trigger = fn; };
  const { container } = render(<AgentRefreshWrapper onReady={onReady} />);
  // onReady fires synchronously in useEffect, so trigger is set by the time render returns.
  if (!trigger) throw new Error("AgentRefreshWrapper did not call onReady");
  return { container, triggerAgentMapUpdate: trigger };
}

// =============================================================================
// E1: agent delete_node 删焦点节点后 onMapUpdate 刷新自愈
// =============================================================================

describe("E1: agent 删焦点节点后 onMapUpdate 刷新自愈 (INV-3)", () => {
  it("agent delete_node 后 onMapUpdate 刷新 — 视图不卡死，剩余节点正常渲染", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 双击 math-fraction 设为 focus
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 模拟 agent delete_node 删除 math-fraction：
    // 先让下次 fetch 返回删除后的 data，再触发 onMapUpdate（= Layout.handleMapUpdate 递增 mapVersion）
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 视图不应卡死/空白 — 剩余节点正常渲染
    await waitForNodes(container, 1);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });
  });

  it("agent delete_node 后 onMapUpdate 刷新 — focus 悬空自愈，回到全景按钮消失", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    act(() => {
      triggerAgentMapUpdate();
    });

    await waitForNodes(container, 1);

    // 修复后：agent onMapUpdate 走 loadData 重建路径，重建后校验 focusNodeId
    // 是否仍存在于新 tree，不存在则 setFocusNodeId(null) 自愈 → 按钮消失。
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });
  });

  it("agent delete_node 后刷新 — 手动回到全景清理悬空 focus 后可重新设焦点", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    act(() => {
      triggerAgentMapUpdate();
    });
    // 旧视图已有节点，直接等待异步刷新后的 focus 自愈完成。
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });

    // 重新双击 math 设焦点 — 应正常工作
    // 等待 math 节点渲染完成（自愈 re-render 后 D3 需重新布局）
    const mathNode = await waitFor(() => {
      const node = container.querySelector('[data-node-id="math"]');
      expect(node).toBeTruthy();
      return node as Element;
    });
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });
});

// =============================================================================
// E1 变体: agent delete_node 删焦点节点的祖先后 onMapUpdate 刷新自愈
// =============================================================================

describe("E1 变体: agent 删焦点节点祖先后 onMapUpdate 刷新自愈 (INV-3)", () => {
  it("agent 删 focus 祖先（math）后刷新 — 视图渲染剩余节点", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 双击 math-fraction 设 focus（其祖先是 math → root）
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 模拟 agent delete_node 删除 math（级联删 math-fraction、math-function）
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 视图不应卡死 — english/en-words 仍渲染，math 及后代已删
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="en-words"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });
  });

  it("agent 删 focus 祖先后刷新 — focus 不可达自愈，回到全景按钮消失", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    act(() => {
      triggerAgentMapUpdate();
    });
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
    });

    // 修复后：agent onMapUpdate 路径 loadData 重建后校验 focusNodeId 不可达 → 自愈清理 → 按钮消失。
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });
  });

  it("agent 删 focus 祖先后刷新 — 手动回到全景后视图正常", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    act(() => {
      triggerAgentMapUpdate();
    });
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
    });

    // 修复后：focus 已自愈清理，回到全景按钮已消失。
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });

    // 双击 english 设新焦点 — 应正常
    const englishNode = container.querySelector('[data-node-id="english"]')!;
    fireEvent.dblClick(englishNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });
  });
});
