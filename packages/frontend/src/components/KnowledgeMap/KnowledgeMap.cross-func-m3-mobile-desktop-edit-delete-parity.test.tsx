/**
 * 交叉功能测试 M3 — 编辑/删除在移动端（长按菜单）vs 桌面端（快捷键）走同一后端 (守护 INV-9)
 *
 * 风险：两端后端调用分歧。
 * 守护不变式 INV-9（双端 UI 等价）：编辑/删除操作在移动端和桌面端都调同一后端回调。
 * 层级：FE | 优先级：P2
 *
 * 与 M4 的关系：
 *   M4（P1）已覆盖复制/剪切/粘贴的双端等价（copy/cut/paste → clipboard state +
 *   handlePaste → apiCloneNode/apiMoveNode）。M3 聚焦 M4 未覆盖的：编辑（退出编辑模式）
 *   + 删除（批量删除）在移动端 vs 桌面端走同一后端回调。拷贝部分 reference M4 不重复。
 *
 * 探查结论（写测试时已确认，见 KnowledgeMap.tsx + Layout.tsx）：
 *
 * 1. 删除回调 onConfirmDelete:
 *    - 桌面端 Delete 键 (line 1377-1381): onConfirmDeleteRef.current?.()
 *    - 桌面端工具栏「确认删除🗑」按钮 (line 2240-2254): onConfirmDeleteRef.current()
 *    - 移动端长按菜单 (bottom-sheet, line 1818-1975): **无「删除」菜单项**。
 *      移动端删除只能通过工具栏「确认删除🗑」按钮（工具栏在 effectiveEditMode 下
 *      两端共用渲染，line 2146-2263，不区分 isMobile）。
 *    - 移动端 Delete 键无效：keydown listener guard 含 isMobile (line 1331/1374)，
 *      移动端不绑定 keydown，Delete 键不触发。
 *    - 结论：两端删除都走同一 onConfirmDelete 回调，后端调用等价。
 *
 * 2. 编辑模式回调 onExitEditMode:
 *    - editMode 是受控 prop（line 118），父组件 Layout 持有 editMode state
 *      (Layout.tsx line 83)，两端传同一 state (Layout desktop line 895 / mobile line 1098)。
 *    - 退出编辑：工具栏「退出编辑」按钮 (line 2256-2261): onExitEditMode?.()
 *      工具栏在 effectiveEditMode 下两端共用渲染，不区分 isMobile。
 *    - Esc 键退出编辑 (line 1382-1386): onExitEditModeRef.current?.()
 *      但移动端 keydown 不绑定，Esc 在移动端无效。
 *    - 结论：两端退出编辑都走同一 onExitEditMode 回调。进入编辑模式由父组件
 *      Layout 控制（LeftSidebar 的「编辑」按钮 / MobileBottomNav），两端都调
 *      同一 setEditMode，KnowledgeMap 只接收 editMode prop。
 *
 * 3. Layout 双端 prop 等价（Layout.tsx）：
 *    - 桌面 KnowledgeMap (line 887-906): editMode={editMode},
 *      onConfirmDelete={() => setConfirmDeleteOpen(true)},
 *      onExitEditMode={handleExitEditMode}
 *    - 移动 KnowledgeMap (line 1076-1109): 完全相同的 prop（同一 state、同一 handler）。
 *    - 两端后端调用天然等价——同一回调、同一 state。
 *
 * 因此 M3 的正确行为：
 * 1. 桌面端 Delete 键 / 工具栏删除按钮 → onConfirmDelete 被调；移动端工具栏删除按钮
 *    → onConfirmDelete 被调（同一回调）。
 * 2. 移动端 Delete 键无效（keydown 不绑定），不触发 onConfirmDelete——这不是 bug，
 *    是设计：移动端无键盘，删除通过工具栏按钮。
 * 3. 两端工具栏「退出编辑」按钮 → onExitEditMode 被调（同一回调）。
 * 4. 移动端 Esc 键无效（keydown 不绑定），不触发 onExitEditMode——同理设计。
 * 5. 移动端长按菜单无「删除」项——删除走工具栏按钮，两端共用。
 *
 * 测试策略：
 * - 桌面端用 fireEvent.keyDown(document, {key:"Delete"}) 触发快捷键（参考 A7 范式）。
 * - 移动端用 fireEvent(node, createTouchEvent("touchstart")) + vi.advanceTimersByTime
 *   触发长按菜单（参考 M4/KnowledgeMap.test.tsx），验证菜单无「删除」项。
 * - 工具栏按钮两端共用渲染，用 screen.getByText("确认删除🗑") / "退出编辑" 查找。
 * - 关键断言：两端执行删除/退出编辑后，onConfirmDelete / onExitEditMode 被调，
 *   且调用次数、参数 deep equal。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";

// --- Mock API module ---
// KnowledgeMap imports apiMoveNode/apiCloneNode/apiUpdateNodeStatus directly,
// so they must be mocked at module level (same as M4).
const mocks = vi.hoisted(() => {
  return {
    apiGetMap: vi.fn().mockResolvedValue(undefined),
    apiMoveNode: vi.fn().mockResolvedValue({ ok: true }),
    apiCloneNode: vi.fn().mockResolvedValue({ ok: true, id_map: {}, cloned_count: 1, html_count: 0 }),
    apiUpdateNodeStatus: vi.fn().mockResolvedValue({ ok: true }),
  };
});

vi.mock("../../services/api/index.js", () => ({
  apiGetMap: mocks.apiGetMap,
  apiMoveNode: mocks.apiMoveNode,
  apiCloneNode: mocks.apiCloneNode,
  apiUpdateNodeStatus: mocks.apiUpdateNodeStatus,
}));

const mockApiGetMap = mocks.apiGetMap;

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
      "math-function": { id: "math-function", label: "函数", parent: "math", children: [], level: "general", tags: [], status: "mastered", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "need_review", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

// --- Mock SVG layout APIs (copied from M4 / A7) ---

beforeEach(() => {
  localStorage.clear();

  mockApiGetMap.mockReset();
  mockApiGetMap.mockResolvedValue(makeMapData());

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

// --- Helpers ---

const LONG_PRESS_MS = 500; // matches setTimeout value in KnowledgeMap.tsx line 1051

/** Wait for D3 nodes to render (real timers). */
async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

/** Wait for D3 nodes to render (fake timers — flushes microtasks/timers). */
async function waitForNodesWithFakeTimers(container: HTMLElement, minCount: number) {
  await act(async () => {
    await vi.runAllTimersAsync();
  });
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

/** Create a touch-like Event that doesn't crash d3-zoom (per KnowledgeMap.test / M4). */
function createTouchEvent(type: "touchstart" | "touchend" | "touchmove"): Event {
  const event = new Event(type, { bubbles: true });
  Object.defineProperty(event, "touches", { value: [], configurable: true });
  Object.defineProperty(event, "changedTouches", { value: [], configurable: true });
  return event;
}

interface RenderOpts {
  selectedNodeIds?: Set<string>;
  selectedNodeId?: string | null;
  editMode?: boolean;
  onConfirmDelete?: () => void;
  onExitEditMode?: () => void;
  onSelectedNodesChange?: (ids: Set<string>) => void;
}

/** Render KnowledgeMap wrapped in DeviceContext. */
function renderMapWithDevice(device: DeviceType, opts: RenderOpts = {}) {
  const onConfirmDelete = opts.onConfirmDelete ?? vi.fn();
  const onExitEditMode = opts.onExitEditMode ?? vi.fn();
  const onSelectedNodesChange = opts.onSelectedNodesChange ?? vi.fn();
  return {
    onConfirmDelete,
    onExitEditMode,
    onSelectedNodesChange,
    ...render(
      <DeviceContext.Provider value={device}>
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          editMode={opts.editMode ?? true}
          selectedNodeIds={opts.selectedNodeIds ?? new Set<string>()}
          selectedNodeId={opts.selectedNodeId ?? null}
          onSelectedNodesChange={onSelectedNodesChange}
          onConfirmDelete={onConfirmDelete}
          onExitEditMode={onExitEditMode}
        />
      </DeviceContext.Provider>
    ),
  };
}

/** Trigger mobile long-press on a node to open the bottom-sheet context menu. */
async function longPressNode(container: HTMLElement, nodeId: string) {
  const node = container.querySelector(`[data-node-id="${nodeId}"]`);
  if (!node) throw new Error(`node ${nodeId} not found for long-press`);
  fireEvent(node, createTouchEvent("touchstart"));
  act(() => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
  fireEvent(node, createTouchEvent("touchend"));
  await waitFor(() => {
    expect(screen.getByText("设为焦点")).toBeInTheDocument();
  }, { timeout: 3000 });
}

// =============================================================================
// M3: 编辑/删除在移动端（长按菜单）vs 桌面端（快捷键）走同一后端 (INV-9)
// =============================================================================

describe("M3: 编辑/删除在移动端（长按菜单）vs 桌面端（快捷键）走同一后端 (INV-9)", () => {
  // ---------------------------------------------------------------------------
  // 场景 1: 删除双端等价 — 两端都调 onConfirmDelete
  // ---------------------------------------------------------------------------

  it("桌面端 Delete 键 → onConfirmDelete 被调一次", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, onConfirmDelete } = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction", "math-function"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();

    fireEvent.keyDown(document, { key: "Delete" });
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
  });

  it("桌面端工具栏「确认删除🗑」按钮 → onConfirmDelete 被调一次", async () => {
    const { container, onConfirmDelete } = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction", "math-function"]),
    });
    await waitForNodes(container, 6);

    const deleteBtn = screen.getByText("确认删除🗑");
    expect(deleteBtn).not.toBeDisabled();

    fireEvent.click(deleteBtn);
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
  });

  it("移动端工具栏「确认删除🗑」按钮 → onConfirmDelete 被调一次（与桌面端同一回调）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, onConfirmDelete } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction", "math-function"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    // 工具栏在 effectiveEditMode 下两端共用渲染（line 2146-2263，不区分 isMobile）
    expect(screen.getByText(/已选 2 个节点/)).toBeInTheDocument();
    const deleteBtn = screen.getByText("确认删除🗑");
    expect(deleteBtn).not.toBeDisabled();

    fireEvent.click(deleteBtn);
    expect(onConfirmDelete).toHaveBeenCalledTimes(1);
  });

  it("移动端 Delete 键无效 — keydown listener 不绑定（isMobile guard），onConfirmDelete 不被调", async () => {
    // 设计事实（非 bug）：移动端无键盘，keydown listener guard 含 isMobile
    // (KnowledgeMap.tsx line 1331/1374)，Delete 键在移动端不触发。
    // 移动端删除通过工具栏按钮（上一用例已验证）。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, onConfirmDelete } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction", "math-function"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    fireEvent.keyDown(document, { key: "Delete" });
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(onConfirmDelete).not.toHaveBeenCalled();
  });

  it("两端删除回调 deep equal — 同一 onConfirmDelete，无参数差异", async () => {
    // onConfirmDelete 是 () => void，两端调用完全等价（Layout 两端传同一 handler）。
    // 验证：桌面 Delete 键 + 桌面按钮 + 移动按钮，三者调用次数累加，
    // 每次调用参数一致（都是空参数）。
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // --- 桌面端：Delete 键 + 工具栏按钮 ---
    const desktop = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(desktop.container, 6);

    fireEvent.keyDown(document, { key: "Delete" });
    fireEvent.click(screen.getByText("确认删除🗑"));
    expect(desktop.onConfirmDelete).toHaveBeenCalledTimes(2);
    // 两次调用参数都为空（() => void）
    for (const call of desktop.onConfirmDelete.mock.calls) {
      expect(call).toEqual([]);
    }

    desktop.unmount();
    localStorage.clear();

    // --- 移动端：工具栏按钮 ---
    const mobile = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(mobile.container, 6);

    fireEvent.click(screen.getByText("确认删除🗑"));
    expect(mobile.onConfirmDelete).toHaveBeenCalledTimes(1);
    expect(mobile.onConfirmDelete.mock.calls[0]).toEqual([]);

    // 两端每次调用的参数结构一致（都是空参数数组）
    expect(mobile.onConfirmDelete.mock.calls[0]).toEqual(desktop.onConfirmDelete.mock.calls[0]);
  });

  // ---------------------------------------------------------------------------
  // 场景 2: 移动端长按菜单无「删除」项 — 删除走工具栏按钮（两端共用）
  // ---------------------------------------------------------------------------

  it("移动端长按菜单不包含「删除」项 — 删除走工具栏按钮（设计事实，非 bug）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    // 长按节点弹出 bottom-sheet 菜单
    await longPressNode(container, "math-fraction");

    // 菜单包含「设为焦点」「剪切」「复制」「导出子树」「导入子树」「取消」
    // 但**不包含「删除」**——移动端删除通过工具栏「确认删除🗑」按钮
    expect(screen.getByText("设为焦点")).toBeInTheDocument();
    expect(screen.getByText("剪切")).toBeInTheDocument();
    expect(screen.getByText("复制")).toBeInTheDocument();
    expect(screen.getByText("导出子树")).toBeInTheDocument();
    expect(screen.getByText("导入子树")).toBeInTheDocument();
    expect(screen.queryByText("删除")).not.toBeInTheDocument();

    // 工具栏「确认删除🗑」按钮在移动端仍可用（两端共用渲染）
    expect(screen.getByText("确认删除🗑")).toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // 场景 3: 编辑/退出编辑模式双端等价 — 两端都调 onExitEditMode
  // ---------------------------------------------------------------------------

  it("桌面端工具栏「退出编辑」按钮 → onExitEditMode 被调一次", async () => {
    const { container, onExitEditMode } = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodes(container, 6);

    const exitBtn = screen.getByText("退出编辑");
    fireEvent.click(exitBtn);
    expect(onExitEditMode).toHaveBeenCalledTimes(1);
  });

  it("移动端工具栏「退出编辑」按钮 → onExitEditMode 被调一次（与桌面端同一回调）", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, onExitEditMode } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    // 工具栏在 effectiveEditMode 下两端共用渲染
    const exitBtn = screen.getByText("退出编辑");
    fireEvent.click(exitBtn);
    expect(onExitEditMode).toHaveBeenCalledTimes(1);
  });

  it("桌面端 Esc 键 → onExitEditMode 被调（并清空选中集）", async () => {
    // 桌面端 Esc 退出编辑（line 1382-1386）：清空 clipboard + 清空选中集 + onExitEditMode。
    // 这是桌面端独有的快捷键路径，移动端无 keydown 不触发。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, onExitEditMode, onSelectedNodesChange } = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction", "math-function"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onExitEditMode).toHaveBeenCalledTimes(1);
    // Esc 还会清空选中集（组件内自清理，line 1385）
    expect(onSelectedNodesChange).toHaveBeenCalled();
    const lastCall = onSelectedNodesChange.mock.calls.at(-1)?.[0] as Set<string>;
    expect(lastCall.size).toBe(0);
  });

  it("移动端 Esc 键无效 — keydown listener 不绑定，onExitEditMode 不被调", async () => {
    // 设计事实（非 bug）：移动端无键盘，Esc 不触发。退出编辑通过工具栏按钮。
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, onExitEditMode } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(container, 6);

    fireEvent.keyDown(document, { key: "Escape" });
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(onExitEditMode).not.toHaveBeenCalled();
  });

  it("两端退出编辑回调 deep equal — 同一 onExitEditMode，无参数差异", async () => {
    // onExitEditMode 是 () => void，两端调用完全等价。
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // --- 桌面端 ---
    const desktop = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(desktop.container, 6);
    fireEvent.click(screen.getByText("退出编辑"));
    expect(desktop.onExitEditMode).toHaveBeenCalledTimes(1);
    expect(desktop.onExitEditMode.mock.calls[0]).toEqual([]);

    desktop.unmount();
    localStorage.clear();

    // --- 移动端 ---
    const mobile = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["math-fraction"]),
    });
    await waitForNodesWithFakeTimers(mobile.container, 6);
    fireEvent.click(screen.getByText("退出编辑"));
    expect(mobile.onExitEditMode).toHaveBeenCalledTimes(1);
    expect(mobile.onExitEditMode.mock.calls[0]).toEqual([]);

    // 两端调用参数一致
    expect(mobile.onExitEditMode.mock.calls[0]).toEqual(desktop.onExitEditMode.mock.calls[0]);
  });

  // ---------------------------------------------------------------------------
  // 场景 4: 编辑模式是父组件 Layout 控制的受控 prop — 两端传同一 state
  // ---------------------------------------------------------------------------

  it("editMode 是受控 prop — KnowledgeMap 不持有 editMode state，由父组件控制两端一致", async () => {
    // 验证：editMode prop 变化时，工具栏随之显示/隐藏。两端行为一致。
    // 进入编辑模式由父组件 Layout 控制（LeftSidebar「编辑」按钮 / MobileBottomNav），
    // 两端都调同一 setEditMode（Layout.tsx line 83），KnowledgeMap 只接收 editMode prop。
    const { container, rerender } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          editMode={false}
          selectedNodeIds={new Set<string>()}
          onSelectedNodesChange={vi.fn()}
          onConfirmDelete={vi.fn()}
          onExitEditMode={vi.fn()}
        />
      </DeviceContext.Provider>
    );
    await waitForNodes(container, 6);

    // editMode=false → 工具栏不渲染
    expect(screen.queryByText("确认删除🗑")).not.toBeInTheDocument();
    expect(screen.queryByText("退出编辑")).not.toBeInTheDocument();

    // 父组件切换 editMode=true → 工具栏渲染
    rerender(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          editMode={true}
          selectedNodeIds={new Set<string>(["math-fraction"])}
          onSelectedNodesChange={vi.fn()}
          onConfirmDelete={vi.fn()}
          onExitEditMode={vi.fn()}
        />
      </DeviceContext.Provider>
    );
    await waitForNodes(container, 6);
    expect(screen.getByText("确认删除🗑")).toBeInTheDocument();
    expect(screen.getByText("退出编辑")).toBeInTheDocument();

    // 父组件切换 editMode=false → 工具栏再次消失
    rerender(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap
          userId="test-user"
          apiGetMapFn={mockApiGetMap}
          editMode={false}
          selectedNodeIds={new Set<string>()}
          onSelectedNodesChange={vi.fn()}
          onConfirmDelete={vi.fn()}
          onExitEditMode={vi.fn()}
        />
      </DeviceContext.Provider>
    );
    await waitForNodes(container, 6);
    expect(screen.queryByText("确认删除🗑")).not.toBeInTheDocument();
    expect(screen.queryByText("退出编辑")).not.toBeInTheDocument();
  });

  // ---------------------------------------------------------------------------
  // 场景 5: 删除边界 — 两端 guard 一致（空选/root 不可删）
  // ---------------------------------------------------------------------------

  it("两端删除按钮在选中集含 root 时禁用 — guard 一致", async () => {
    // 桌面端「确认删除🗑」按钮 disabled 条件 (line 2245):
    //   size===0 || has("root")
    // 移动端同一按钮同一 guard（两端共用渲染）。
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const desktop = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["root", "math-fraction"]),
    });
    await waitForNodesWithFakeTimers(desktop.container, 6);
    expect(screen.getByText("确认删除🗑")).toBeDisabled();

    desktop.unmount();
    localStorage.clear();

    const mobile = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["root", "math-fraction"]),
    });
    await waitForNodesWithFakeTimers(mobile.container, 6);
    expect(screen.getByText("确认删除🗑")).toBeDisabled();
  });

  it("两端删除按钮在空选时禁用 — guard 一致", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    const desktop = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set<string>(),
    });
    await waitForNodesWithFakeTimers(desktop.container, 6);
    expect(screen.getByText("确认删除🗑")).toBeDisabled();
    // 桌面端 Delete 键也被 guard 拦截（line 1379: size===0 → return）
    const desktopDelete = desktop.onConfirmDelete;
    fireEvent.keyDown(document, { key: "Delete" });
    expect(desktopDelete).not.toHaveBeenCalled();

    desktop.unmount();
    localStorage.clear();

    const mobile = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set<string>(),
    });
    await waitForNodesWithFakeTimers(mobile.container, 6);
    expect(screen.getByText("确认删除🗑")).toBeDisabled();
  });
});
