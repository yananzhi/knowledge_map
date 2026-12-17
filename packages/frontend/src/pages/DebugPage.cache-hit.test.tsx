/**
 * TITLE-3：CacheHitView 会话标题列（mock 数据直 render，不过 poll）。
 */
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { CacheHitView } from "./DebugPage.js";

const DATA = {
  sessions: [
    { session_id: "s_1", title: "勾股定理学习", requests: 1, cacheRead: 60, input: 100, hitRate: 0.6, cache_rows: 1, updated_at: "2026-09-16T00:00:00.000Z" },
    { session_id: "s_2", title: null, requests: 1, cacheRead: 0, input: 50, hitRate: 0, cache_rows: 1, updated_at: "2026-09-16T00:00:00.000Z" },
  ],
  unattributed_files: 2,
};

describe("TITLE-3：会话标题列", () => {
  it("有标题显示标题，无标题显示 —", () => {
    render(React.createElement(CacheHitView, { data: DATA }));
    expect(screen.getByText("勾股定理学习")).toBeInTheDocument();
    expect(screen.getByText("标题")).toBeInTheDocument();
    // s_2 行 title 为 null → —（表格内至少有一个 — 单元格）
    const dashes = screen.getAllByText("—");
    expect(dashes.length).toBeGreaterThanOrEqual(1);
  });

  it("未归属行保留", () => {
    render(React.createElement(CacheHitView, { data: DATA }));
    expect(screen.getByText(/未归属文件 2/)).toBeInTheDocument();
  });
});
