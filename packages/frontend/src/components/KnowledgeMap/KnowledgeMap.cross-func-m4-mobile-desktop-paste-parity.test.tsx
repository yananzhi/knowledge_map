/**
 * 交叉功能测试 M4 — 移动端无 Ctrl+C/V，复制粘贴路径是否等价 (守护 INV-9)
 *
 * 背景：
 * 桌面端通过 Ctrl+C/V/X 快捷键触发复制/剪切/粘贴；移动端无键盘，通过长按节点
 * 弹出 bottom-sheet context menu，从菜单选"复制"/"剪切"/"粘贴"。两端 UI 入口
 * 不同，但都应操作同一份 clipboard state（KnowledgeMap.tsx line 330）并调用同一
 * 个 handlePaste（line 527），最终落到同一 apiCloneNode / apiMoveNode。
 *
 * 守护的不变式 INV-9（双端 UI 等价：共用组件在移动端/桌面端行为一致）：
 * - 两端设置 clipboard state 的语义相同（mode + nodeIds，经 computeEffectiveSelection 处理）
 * - 两端粘贴调用同一 handlePaste → 同一 apiCloneNode/apiMoveNode，参数 deep equal
 * - canPaste 循环/自身检测在两端一致生效
 *
 * 探查结论（写测试时已确认）：
 * - 桌面 keydown listener (line 1330-1370) 仅在 `!readOnly && !isMobile && effectiveEditMode`
 *   时绑定（line 1331 guard 含 isMobile）。移动端不绑定 keydown，只能走 context menu。
 * - 移动端 long-press (line 1048-1065) 触发 setContextMenu({ isBottomSheet: true })。
 * - bottom-sheet 菜单的"剪切"/"复制"项 (line 1857-1891) 与桌面 popup 菜单 (line 2005-2033)
 *   调用完全相同的逻辑：computeEffectiveSelection → setClipboard。
 * - 两端"粘贴"项 (line 1893-1909 / 2035-2048) 都调 canPaste + handlePaste。
 * - handlePaste (line 527) 与 isMobile 无关：copy 调 apiCloneNode，cut 调 apiMoveNode。
 *
 * 因此 M4 的正确行为：
 * 1. 桌面 Ctrl+C 复制节点 → clipboard={mode:"copy",nodeIds:[...]}；Ctrl+V 粘贴 → apiCloneNode 被调用。
 * 2. 移动长按菜单"复制" → clipboard 同上；"粘贴" → apiCloneNode 被调用，参数与桌面一致。
 * 3. cut 路径同理：桌面 Ctrl+X 与移动"剪切"都调 apiMoveNode，参数 deep equal。
 * 4. canPaste 在两端一致：不能粘到自身/后代（循环检测）。
 *
 * 测试策略：
 * - 桌面端用 fireEvent.keyDown(document, {key, ctrlKey}) 触发快捷键（参考 A6 范式）。
 * - 移动端用 fireEvent(node, createTouchEvent("touchstart")) + vi.advanceTimersByTime
 *   触发长按菜单（参考 KnowledgeMap.test.tsx mobile interactions），再点菜单项。
 * - 由于 clipboard 是内部 state 无法直接断言，通过后续粘贴行为（apiCloneNode/apiMoveNode
 *   是否被调用、参数是什么）来间接验证 clipboard state 的等价性。
 * - 关键断言：两端执行"复制 X → 粘贴到 Y"后，apiCloneNode 收到 deep equal 的参数。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";

// --- Mock API module ---
// apiMoveNode / apiCloneNode / apiUpdateNodeStatus are imported directly by
// KnowledgeMap (not via prop override), so they must be mocked at module level.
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
const mockApiMoveNode = mocks.apiMoveNode;
const mockApiCloneNode = mocks.apiCloneNode;
const mockApiUpdateNodeStatus = mocks.apiUpdateNodeStatus;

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
      math: { id: "math", label: "数学", parent: "root", children: ["math-fraction"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "math-fraction": { id: "math-fraction", label: "分数", parent: "math", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "need_review", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

/** After copy-paste: english cloned under math as "english-clone". */
function makeMapDataWithCloneUnderMath(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes.math = { ...nodes.math, children: [...nodes.math.children, "english-clone"] };
  nodes["english-clone"] = {
    id: "english-clone",
    label: "英语",
    parent: "math",
    children: [],
    level: "general",
    tags: [],
    status: "need_review",
    relations: [],
    node_type: "knowledge",
    html_files: [],
    has_html: false,
    guidance: null,
    _version: 1,
  };
  return { ...full, nodes };
}

/** After cut-paste: en-words moved from english to math. */
function makeMapDataWithWordsMovedToMath(): FullMapData {
  const full = makeMapData();
  const nodes = { ...full.nodes };
  nodes["en-words"] = { ...nodes["en-words"], parent: "math" };
  nodes.english = { ...nodes.english, children: [] };
  nodes.math = { ...nodes.math, children: [...nodes.math.children, "en-words"] };
  return { ...full, nodes };
}

// --- Mock SVG layout APIs (copied from A6 + KnowledgeMap.test) ---

beforeEach(() => {
  localStorage.clear();

  mockApiGetMap.mockReset();
  mockApiGetMap.mockResolvedValue(makeMapData());
  mockApiMoveNode.mockReset();
  mockApiMoveNode.mockResolvedValue({ ok: true });
  mockApiCloneNode.mockReset();
  mockApiCloneNode.mockResolvedValue({
    ok: true,
    id_map: { english: "english-clone" },
    cloned_count: 1,
    html_count: 0,
  });
  mockApiUpdateNodeStatus.mockReset();
  mockApiUpdateNodeStatus.mockResolvedValue({ ok: true });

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

/** Create a touch-like Event that doesn't crash d3-zoom (per KnowledgeMap.test). */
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
}

/** Render KnowledgeMap wrapped in DeviceContext (desktop default). */
function renderMapWithDevice(device: DeviceType, opts: RenderOpts = {}) {
  return render(
    <DeviceContext.Provider value={device}>
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mockApiGetMap}
        editMode={opts.editMode ?? true}
        selectedNodeIds={opts.selectedNodeIds ?? new Set<string>()}
        selectedNodeId={opts.selectedNodeId ?? null}
        onSelectedNodesChange={vi.fn()}
      />
    </DeviceContext.Provider>
  );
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

/** Click a context-menu item by its visible text. */
function clickMenuItem(text: string) {
  const item = screen.getByText(text);
  fireEvent.click(item);
}

// =============================================================================
// M4: 移动端长按菜单复制粘贴 ≡ 桌面端快捷键复制粘贴 (INV-9)
// =============================================================================

describe("M4: 移动端长按菜单复制粘贴 ≡ 桌面端快捷键复制粘贴 (INV-9)", () => {
  // -------------------------------------------------------------------------
  // 场景 1+2: 桌面 Ctrl+C/V 与移动长按菜单"复制"/"粘贴"都调 apiCloneNode
  // -------------------------------------------------------------------------

  it("桌面端 Ctrl+C 复制 + Ctrl+V 粘贴 — apiCloneNode 被调用，参数正确", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, rerender } = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
      selectedNodeId: "math",
    });
    await waitForNodesWithFakeTimers(container, 4);

    // Ctrl+C 复制 english (selectedNodeIds=["english"])
    fireEvent.keyDown(document, { key: "c", ctrlKey: true });

    // Ctrl+V 粘贴到 math (selectedNodeId="math")
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalledWith("test-user", "english", "math");
    });
  });

  it("移动端长按菜单 复制 + 粘贴 — apiCloneNode 被调用，参数与桌面端一致", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container, rerender } = renderMapWithDevice("mobile", {
      editMode: true,
      // 预选 english 作为复制源（edit-mode 选中态由父组件管理）
      selectedNodeIds: new Set(["english"]),
    });
    await waitForNodesWithFakeTimers(container, 4);

    // 1. 长按 english（源节点）→ 弹 bottom-sheet → 点"复制"
    //    注意：菜单项的"复制"用 computeEffectiveSelection(selectedNodeIds) 取源，
    //    不依赖长按的节点是哪个。这里长按 english 只是为了打开菜单。
    await longPressNode(container, "english");
    clickMenuItem("复制");
    // 菜单关闭
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    // 2. 长按 math（目标节点）→ 弹 bottom-sheet → 点"粘贴"
    //    需要把 selectedNodeId 设为 math 以便 canPaste/handlePaste 取目标。
    //    但移动端 handlePaste 直接用 contextMenu.nodeId，不依赖 selectedNodeId
    //    (line 1893-1898: handlePaste(contextMenu.nodeId))。
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    await longPressNode(container, "math");
    clickMenuItem("粘贴");

    // 3. 断言：apiCloneNode 被调用，参数与桌面端一致 (userId, source, target)
    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalledWith("test-user", "english", "math");
    });
  });

  it("两端 copy 粘贴参数 deep equal — 同一 userId / source / target", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // --- 桌面端 ---
    const desktopResult = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
      selectedNodeId: "math",
    });
    await waitForNodesWithFakeTimers(desktopResult.container, 4);

    fireEvent.keyDown(document, { key: "c", ctrlKey: true });
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalled();
    });
    const desktopCall = mockApiCloneNode.mock.calls[mockApiCloneNode.mock.calls.length - 1];

    desktopResult.unmount();
    localStorage.clear();
    mockApiCloneNode.mockClear();
    mockApiGetMap.mockReset();
    mockApiGetMap.mockResolvedValue(makeMapData());

    // --- 移动端 ---
    const mobileResult = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
    });
    await waitForNodesWithFakeTimers(mobileResult.container, 4);

    await longPressNode(mobileResult.container, "english");
    clickMenuItem("复制");
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithCloneUnderMath());
    await longPressNode(mobileResult.container, "math");
    clickMenuItem("粘贴");

    await waitFor(() => {
      expect(mockApiCloneNode).toHaveBeenCalled();
    });
    const mobileCall = mockApiCloneNode.mock.calls[mockApiCloneNode.mock.calls.length - 1];

    // deep equal — 两端产生完全相同的 API 调用
    expect(mobileCall).toEqual(desktopCall);
  });

  // -------------------------------------------------------------------------
  // 场景 4: cut 路径等价 — Ctrl+X vs 菜单"剪切"，都调 apiMoveNode
  // -------------------------------------------------------------------------

  it("桌面端 Ctrl+X 剪切 + Ctrl+V 粘贴 — apiMoveNode 被调用", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["en-words"]),
      selectedNodeId: "math",
    });
    await waitForNodesWithFakeTimers(container, 4);

    fireEvent.keyDown(document, { key: "x", ctrlKey: true });
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithWordsMovedToMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await waitFor(() => {
      expect(mockApiMoveNode).toHaveBeenCalledWith("test-user", "en-words", "math");
    });
  });

  it("移动端长按菜单 剪切 + 粘贴 — apiMoveNode 被调用，参数与桌面端一致", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["en-words"]),
    });
    await waitForNodesWithFakeTimers(container, 4);

    // 长按 en-words → 菜单"剪切"
    await longPressNode(container, "en-words");
    clickMenuItem("剪切");
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    // 长按 math → 菜单"粘贴"
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithWordsMovedToMath());
    await longPressNode(container, "math");
    clickMenuItem("粘贴");

    await waitFor(() => {
      expect(mockApiMoveNode).toHaveBeenCalledWith("test-user", "en-words", "math");
    });
  });

  it("两端 cut 粘贴参数 deep equal — 同一 userId / source / target", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // --- 桌面端 ---
    const desktopResult = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["en-words"]),
      selectedNodeId: "math",
    });
    await waitForNodesWithFakeTimers(desktopResult.container, 4);

    fireEvent.keyDown(document, { key: "x", ctrlKey: true });
    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithWordsMovedToMath());
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await waitFor(() => {
      expect(mockApiMoveNode).toHaveBeenCalled();
    });
    const desktopCall = mockApiMoveNode.mock.calls[mockApiMoveNode.mock.calls.length - 1];

    desktopResult.unmount();
    localStorage.clear();
    mockApiMoveNode.mockClear();
    mockApiGetMap.mockReset();
    mockApiGetMap.mockResolvedValue(makeMapData());

    // --- 移动端 ---
    const mobileResult = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["en-words"]),
    });
    await waitForNodesWithFakeTimers(mobileResult.container, 4);

    await longPressNode(mobileResult.container, "en-words");
    clickMenuItem("剪切");
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    mockApiGetMap.mockResolvedValueOnce(makeMapDataWithWordsMovedToMath());
    await longPressNode(mobileResult.container, "math");
    clickMenuItem("粘贴");

    await waitFor(() => {
      expect(mockApiMoveNode).toHaveBeenCalled();
    });
    const mobileCall = mockApiMoveNode.mock.calls[mockApiMoveNode.mock.calls.length - 1];

    expect(mobileCall).toEqual(desktopCall);
  });

  // -------------------------------------------------------------------------
  // 场景 5: canPaste 一致 — 两端都不能粘到自身/后代（循环检测）
  // -------------------------------------------------------------------------

  it("桌面端 Ctrl+V 粘贴到自身 — canPaste 拒绝，apiCloneNode 不被调用", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("desktop", {
      editMode: true,
      // 选中 english 作为源，selectedNodeId 也是 english → 粘贴到自身
      selectedNodeIds: new Set(["english"]),
      selectedNodeId: "english",
    });
    await waitForNodesWithFakeTimers(container, 4);

    fireEvent.keyDown(document, { key: "c", ctrlKey: true });
    // canPaste(target=english, clipboard={copy,[english]}) → target===source → false
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    // 给可能的异步一个窗口，然后断言未被调用
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(mockApiCloneNode).not.toHaveBeenCalled();
  });

  it("移动端长按菜单 粘贴到自身 — canPaste 拒绝，apiCloneNode 不被调用", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
    });
    await waitForNodesWithFakeTimers(container, 4);

    // 复制 english
    await longPressNode(container, "english");
    clickMenuItem("复制");
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    // 长按 english（自身）→ bottom-sheet 不应出现"粘贴"项（canPaste 拒绝）
    await longPressNode(container, "english");
    // "粘贴"项的条件 (line 1893): canPaste(contextMenu.nodeId, clipboard, nodesMap)
    // target=english, source=english → canPaste=false → "粘贴"不渲染
    expect(screen.queryByText("粘贴")).not.toBeInTheDocument();
    // 清理菜单
    clickMenuItem("取消");

    await act(async () => { await vi.runAllTimersAsync(); });
    expect(mockApiCloneNode).not.toHaveBeenCalled();
  });

  it("两端粘贴到源的后代 — canPaste 循环检测一致拒绝", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });

    // --- 桌面端：复制 english，粘贴到 english 的后代 en-words ---
    // canPaste: 从 target=en-words 往上走，遇到 english(source) → 拒绝
    const desktopResult = renderMapWithDevice("desktop", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
      selectedNodeId: "en-words",
    });
    await waitForNodesWithFakeTimers(desktopResult.container, 4);

    fireEvent.keyDown(document, { key: "c", ctrlKey: true });
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });
    await act(async () => { await vi.runAllTimersAsync(); });
    expect(mockApiCloneNode).not.toHaveBeenCalled();

    desktopResult.unmount();
    localStorage.clear();
    mockApiCloneNode.mockClear();
    mockApiGetMap.mockReset();
    mockApiGetMap.mockResolvedValue(makeMapData());

    // --- 移动端：复制 english，长按 en-words（后代）→ 菜单不应有"粘贴" ---
    const mobileResult = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
    });
    await waitForNodesWithFakeTimers(mobileResult.container, 4);

    await longPressNode(mobileResult.container, "english");
    clickMenuItem("复制");
    await waitFor(() => {
      expect(screen.queryByText("设为焦点")).not.toBeInTheDocument();
    });

    await longPressNode(mobileResult.container, "en-words");
    // en-words 是 english 的后代 → canPaste 拒绝 → "粘贴"不渲染
    expect(screen.queryByText("粘贴")).not.toBeInTheDocument();

    await act(async () => { await vi.runAllTimersAsync(); });
    expect(mockApiCloneNode).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 补充：移动端不绑定 keydown listener — Ctrl+C/V 在移动端无效
  // -------------------------------------------------------------------------

  it("移动端 Ctrl+C/V 无效 — keydown listener 不绑定（isMobile guard），apiCloneNode 不被调用", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("mobile", {
      editMode: true,
      selectedNodeIds: new Set(["english"]),
      selectedNodeId: "math",
    });
    await waitForNodesWithFakeTimers(container, 4);

    // 桌面快捷键在移动端不应生效（line 1331: isMobile 在 guard 中，listener 不绑定）
    fireEvent.keyDown(document, { key: "c", ctrlKey: true });
    fireEvent.keyDown(document, { key: "v", ctrlKey: true });

    await act(async () => { await vi.runAllTimersAsync(); });
    expect(mockApiCloneNode).not.toHaveBeenCalled();
  });
});
