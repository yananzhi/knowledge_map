import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { CurrentContextRows } from "./CurrentContextRows.js";
import {
  configureCurrentContextStore,
  getCurrentContextSnapshot,
  recordOpenedTab,
  resetCurrentContextStoreForTests,
  type ChatContextSnapshot,
} from "../../services/chat/current-context-store.js";

const NOTE_UID = "67ed3562-4cc8-47fe-8c7a-7a6b44c87ced";

function seededSnapshot(): ChatContextSnapshot {
  recordOpenedTab({
    id: "note-tab-1",
    title: "面积课笔记",
    type: "note",
    noteScope: { userId: "u1", mapId: "m1" },
    noteNodeId: "area-notes",
    noteUid: NOTE_UID,
  });
  recordOpenedTab({
    id: "page-1",
    title: "时间膨胀",
    type: "page",
    url: "/api/pages/u1/relativity/time.html",
    mapNodeId: "relativity",
    nodeType: "page:intro",
  });
  recordOpenedTab({
    id: "page-2",
    title: "相对论基础小测",
    type: "page",
    url: "/api/pages/u1/relativity-quiz/quiz.html",
    mapNodeId: "relativity-quiz",
    nodeType: "page:quiz",
  });
  return getCurrentContextSnapshot();
}

describe("CurrentContextRows", () => {
  beforeEach(() => {
    localStorage.clear();
    resetCurrentContextStoreForTests();
    configureCurrentContextStore("u1", "m1");
  });

  it("renders the selected map node independently even when it is the current page", () => {
    const snap = seededSnapshot();
    const { rerender } = render(<CurrentContextRows snapshot={snap} selectedNode={{ id: "relativity", label: "时间膨胀" }} onSelect={vi.fn()} onClear={vi.fn()} />);
    expect(screen.getByTestId("current-context-row-node")).toHaveTextContent("当前选中节点：时间膨胀");
    expect(screen.getByTestId("current-context-count")).toHaveTextContent("已选 4/4");
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("当前笔记：");
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");
    expect(screen.getByTestId("current-context-row-page")).toHaveTextContent("当前学习页面：");
    expect(screen.getByTestId("current-context-row-page")).toHaveTextContent("时间膨胀");
    expect(screen.getByTestId("current-context-row-exam")).toHaveTextContent("当前考试：");
    expect(screen.getByTestId("current-context-row-exam")).toHaveTextContent("相对论基础小测");

    rerender(<CurrentContextRows snapshot={snap} selectedNode={{ id: "math", label: "数学" }} onSelect={vi.fn()} onClear={vi.fn()} />);
    expect(screen.getByTestId("current-context-row-node")).toHaveTextContent("数学");
    expect(screen.getByTestId("current-context-row-page")).toHaveTextContent("时间膨胀");
  });

  it("clears the map selection independently and shows an empty node without inferring from other slots", () => {
    const snap = seededSnapshot();
    const onClearSelectedNode = vi.fn();
    const onClear = vi.fn();
    const { rerender } = render(<CurrentContextRows snapshot={snap} selectedNode={{ id: "area-notes", label: "面积课笔记" }} onClearSelectedNode={onClearSelectedNode} onSelect={vi.fn()} onClear={onClear} />);
    fireEvent.click(screen.getByTestId("current-context-clear-node"));
    expect(onClearSelectedNode).toHaveBeenCalledOnce();
    expect(onClear).not.toHaveBeenCalled();

    rerender(<CurrentContextRows snapshot={snap} selectedNode={null} onClearSelectedNode={onClearSelectedNode} onSelect={vi.fn()} onClear={onClear} />);
    expect(screen.getByTestId("current-context-row-node")).toHaveTextContent("空");
    expect(screen.getByTestId("current-context-chip-node")).not.toHaveClass("has-value");
    expect(screen.queryByTestId("current-context-clear-node")).not.toBeInTheDocument();
    expect(screen.getByTestId("current-context-row-note")).toHaveTextContent("面积课笔记");
  });

  it("opens the note picker, selects a recent note and reports onSelect with the candidate key", () => {
    const snap = seededSnapshot();
    recordOpenedTab({
      id: "note-tab-2",
      title: "微积分基本定理",
      type: "note",
      noteScope: { userId: "u1", mapId: "m1" },
      noteNodeId: "calculus-notes",
      noteUid: "11111111-2222-4333-8444-555555555555",
    });
    const withRecent = getCurrentContextSnapshot();
    const onSelect = vi.fn();
    render(<CurrentContextRows snapshot={withRecent} onSelect={onSelect} onClear={vi.fn()} />);
    fireEvent.click(screen.getByTestId("current-context-trigger-note"));
    const menu = screen.getByTestId("current-context-menu-note");
    expect(menu).toHaveTextContent("微积分基本定理");
    expect(menu).toHaveTextContent("面积课笔记");
    expect(menu).toHaveTextContent("不指定（显示为空）");
    fireEvent.click(screen.getByTestId(`current-context-option-note-${NOTE_UID}`));
    expect(onSelect).toHaveBeenCalledWith("note", `area-notes:${NOTE_UID}`);
    expect(screen.queryByTestId("current-context-menu-note")).not.toBeInTheDocument();
  });

  it("clear button calls onClear; empty row shows 空 without clear button and can open the picker", () => {
    const snap = seededSnapshot();
    const onClear = vi.fn();
    const onSelect = vi.fn();
    const { rerender } = render(<CurrentContextRows snapshot={snap} onSelect={onSelect} onClear={onClear} />);
    fireEvent.click(screen.getByTestId("current-context-clear-page"));
    expect(onClear).toHaveBeenCalledWith("page");

    const emptySnap: ChatContextSnapshot = { ...snap, page: null };
    rerender(<CurrentContextRows snapshot={emptySnap} onSelect={onSelect} onClear={onClear} />);
    const pageRow = screen.getByTestId("current-context-row-page");
    expect(pageRow).toHaveTextContent("空");
    expect(screen.queryByTestId("current-context-clear-page")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("current-context-trigger-page"));
    fireEvent.click(screen.getByTestId("current-context-option-page-none"));
    expect(onSelect).toHaveBeenCalledWith("page", null);
  });

  it("Escape closes the picker and returns focus to the trigger", () => {
    const snap = seededSnapshot();
    render(<CurrentContextRows snapshot={snap} onSelect={vi.fn()} onClear={vi.fn()} />);
    const trigger = screen.getByTestId("current-context-trigger-exam");
    fireEvent.click(trigger);
    expect(screen.getByTestId("current-context-menu-exam")).toBeInTheDocument();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByTestId("current-context-menu-exam")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  });

  it("collapses into a one-line summary card and expands again", () => {
    const snap = seededSnapshot();
    render(<CurrentContextRows snapshot={snap} onSelect={vi.fn()} onClear={vi.fn()} />);
    const toggle = screen.getByTestId("current-context-toggle");
    const body = screen.getByTestId("current-context-body");

    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(body).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("current-context-count")).toHaveTextContent("已选 3/4");
    expect(screen.getByTestId("current-context-chip-node")).not.toHaveClass("has-value");
    expect(screen.getByTestId("current-context-chip-note")).toHaveClass("has-value");
    expect(screen.getByTestId("current-context-chip-page")).toHaveClass("has-value");
    expect(screen.getByTestId("current-context-chip-exam")).toHaveClass("has-value");

    fireEvent.click(screen.getByTestId("current-context-trigger-note"));
    expect(screen.getByTestId("current-context-menu-note")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("current-context-backdrop"));
    expect(screen.queryByTestId("current-context-menu-note")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(body).toHaveAttribute("hidden");
    // 折叠态仍保留四项状态胶囊，便于一眼看出哪些槽位有值
    expect(screen.getByTestId("current-context-chip-node")).toBeInTheDocument();
    expect(screen.getByTestId("current-context-chip-note")).toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(body).not.toHaveAttribute("hidden");
    expect(screen.getByTestId("current-context-row-note")).toBeVisible();
  });

  it("summary chips and selected count reflect empty slots", () => {
    const snap = seededSnapshot();
    const { rerender } = render(<CurrentContextRows snapshot={snap} onSelect={vi.fn()} onClear={vi.fn()} />);
    const emptyPageAndExam: ChatContextSnapshot = { ...snap, page: null, exam: null };
    rerender(<CurrentContextRows snapshot={emptyPageAndExam} onSelect={vi.fn()} onClear={vi.fn()} />);
    expect(screen.getByTestId("current-context-chip-note")).toHaveClass("has-value");
    expect(screen.getByTestId("current-context-chip-page")).not.toHaveClass("has-value");
    expect(screen.getByTestId("current-context-chip-exam")).not.toHaveClass("has-value");
    expect(screen.getByTestId("current-context-count")).toHaveTextContent("已选 1/4");
  });
});
