/**
 * DepCanvas.test.tsx — 画布交互测试。
 *
 * 回归目标（2026-09-30 实测故障）：节点 <g> 的 onMouseUp 里无条件
 * stopPropagation，把原生 mouseup 也拦了，window 上的拖拽结束监听永远
 * 收不到，格子松开后还跟着鼠标跑。另覆盖 Alt+拖复制、双击改名、缩放按钮。
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { useState } from "react";
import { DepCanvas } from "./DepCanvas.js";
import { layoutColumnPositions } from "./edge-routing.js";
import type { DependencyGraph } from "../../services/api/dependency-graph.js";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (k: string) => k,
    i18n: { language: "zh-CN" },
  }),
}));

// jsdom 缺 SVG 几何实现（KnowledgeMap.test.tsx 同款垫片），d3-zoom 需要它们。
beforeEach(() => {
  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: 800, height: 600, top: 0, right: 800, bottom: 600, left: 0,
  });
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
});

const GRAPH: DependencyGraph = {
  version: 1,
  nodes: [
    { id: "a", name: "节点A", type: "concept" },
    { id: "b", name: "节点B", type: "concept" },
  ],
  edges: [],
};

interface Handlers {
  onSelect: ReturnType<typeof vi.fn>;
  onCreateEdge: ReturnType<typeof vi.fn>;
  onSetType: ReturnType<typeof vi.fn>;
  onMoveNode: ReturnType<typeof vi.fn>;
  onDuplicateNode: ReturnType<typeof vi.fn>;
  onMoveStart: ReturnType<typeof vi.fn>;
  onRenameNode: ReturnType<typeof vi.fn>;
  onDeleteEdge: ReturnType<typeof vi.fn>;
}

function setup(graph: DependencyGraph = GRAPH) {
  const handlers: Handlers = {
    onSelect: vi.fn(),
    onCreateEdge: vi.fn(() => null),
    onSetType: vi.fn(),
    onMoveNode: vi.fn(),
    onDuplicateNode: vi.fn(() => null),
    onMoveStart: vi.fn(),
    onRenameNode: vi.fn(),
    onDeleteEdge: vi.fn(),
  };
  render(<Harness graph={graph} handlers={handlers} />);
  return handlers;
}

/** 受控组件的测试外壳：selectedId 需要真的回写，否则聚焦按钮永远不出现。 */
function Harness({ graph, handlers }: { graph: DependencyGraph; handlers: Handlers }) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  return (
    <DepCanvas
      graph={graph}
      selectedId={selectedId}
      onSelect={(id) => { handlers.onSelect(id); setSelectedId(id); }}
      onCreateEdge={handlers.onCreateEdge}
      onSetType={handlers.onSetType}
      onDuplicateNode={handlers.onDuplicateNode}
      onRenameNode={handlers.onRenameNode}
      onDeleteEdge={handlers.onDeleteEdge}
      overrides={{}}
      onMoveNode={handlers.onMoveNode}
      onMoveStart={handlers.onMoveStart}
    />
  );
}

/** jsdom 里 getBoundingClientRect 全 0，client 坐标即 SVG 坐标。 */
function moveOnWindow(x: number, y: number) {
  act(() => {
    window.dispatchEvent(new window.MouseEvent("mousemove", { bubbles: true, clientX: x, clientY: y }));
  });
}

function upOnWindow() {
  act(() => {
    window.dispatchEvent(new window.MouseEvent("mouseup", { bubbles: true }));
  });
}

/** 双击节点名字（<text>）——真实用户点的是文字，走冒泡到 <g>。 */
function dblClickName(name: string) {
  fireEvent.doubleClick(screen.getByText(name));
}

/**
 * 取某节点在自动布局里的世界坐标。
 * 从真实布局函数推导（而不是硬编码 20/30），布局常量调整时测试不用跟着改。
 */
function layoutPosOf(id: string, nodes: DependencyGraph["nodes"] = GRAPH.nodes): { x: number; y: number } {
  return layoutColumnPositions(nodes, []).pos.get(id)!;
}

describe("DepCanvas 节点拖拽", () => {
  it("拖动后 onMoveNode 被调用，且在节点上 mouseup 后拖拽结束", () => {
    const h = setup();
    // 在 a 身上按下左键；坐标为「相对 a 起点 + 位移」，与布局常量解耦
    const nodeA = screen.getByTestId("dep-node-a");
    const start = layoutPosOf("a");
    fireEvent.mouseDown(nodeA, { button: 0, clientX: start.x + 80, clientY: start.y + 20 });
    moveOnWindow(start.x + 180, start.y + 120);
    expect(h.onMoveNode).toHaveBeenCalledWith("a", { x: start.x + 100, y: start.y + 100 });

    // 回归断言：在节点身上松开也必须结束拖拽，之后再移动不再跟随。
    const callsAfterDrag = h.onMoveNode.mock.calls.length;
    fireEvent.mouseUp(nodeA, { button: 0, clientX: start.x + 180, clientY: start.y + 120 });
    moveOnWindow(start.x + 280, start.y + 280);
    expect(h.onMoveNode.mock.calls.length).toBe(callsAfterDrag);
  });

  it("空白处 mouseup 同样结束拖拽", () => {
    const h = setup();
    const nodeA = screen.getByTestId("dep-node-a");
    const start = layoutPosOf("a");
    fireEvent.mouseDown(nodeA, { button: 0, clientX: start.x + 80, clientY: start.y + 20 });
    moveOnWindow(start.x + 180, start.y + 120);
    expect(h.onMoveNode).toHaveBeenCalled();
    const callsAfterDrag = h.onMoveNode.mock.calls.length;
    upOnWindow();
    moveOnWindow(start.x + 280, start.y + 280);
    expect(h.onMoveNode.mock.calls.length).toBe(callsAfterDrag);
  });

  it("小位移点击仍触发选中（不被拖拽抑制吞掉）", () => {
    const h = setup();
    const nodeA = screen.getByTestId("dep-node-a");
    fireEvent.mouseDown(nodeA, { button: 0, clientX: 100, clientY: 50 });
    fireEvent.mouseUp(nodeA, { button: 0, clientX: 101, clientY: 51 });
    fireEvent.click(nodeA);
    expect(h.onSelect).toHaveBeenCalledWith("a");
    expect(h.onMoveNode).not.toHaveBeenCalled();
  });

  it("拖动后紧跟的 click 不触发选中", () => {
    const h = setup();
    const nodeA = screen.getByTestId("dep-node-a");
    fireEvent.mouseDown(nodeA, { button: 0, clientX: 100, clientY: 50 });
    moveOnWindow(200, 150);
    fireEvent.mouseUp(nodeA, { button: 0, clientX: 200, clientY: 150 });
    fireEvent.click(nodeA);
    expect(h.onSelect).not.toHaveBeenCalled();
  });
});

describe("DepCanvas Alt+拖拽复制", () => {
  it("按住 Alt 拖过阈值：复制并拖的是副本，原节点不动", () => {
    const h = setup();
    h.onDuplicateNode.mockReturnValue("a-copy");
    const nodeA = screen.getByTestId("dep-node-a");
    const start = layoutPosOf("a");
    fireEvent.mouseDown(nodeA, { button: 0, altKey: true, clientX: start.x + 80, clientY: start.y + 20 });
    moveOnWindow(start.x + 180, start.y + 120);
    expect(h.onDuplicateNode).toHaveBeenCalledWith("a");
    // 副本先落在原处，再跟随光标
    expect(h.onMoveNode).toHaveBeenCalledWith("a-copy", { x: start.x, y: start.y });
    expect(h.onMoveNode).toHaveBeenCalledWith("a-copy", { x: start.x + 100, y: start.y + 100 });
    expect(h.onSelect).toHaveBeenCalledWith("a-copy");
    upOnWindow();
  });

  it("Alt+点击（无位移）不复制", () => {
    const h = setup();
    const nodeA = screen.getByTestId("dep-node-a");
    fireEvent.mouseDown(nodeA, { button: 0, altKey: true, clientX: 100, clientY: 50 });
    fireEvent.mouseUp(nodeA, { button: 0, clientX: 100, clientY: 50 });
    fireEvent.click(nodeA);
    expect(h.onDuplicateNode).not.toHaveBeenCalled();
    expect(h.onSelect).toHaveBeenCalledWith("a");
  });
});

describe("DepCanvas 双击改名", () => {
  it("双击名字出现输入框，回车提交改名", () => {
    const h = setup();
    dblClickName("节点A");
    const input = screen.getByTestId("dep-rename-input") as HTMLInputElement;
    expect(input.value).toBe("节点A");
    fireEvent.change(input, { target: { value: "新名字" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(h.onRenameNode).toHaveBeenCalledWith("a", "新名字");
  });

  it("Esc 取消改名，不提交", () => {
    const h = setup();
    dblClickName("节点A");
    const input = screen.getByTestId("dep-rename-input");
    fireEvent.change(input, { target: { value: "不要这个" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(h.onRenameNode).not.toHaveBeenCalled();
    expect(screen.queryByTestId("dep-rename-input")).toBeNull();
  });

  it("空名提交被忽略（保留原名）", () => {
    const h = setup();
    dblClickName("节点A");
    const input = screen.getByTestId("dep-rename-input");
    fireEvent.change(input, { target: { value: "   " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(h.onRenameNode).not.toHaveBeenCalled();
  });
});

describe("DepCanvas 依赖边", () => {
  const WITH_EDGE: DependencyGraph = {
    version: 1,
    nodes: [
      { id: "a", name: "节点A", type: "concept" },
      { id: "b", name: "节点B", type: "concept" },
    ],
    edges: [{ from: "a", to: "b", type: "required" }],
  };

  it("点边选中 → 出现删除按钮 → 点击回调下标", () => {
    const h = setup(WITH_EDGE);
    fireEvent.click(screen.getByTestId("dep-edge-0"));
    const btn = screen.getByTestId("dep-delete-edge");
    expect(btn).toBeInTheDocument();
    fireEvent.click(btn);
    expect(h.onDeleteEdge).toHaveBeenCalledWith(0);
  });

  it("边上有实心箭头 marker（修复不可见问题）", () => {
    setup(WITH_EDGE);
    const line = screen.getByTestId("dep-edge-0").parentElement?.querySelector("line:last-of-type");
    expect(line?.getAttribute("marker-end")).toBe("url(#dep-arrow)");
    const markerPath = document.querySelector("#dep-arrow path");
    expect(markerPath?.getAttribute("fill")).toBe("#666");
  });

  it("选中边后按 Del 删除（捕获阶段，不误删节点）", () => {
    const h = setup(WITH_EDGE);
    fireEvent.click(screen.getByTestId("dep-edge-0"));
    act(() => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });
    expect(h.onDeleteEdge).toHaveBeenCalledWith(0);
  });

  it("未选中边时 Del 不触发删边", () => {
    const h = setup(WITH_EDGE);
    act(() => {
      window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Delete", bubbles: true }));
    });
    expect(h.onDeleteEdge).not.toHaveBeenCalled();
  });

  it("右键菜单含聚焦入口，点击后进入聚焦", () => {
    setup(WITH_EDGE);
    fireEvent.contextMenu(screen.getByTestId("dep-node-a"));
    const focusItem = screen.getByTestId("dep-menu-focus");
    expect(focusItem).toBeInTheDocument();
    fireEvent.click(focusItem);
    expect(screen.getByTestId("dep-focus-badge")).toBeInTheDocument();
  });
});

describe("DepCanvas 聚焦", () => {
  // 除法 → 乘法 → 加法，分数独立
  const FOCUS_GRAPH: DependencyGraph = {
    version: 1,
    nodes: [
      { id: "add", name: "加法", type: "concept" },
      { id: "mul", name: "乘法", type: "concept" },
      { id: "div", name: "除法", type: "concept" },
      { id: "frac", name: "分数", type: "concept" },
    ],
    edges: [
      { from: "div", to: "mul", type: "required" },
      { from: "mul", to: "add", type: "required" },
    ],
  };

  it("选中节点后可聚焦，无关节点被隐藏", () => {
    setup(FOCUS_GRAPH);
    fireEvent.click(screen.getByTestId("dep-node-mul"));
    fireEvent.click(screen.getByTestId("dep-focus-toggle"));
    // 闭包 = div + mul + add；分数被隐藏
    expect(screen.getByTestId("dep-node-div")).toBeInTheDocument();
    expect(screen.getByTestId("dep-node-add")).toBeInTheDocument();
    expect(screen.queryByTestId("dep-node-frac")).toBeNull();
    // mock 的 t() 不插值，只断言 badge 存在（真实文案由 i18n parity 测试守）
    expect(screen.getByTestId("dep-focus-badge")).toBeInTheDocument();
  });

  it("退出聚焦后恢复全部节点", () => {
    setup(FOCUS_GRAPH);
    fireEvent.click(screen.getByTestId("dep-node-mul"));
    fireEvent.click(screen.getByTestId("dep-focus-toggle"));
    fireEvent.click(screen.getByTestId("dep-focus-toggle"));
    expect(screen.getByTestId("dep-node-frac")).toBeInTheDocument();
    expect(screen.queryByTestId("dep-focus-badge")).toBeNull();
  });
});

describe("DepCanvas 缩放按钮", () => {
  it("点 + 放大 1.25 倍，点 1:1 回到单位变换", () => {
    setup();
    const world = screen.getByTestId("dep-world");
    expect(world.getAttribute("transform")).toBe("translate(0 0) scale(1)");
    fireEvent.click(screen.getByTestId("dep-zoom-in"));
    expect(world.getAttribute("transform")).toContain("scale(1.25)");
    fireEvent.click(screen.getByTestId("dep-zoom-reset"));
    expect(world.getAttribute("transform")).toBe("translate(0 0) scale(1)");
  });

  it("svg 上滚轮直接缩放（deltaY>0 缩小）", () => {
    setup();
    const world = screen.getByTestId("dep-world");
    const svg = screen.getByTestId("dep-canvas").querySelector("svg")!;
    act(() => {
      svg.dispatchEvent(new window.WheelEvent("wheel", {
        bubbles: true, cancelable: true, deltaY: 100, clientX: 400, clientY: 300,
      }));
    });
    const after = world.getAttribute("transform") ?? "";
    const k = Number(/scale\(([^)]+)\)/.exec(after)?.[1] ?? "1");
    expect(k).toBeLessThan(1);
  });
});
