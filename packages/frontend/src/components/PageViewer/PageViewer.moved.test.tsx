import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "@testing-library/jest-dom";
import React from "react";
import { PageViewer, parsePageUrl } from "./PageViewer.js";

vi.mock("../../contexts/DeploymentModeContext.js", () => ({
  useDeploymentMode: () => "server",
}));

vi.mock("../../services/api/index.js", () => ({
  getDefaultBaseUrl: () => "",
  setDefaultTransport: vi.fn(),
}));

const mocks = vi.hoisted(() => ({
  apiFindMovedTarget: vi.fn(),
  getCurrentMapId: vi.fn().mockReturnValue(null),
  getUserId: vi.fn().mockReturnValue("testuser"),
}));

vi.mock("../../services/api/operations.js", () => ({
  apiFindMovedTarget: mocks.apiFindMovedTarget,
}));

vi.mock("../../services/map-scope.js", () => ({
  getCurrentMapId: mocks.getCurrentMapId,
}));

vi.mock("../../services/config.js", () => ({
  getUserId: mocks.getUserId,
}));

describe("parsePageUrl", () => {
  it("解析显式地图地址", () => {
    expect(parsePageUrl("/api/users/u1/maps/map-a/pages/function/intro.html")).toEqual({
      userId: "u1",
      mapId: "map-a",
      nodeId: "function",
      fileName: "intro.html",
    });
  });

  it("解析旧式地址（mapId null）与绝对地址/viz", () => {
    expect(parsePageUrl("/api/pages/u1/function/intro.html")).toEqual({
      userId: "u1",
      mapId: null,
      nodeId: "function",
      fileName: "intro.html",
    });
    expect(
      parsePageUrl("http://localhost:3001/api/pages/u1/function/viz/a.html?x=1"),
    ).toEqual({ userId: "u1", mapId: null, nodeId: "function", fileName: "a.html" });
  });

  it("非页面地址返回 null", () => {
    expect(parsePageUrl("/manual/quick-start.html")).toBeNull();
    expect(parsePageUrl("/?user=u1")).toBeNull();
  });
});

describe("PageViewer P2-2c 已移入占位", () => {
  let container: HTMLElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    mocks.apiFindMovedTarget.mockReset();
    mocks.getCurrentMapId.mockReset();
    mocks.getCurrentMapId.mockReturnValue("map-a");
  });

  afterEach(() => {
    document.body.removeChild(container);
  });

  function stubJsonErrorFrame(): HTMLIFrameElement {
    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    Object.defineProperty(iframe, "contentDocument", {
      value: { contentType: "application/json", body: { textContent: '{"error":"Page not found"}' } },
      configurable: true,
    });
    return iframe;
  }

  it("404 JSON + 查到移入记录 → 展示已移入与打开目标", async () => {
    mocks.apiFindMovedTarget.mockResolvedValue({
      targetMapId: "map-b",
      targetMapName: "函数专题",
      targetNodeId: "function",
      targetFile: "intro.html",
      operationId: "op-1",
    });
    const onOpenMovedTarget = vi.fn();
    render(
      <PageViewer
        url="/api/users/u1/maps/map-a/pages/function/intro.html"
        onOpenMovedTarget={onOpenMovedTarget}
      />,
      { container },
    );
    fireEvent.load(stubJsonErrorFrame());
    const notice = await screen.findByTestId("page-moved-notice");
    expect(notice).toHaveTextContent("函数专题");
    expect(notice).toHaveTextContent("function");
    expect(mocks.apiFindMovedTarget).toHaveBeenCalledWith("testuser", {
      fromMapId: "map-a",
      nodeId: "function",
      sourceFile: "intro.html",
    });
    fireEvent.click(screen.getByTestId("page-moved-open"));
    expect(onOpenMovedTarget).toHaveBeenCalledWith({
      targetMapId: "map-b",
      targetMapName: "函数专题",
      targetNodeId: "function",
      targetFile: "intro.html",
      operationId: "op-1",
      sourceUrl: "/api/users/u1/maps/map-a/pages/function/intro.html",
    });
  });

  it("查不到移入记录 → 展示不存在、无按钮", async () => {
    mocks.apiFindMovedTarget.mockResolvedValue(null);
    render(<PageViewer url="/api/users/u1/maps/map-a/pages/function/intro.html" />, { container });
    fireEvent.load(stubJsonErrorFrame());
    expect(await screen.findByTestId("page-moved-notice")).toBeInTheDocument();
    expect(screen.queryByTestId("page-moved-open")).not.toBeInTheDocument();
  });

  it("正常 HTML 不触发占位", async () => {
    render(<PageViewer url="/api/users/u1/maps/map-a/pages/function/intro.html" />, { container });
    const iframe = container.querySelector("iframe") as HTMLIFrameElement;
    Object.defineProperty(iframe, "contentDocument", {
      value: { contentType: "text/html", body: { textContent: "正文" } },
      configurable: true,
    });
    fireEvent.load(iframe);
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByTestId("page-moved-notice")).not.toBeInTheDocument();
    expect(mocks.apiFindMovedTarget).not.toHaveBeenCalled();
  });

  it("旧式地址用当前图做 fromMap", async () => {
    mocks.apiFindMovedTarget.mockResolvedValue(null);
    render(<PageViewer url="/api/pages/u1/function/intro.html" />, { container });
    fireEvent.load(stubJsonErrorFrame());
    await screen.findByTestId("page-moved-notice");
    expect(mocks.apiFindMovedTarget).toHaveBeenCalledWith("testuser", {
      fromMapId: "map-a",
      nodeId: "function",
      sourceFile: "intro.html",
    });
  });
});
