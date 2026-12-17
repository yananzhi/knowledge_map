/**
 * 知识地图右键菜单「标记状态」二级子菜单测试。
 *
 * 特性：右键节点 → 一级「标记状态」→ 二级「已掌握 / 需复习 / 未访问」。
 * 选中后调 apiUpdateNodeStatus 并重载地图，节点颜色即时变化；
 * 当前状态项带 ✓ 勾选态，点它不发请求；root / 只读模式不提供该入口。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within, act } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";

vi.mock("../../services/api/index.js", async (importOriginal) => {
  const actual = await importOriginal() as typeof import("../../services/api/index.js");
  return {
    ...actual,
    apiUpdateNodeStatus: vi.fn().mockResolvedValue({ ok: true }),
  };
});

import { apiUpdateNodeStatus } from "../../services/api/index.js";

type NodeStatus = "unvisited" | "mastered" | "need_review";

function makeMapData(mathStatus: NodeStatus = "unvisited"): FullMapData {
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
      math: { id: "math", label: "数学", parent: "root", children: [], level: "general", tags: [], status: mathStatus, relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      misc: { id: "misc", label: "杂项", parent: "root", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  (apiUpdateNodeStatus as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true });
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

describe("KnowledgeMap 右键菜单「标记状态」", () => {
  it("一级项出现，二级三项默认收起", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 2);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await screen.findByText("标记状态");
    expect(screen.queryByTestId("mark-status-submenu")).not.toBeInTheDocument();
  });

  it("悬停一级项展开二级：已掌握 / 需复习 / 未访问，当前状态带勾选", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 2);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    const trigger = await screen.findByText("标记状态");
    fireEvent.mouseOver(trigger);

    const submenu = await screen.findByTestId("mark-status-submenu");
    const labels = within(submenu).getAllByText(/^(已掌握|需复习|未访问)$/).map((el) => el.textContent);
    expect(labels).toEqual(["已掌握", "需复习", "未访问"]);

    // math 当前 unvisited → 未访问行有 ✓，其余没有
    expect(within(submenu).getByText("未访问").closest('[data-status="unvisited"]')?.textContent).toContain("✓");
    expect(within(submenu).getByText("已掌握").closest('[data-status="mastered"]')?.textContent).not.toContain("✓");
  });

  it("点「已掌握」调 apiUpdateNodeStatus 并重载地图，节点颜色即时变绿", async () => {
    let callCount = 0;
    const base = makeMapData("unvisited");
    const updated = makeMapData("mastered");
    mockApiGetMap.mockImplementation(async () => {
      callCount++;
      return callCount === 1 ? base : updated;
    });

    const { container } = renderMap();
    await waitForNodes(container, 2);
    const rectBefore = container.querySelector('[data-node-id="math"] .node-rect');
    expect(rectBefore?.getAttribute("fill")).toBe("#1E88E5");

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    fireEvent.mouseOver(await screen.findByText("标记状态"));
    const submenu = await screen.findByTestId("mark-status-submenu");
    fireEvent.click(within(submenu).getByText("已掌握"));

    await waitFor(() => {
      expect(apiUpdateNodeStatus).toHaveBeenCalledWith("test-user", "math", "mastered");
    });
    await waitFor(() => {
      expect(container.querySelector('[data-node-id="math"] .node-rect')?.getAttribute("fill")).toBe("#4CAF50");
    }, { timeout: 3000 });
    // 菜单已关闭
    expect(screen.queryByText("标记状态")).not.toBeInTheDocument();
  });

  it("点当前状态（未访问）不发请求，只关菜单", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 2);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    fireEvent.mouseOver(await screen.findByText("标记状态"));
    const submenu = await screen.findByTestId("mark-status-submenu");
    fireEvent.click(within(submenu).getByText("未访问"));

    expect(apiUpdateNodeStatus).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("标记状态")).not.toBeInTheDocument());
  });

  it("root 节点不提供「标记状态」", async () => {
    const { container } = renderMap();
    await waitForNodes(container, 2);

    fireEvent.contextMenu(container.querySelector('[data-node-id="root"]')!);
    await screen.findByText("设为焦点");
    expect(screen.queryByText("标记状态")).not.toBeInTheDocument();
  });

  it("只读模式不提供「标记状态」", async () => {
    const { container } = renderMap({ readOnly: true });
    await waitForNodes(container, 2);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await screen.findByText("设为焦点");
    expect(screen.queryByText("标记状态")).not.toBeInTheDocument();
  });

  it("移动端 bottom sheet：点击一级项就地展开二级，选「需复习」生效", async () => {
    // 同 KnowledgeMap.open-in-browser.test.tsx：shouldAdvanceTime 让 d3 时钟自然走
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { container } = renderMapWithDevice("mobile");
    await act(async () => {
      await vi.runOnlyPendingTimersAsync();
    });
    await waitFor(() => {
      expect(container.querySelectorAll(".node").length).toBeGreaterThanOrEqual(2);
    }, { timeout: 3000 });

    const node = container.querySelector('[data-node-id="math"]')!;
    const touchEvent = new Event("touchstart", { bubbles: true });
    Object.defineProperty(touchEvent, "touches", { value: [], configurable: true });
    Object.defineProperty(touchEvent, "changedTouches", { value: [], configurable: true });
    fireEvent(node, touchEvent);
    act(() => { vi.advanceTimersByTime(510); });

    fireEvent.click(await screen.findByText("标记状态"));
    const submenu = await screen.findByTestId("mark-status-submenu");
    fireEvent.click(within(submenu).getByText("需复习"));

    await waitFor(() => {
      expect(apiUpdateNodeStatus).toHaveBeenCalledWith("test-user", "math", "need_review");
    });
  });
});
