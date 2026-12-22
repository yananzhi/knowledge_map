/**
 * MessageContent 应用内页面链接拦截测试（BUG 修复）。
 *
 * Bug：AI 正文 markdown 从 tool result 复制了 `/api/pages/...` URL，
 * components.a 白名单只有 #kw-settings/#kw-manual--*，其余一律
 * <a target="_blank"> → 浏览器新标签（Electron 下还会跳出系统浏览器），
 * 预期是在应用内 PageViewer 打开。
 */
import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "@testing-library/jest-dom";
import { MessageContent } from "./MessageContent.js";

const t = (key: string) => key;

const PAGE_LINK_MD =
  "👉 点击开始第2课：[光的反射与平面镜成像 - 互动学习页](/api/pages/u1/light-reflection/light-reflection.html)";

describe("MessageContent - 应用内页面链接拦截", () => {
  it("explicit map page links open inside the app with their query and anchor", () => {
    const onOpenPage = vi.fn();
    render(<MessageContent
      content="[Updated page](http://localhost:3001/api/users/default/maps/map-physics/pages/metric-diagonal/lesson.html?v=2#table)"
      streaming={false}
      onOpenPage={onOpenPage}
      t={t}
    />);
    fireEvent.click(screen.getByRole("link", { name: "Updated page" }));
    expect(onOpenPage).toHaveBeenCalledWith(
      "/api/users/default/maps/map-physics/pages/metric-diagonal/lesson.html?v=2#table",
      "Updated page",
    );
  });

  it("相对路径 /api/pages/ 链接点击调用 onOpenPage（应用内打开，不再 target=_blank）", () => {
    const onOpenPage = vi.fn();
    render(
      <MessageContent content={PAGE_LINK_MD} streaming={false} onOpenPage={onOpenPage} t={t} />,
    );
    const link = screen.getByText("光的反射与平面镜成像 - 互动学习页");
    fireEvent.click(link);
    expect(onOpenPage).toHaveBeenCalledTimes(1);
    expect(onOpenPage).toHaveBeenCalledWith(
      "/api/pages/u1/light-reflection/light-reflection.html",
      "光的反射与平面镜成像 - 互动学习页",
    );
  });

  it("绝对 URL（任意 host）pathname 含 /api/pages/ 也拦截，回调站内相对路径", () => {
    const onOpenPage = vi.fn();
    render(
      <MessageContent
        content="[互动学习页](http://localhost:3001/api/pages/u1/light/light.html)"
        streaming={false}
        onOpenPage={onOpenPage}
        t={t}
      />,
    );
    fireEvent.click(screen.getByText("互动学习页"));
    expect(onOpenPage).toHaveBeenCalledWith("/api/pages/u1/light/light.html", "互动学习页");
  });

  it("外部链接（https://example.com）仍渲染 <a target=_blank> 兜底（回归保护）", () => {
    const onOpenPage = vi.fn();
    render(
      <MessageContent
        content="[参考文档](https://example.com/physics)"
        streaming={false}
        onOpenPage={onOpenPage}
        t={t}
      />,
    );
    const a = screen.getByText("参考文档").closest("a");
    expect(a).not.toBeNull();
    expect(a).toHaveAttribute("target", "_blank");
    expect(a).toHaveAttribute("href", "https://example.com/physics");
    fireEvent.click(screen.getByText("参考文档"));
    expect(onOpenPage).not.toHaveBeenCalled();
  });

  it("/api/ 下非 pages 路径不误拦（如 /api/config）", () => {
    const onOpenPage = vi.fn();
    render(
      <MessageContent
        content="[配置](/api/config/u1/llms)"
        streaming={false}
        onOpenPage={onOpenPage}
        t={t}
      />,
    );
    const a = screen.getByText("配置").closest("a");
    expect(a).not.toBeNull();
    expect(a).toHaveAttribute("target", "_blank");
  });

  it("未传 onOpenPage 时页面链接维持 _blank 兜底（向后兼容）", () => {
    render(<MessageContent content={PAGE_LINK_MD} streaming={false} t={t} />);
    const a = screen.getByText("光的反射与平面镜成像 - 互动学习页").closest("a");
    expect(a).not.toBeNull();
    expect(a).toHaveAttribute("target", "_blank");
  });
});
