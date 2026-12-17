/**
 * 知识地图「导入 HTML」右键菜单与上传流程测试。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { KnowledgeMap } from "./KnowledgeMap.js";
import type { FullMapData } from "../../services/api/index.js";

const GAME_HTML = '<!DOCTYPE html><html><head><title>g</title></head><body><canvas></canvas><script>console.log(1)</script></body></html>';
const EXTERNAL_HTML = '<html><body><img src="./local.png"><img src="https://cdn.example.com/x.png"></body></html>';

vi.mock("../../services/api/index.js", async (importOriginal) => {
  const actual = await importOriginal() as typeof import("../../services/api/index.js");
  return {
    ...actual,
    apiImportNodeHtml: vi.fn().mockResolvedValue({ ok: true, html_file: "math.html" }),
  };
});

import { apiImportNodeHtml } from "../../services/api/index.js";

function makeMapData(): FullMapData {
  return {
    id: "root",
    _version: 1,
    _migration_failed: false,
    label: "知识地图",
    children: [
      { id: "math", label: "数学", ref: "nodes/math/node.json" },
      { id: "with-page", label: "已有页面", ref: "nodes/with-page/node.json" },
      { id: "misc", label: "杂项", ref: "nodes/misc/node.json" },
    ],
    nodes: {
      math: { id: "math", label: "数学", parent: "root", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      "with-page": { id: "with-page", label: "已有页面", parent: "root", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: ["with-page.html"], has_html: true, html_file: "with-page.html", guidance: null, _version: 1 },
      misc: { id: "misc", label: "杂项", parent: "root", children: ["wb"], level: "general", tags: [], status: "unvisited", relations: [], node_type: "knowledge", html_files: [], has_html: false, guidance: null, _version: 1 },
      wb: { id: "wb", label: "错题本", parent: "misc", children: [], level: "general", tags: [], status: "unvisited", relations: [], node_type: "page:wrongbook", html_files: [], has_html: false, guidance: null, _version: 1 },
    },
  };
}

let mockApiGetMap: ReturnType<typeof vi.fn>;

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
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
});

async function waitForNodes(container: HTMLElement, minCount: number) {
  await waitFor(() => {
    const nodes = container.querySelectorAll(".node");
    expect(nodes.length).toBeGreaterThanOrEqual(minCount);
  }, { timeout: 3000 });
}

describe("KnowledgeMap 导入 HTML", () => {
  it("空节点右键菜单出现「导入 HTML」，有页面节点不出现", async () => {
    const { container } = render(<KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} />);
    await waitForNodes(container, 3);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await waitFor(() => expect(screen.getByText("导入 HTML")).toBeInTheDocument());

    // 关闭菜单
    fireEvent.click(document.body);
    await waitFor(() => expect(screen.queryByText("导入 HTML")).not.toBeInTheDocument());

    // 有页面节点不显示
    fireEvent.contextMenu(container.querySelector('[data-node-id="with-page"]')!);
    await waitFor(() => expect(screen.getByText("设为焦点")).toBeInTheDocument());
    expect(screen.queryByText("导入 HTML")).not.toBeInTheDocument();
  });

  it("选择文件后弹出预览对话框，确认后调用 apiImportNodeHtml 并关闭", async () => {
    const { container } = render(<KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} />);
    await waitForNodes(container, 3);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await screen.findByText("导入 HTML");
    fireEvent.click(screen.getByText("导入 HTML"));

    const input = container.querySelector('[data-testid="html-import-input"]') as HTMLInputElement;
    expect(input).not.toBeNull();

    const file = new File([GAME_HTML], "偷金子.html", { type: "text/html" });
    fireEvent.change(input, { target: { files: [file] } } as unknown as { target: HTMLInputElement });

    const dialog = await screen.findByTestId("html-import-dialog");
    expect(dialog).toBeInTheDocument();
    const preview = screen.getByTestId("html-import-preview") as HTMLIFrameElement;
    expect(preview.getAttribute("srcdoc")).toBe(GAME_HTML);

    fireEvent.click(screen.getByTestId("html-import-confirm"));
    await waitFor(() => expect(apiImportNodeHtml).toHaveBeenCalledWith("test-user", "math", GAME_HTML));
    await waitFor(() => expect(screen.queryByTestId("html-import-dialog")).not.toBeInTheDocument());
    expect(await screen.findByTestId("html-import-toast")).toBeInTheDocument();
  });

  it("预览对话框内对相对资源显示警告（外链不告警）", async () => {
    const { container } = render(<KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} />);
    await waitForNodes(container, 3);

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await screen.findByText("导入 HTML");
    fireEvent.click(screen.getByText("导入 HTML"));

    const input = container.querySelector('[data-testid="html-import-input"]') as HTMLInputElement;
    const file = new File([EXTERNAL_HTML], "x.html", { type: "text/html" });
    fireEvent.change(input, { target: { files: [file] } } as unknown as { target: HTMLInputElement });

    await screen.findByTestId("html-import-dialog");
    expect(screen.getByText("./local.png")).toBeInTheDocument();
    expect(screen.queryByText("https://cdn.example.com/x.png")).not.toBeInTheDocument();
  });

  it("wrongbook 节点不显示导入入口", async () => {
    const { container } = render(<KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} />);
    await waitForNodes(container, 4);
    fireEvent.contextMenu(container.querySelector('[data-node-id="wb"]')!);
    await waitFor(() => expect(screen.getByText("设为焦点")).toBeInTheDocument());
    expect(screen.queryByText("导入 HTML")).not.toBeInTheDocument();
  });

  it("BUG: 导入成功后软件内刷新立即可见 has_html（无需整页重载）", async () => {
    let callCount = 0;
    const base = makeMapData();
    const updated = {
      ...base,
      nodes: {
        ...base.nodes,
        math: { ...base.nodes.math, html_files: ["math.html"], has_html: true, html_file: "math.html" },
      },
    };
    mockApiGetMap.mockImplementation(async () => {
      callCount++;
      return callCount === 1 ? base : updated;
    });
    (apiImportNodeHtml as unknown as ReturnType<typeof vi.fn>).mockResolvedValue({ ok: true, html_file: "math.html" });

    const { container } = render(<KnowledgeMap userId="test-user" apiGetMapFn={mockApiGetMap} />);
    await waitForNodes(container, 3);
    expect(container.querySelector('[data-node-id="math"] .page-indicator')).toBeNull();

    fireEvent.contextMenu(container.querySelector('[data-node-id="math"]')!);
    await screen.findByText("导入 HTML");
    fireEvent.click(screen.getByText("导入 HTML"));
    const input = container.querySelector('[data-testid="html-import-input"]') as HTMLInputElement;
    fireEvent.change(input, { target: { files: [new File([GAME_HTML], "x.html", { type: "text/html" })] } } as unknown as { target: HTMLInputElement });
    await screen.findByTestId("html-import-dialog");
    fireEvent.click(screen.getByTestId("html-import-confirm"));
    await waitFor(() => expect(screen.queryByTestId("html-import-dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(container.querySelector('[data-node-id="math"] .page-indicator')).not.toBeNull(), { timeout: 3000 });
  });
});
