/**
 * SessionList.batch-toggle.test.tsx — 会话 batch ▾ 指示三态。
 *
 * - 无在跑无终态 → 置灰 disabled，无 badge/dot
 * - 在跑 → 高亮 + badge（running 数）
 * - 全终态 completed → 可点 + 绿点；failed → 可点 + 红点
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { SessionList } from "./SessionList.js";

const BASE = {
  sessions: [],
  activeSessionId: null,
  onSessionSelect: () => {},
  onSessionDelete: () => {},
  onNewSession: () => {},
  onSessionTitleUpdate: () => {},
  collapsed: true,
  onToggleCollapse: () => {},
  onToggleBatchPanel: () => {},
};

describe("SessionList batch ▾ 三态", () => {
  it("无在跑无终态 → 置灰，无 badge/dot", () => {
    render(React.createElement(SessionList, { ...BASE, batchRunningCount: 0 }));
    const toggle = screen.getByTestId("batch-panel-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);
    expect(screen.queryByTestId("batch-panel-badge")).not.toBeInTheDocument();
    expect(screen.queryByTestId("batch-panel-dot")).not.toBeInTheDocument();
  });

  it("在跑 → 高亮 + badge", () => {
    render(React.createElement(SessionList, { ...BASE, batchRunningCount: 2 }));
    const toggle = screen.getByTestId("batch-panel-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(screen.getByTestId("batch-panel-badge")).toHaveTextContent("2");
    expect(screen.queryByTestId("batch-panel-dot")).not.toBeInTheDocument();
  });

  it("全终态 completed → 可点 + 绿点", () => {
    render(React.createElement(SessionList, {
      ...BASE, batchRunningCount: 0, batchTerminalStatus: "completed",
    }));
    const toggle = screen.getByTestId("batch-panel-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    const dot = screen.getByTestId("batch-panel-dot");
    expect(dot.getAttribute("data-status")).toBe("completed");
    expect(screen.queryByTestId("batch-panel-badge")).not.toBeInTheDocument();
  });

  it("终态 failed → 可点 + 红点", () => {
    render(React.createElement(SessionList, {
      ...BASE, batchRunningCount: 0, batchTerminalStatus: "failed",
    }));
    const toggle = screen.getByTestId("batch-panel-toggle") as HTMLButtonElement;
    expect(toggle.disabled).toBe(false);
    expect(screen.getByTestId("batch-panel-dot").getAttribute("data-status")).toBe("failed");
  });

  it("在跑优先于终态（不混显示）", () => {
    render(React.createElement(SessionList, {
      ...BASE, batchRunningCount: 1, batchTerminalStatus: "completed",
    }));
    expect(screen.getByTestId("batch-panel-badge")).toBeInTheDocument();
    expect(screen.queryByTestId("batch-panel-dot")).not.toBeInTheDocument();
  });
});
