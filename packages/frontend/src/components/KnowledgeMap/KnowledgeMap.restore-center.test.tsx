/**
 * KnowledgeMap.restore-center.test.tsx — “刷新后把恢复的选中节点居中”的行为锁定。
 *
 * 用户需求（2026-09-23）：Ctrl+R / 应用刷新键之后，如果本地恢复出了选中节点，
 * 而该节点不在屏幕正中间，就执行一次“把选中节点恢复到正中间”（即 handleResetView）。
 * 三条边界（用户拍板）：
 *   1) 仅刷新场景 —— 新浏览器首次打开（选中来自远端应用）不强制居中；
 *   2) 仅当不在中心时 —— 已经居中就不动，别把用户刚好看的视图抽一下；
 *   3) 选中节点优先于聚焦视图。
 *
 * 脚手架照抄 KnowledgeMap.cross-func-b2-import-no-view-jump.test.tsx：
 * jsdom 里 clientWidth/Height 默认 0，必须 mock 成 800x600，否则 initialZoom 走不到
 * 应用分支、断言会假绿。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";

const USER = "test-user";
const ZOOM_KEY = `knowledge-world:map:${USER}:zoomTransform`;
const SELECTED_KEY = `knowledge-world:map:${USER}:selectedNodeId`;
const COLLAPSED_KEY = `knowledge-world:map:${USER}:collapsedNodeIds`;
const VIEWPORT = { width: 800, height: 600 };
const DEFAULT_TRANSFORM = { x: VIEWPORT.width / 4, y: VIEWPORT.height / 2, k: 1 };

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
      english: { id: "english", label: "英语", parent: "root", children: ["en-words"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "en-words": { id: "en-words", label: "单词", parent: "english", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  mockApiGetMap = vi.fn().mockResolvedValue(makeMapData());

  // 与 b2 用例同款 mock：jsdom 不支持 SVG 布局 API，缺一项 d3-zoom 就可能不写 transform
  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height,
    top: 0, right: VIEWPORT.width, bottom: VIEWPORT.height, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => VIEWPORT.width, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => VIEWPORT.height, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "viewBox", {
    get: () => ({ baseVal: { x: 0, y: 0, width: VIEWPORT.width, height: VIEWPORT.height } }),
    configurable: true,
  });
  Object.defineProperty(SVGElement.prototype, "width", {
    get: () => ({ baseVal: { value: VIEWPORT.width } }),
    configurable: true,
  });
  Object.defineProperty(SVGElement.prototype, "height", {
    get: () => ({ baseVal: { value: VIEWPORT.height } }),
    configurable: true,
  });

  const emptyTouchList: TouchList = Object.create(
    typeof TouchList !== "undefined" ? TouchList.prototype : Array.prototype,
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
  vi.restoreAllMocks();
});

/** 解析 d3 写进元素的 transform 属性：translate(x,y) [scale(k)] */
function parseTransform(el: Element | null): { x: number; y: number; k: number } | null {
  const raw = el?.getAttribute("transform");
  if (!raw) return null;
  const m = raw.match(/translate\(([-\d.eE]+),\s*([-\d.eE]+)\)(?:\s*scale\(([-\d.eE]+)\))?/);
  if (!m) return null;
  return { x: parseFloat(m[1]), y: parseFloat(m[2]), k: m[3] ? parseFloat(m[3]) : 1 };
}

/** 外层 zoom 层 g（文档序第一个 g），d3-zoom 把当前视图写在这里。 */
function outerG(container: HTMLElement): SVGGElement | null {
  return container.querySelector("g");
}

async function waitForNodes(container: HTMLElement, min: number): Promise<void> {
  await waitFor(() => {
    expect(container.querySelectorAll(".node").length).toBeGreaterThanOrEqual(min);
  }, { timeout: 3000 });
}

/** 节点的布局坐标（节点自身的 translate）。 */
async function nodePos(container: HTMLElement, nodeId: string): Promise<{ x: number; y: number }> {
  let pos: { x: number; y: number } | null = null;
  await waitFor(() => {
    pos = parseTransform(container.querySelector(`[data-node-id="${nodeId}"]`));
    expect(pos).not.toBeNull();
  }, { timeout: 3000 });
  return pos!;
}

/** 居中到某节点时的期望视图（zoomToNode 语义：scale 1，节点落视口中心）。 */
function centeredOn(pos: { x: number; y: number }): { x: number; y: number; k: number } {
  return { x: VIEWPORT.width / 2 - pos.x, y: VIEWPORT.height / 2 - pos.y, k: 1 };
}

function expectTransformCloseTo(
  actual: { x: number; y: number; k: number } | null,
  expected: { x: number; y: number; k: number },
  digits = 3,
): void {
  expect(actual).not.toBeNull();
  expect(actual!.x).toBeCloseTo(expected.x, digits);
  expect(actual!.y).toBeCloseTo(expected.y, digits);
  expect(actual!.k).toBeCloseTo(expected.k, digits);
}

describe("刷新恢复：把选中节点居中", () => {
  it("刷新后选中节点不在中心 → 自动居中（scale 1，落在视口正中）", async () => {
    // 模拟“刷新”：本机已有持久化的视图 + 选中节点（usePersistedState 挂载时同步恢复）
    localStorage.setItem(ZOOM_KEY, JSON.stringify({ x: 100, y: 50, k: 1.5 }));
    localStorage.setItem(SELECTED_KEY, JSON.stringify("english"));

    const { container } = render(
      React.createElement(KnowledgeMap, {
        userId: USER,
        apiGetMapFn: mockApiGetMap,
        selectedNodeId: "english",
      }),
    );
    await waitForNodes(container, 4);
    const pos = await nodePos(container, "english");

    await waitFor(() => {
      expectTransformCloseTo(parseTransform(outerG(container)), centeredOn(pos));
    }, { timeout: 3000 });
  });

  it("刷新后选中节点已在中心（放大 2 倍）→ 不重置视图", async () => {
    // 先跑一次拿到节点布局坐标（无持久化视图）
    const first = render(
      React.createElement(KnowledgeMap, { userId: USER, apiGetMapFn: mockApiGetMap }),
    );
    await waitForNodes(first.container, 4);
    const pos = await nodePos(first.container, "english");
    first.unmount();

    // 构造“已居中但放大 2 倍”的持久化视图：若被误判为不居中，k 会被重置为 1
    const centeredK2 = { x: VIEWPORT.width / 2 - pos.x * 2, y: VIEWPORT.height / 2 - pos.y * 2, k: 2 };
    localStorage.setItem(ZOOM_KEY, JSON.stringify(centeredK2));
    localStorage.setItem(SELECTED_KEY, JSON.stringify("english"));

    const { container } = render(
      React.createElement(KnowledgeMap, {
        userId: USER,
        apiGetMapFn: mockApiGetMap,
        selectedNodeId: "english",
      }),
    );
    await waitForNodes(container, 4);
    await waitFor(() => {
      expectTransformCloseTo(parseTransform(outerG(container)), centeredK2);
    }, { timeout: 3000 });

    // 越过“可能发生居中”的窗口后仍是 k=2（未被 handleResetView 重置为 scale 1）
    await act(async () => {
      await new Promise((r) => setTimeout(r, 400));
    });
    expectTransformCloseTo(parseTransform(outerG(container)), centeredK2);
  });

  it("新浏览器首次打开（选中来自远端应用）→ 不居中，保持默认视图", async () => {
    const { container, rerender } = render(
      React.createElement(KnowledgeMap, {
        userId: USER,
        apiGetMapFn: mockApiGetMap,
        selectedNodeId: null,
      }),
    );
    await waitForNodes(container, 4);
    // 无持久化视图 ⇒ 默认 translate(w/4, h/2) scale(1)
    await waitFor(() => {
      expectTransformCloseTo(parseTransform(outerG(container)), DEFAULT_TRANSFORM);
    }, { timeout: 3000 });

    // 远端应用随后设置选中节点（跨端恢复路径）——不应触发居中
    rerender(
      React.createElement(KnowledgeMap, {
        userId: USER,
        apiGetMapFn: mockApiGetMap,
        selectedNodeId: "english",
      }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 500));
    });
    expectTransformCloseTo(parseTransform(outerG(container)), DEFAULT_TRANSFORM);
  });

  it("刷新后选中节点被折叠祖先隐藏 → 先展开祖先再居中", async () => {
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify(["math"]));
    localStorage.setItem(SELECTED_KEY, JSON.stringify("math-fraction"));
    localStorage.setItem(ZOOM_KEY, JSON.stringify({ x: 100, y: 50, k: 1.5 }));

    const { container } = render(
      React.createElement(KnowledgeMap, {
        userId: USER,
        apiGetMapFn: mockApiGetMap,
        selectedNodeId: "math-fraction",
      }),
    );
    await waitForNodes(container, 3);

    // 祖先 math 被展开（折叠集合不再含 math）
    await waitFor(() => {
      const stored = localStorage.getItem(COLLAPSED_KEY);
      expect(stored === null || !stored.includes("math")).toBe(true);
    }, { timeout: 3000 });

    // 且视图居中到被恢复的选中节点
    const pos = await nodePos(container, "math-fraction");
    await waitFor(() => {
      expectTransformCloseTo(parseTransform(outerG(container)), centeredOn(pos));
    }, { timeout: 3000 });
  });
});
