/**
 * 交叉功能测试 B2 — 导入大量节点触发刷新后，视图缩放/平移保持不跳变
 *
 * 守护不变式：INV-5（刷新不破坏本地视图状态——zoom/pan 应保持）
 * 层级：FE
 * 优先级：P2
 * 风险：导入节点触发 loadData 重建 treeData → update() 重绘，若重绘过程中
 *        重置 d3-zoom transform（zoom/pan），用户视图会跳变。
 *
 * 探查结论（KnowledgeMap.tsx）：
 * - zoomRef 在 mount 时创建（line 618-628），`svg.call(zoom)` 绑定，`on("zoom")`
 *   回调把 `event.transform` 写到 `g.attr("transform", ...)` 并持久化到
 *   localStorage key `knowledge-world:map:${userId}:zoomTransform`（throttle 300ms）。
 * - loadData (line 395-423) 重建 treeData 后只 `setTreeData(tree)`，**不调**
 *   `zoom.transform(zoomIdentity)` 重置视图。
 * - update() (line 649-1150) 重建 hierarchy、重绘 nodes/links，只设置每个 node 的
 *   `transform`（`translate(d.y, d.x)`，节点位置非视图 transform）。g 元素的
 *   transform（视图级 zoom/pan）由 `on("zoom")` 回调管理，update() 不触碰。
 * - initialZoomAppliedRef (line 638, 1172-1211) 只在首次数据加载时应用一次
 *   （从 localStorage 恢复或默认 `translate(width/4, height/2).scale(1)`），
 *   `initialZoomAppliedRef.current = true` 后刷新不再触发。所以 loadData 重建
 *   treeData 触发的 update effect 不会重置 zoom。
 * - focusNodeId 变化时会 zoomToNode (line 1155-1158)，这是 focus 功能的预期跳变，
 *   非 bug。本测试只验证 focus 不变时刷新 zoom 保持。
 *
 * 测试方法（jsdom 限制下的间接验证）：
 * - d3-zoom 的手势交互（wheel/drag）在 jsdom 下依赖 SVGMatrix 等底层 API，难精确
 *   模拟。zoomRef 是组件内部 ref，测试无法直接拿到 zoom 实例调 `zoom.transform`。
 * - 改用**副作用间接验证**：预设 localStorage 的 `zoomTransform`（非默认值），
 *   首次加载时 initialZoom 路径 (line 1183-1186) 会从 localStorage 恢复并
 *   `d3.select(svg).call(zoom.transform, d3.zoomIdentity.translate(...).scale(...))`
 *   设置 g 的 transform。之后刷新（loadData 重建 treeData），断言 g 的 transform
 *   属性未变 = zoom/pan 保持。这绕开了 d3-zoom 手势模拟的难点，直接验证"刷新不
 *   重置 zoom"的核心不变式。
 * - g 的 transform 属性是 d3-zoom 的 `on("zoom")` 回调写入的，是 zoom 状态的可观察
 *   副作用。update() 重绘 nodes/links 时不动 g 的 transform，所以 transform 不变
 *   即代表 zoom/pan 未被重置。
 *
 * 关于"大量节点"：B2 核心是"刷新不重置 zoom"，与节点数量关系不大。makeMapData 是
 * 小数据，用"导入几个新节点"模拟刷新即可——loadData 重建 treeData 的路径与节点数
 * 无关，小数据已能覆盖该路径。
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

/** map data with several new children under math (simulates import subtree).
 *  新增 math-algebra / math-geometry / math-trigonometry 三个节点。 */
function makeMapDataWithImportedNodes(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes.math = {
    ...nodes.math,
    children: ["math-fraction", "math-function", "math-algebra", "math-geometry", "math-trigonometry"],
  };
  const newIds = ["math-algebra", "math-geometry", "math-trigonometry"];
  for (const id of newIds) {
    nodes[id] = {
      id, label: id.replace("math-", ""), parent: "math", children: [],
      level: "general", tags: [], status: "unvisited", relations: [],
      node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1,
    };
  }
  return { ...full, nodes };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from E1/E2)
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

/** Wait for initialZoom to apply g.transform from localStorage.
 *  initialZoom runs in requestAnimationFrame, with a setTimeout(200) fallback when
 *  clientWidth/Height are 0 at first frame (KnowledgeMap.tsx:1172-1211). We wait
 *  long enough for either path to settle, then assert g.transform matches the
 *  localStorage value. */
async function waitForInitialZoom(container: HTMLElement, expectedTransform: string) {
  await waitFor(() => {
    const g = container.querySelector("g");
    expect(g).toBeTruthy();
    expect(g!.getAttribute("transform")).toBe(expectedTransform);
  }, { timeout: 3000 });
}

/**
 * Test wrapper that mimics Layout's handleMapUpdate → mapRefreshKey+1 → mapVersion path.
 * 同 E1/E2：父组件持有 mapVersion state，模拟 agent/import 调 onMapUpdate 递增 mapVersion，
 * 触发 KnowledgeMap 的 loadData() 重建 treeData —— 即刷新路径。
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
// B2: 导入节点触发刷新后，zoom/pan 保持不跳变 (INV-5)
// =============================================================================

describe("B2: 导入节点刷新后 zoom/pan 保持不跳变 (INV-5)", () => {
  it("用户已缩放/平移视图，导入新节点刷新后 — g.transform 保持不变，视图不跳变", async () => {
    // 预设 localStorage 的 zoomTransform（非默认值）。
    // 这模拟"用户之前缩放/平移过，状态已持久化"。
    // 首次加载时 initialZoom 路径会从 localStorage 恢复，设置 g.transform。
    const userZoom = { x: 100, y: 50, k: 1.5 };
    localStorage.setItem(
      "knowledge-world:map:test-user:zoomTransform",
      JSON.stringify(userZoom)
    );
    const expectedGTransform = "translate(100,50) scale(1.5)";

    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);

    // 等待 initialZoom 从 localStorage 恢复并设置 g.transform
    await waitForInitialZoom(container, expectedGTransform);

    // 记录刷新前的 g.transform（= 用户的 zoom/pan 状态）
    const gBefore = container.querySelector("g")!;
    const transformBefore = gBefore.getAttribute("transform");
    expect(transformBefore).toBe(expectedGTransform);

    // 模拟导入子树：mockApiGetMap 返回新增多个节点的 data，触发刷新
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedNodes());
    act(() => {
      triggerAgentMapUpdate();
    });

    // 刷新后：视图不崩，节点正常重绘
    await waitForNodes(container, 1);

    // 核心断言：刷新后 g.transform 与刷新前一致 —— zoom/pan 保持，未跳变。
    // loadData 重建 treeData 后 update() 重绘 nodes/links，但不重置 d3-zoom 的
    // transform（g 的 transform 由 on("zoom") 回调管理，update() 不触碰）。
    await waitFor(() => {
      const gAfter = container.querySelector("g");
      expect(gAfter).toBeTruthy();
      const transformAfter = gAfter!.getAttribute("transform");
      expect(transformAfter).toBe(transformBefore);
    });
  });

  it("刷新后 localStorage 的 zoomTransform 未被覆盖重置", async () => {
    // 验证刷新不会把持久化的 zoomTransform 重置回默认值
    const userZoom = { x: 200, y: -30, k: 0.8 };
    localStorage.setItem(
      "knowledge-world:map:test-user:zoomTransform",
      JSON.stringify(userZoom)
    );

    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);
    await waitForInitialZoom(container, "translate(200,-30) scale(0.8)");

    // 刷新
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedNodes());
    act(() => {
      triggerAgentMapUpdate();
    });
    await waitForNodes(container, 1);

    // 等待刷新后的 update effect 跑完（initialZoomAppliedRef 已 true，不会重跑）
    await act(async () => {
      await new Promise((r) => setTimeout(r, 250));
    });

    // localStorage 的 zoomTransform 应保持用户值，未被刷新覆盖为默认值
    const stored = localStorage.getItem("knowledge-world:map:test-user:zoomTransform");
    expect(stored).toBeTruthy();
    const parsed = JSON.parse(stored!) as { x: number; y: number; k: number };
    expect(parsed.x).toBe(200);
    expect(parsed.y).toBe(-30);
    expect(parsed.k).toBeCloseTo(0.8, 5);
  });

  it("连续两次刷新 — g.transform 全程保持不变", async () => {
    const userZoom = { x: -50, y: 120, k: 2 };
    localStorage.setItem(
      "knowledge-world:map:test-user:zoomTransform",
      JSON.stringify(userZoom)
    );
    const expectedGTransform = "translate(-50,120) scale(2)";

    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);
    await waitForInitialZoom(container, expectedGTransform);

    const transformBefore = container.querySelector("g")!.getAttribute("transform");
    expect(transformBefore).toBe(expectedGTransform);

    // 第一次刷新：导入节点
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedNodes());
    act(() => { triggerAgentMapUpdate(); });
    await waitForNodes(container, 1);

    await waitFor(() => {
      expect(container.querySelector("g")!.getAttribute("transform")).toBe(transformBefore);
    });

    // 第二次刷新：恢复原数据
    mockApiGetMap.mockResolvedValueOnce(makeMapData());
    act(() => { triggerAgentMapUpdate(); });
    await waitForNodes(container, 1);

    // 两次刷新后 g.transform 仍保持
    await waitFor(() => {
      expect(container.querySelector("g")!.getAttribute("transform")).toBe(transformBefore);
    });
  });
});

// =============================================================================
// B2 变体: focus 不变时刷新 zoom 保持；focus 变化时 zoom 跳变（预期行为，非 bug）
// =============================================================================

describe("B2 变体: focus 不变刷新 zoom 保持，focus 变化 zoom 跳变 (预期)", () => {
  it("focus 不变时刷新 — zoom 保持不变", async () => {
    const userZoom = { x: 80, y: 40, k: 1.2 };
    localStorage.setItem(
      "knowledge-world:map:test-user:zoomTransform",
      JSON.stringify(userZoom)
    );
    const expectedGTransform = "translate(80,40) scale(1.2)";

    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);
    await waitForInitialZoom(container, expectedGTransform);

    const transformBefore = container.querySelector("g")!.getAttribute("transform");

    // 刷新（不改 focus）— zoom 应保持
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithImportedNodes());
    act(() => { triggerAgentMapUpdate(); });
    await waitForNodes(container, 1);

    await waitFor(() => {
      expect(container.querySelector("g")!.getAttribute("transform")).toBe(transformBefore);
    });
  });

  it("focus 变化时刷新 — zoom 跳变到目标节点（预期行为，非 bug）", async () => {
    const userZoom = { x: 80, y: 40, k: 1.2 };
    localStorage.setItem(
      "knowledge-world:map:test-user:zoomTransform",
      JSON.stringify(userZoom)
    );
    const expectedGTransform = "translate(80,40) scale(1.2)";

    const { container, triggerAgentMapUpdate } = renderWithAgentPath();
    await waitForNodes(container, 6);
    await waitForInitialZoom(container, expectedGTransform);

    const transformBefore = container.querySelector("g")!.getAttribute("transform");
    expect(transformBefore).toBe(expectedGTransform);

    // 双击 math 设 focus — focus 变化触发 zoomToNode，zoom 会跳变
    const mathNode = container.querySelector('[data-node-id="math"]')!;
    fireEvent.dblClick(mathNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // focus 变化后 zoom 跳变 —— g.transform 与刷新前不同（zoomToNode 重设了 transform）
    // 这是 focus 功能的预期行为，非 bug。
    await waitFor(() => {
      const transformAfterFocus = container.querySelector("g")!.getAttribute("transform");
      expect(transformAfterFocus).not.toBe(transformBefore);
    });
  });
});
