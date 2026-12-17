/**
 * NodeSearch 组件测试 — D 组：友好布尔 UI + 正文命中区 + 双端渲染。
 *
 * 覆盖：
 * - 防抖后才调 onSearchContent
 * - 布尔三按钮切换 mode 正确传递
 * - 标题区 + 正文区分区渲染
 * - 选中正文结果触发 onSelectNode 正确 nodeId
 * - snippet 的 {{hit}}...{{/hit}} 渲染为高亮 mark
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { NodeSearch } from "./NodeSearch.js";

// mock statusColors，返回固定映射
vi.mock("../../contexts/ColorSchemeContext.js", () => ({
  useStatusColors: () => ({ unvisited: "#4a90d9", mastered: "#4caf50", need_review: "#ff9800" }),
}));

// mock useIsMobile，默认桌面端；单测里可切
let mobile = false;
vi.mock("../../contexts/DeviceContext.js", () => ({
  useIsMobile: () => mobile,
}));

const DEBOUNCE_MS = 150;

function makeNodes() {
  return {
    "math-fraction": {
      id: "math-fraction",
      label: "分数",
      parent: "root",
      status: "unvisited",
      node_type: "knowledge",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      has_html: true,
    },
    root: { id: "root", label: "知识地图", parent: undefined, status: "unvisited", node_type: "knowledge", children: ["math-fraction"], relations: [], level: "general", tags: [], has_html: false },
  };
}

describe("NodeSearch — content search UI (desktop)", () => {
  let onSearchContent: ReturnType<typeof vi.fn>;
  let onSelectNode: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mobile = false;
    onSearchContent = vi.fn().mockResolvedValue([
      { nodeId: "math-fraction", htmlFile: "math-fraction.html", title: "分数", breadcrumb: "知识地图 > 分数", snippet: "这里有{{hit}}分数{{/hit}}的讲解", score: 2 },
    ]);
    onSelectNode = vi.fn();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("防抖后才调 onSearchContent", async () => {
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });
    // 防抖内未调用
    expect(onSearchContent).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(onSearchContent).toHaveBeenCalledWith("分数", "all");
    }, { timeout: 1000 });
  });

  it("布尔三按钮切换 mode 正确传递", async () => {
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });
    await waitFor(() => expect(onSearchContent).toHaveBeenCalled(), { timeout: 1000 });
    onSearchContent.mockClear();

    // 点"任一"
    fireEvent.click(screen.getByText("任一"));
    await waitFor(() => {
      expect(onSearchContent).toHaveBeenCalledWith("分数", "any");
    }, { timeout: 1000 });

    onSearchContent.mockClear();
    // 点"整句"
    fireEvent.click(screen.getByText("整句"));
    await waitFor(() => {
      expect(onSearchContent).toHaveBeenCalledWith("分数", "exact");
    }, { timeout: 1000 });
  });

  it("标题区 + 正文区分区渲染", async () => {
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });

    await waitFor(() => {
      expect(screen.getByText(/节点标题/)).toBeInTheDocument();
    }, { timeout: 1000 });
    await waitFor(() => {
      expect(screen.getByText(/正文命中/)).toBeInTheDocument();
    }, { timeout: 1000 });
  });

  it("snippet 的 {{hit}}...{{/hit}} 渲染为高亮 mark", async () => {
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });

    await waitFor(() => {
      const mark = screen.getByText("分数", { selector: "mark" });
      expect(mark).toBeInTheDocument();
    }, { timeout: 1000 });
  });

  it("选中正文结果触发 onSelectNode 正确 nodeId", async () => {
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });

    // 等正文结果出现（title="分数"），点击它。
    // ⚠️ 必须**限定在正文命中区内**取元素：标题区也可能有 "分数"，按 tagName 全局取第一个
    // 会点到标题结果（那样断言 onSelectNode 也会"恰好通过"，掩盖真实点击路径）。
    await waitFor(() => {
      expect(screen.getByText(/正文命中/)).toBeInTheDocument();
    }, { timeout: 1000 });

    const section = screen.getByText(/正文命中/).parentElement as HTMLElement;
    const contentTitle = within(section).getByText("分数", { selector: "strong" });
    fireEvent.click(contentTitle);
    expect(onSelectNode).toHaveBeenCalledWith("math-fraction");
  });

  it("给了 onSelectContent 时：正文命中回传整条结果（含 htmlFile），且不再走 onSelectNode", async () => {
    const onSelectContent = vi.fn();
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
        onSelectContent={onSelectContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });

    await waitFor(() => {
      expect(screen.getByText(/正文命中/)).toBeInTheDocument();
    }, { timeout: 1000 });

    const section = screen.getByText(/正文命中/).parentElement as HTMLElement;
    fireEvent.click(within(section).getByText("分数", { selector: "strong" }));

    // 关键不变量：htmlFile 必须传到上层（它决定"打开哪一页"）
    expect(onSelectContent).toHaveBeenCalledTimes(1);
    expect(onSelectContent.mock.calls[0][0]).toMatchObject({
      nodeId: "math-fraction",
      htmlFile: "math-fraction.html",
    });
    expect(onSelectNode).not.toHaveBeenCalled();
  });

  it("标题命中只走 onSelectNode，不触发 onSelectContent（两类意图不能混）", async () => {
    const onSelectContent = vi.fn();
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
        onSelectContent={onSelectContent}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });

    await waitFor(() => {
      expect(screen.getByText(/节点标题/)).toBeInTheDocument();
    }, { timeout: 1000 });

    // 标题区在正文区之前：取第一个 data-search-item 行点击
    const titleItems = document.querySelectorAll("[data-search-item]");
    expect(titleItems.length).toBeGreaterThan(0);
    fireEvent.click(titleItems[0] as HTMLElement);

    expect(onSelectNode).toHaveBeenCalledWith("math-fraction");
    expect(onSelectContent).not.toHaveBeenCalled();
  });

  it("不传 onSearchContent 时仅标题搜索，正文区无结果", async () => {
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
      />,
    );
    const input = screen.getByPlaceholderText(/Ctrl\+K/);
    fireEvent.change(input, { target: { value: "分数" } });

    await waitFor(() => {
      expect(screen.getByText(/节点标题/)).toBeInTheDocument();
    }, { timeout: 1000 });
    // 无 onSearchContent，正文勾选框点了也不搜，正文命中区不出现
    expect(screen.queryByText(/正文命中/)).not.toBeInTheDocument();
    // mode 按钮一直显示（对标题也生效）
    expect(screen.getByText("任一")).toBeInTheDocument();
  });

  it("默认两个勾选框都勾上", () => {
    render(
      <NodeSearch open onClose={() => {}} getNodesForSearch={makeNodes} onSelectNode={onSelectNode} onSearchContent={onSearchContent} />,
    );
    // 两个勾选框 label 都在
    expect(screen.getByText("节点名称搜索")).toBeInTheDocument();
    expect(screen.getByText("正文搜索")).toBeInTheDocument();
  });

  it("取消正文勾选 → 只搜标题，不调 onSearchContent", async () => {
    render(
      <NodeSearch open onClose={() => {}} getNodesForSearch={makeNodes} onSelectNode={onSelectNode} onSearchContent={onSearchContent} />,
    );
    // 先输入触发一次正文搜索
    fireEvent.change(screen.getByPlaceholderText(/Ctrl\+K/), { target: { value: "分数" } });
    await waitFor(() => expect(onSearchContent).toHaveBeenCalled(), { timeout: 1000 });
    onSearchContent.mockClear();

    // 取消"正文搜索"勾选（点 label）
    fireEvent.click(screen.getByText("正文搜索"));
    await new Promise((r) => setTimeout(r, 250));
    // 取消后重搜（防抖后），不应再调 onSearchContent
    expect(onSearchContent).not.toHaveBeenCalled();
    // 正文命中区应消失
    expect(screen.queryByText(/正文命中/)).not.toBeInTheDocument();
    // 标题命中区仍在
    expect(screen.getByText(/节点标题/)).toBeInTheDocument();
  });

  it("BUG: 至少留一个 — 取消最后一个勾选应被阻止", async () => {
    render(
      <NodeSearch open onClose={() => {}} getNodesForSearch={makeNodes} onSelectNode={onSelectNode} onSearchContent={onSearchContent} />,
    );
    // 输入触发搜索
    fireEvent.change(screen.getByPlaceholderText(/Ctrl\+K/), { target: { value: "分数" } });
    await waitFor(() => expect(onSearchContent).toHaveBeenCalled(), { timeout: 1000 });

    // 取消"正文搜索" → 还剩"节点名称"，允许；正文命中区消失、标题区仍在
    fireEvent.click(screen.getByText("正文搜索"));
    await new Promise((r) => setTimeout(r, 250));
    expect(screen.queryByText(/正文命中/)).not.toBeInTheDocument();
    expect(screen.getByText(/节点标题/)).toBeInTheDocument();

    // 再取消"节点名称搜索" → 不允许（阻止式），标题命中区应保持显示（说明取消没生效）
    fireEvent.click(screen.getByText("节点名称搜索"));
    await new Promise((r) => setTimeout(r, 250));
    expect(screen.getByText(/节点标题/)).toBeInTheDocument();
  });
});

describe("NodeSearch — note title actions", () => {
  it("shows a note badge and opens the note directly or read-only", async () => {
    const noteUid = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";
    const nodes = {
      ...makeNodes(),
      "area-notes": {
        id: "area-notes",
        label: "面积课笔记",
        parent: "root",
        status: "unvisited",
        node_type: "page:note",
        children: [],
        relations: [],
        level: "general",
        tags: [],
        has_html: false,
        has_note: true,
        note_uid: noteUid,
      },
    };
    const onSelectNode = vi.fn();
    const onOpenNote = vi.fn();
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={() => nodes}
        onSelectNode={onSelectNode}
        onOpenNote={onOpenNote}
      />,
    );

    fireEvent.change(screen.getByPlaceholderText(/Ctrl\+K/), { target: { value: "面积" } });
    await waitFor(() => {
      expect(screen.getByTestId("note-search-open-area-notes")).toBeInTheDocument();
    }, { timeout: 1000 });
    expect(screen.getByTestId("note-search-badge")).toHaveTextContent("笔记");

    fireEvent.click(screen.getByTestId("note-search-open-area-notes"));
    expect(onOpenNote).toHaveBeenLastCalledWith("area-notes", false);
    fireEvent.click(screen.getByTestId("note-search-open-readonly-area-notes"));
    expect(onOpenNote).toHaveBeenLastCalledWith("area-notes", true);
    expect(onSelectNode).not.toHaveBeenCalled();
  });
});

describe("NodeSearch — 正文命中（移动端分支）", () => {
  let onSearchContent: ReturnType<typeof vi.fn>;
  let onSelectNode: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mobile = true; // 走 NodeSearch 的移动端渲染分支
    onSearchContent = vi.fn().mockResolvedValue([
      { nodeId: "math-fraction", htmlFile: "zz-extra.html", title: "分数练习", breadcrumb: "知识地图 > 分数", snippet: "这里有{{hit}}练习{{/hit}}", score: 2 },
    ]);
    onSelectNode = vi.fn();
  });

  afterEach(() => {
    mobile = false;
    vi.restoreAllMocks();
  });

  it("移动端：点击正文命中同样回传整条结果（含 htmlFile）—— 两端共用一个 ContentResults", async () => {
    const onSelectContent = vi.fn();
    render(
      <NodeSearch
        open
        onClose={() => {}}
        getNodesForSearch={makeNodes}
        onSelectNode={onSelectNode}
        onSearchContent={onSearchContent}
        onSelectContent={onSelectContent}
      />,
    );
    const input = screen.getByPlaceholderText(/搜索节点或内容/);
    fireEvent.change(input, { target: { value: "练习" } });

    await waitFor(() => {
      expect(screen.getByText(/正文命中/)).toBeInTheDocument();
    }, { timeout: 1000 });

    const section = screen.getByText(/正文命中/).parentElement as HTMLElement;
    fireEvent.click(within(section).getByText("分数练习", { selector: "strong" }));

    expect(onSelectContent).toHaveBeenCalledTimes(1);
    expect(onSelectContent.mock.calls[0][0]).toMatchObject({
      nodeId: "math-fraction",
      htmlFile: "zz-extra.html",
    });
    expect(onSelectNode).not.toHaveBeenCalled();
  });
});
