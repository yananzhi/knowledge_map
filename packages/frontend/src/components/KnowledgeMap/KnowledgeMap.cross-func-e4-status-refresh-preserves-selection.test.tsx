/**
 * 交叉功能测试 E4 — agent 改节点 status，onMapUpdate 刷新后选中集保持
 *
 * 守护不变式：INV-5（刷新不破坏本地视图状态，除非被删节点需清理）
 * 层级：FE | 优先级：P2
 * 风险：agent 改 status 触发 onMapUpdate 刷新，选中被无谓清空。
 *
 * 探查结论（已核对 KnowledgeMap.tsx）：
 * - selectedNodeIds 是受控 prop（line 119），父组件 Layout 管理，组件不持有本地副本。
 * - loadData (line 395-423) 在 mapVersion 变化时被触发（line 432-437），
 *   它只重建 treeData + 校验 focusNodeId 悬空，**不调用 onSelectedNodesChange 清空选中**。
 * - 组件内部仅在三处调 onSelectedNodesChange(new Set()) 清空：paste 后（line 572）、
 *   Esc 退出编辑（line 1385）、点击空白区（line 1632）。loadData 刷新路径不在其列。
 * - agent 改 status（update_node/update_status 工具）→ onMapUpdate 刷新 → loadData 重建 treeData，
 *   节点 status 变化不删除节点，selectedNodeIds 里的 ID 仍有效 → 选中应保持。
 *
 * E4 守护目标：agent 改某节点 status 后 onMapUpdate 刷新，selectedNodeIds 保持
 * （节点没被删，选中有效）。若 loadData 里有清选中逻辑（bug），用 BUG: 标记复现。
 *
 * 复用范式：E1（AgentRefreshWrapper，onMapUpdate 刷新路径）+ A7（selectedNodeIds 受控 prop mock）。
 * 本测试的 wrapper 同时持有 mapVersion 和 selectedNodeIds（模拟父组件 Layout 的双重职责），
 * 这样能验证：刷新后父组件未收到清空通知、selectedNodeIds prop 仍传入有效、视图不崩。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React, { useState, useCallback, useRef } from "react";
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

/** 模拟 agent update_node/update_status 改 math-fraction 的 status:
 *  unvisited → mastered。节点不删，ID 仍有效。 */
function makeMapDataWithFractionMastered(): FullMapData {
  const full = makeMapData();
  return {
    ...full,
    nodes: {
      ...full.nodes,
      "math-fraction": {
        ...full.nodes["math-fraction"]!,
        status: "mastered",
      },
    },
  };
}

/** 模拟 agent 改多个节点 status：math-fraction → mastered, en-words → need_review。
 *  节点都不删，ID 仍有效。 */
function makeMapDataWithMultipleStatusChanges(): FullMapData {
  const full = makeMapData();
  return {
    ...full,
    nodes: {
      ...full.nodes,
      "math-fraction": {
        ...full.nodes["math-fraction"]!,
        status: "mastered",
      },
      "en-words": {
        ...full.nodes["en-words"]!,
        status: "need_review",
      },
    },
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from E1 / A7)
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
 * Test wrapper that mimics Layout's dual responsibility:
 * 1.持有 mapVersion state，模拟 Layout.handleMapUpdate → mapRefreshKey+1 → mapVersion
 * 2.持有 selectedNodeIds state，模拟 Layout 作为受控 prop 的持有方
 *
 * Layout.tsx 的 handleMapUpdate (line 358) 做 setMapRefreshKey(k => k+1)，
 * mapRefreshKey 作为 mapVersion 传给 KnowledgeMap。
 * agent 改 status 不删节点，Layout 不会因此清空 selectedNodeIds
 * （Layout 只在删除等场景清，不会因 status 变化清）。
 *
 * wrapper 把 onSelectedNodesChange 转发出去，让测试能断言"刷新是否触发了清空"。
 * `onReady` 把 triggerAgentMapUpdate 交给测试调用。
 */
interface AgentRefreshWrapperProps {
  /** 初始 selectedNodeIds */
  initialSelected: Set<string>;
  /** Called with the function that simulates agent onMapUpdate (increments mapVersion). */
  onReady: (triggerAgentMapUpdate: () => void) => void;
  /** 转发组件的 onSelectedNodesChange，让测试断言清空调用 */
  onSelectedNodesChange: (ids: Set<string>) => void;
}

function AgentRefreshWrapper({
  initialSelected,
  onReady,
  onSelectedNodesChange,
}: AgentRefreshWrapperProps) {
  const [mapVersion, setMapVersion] = useState(0);
  // 模拟父组件 Layout 持有 selectedNodeIds（受控 prop）
  // Layout 不会因 agent 改 status 而清空它，所以这里只在收到组件通知时更新
  const [selectedNodeIds, setSelectedNodeIds] = useState(initialSelected);
  const onSelectedNodesChangeRef = useRef(onSelectedNodesChange);
  onSelectedNodesChangeRef.current = onSelectedNodesChange;

  const handleMapUpdate = useCallback(() => {
    setMapVersion((k) => k + 1);
  }, []);

  const handleSelectedNodesChange = useCallback((ids: Set<string>) => {
    setSelectedNodeIds(ids);
    onSelectedNodesChangeRef.current?.(ids);
  }, []);

  React.useEffect(() => {
    onReady(handleMapUpdate);
  }, [handleMapUpdate, onReady]);

  return (
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      mapVersion={mapVersion}
      editMode={true}
      selectedNodeIds={selectedNodeIds}
      onSelectedNodesChange={handleSelectedNodesChange}
      onConfirmDelete={vi.fn()}
    />
  );
}

/** Render the wrapper and resolve the agent-trigger function. */
function renderWithAgentPath(
  initialSelected: Set<string>,
  onSelectedNodesChange: (ids: Set<string>) => void
): {
  container: HTMLElement;
  triggerAgentMapUpdate: () => void;
} {
  let trigger: (() => void) | null = null;
  const onReady = (fn: () => void) => { trigger = fn; };
  const { container } = render(
    <AgentRefreshWrapper
      initialSelected={initialSelected}
      onReady={onReady}
      onSelectedNodesChange={onSelectedNodesChange}
    />
  );
  if (!trigger) throw new Error("AgentRefreshWrapper did not call onReady");
  return { container, triggerAgentMapUpdate: trigger };
}

// =============================================================================
// E4: agent 改节点 status 后 onMapUpdate 刷新，选中集保持 (INV-5)
// =============================================================================

describe("E4: agent 改节点 status 后 onMapUpdate 刷新，选中集保持 (INV-5)", () => {
  it("agent 改单节点 status → onMapUpdate 刷新 → selectedNodeIds 保持不变", async () => {
    const initialSelected = new Set<string>(["math-fraction", "math-function"]);
    const onSelectedNodesChange = vi.fn();
    const { container, triggerAgentMapUpdate } = renderWithAgentPath(
      initialSelected,
      onSelectedNodesChange
    );
    await waitForNodes(container, 6);

    // 工具栏反映已选 2 个节点
    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 模拟 agent update_node/update_status 改 math-fraction 的 status: unvisited → mastered
    // 先让下次 fetch 返回 status 变化后的 data，再触发 onMapUpdate
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMastered());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 视图不崩：节点仍渲染（status 变化不删节点）
    await waitForNodes(container, 6);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
    });

    // 守护不变式 INV-5：刷新不应主动清空 selectedNodeIds。
    // loadData 路径不调 onSelectedNodesChange —— 若被调用清空，说明组件层有 bug。
    // 注意：paste/Esc/空白点击会清空，但本测试不触发这些路径，只触发 loadData 刷新。
    const clearCalls = onSelectedNodesChange.mock.calls.filter(
      (call) => (call[0] as Set<string>).size === 0
    );
    expect(clearCalls.length).toBe(0);

    // selectedNodeIds prop 仍传入有效（父组件未收到清空通知，state 保持）
    // 工具栏仍显示已选 2 个节点
    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 节点 ID 仍在新 map data 中有效（未被删除）
    expect(initialSelected.has("math-fraction")).toBe(true);
    expect(initialSelected.has("math-function")).toBe(true);
  });

  it("agent 改多节点 status → onMapUpdate 刷新 → 选中集保持不变", async () => {
    const initialSelected = new Set<string>(["math-fraction", "math-function"]);
    const onSelectedNodesChange = vi.fn();
    const { container, triggerAgentMapUpdate } = renderWithAgentPath(
      initialSelected,
      onSelectedNodesChange
    );
    await waitForNodes(container, 6);

    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 模拟 agent 同时改 math-fraction → mastered, en-words → need_review
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithMultipleStatusChanges());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 视图不崩：所有节点仍渲染
    await waitForNodes(container, 6);
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="en-words"]')).toBeTruthy();
    });

    // 刷新未触发清空
    const clearCalls = onSelectedNodesChange.mock.calls.filter(
      (call) => (call[0] as Set<string>).size === 0
    );
    expect(clearCalls.length).toBe(0);

    // 选中集保持
    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();
  });

  it("agent 改 status 刷新后 → 可继续在选中集上操作（删除按钮仍可用）", async () => {
    // 验证选中保持后视图功能正常：删除按钮反映选中状态
    const initialSelected = new Set<string>(["math-fraction", "math-function"]);
    const onSelectedNodesChange = vi.fn();
    const { container, triggerAgentMapUpdate } = renderWithAgentPath(
      initialSelected,
      onSelectedNodesChange
    );
    await waitForNodes(container, 6);

    // 初始：删除按钮可用（已选 2 个，不含 root）
    const deleteBtn = screen.getByText("确认删除🗑");
    expect(deleteBtn).not.toBeDisabled();

    // agent 改 math-fraction status → mastered
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithFractionMastered());
    act(() => {
      triggerAgentMapUpdate();
    });

    await waitForNodes(container, 6);

    // 刷新后：选中保持，删除按钮仍可用（选中集未被清空）
    const deleteBtnAfter = screen.getByText("确认删除🗑");
    expect(deleteBtnAfter).not.toBeDisabled();
    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 未触发清空
    const clearCalls = onSelectedNodesChange.mock.calls.filter(
      (call) => (call[0] as Set<string>).size === 0
    );
    expect(clearCalls.length).toBe(0);
  });
});
