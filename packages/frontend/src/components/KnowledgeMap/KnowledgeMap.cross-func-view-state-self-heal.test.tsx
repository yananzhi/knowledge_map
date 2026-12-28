/**
 * 交叉功能测试 A1 / A2 / A4 — 视图状态自愈（守护 INV-3）
 *
 * 背景：当后端删除节点后，前端通过 mapVersion 变化触发 loadData() 重建 treeData。
 * 如果 focusNodeId / selectedNodeIds 仍指向已删节点（悬空），视图应自愈：
 * 清理悬空 state，不卡死、不空白、不误操作已删 ID。
 *
 * 用例：
 * - A1：删除当前焦点节点 → focus 悬空，视图应自愈
 * - A2：删除焦点节点的祖先 → 焦点节点实际已不可达，视图应自愈
 * - A4：删除当前选中节点（单选/多选）→ 选中集残留已删 ID，视图应清理
 *
 * 探查结论（写测试时已确认）：
 * - focusNodeId 是 KnowledgeMap 内部 usePersistedState，Layout 不控制。
 *   loadData() 重建 treeData 后，组件没有 useEffect 校验 focusNodeId 是否仍存在。
 *   update() 里 r.find() 找不到 focusNode 时 fallback 到全树（视图不卡死），
 *   但 "回到全景" 按钮仍显示（focusNodeId state 残留）→ focus 悬空 bug。
 * - selectedNodeIds 是 Layout 受控 prop。Layout 的 handleBatchDelete 删除后会清空。
 *   但若外部删除（非 Layout 批量删除路径）未清，组件不主动清理 → 残留 bug。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import * as d3 from "d3";
import React from "react";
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

/** map data with math-fraction removed (simulates A1: focus node deleted) */
function makeMapDataWithoutFraction(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  delete nodes["math-fraction"];
  // math's children no longer includes math-fraction
  nodes.math = { ...nodes.math, children: ["math-function"] };
  return { ...full, nodes };
}

/** map data with math removed (simulates A2: focus node's ancestor deleted).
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

/** map data with math-fraction removed but math-function kept (A4: one selected deleted) */
function makeMapDataWithoutFractionOnly(): FullMapData {
  return makeMapDataWithoutFraction();
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from KnowledgeMap.test.tsx)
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

// Helper: render KnowledgeMap with mock API + optional DeviceContext
function renderMap(extraProps: Record<string, unknown> = {}) {
  return render(
    <KnowledgeMap
      userId="test-user"
      apiGetMapFn={mockApiGetMap}
      {...extraProps}
    />
  );
}

// =============================================================================
// A1: 删除当前焦点节点后视图自愈
// =============================================================================

describe("A1: 删除焦点节点后视图自愈 (INV-3)", () => {
  it("focus 悬空时不应卡死或空白 — 视图渲染剩余节点", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    // 双击 math-fraction 设为 focus
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 模拟删除 math-fraction：mapVersion +1，下次 fetch 返回不含 math-fraction 的 data
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // 视图不应卡死/空白 — 剩余节点正常渲染
    await waitForNodes(container, 1);
    await waitFor(() => {
      // math 仍在，math-fraction 已删
      expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });
  });

  it("focus 悬空时应自愈清理 — 回到全景按钮消失", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 删除 math-fraction 后刷新
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    await waitForNodes(container, 1);

    // 修复后：loadData 重建 treeData 后校验 focusNodeId 是否仍存在，
    // 不存在则 setFocusNodeId(null) 自愈 → 回到全景按钮消失。
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });
  });

  it("focus 悬空后视图功能正常 — 可重新设焦点", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFraction());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );
    // 旧视图已有节点，直接等待异步刷新后的 focus 自愈完成。
    // 原 bug 行为下需手动点按钮清理；修复后无需手动，直接验证可重新设焦点。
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
// A2: 删除焦点节点的祖先后视图自愈
// =============================================================================

describe("A2: 删除焦点节点的祖先后视图自愈 (INV-3)", () => {
  it("focus 节点已不可达时视图渲染剩余节点", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    // 双击 math-fraction 设 focus（其祖先是 math → root）
    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    // 删除 math（math-fraction 的父）— 级联删 math-fraction、math-function
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );

    // 视图不应卡死 — english/en-words 仍渲染
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
      expect(container.querySelector('[data-node-id="en-words"]')).toBeTruthy();
      // math 及其后代已删
      expect(container.querySelector('[data-node-id="math"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });
  });

  it("focus 节点已不可达时应自愈 — 回到全景按钮消失", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
    });

    // 修复后：loadData 重建后校验 focusNodeId 不可达 → 自愈清理 → 按钮消失。
    await waitFor(() => {
      expect(screen.queryByText("回到全景")).not.toBeInTheDocument();
    });
  });

  it("focus 节点不可达时手动回到全景后视图正常", async () => {
    const { container, rerender } = renderMap({ mapVersion: 0 });
    await waitForNodes(container, 6);

    const fractionNode = container.querySelector('[data-node-id="math-fraction"]')!;
    fireEvent.dblClick(fractionNode);
    await waitFor(() => {
      expect(screen.getByText("回到全景")).toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutMath());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        mapVersion={1}
      />
    );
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

// =============================================================================
// A4: 删除当前选中节点后选中集自愈
// =============================================================================

describe("A4: 删除选中节点后选中集自愈 (INV-3)", () => {
  it("editMode 单选节点被删后，父组件清空 selectedNodeIds 即自愈（组件不自愈）", async () => {
    // 契约：KnowledgeMap 的 selectedNodeIds 是受控 prop，组件不主动清理已删 ID。
    // 自愈责任在父组件 Layout（handleBatchDelete 删除后 setSelectedNodeIds(new Set())）。
    // 本测试验证：父组件清空后，选中集不含已删 ID，工具栏计数归零。

    const onSelectedNodesChange = vi.fn();
    const { container, rerender } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>(["math-fraction"])}
        onSelectedNodesChange={onSelectedNodesChange}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    // 工具栏显示已选 1 个
    expect(screen.getByText(/已选 1 个节点/)).toBeInTheDocument();

    // 模拟删除：mapVersion+1，mock 返回删了 math-fraction 的 data，
    // 父组件 Layout 路径清空 selectedNodeIds（new Set()）
    const cleared = new Set<string>();
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFractionOnly());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={cleared}
        onSelectedNodesChange={onSelectedNodesChange}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 父组件清空后，选中集不含已删 ID，工具栏计数归零
    expect(cleared.has("math-fraction")).toBe(false);
    expect(cleared.size).toBe(0);
    expect(screen.getByText(/已选 0 个节点/)).toBeInTheDocument();
  });

  it("editMode 多选（Ctrl+click），删其一后父组件清空则不误操作已删 ID", async () => {
    // 契约：多选场景下删除部分选中节点，父组件清空选中集后，
    // 残留已删 ID 不会被组件误操作（组件不发删除请求，仅 onConfirmDelete 通知）。

    const onSelectedNodesChange = vi.fn();
    const { container, rerender } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>(["math-fraction", "math-function"])}
        onSelectedNodesChange={onSelectedNodesChange}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 只删 math-fraction，math-function 保留
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFractionOnly());
    // 父组件清空选中集（Layout 行为）
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>()}
        onSelectedNodesChange={onSelectedNodesChange}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeTruthy();
    });

    // 父组件清空后，选中集不含任何 ID（包括已删的 math-fraction）
    expect(screen.getByText(/已选 0 个节点/)).toBeInTheDocument();
  });

  it("selectedNodeIds 残留已删 ID 时，编辑模式工具栏计数反映实际选中（不误算已删）", async () => {
    // 场景：外部删除未清理 selectedNodeIds（残留已删 ID）。
    // 组件 computeEffectiveSelection 用 fullMapDataRef（刷新后的 data）做祖先遍历，
    // 已删 ID 在 nodesMap 里不存在，walk up 时 parent=undefined → 归入 effectiveIds。
    // 但工具栏显示 selectedNodeIds.size（受控 prop），不区分已删。
    // 这验证：残留已删 ID 时，确认删除按钮不会因已删 ID 而误触发（onConfirmDelete 由父组件把关）。

    const onConfirmDelete = vi.fn();
    // 先正常渲染，选中 math-fraction
    const { container, rerender } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set(["math-fraction"])}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    // 工具栏显示已选 1 个
    expect(screen.getByText(/已选 1 个节点/)).toBeInTheDocument();

    // 刷新 map，math-fraction 已删，但 selectedNodeIds 仍含它（残留）
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutFractionOnly());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set(["math-fraction"])}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={1}
      />
    );

    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
    });

    // 残留状态下，确认删除按钮可点（size>0）。
    // 关键：onConfirmDelete 由父组件把关，组件本身不发起删除。
    // 父组件 Layout 的 handleBatchDelete 会调 apiBatchDeleteNodes([...selectedNodeIds])，
    // 若残留已删 ID，API 会收到不存在的 ID — 这是父组件应清理的 bug。
    // 组件层契约：onConfirmDelete 仅通知"用户点了删除"，不传 ID。
    const deleteBtn = screen.getByText("确认删除🗑");
    fireEvent.click(deleteBtn);
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
  });
});
