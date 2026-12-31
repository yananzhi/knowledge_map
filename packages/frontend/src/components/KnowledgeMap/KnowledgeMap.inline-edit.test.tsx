/**
 * Drive the real inline editor and map menu against an in-memory API boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";
import { DeviceContext, type DeviceType } from "../../contexts/DeviceContext.js";

// --- Mocks ------------------------------------------------------------------

const mocks = vi.hoisted(() => ({
  apiGetMap: vi.fn(),
  apiAddNode: vi.fn(),
  apiRenameNode: vi.fn(),
  apiBatchDeleteNodes: vi.fn(),
  apiImportNodeHtml: vi.fn(),
}));

vi.mock("../../services/api/index.js", () => ({
  apiGetMap: mocks.apiGetMap,
  apiAddNode: mocks.apiAddNode,
  apiRenameNode: mocks.apiRenameNode,
  apiBatchDeleteNodes: mocks.apiBatchDeleteNodes,
  apiImportNodeHtml: mocks.apiImportNodeHtml,
  getDefaultBaseUrl: () => "http://127.0.0.1:4567",
  generateTempNodeId: () => "new-node",
}));

// --- Fixture ----------------------------------------------------------------

function makeMapData(): FullMapData {
  return {
    id: "root", _version: 1, _migration_failed: false, label: "知识地图",
    children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    nodes: {
      math: { id: "math", label: "数学", parent: "root", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

// --- Setup ------------------------------------------------------------------

let storedMap: FullMapData;

beforeEach(() => {
  vi.resetAllMocks();
  storedMap = makeMapData();
  const stored = storedMap;
  mocks.apiGetMap.mockImplementation(async () => structuredClone(stored));
  mocks.apiAddNode.mockImplementation(async (_userId: string, parent: string, node: { id: string; label: string }) => {
    stored.nodes[node.id] = { ...stored.nodes[parent], ...node, parent, children: [] };
    stored.nodes[parent].children.push(node.id);
    return { ok: true };
  });
  mocks.apiRenameNode.mockImplementation(async (_userId: string, id: string, label: string) => {
    stored.nodes[id].label = label;
    return { ok: true, nodeId: id };
  });
  mocks.apiBatchDeleteNodes.mockImplementation(async (_userId: string, ids: string[]) => {
    for (const id of ids) {
      const parent = stored.nodes[id]?.parent;
      if (parent) stored.nodes[parent].children = stored.nodes[parent].children.filter(child => child !== id);
      delete stored.nodes[id];
    }
    return { ok: true };
  });
  mocks.apiImportNodeHtml.mockImplementation(async (_userId: string, id: string) => {
    const node = stored.nodes[id];
    if (!node) throw new Error("404 Node not found");
    const htmlFile = `${id}.html`;
    stored.nodes[id] = { ...node, has_html: true, html_files: [htmlFile] };
    return { ok: true, html_file: htmlFile };
  });

  Element.prototype.getBoundingClientRect = vi.fn().mockReturnValue({
    x: 0, y: 0, width: 800, height: 600, top: 0, right: 800, bottom: 600, left: 0,
  });
  Object.defineProperty(SVGSVGElement.prototype, "clientWidth", { get: () => 800, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "clientHeight", { get: () => 600, configurable: true });
  Object.defineProperty(SVGSVGElement.prototype, "viewBox", { get: () => ({ baseVal: { x: 0, y: 0, width: 800, height: 600 } }), configurable: true });
  Object.defineProperty(SVGElement.prototype, "width", { get: () => ({ baseVal: { value: 800 } }), configurable: true });
  Object.defineProperty(SVGElement.prototype, "height", { get: () => ({ baseVal: { value: 600 } }), configurable: true });
  Object.defineProperty(UIEvent.prototype, "view", { get() { return window; }, configurable: true });
  localStorage.clear();
});

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function fireKeyDown(key: string) {
  fireEvent(document, new KeyboardEvent("keydown", { key, bubbles: true }));
}

function MapWrapper({ selectedNodeId, device = "desktop", mapVersion }: {
  selectedNodeId: string | null;
  device?: DeviceType;
  mapVersion?: number;
}) {
  return (
    <DeviceContext.Provider value={device}>
      <KnowledgeMap
        userId="test-user"
        apiGetMapFn={mocks.apiGetMap}
        selectedNodeId={selectedNodeId}
        mapVersion={mapVersion}
      />
    </DeviceContext.Provider>
  );
}

async function waitForNodes(container: HTMLElement, n: number) {
  await waitFor(() => {
    expect(container.querySelectorAll(".node").length).toBeGreaterThanOrEqual(n);
  }, { timeout: 3000 });
}

async function insertChild(container: HTMLElement) {
  await waitForNodes(container, 2);
  fireKeyDown("Insert");
  return screen.findByTestId("node-edit-input");
}

async function longPressMenuItem(node: Element, label: string) {
  fireEvent.touchStart(node, { touches: [], changedTouches: [] });
  const item = await screen.findByText(label, undefined, { timeout: 2000 });
  fireEvent.touchEnd(node, { touches: [], changedTouches: [] });
  return item;
}

async function importHtmlFromFile() {
  const html = "<html><body>New page</body></html>";
  const file = new File([html], "page.html", { type: "text/html" });
  fireEvent.change(screen.getByTestId("html-import-input"), { target: { files: [file] } });
  fireEvent.click(await screen.findByTestId("html-import-confirm"));

  expect(await screen.findByText(/导入成功|404 Node not found/)).toHaveTextContent("导入成功");
  expect(mocks.apiImportNodeHtml).toHaveBeenCalledExactlyOnceWith("test-user", "new-node", html);
}

// --- Tests ------------------------------------------------------------------

describe("Inline edit: Insert child + dblclick rename", () => {
  it("Insert key with a selected node calls apiAddNode and enters edit", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    expect(await insertChild(container)).toHaveValue("新节点");
    expect(mocks.apiAddNode).toHaveBeenCalledWith("test-user", "math", { id: "new-node", label: "新节点" });
  });

  it("Insert key without a selected node is a no-op", async () => {
    const { container } = render(<MapWrapper selectedNodeId={null} />);
    await waitForNodes(container, 2);
    fireKeyDown("Insert");
    expect(mocks.apiAddNode).not.toHaveBeenCalled();
  });

  it("Insert key is suppressed in readOnly mode", async () => {
    const { container } = render(
      <DeviceContext.Provider value="desktop">
        <KnowledgeMap userId="test-user" apiGetMapFn={mocks.apiGetMap} selectedNodeId="math" readOnly />
      </DeviceContext.Provider>
    );
    await waitForNodes(container, 2);
    fireKeyDown("Insert");
    expect(mocks.apiAddNode).not.toHaveBeenCalled();
  });

  it("Inline-edit save calls apiRenameNode with the typed value", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    const input = await insertChild(container);
    fireEvent.change(input, { target: { value: "fraction" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("fraction");
    expect(mocks.apiRenameNode).toHaveBeenCalledWith("test-user", "new-node", "fraction", expect.any(Set));
  });

  it("Escape undoes a fresh insert once, even if blur and a second Escape arrive", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    const input = await insertChild(container);
    fireEvent.keyDown(input, { key: "Escape" });
    fireEvent.blur(input);
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(container.querySelector('[data-node-id="new-node"]')).not.toBeInTheDocument());
    expect(mocks.apiBatchDeleteNodes).toHaveBeenCalledExactlyOnceWith("test-user", ["new-node"]);
  });

  it("imports HTML into a newly inserted node after its name field loses focus", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    const input = await insertChild(container);
    const node = input.closest(".node");
    if (!node) throw new Error("The editor is missing its map node");
    fireEvent.contextMenu(node);
    const importItem = screen.getByText("导入 HTML");
    fireEvent.blur(input);
    fireEvent.click(importItem);

    await importHtmlFromFile();
    expect(node).toBeInTheDocument();
  });

  it("imports HTML after inserting a node from the mobile long-press menu", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" device="mobile" />);
    await waitForNodes(container, 2);
    const parent = container.querySelector('[data-node-id="math"]');
    if (!parent) throw new Error("The parent node was not rendered");
    fireEvent.click(await longPressMenuItem(parent, "插入子节点"));

    const input = await screen.findByTestId("node-edit-input");
    await waitFor(() => expect(input).toHaveFocus());
    const node = input.closest(".node");
    if (!node) throw new Error("The editor is missing its map node");
    const importItem = await longPressMenuItem(node, "导入 HTML");
    act(() => input.blur());
    fireEvent.click(importItem);

    await importHtmlFromFile();
    expect(node).toBeInTheDocument();
    expect(mocks.apiBatchDeleteNodes).not.toHaveBeenCalled();
  });

  it("keeps a new node when leaving the map and lets the user rename it later", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    const input = await insertChild(container);
    fireEvent.change(input, { target: { value: "未确认的名称" } });
    fireEvent.blur(input);

    expect(screen.queryByTestId("node-edit-input")).not.toBeInTheDocument();
    expect(mocks.apiBatchDeleteNodes).not.toHaveBeenCalled();
    expect(mocks.apiRenameNode).not.toHaveBeenCalled();
    fireEvent.doubleClick(screen.getByText("新节点"));
    const reopenedInput = await screen.findByTestId("node-edit-input");
    expect(reopenedInput).toHaveValue("新节点");
    fireEvent.keyDown(reopenedInput, { key: "Escape" });
    expect(screen.queryByTestId("node-edit-input")).not.toBeInTheDocument();
    expect(mocks.apiBatchDeleteNodes).not.toHaveBeenCalled();
  });

  it("catches up on a map refresh deferred during the fresh insert's name edit", async () => {
    const { container, rerender } = render(<MapWrapper selectedNodeId="math" mapVersion={1} />);
    const input = await insertChild(container);
    storedMap.nodes.math.label = "已更新的数学";

    rerender(<MapWrapper selectedNodeId="math" mapVersion={2} />);
    expect(screen.queryByText("已更新的数学")).not.toBeInTheDocument();
    expect(input).toBeInTheDocument();
    fireEvent.blur(input);

    expect(await screen.findByText("已更新的数学")).toBeInTheDocument();
    expect(screen.getByText("新节点")).toBeInTheDocument();
  });

  it("keeps the default label when the submitted name is only whitespace", async () => {
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    const input = await insertChild(container);
    fireEvent.change(input, { target: { value: "  " } });
    fireEvent.keyDown(input, { key: "Enter" });

    await waitFor(() => expect(input).not.toBeInTheDocument());
    expect(screen.getByText("新节点")).not.toHaveStyle({ display: "none" });
    expect(mocks.apiRenameNode).not.toHaveBeenCalled();
    expect(mocks.apiBatchDeleteNodes).not.toHaveBeenCalled();
  });

  it("discards an unconfirmed rename on an existing node when focus leaves", async () => {
    render(<MapWrapper selectedNodeId="math" />);
    fireEvent.doubleClick(await screen.findByText("数学"));
    const input = await screen.findByTestId("node-edit-input");
    fireEvent.change(input, { target: { value: "未确认的名称" } });
    fireEvent.blur(input);

    expect(screen.queryByTestId("node-edit-input")).not.toBeInTheDocument();
    expect(screen.getByText("数学")).not.toHaveStyle({ display: "none" });
    expect(mocks.apiRenameNode).not.toHaveBeenCalled();
    expect(mocks.apiBatchDeleteNodes).not.toHaveBeenCalled();
  });

  it("ignores repeat Enter and blur during a rename request and allows retry after failure", async () => {
    let rejectRename = () => {};
    mocks.apiRenameNode.mockReturnValueOnce(new Promise<never>((_resolve, reject) => {
      rejectRename = () => reject(new Error("Rename failed"));
    }));
    const { container } = render(<MapWrapper selectedNodeId="math" />);
    const input = await insertChild(container);
    fireEvent.change(input, { target: { value: "fraction" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.blur(input);
    expect(input).toBeInTheDocument();
    expect(mocks.apiRenameNode).toHaveBeenCalledTimes(1);
    expect(mocks.apiBatchDeleteNodes).not.toHaveBeenCalled();

    rejectRename();
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveValue("fraction");
    fireEvent.keyDown(input, { key: "Enter" });
    await screen.findByText("fraction");
    expect(mocks.apiRenameNode).toHaveBeenCalledTimes(2);
  });
});
