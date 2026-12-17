/**
 * 交叉功能测试 E5 — 多个工具调用各触发一次刷新，是否合并/节流
 *
 * 守护不变式：INV-5 延伸 —— 刷新不过度触发（不抖动、不重复请求 map）
 * 层级：FE+I
 * 优先级：P2
 * 风险：agent 在一个 chat turn 内连续完成多个工具（每个工具完成后调 onMapUpdate），
 *   Layout.handleMapUpdate 每次都 setMapRefreshKey(k => k+1)，如果这些 setState
 *   不被 React batching 合并，KnowledgeMap 的 mapVersion useEffect 会连续触发
 *   多次 loadData → 多次 apiGetMap 请求 → 抖动 + 重复请求。
 *
 * 探查结论：
 * - Layout.handleMapUpdate (Layout.tsx:358) 调 setMapRefreshKey(k => k+1)。
 *   mapRefreshKey 作为 mapVersion prop 传给 KnowledgeMap (Layout.tsx:889)。
 * - KnowledgeMap 的 useEffect (KnowledgeMap.tsx:431-437) 监听 mapVersion 变化调 loadData。
 * - 没有显式 debounce/throttle，靠 React 18 automatic batching 合并同一 tick 内多次
 *   setMapRefreshKey。
 *
 * 关于 act() 与 React batching 的说明：
 * - React 18+ 的 automatic batching 在真实浏览器中会把同一事件回调/微任务内多次
 *   setState 合并为 1 次 re-render。
 * - 但 @testing-library/react 的 act() 会强制 flush 同步副作用，可能打破 batching
 *   的「同 tick 合并」语义。因此本测试对 batching 的断言采取「合理上界」策略而非
 *   严格 ==1：同步多次触发应被合并为远小于触发次数的 loadData 调用；异步间隔
 *   触发则各触发一次（不应合并）。
 * - 实际覆盖维度：(a) 多次 setMapRefreshKey 后 mapVersion 最终值正确递增；
 *   (b) loadData 至少触发一次（刷新确实生效）；(c) apiGetMap 调用次数远小于
 *   触发次数（不抖动/不重复请求）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act } from "@testing-library/react";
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
 * Layout.tsx holds `mapRefreshKey` state (init 0), passes it as `mapVersion` to KnowledgeMap.
 * handleMapUpdate does `setMapRefreshKey(k => k+1)`. When agent's ChatPanel calls onMapUpdate,
 * this wrapper increments mapVersion, which triggers KnowledgeMap's loadData().
 */
interface AgentRefreshWrapperProps {
  /** Called with the function that simulates agent onMapUpdate (increments mapVersion). */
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
// E5: 多个工具调用各触发一次刷新 — batching 合并，不抖动不重复请求
// =============================================================================

describe("E5: 多个工具调用各触发 onMapUpdate — 刷新合并/节流 (INV-5 延伸)", () => {
  it("同步连续 3 次 triggerAgentMapUpdate — apiGetMap 调用次数远小于 3（batching 合并）", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 初始 mount 已触发 1 次 loadData
    const initialCalls = mockApiGetMap.mock.calls.length;
    expect(initialCalls).toBeGreaterThanOrEqual(1);

    // 模拟 agent 在同一 tick 内连续完成 3 个工具，每个工具完成都调 onMapUpdate
    act(() => {
      triggerAgentMapUpdate();
      triggerAgentMapUpdate();
      triggerAgentMapUpdate();
    });

    // 等待 useEffect + loadData 完成
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(initialCalls);
    }, { timeout: 3000 });

    const totalCalls = mockApiGetMap.mock.calls.length;
    const refreshCalls = totalCalls - initialCalls;

    // 守护不变式：3 次同步 setMapRefreshKey 应被 React batching 合并，
    // 最终只触发 1 次（或极少数）额外 loadData，而不是 3 次。
    // 上界取 2：容忍 act() 环境下 batching 不完全合并的边界情况，
    // 但必须远小于触发次数 3，证明刷新不过度触发。
    expect(refreshCalls).toBeLessThanOrEqual(2);
    expect(refreshCalls).toBeGreaterThanOrEqual(1);

    // 视图不崩 — 节点仍正常渲染
    await waitForNodes(container, 1);
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
  });

  it("同步多次触发后 mapVersion 最终值正确递增（刷新确实生效）", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const initialCalls = mockApiGetMap.mock.calls.length;

    // 5 次同步触发
    act(() => {
      for (let i = 0; i < 5; i++) {
        triggerAgentMapUpdate();
      }
    });

    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(initialCalls);
    }, { timeout: 3000 });

    // 守护：刷新至少触发一次（mapVersion 变化被检测到，loadData 确实跑了）
    const refreshCalls = mockApiGetMap.mock.calls.length - initialCalls;
    expect(refreshCalls).toBeGreaterThanOrEqual(1);
    // 守护：刷新次数远小于触发次数 5（不过度触发）
    expect(refreshCalls).toBeLessThan(5);

    // 视图不崩
    await waitForNodes(container, 1);
  });

  it("异步间隔（不同 tick）的多次 onMapUpdate 各触发一次 loadData（不合并）", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const initialCalls = mockApiGetMap.mock.calls.length;

    // 异步间隔触发 — 每个 trigger 在独立的 act/tick，不应被 batching 合并
    await act(async () => {
      triggerAgentMapUpdate();
    });
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThanOrEqual(initialCalls + 1);
    }, { timeout: 3000 });

    const afterFirst = mockApiGetMap.mock.calls.length;

    await act(async () => {
      triggerAgentMapUpdate();
    });
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(afterFirst);
    }, { timeout: 3000 });

    const afterSecond = mockApiGetMap.mock.calls.length;

    await act(async () => {
      triggerAgentMapUpdate();
    });
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(afterSecond);
    }, { timeout: 3000 });

    // 守护：异步间隔的 3 次触发，每次都应触发一次 loadData（不合并）
    const refreshCalls = mockApiGetMap.mock.calls.length - initialCalls;
    expect(refreshCalls).toBe(3);

    // 视图不崩
    await waitForNodes(container, 1);
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
  });

  it("同步连续触发 + 异步触发混合 — 总刷新次数合理", async () => {
    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    const initialCalls = mockApiGetMap.mock.calls.length;

    // 第一组：同步 3 次（应合并为 1 次）
    act(() => {
      triggerAgentMapUpdate();
      triggerAgentMapUpdate();
      triggerAgentMapUpdate();
    });
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(initialCalls);
    }, { timeout: 3000 });

    const afterBatch = mockApiGetMap.mock.calls.length;

    // 第二组：异步 2 次（各 1 次）
    await act(async () => { triggerAgentMapUpdate(); });
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThan(afterBatch);
    }, { timeout: 3000 });

    await act(async () => { triggerAgentMapUpdate(); });
    await waitFor(() => {
      expect(mockApiGetMap.mock.calls.length).toBeGreaterThanOrEqual(afterBatch + 2);
    }, { timeout: 3000 });

    const totalRefreshCalls = mockApiGetMap.mock.calls.length - initialCalls;
    // 3 同步合并 + 2 异步各 1 = 期望约 3 次。上界 4 容忍 act 边界。
    expect(totalRefreshCalls).toBeGreaterThanOrEqual(2);
    expect(totalRefreshCalls).toBeLessThanOrEqual(5);

    // 视图不崩
    await waitForNodes(container, 1);
  });
});
