import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { ToolResultCard } from "./ToolResultCard.js";

describe("ToolResultCard", () => {
  it("renders loading status with blue bar and icon", () => {
    render(<ToolResultCard call_id="c1" display="正在更新地图..." status="loading" />);
    const card = screen.getByText("正在更新地图...").closest(".tool-result-card")!;
    const bar = card.firstChild as HTMLElement;
    expect(bar.style.backgroundColor).toBe("rgb(24, 144, 255)"); // #1890ff
    expect(screen.getByText("⏳")).toBeInTheDocument();
  });

  it("renders success status with green bar and icon", () => {
    render(<ToolResultCard call_id="c2" display="已添加节点" status="success" />);
    const card = screen.getByText("已添加节点").closest(".tool-result-card")!;
    const bar = card.firstChild as HTMLElement;
    expect(bar.style.backgroundColor).toBe("rgb(82, 196, 26)"); // #52c41a
    expect(screen.getByText("✓")).toBeInTheDocument();
  });

  it("renders error status with red bar and icon", () => {
    render(<ToolResultCard call_id="c3" display="操作失败" status="error" />);
    const card = screen.getByText("操作失败").closest(".tool-result-card")!;
    const bar = card.firstChild as HTMLElement;
    expect(bar.style.backgroundColor).toBe("rgb(255, 77, 79)"); // #ff4d4f
    expect(screen.getByText("✕")).toBeInTheDocument();
  });

  it("renders rejected status with yellow bar and icon", () => {
    render(<ToolResultCard call_id="c4" display="操作被拦截" status="rejected" rejection_reason="未验证掌握" />);
    const card = screen.getByText("操作被拦截").closest(".tool-result-card")!;
    const bar = card.firstChild as HTMLElement;
    expect(bar.style.backgroundColor).toBe("rgb(250, 173, 20)"); // #faad14
    expect(screen.getByText("⊘")).toBeInTheDocument();
    expect(screen.getByText("未验证掌握")).toBeInTheDocument();
  });

  it("toggles detail on click when detail is provided", () => {
    render(<ToolResultCard call_id="c5" display="已添加节点" detail="创建了 math-fraction 节点" status="success" />);
    expect(screen.queryByText("创建了 math-fraction 节点")).not.toBeInTheDocument();

    // Click to expand
    fireEvent.click(screen.getByText("已添加节点"));
    expect(screen.getByText("创建了 math-fraction 节点")).toBeInTheDocument();

    // Click to collapse
    fireEvent.click(screen.getByText("已添加节点"));
    expect(screen.queryByText("创建了 math-fraction 节点")).not.toBeInTheDocument();
  });

  it("renders link as anchor tag", () => {
    render(<ToolResultCard call_id="c6" display="生成学习页" link="/page/math-fraction" status="success" />);
    const link = screen.getByText("查看详情 →");
    expect(link.tagName).toBe("A");
    expect(link).toHaveAttribute("href", "/page/math-fraction");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("does not show expand arrow when no detail", () => {
    render(<ToolResultCard call_id="c7" display="简单操作" status="success" />);
    expect(screen.queryByText("▲")).not.toBeInTheDocument();
    expect(screen.queryByText("▼")).not.toBeInTheDocument();
  });
});
