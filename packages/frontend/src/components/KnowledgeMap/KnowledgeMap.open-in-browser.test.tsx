/**
 * 知识地图右键菜单「在浏览器中打开」测试。
 *
 * 特性：有 HTML 页面的节点右键菜单新增一项，用 window.open(页面URL, "_blank") 打开——
 * web 模式=当前浏览器新标签；Electron 下被 main.ts setWindowOpenHandler 接住转
 * shell.openExternal（系统默认浏览器）。两端统一一行代码，无需感知运行环境。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";

function makeMapData(): FullMapData {
  return {
    id: "root",
    _version: 1,
    _migration_failed: false,
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "misc", label: "杂项", ref: "nodes/misc/node.json" },
    ],
    nodes: {
      math: { id: "math", label: "数学", parent: "root", children: ["math-function"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      // 有页面的节点
      "math-function": { id: "math-function", label: "函数", parent: "math", children: [], level: "general", tags: [], status: "mastered", relations: [], node_type: "knowledge", html_files: ["func.html"], has_html: true, html_file: "func.html", guidance: null, _version: 1 },
      misc: { id: "misc", label: "杂项", parent: "root", children: ["wb"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      // wrongbook：即使带 html_file 也无 /api/pages URL（走应用内错题本 tab）
      wb: { id: "wb", label: "错题本", parent: "misc", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "page:wrongbook", html_files: ["wb.html"], has_html: true, html_file: "wb.html", guidance: null, _version: 1 },
    },
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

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
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

function renderMap(extraProps: Record<string, unknown> = {}) {
  return render(
    <KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} {...extraProps} />,
  );
}

function renderMapWithDevice(device: DeviceType, extraProps: Record<string, unknown> = {}) {
  return render(
    <DeviceContext.Provider value={device}>
      <KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} {...extraProps} />
    </DeviceContext.Provider>,
  );
}

describe("KnowledgeMap 右键菜单「在浏览器中打开」", () => {
  it("有页面的节点：桌面菜单项出现，点击调 window.open(页面URL, _blank)", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const { container } = renderMap();
    await waitForNodes(container, 3);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math-function"]')!);
    const item = await screen.findByText("在浏览器中打开");
    fireEvent.click(item);

    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(
      "/api/pages/test-user/math-function/func.html",
      "_blank",
      "noopener",
    );
    await waitFor(() => expect(screen.queryByText("设为焦点")).not.toBeInTheDocument());
  });

  it("无页面的节点：不显示该项", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const { container } = renderMap();
    await waitForNodes(container, 3);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await waitFor(() => expect(screen.getByText("设为焦点")).toBeInTheDocument());
    expect(screen.queryByText("在浏览器中打开")).not.toBeInTheDocument();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("wrongbook 节点：即使 has_html 也不显示该项（无 /api/pages URL）", async () => {
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const { container } = renderMap();
    await waitForNodes(container, 4);

    fireEvent.contextMenu(container.querySelector('[data-node-id="wb"]')!);
    await waitFor(() => expect(screen.getByText("设为焦点")).toBeInTheDocument());
    expect(screen.queryByText("在浏览器中打开")).not.toBeInTheDocument();
    expect(openSpy).not.toHaveBeenCalled();
  });

  it("移动端长按 bottom sheet 同样提供该项并可点击", async () => {
    // 与 KnowledgeMap.test.tsx mobile interactions 相同的 fake-timers 模式：
    // shouldAdvanceTime 让 d3 真实动画时钟自然走，runOnlyPendingTimersAsync 只冲刷
    // loadData 微任务，不去追 d3 自续 RAF 链
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const openSpy = vi.spyOn(window, "open").mockReturnValue(null);
    const { container } = renderMapWithDevice("mobile");
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    await waitFor(() => {
      expect(container.querySelectorAll(".node").length).toBeGreaterThanOrEqual(3);
    }, { timeout: 3000 });

    const node = container.querySelector('[data-node-id="math-function"]')!;
    const touchEvent = new Event("touchstart", { bubbles: true });
    Object.defineProperty(touchEvent, "touches", { value: [], configurable: true });
    Object.defineProperty(touchEvent, "changedTouches", { value: [], configurable: true });
    fireEvent(node, touchEvent);

    act(() => { vi.advanceTimersByTime(510); });

    const item = await screen.findByText("在浏览器中打开");
    fireEvent.click(item);
    expect(openSpy).toHaveBeenCalledWith(
      "/api/pages/test-user/math-function/func.html",
      "_blank",
      "noopener",
    );
  });
});
