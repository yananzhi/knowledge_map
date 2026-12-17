/**
 * 交叉功能测试 A7 — 框选删除后，框选状态清理 (守护 INV-3)
 *
 * 风险：残留框选高亮。
 * 守护不变式 INV-3：视图状态指向有效节点——框选集合删除后应清空，不残留已删 ID。
 * 层级：FE | 优先级：P2
 *
 * 探查结论（写测试时已确认，见 KnowledgeMap.tsx）：
 * - selectedNodeIds 是受控 prop（line 119），父组件 Layout 管理。组件不持有它的本地副本。
 * - 框选（rubber-band lasso，line 1620+）在 editMode 桌面端，拖拽 SVG 背框选中节点，
 *   通过 onSelectedNodesChangeRef.current?.(next) 通知父组件（与 Ctrl+click / Shift+click
 *   多选同一路径，line 1009）。
 * - 删除触发：Delete 键（line 1377-1381）或「确认删除🗑」按钮（line 2240-2244），
 *   均调用 onConfirmDeleteRef.current?.() 通知父组件——组件本身不发删除请求、
 *   不清空选中集。
 * - 删除后清空选中集的责任在父组件 Layout：handleBatchDelete 删除后调
 *   setSelectedNodeIds(new Set())（与 A4 结论一致）。
 * - 组件内部会在三处调 onSelectedNodesChange(new Set()) 清空：paste 后（line 572）、
 *   Esc 退出编辑（line 1385）、点击空白区（line 1632）—— 但删除路径不在其列。
 *
 * 因此 A7 的正确行为（与 A4 一致，非组件 bug）：
 * 1. 框选多节点 → selectedNodeIds 含选中节点（受控 prop，父组件持有）。
 * 2. 用户点删除 → 组件通过 onConfirmDelete 通知父组件（不自行清空，不自行删数据）。
 * 3. 父组件 Layout 执行批量删除 + 清空 selectedNodeIds（new Set()）。
 * 4. 清空后，选中集不含已删 ID，工具栏计数归零，视图正常渲染剩余节点。
 *
 * 框选的 rubber-band 鼠标拖拽在 jsdom 下难以精确模拟（d3-zoom mousedowned 会读
 * event.view.document.documentElement，jsdom 的 window 内部槽位常为 null，触发无关异常，
 * 见 KnowledgeMap.test.tsx line 1548-1553 的说明）。因此本测试直接通过 selectedNodeIds
 * prop 预设框选集合（模拟"框选已完成"的状态），再触发删除，断言清理契约。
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

/** 模拟批量删除 math-fraction + math-function 后的 map data：
 *  math 的 children 清空，两个子节点从 nodes 移除。 */
function makeMapDataWithoutSelected(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  delete nodes["math-fraction"];
  delete nodes["math-function"];
  nodes.math = { ...nodes.math, children: [] };
  return { ...full, nodes };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

// Mock SVG layout APIs that jsdom doesn't support (copied from A4 self-heal test)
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

// =============================================================================
// A7: 框选删除后，框选状态清理 (INV-3)
// =============================================================================

describe("A7: 框选删除后，框选状态清理 (INV-3)", () => {
  it("框选多节点 → 点确认删除 → 组件通过 onConfirmDelete 通知父组件（不自行清空）", async () => {
    // 契约：selectedNodeIds 是受控 prop。框选完成后父组件持有选中集。
    // 用户点「确认删除🗑」时，组件仅调 onConfirmDelete 通知父组件，
    // 不自行发删除请求、不自行清空 selectedNodeIds（清空是 Layout 的职责）。
    // 本测试验证组件的"通知"契约：onConfirmDelete 被调用一次。

    const onConfirmDelete = vi.fn();
    const onSelectedNodesChange = vi.fn();
    const { container } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        // 模拟"框选已完成"：selectedNodeIds 含两个节点
        selectedNodeIds={new Set<string>(["math-fraction", "math-function"])}
        onSelectedNodesChange={onSelectedNodesChange}
        onConfirmDelete={onConfirmDelete}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    // 工具栏反映已框选 2 个节点
    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 「确认删除🗑」按钮可用（非 disabled）
    const deleteBtn = screen.getByText("确认删除🗑");
    expect(deleteBtn).not.toBeDisabled();

    // 点击删除
    fireEvent.click(deleteBtn);

    // 组件通过 onConfirmDelete 通知父组件一次 —— 这是组件的删除契约
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
    // 组件不自行清空选中集（清空是父组件 Layout 的职责，见下一用例）
    // onSelectedNodesChange 在本次删除点击中不应被调用来清空
    expect(onSelectedNodesChange).not.toHaveBeenCalled();
  });

  it("框选多节点 → Delete 键 → 组件通过 onConfirmDelete 通知父组件", async () => {
    // 同上契约，但删除触发路径是 Delete 键（KnowledgeMap.tsx line 1377-1381）。
    const onConfirmDelete = vi.fn();
    const { container } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>(["math-fraction", "math-function"])}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 按 Delete 键触发删除通知
    fireEvent.keyDown(document, { key: "Delete" });
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
  });

  it("父组件清空 selectedNodeIds 后，选中集不含已删 ID，工具栏计数归零", async () => {
    // 完整契约验证：框选 → 删除 → 父组件清空 → 视图状态自愈。
    // 模拟父组件 Layout 的 handleBatchDelete 行为：
    //   1. mapVersion+1 触发 loadData 重建（返回删除后的 map data）
    //   2. setSelectedNodeIds(new Set()) 清空选中集
    const onConfirmDelete = vi.fn();
    const cleared = new Set<string>();
    const { container, rerender } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>(["math-fraction", "math-function"])}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 用户点删除 → 组件通知父组件
    fireEvent.click(screen.getByText("确认删除🗑"));
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);

    // 父组件执行删除 + 清空选中集 + 刷新 map
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithoutSelected());
    rerender(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={cleared}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={1}
      />
    );

    // 已删节点从视图消失
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math-fraction"]')).toBeNull();
      expect(container.querySelector('[data-node-id="math-function"]')).toBeNull();
    });

    // 选中集不含已删 ID（父组件已清空）
    expect(cleared.has("math-fraction")).toBe(false);
    expect(cleared.has("math-function")).toBe(false);
    expect(cleared.size).toBe(0);

    // 工具栏计数归零
    expect(screen.getByText(/已选 0 个节点/)).toBeInTheDocument();

    // 视图不崩：剩余节点正常渲染
    expect(container.querySelector('[data-node-id="math"]')).toBeTruthy();
    expect(container.querySelector('[data-node-id="english"]')).toBeTruthy();
  });

  it("框选含 root 时，确认删除按钮禁用，不触发 onConfirmDelete", async () => {
    // 边界：root 不可删。框选集合若含 root（理论上 UI 不允许选 root，但受控 prop
    // 可能被外部误设），删除按钮应禁用，Delete 键路径也应拦截（line 1379）。
    const onConfirmDelete = vi.fn();
    const { container } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>(["root", "math-fraction"])}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    // 「确认删除🗑」按钮 disabled（含 root）
    const deleteBtn = screen.getByText("确认删除🗑");
    expect(deleteBtn).toBeDisabled();

    // 点击 disabled 按钮不应触发 onConfirmDelete（按钮 onClick 内 line 2242 提前 return）
    fireEvent.click(deleteBtn);
    expect(onConfirmDelete).not.toHaveBeenCalled();

    // Delete 键路径也拦截（line 1379: currentSelected.has("root") → return）
    fireEvent.keyDown(document, { key: "Delete" });
    expect(onConfirmDelete).not.toHaveBeenCalled();
  });

  it("框选为空时，确认删除按钮禁用，Delete 键不触发删除", async () => {
    // 边界：未框选任何节点时，删除入口应不可用。
    const onConfirmDelete = vi.fn();
    const { container } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>()}
        onSelectedNodesChange={vi.fn()}
        onConfirmDelete={onConfirmDelete}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    expect(screen.getByText(/已选 0 个节点/)).toBeInTheDocument();

    const deleteBtn = screen.getByText("确认删除🗑");
    expect(deleteBtn).toBeDisabled();

    fireEvent.click(deleteBtn);
    expect(onConfirmDelete).not.toHaveBeenCalled();

    // Delete 键路径：size===0 → return（line 1379）
    fireEvent.keyDown(document, { key: "Delete" });
    expect(onConfirmDelete).not.toHaveBeenCalled();
  });

  it("Esc 退出编辑时清空选中集（组件内自清理路径）", async () => {
    // 对照：删除路径组件不清空（父组件职责），但 Esc 退出编辑路径组件会主动清空
    // （line 1385）。验证这条自清理路径工作正常，作为"组件能调 onSelectedNodesChange 清空"
    // 的正向证据——排除"组件清空调用本身坏了"的可能。
    const onSelectedNodesChange = vi.fn();
    const { container } = render(
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={true}
        selectedNodeIds={new Set<string>(["math-fraction", "math-function"])}
        onSelectedNodesChange={onSelectedNodesChange}
        onConfirmDelete={vi.fn()}
        mapVersion={0}
      />
    );
    await waitForNodes(container, 6);

    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    // 按 Esc 退出编辑 → 组件主动清空选中集
    fireEvent.keyDown(document, { key: "Escape" });

    // onSelectedNodesChange 被调用清空（new Set(), size 0）
    expect(onSelectedNodesChange).toHaveBeenCalled();
    const lastCall = onSelectedNodesChange.mock.calls.at(-1)?.[0] as Set<string>;
    expect(lastCall.size).toBe(0);
  });
});
