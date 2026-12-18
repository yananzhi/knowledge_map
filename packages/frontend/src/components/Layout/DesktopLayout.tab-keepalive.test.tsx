/**
 * DesktopLayout.tab-keepalive.test.tsx
 *
 * 用户报障：知识页标签里把竖直滚动条往下拖 → 切到别的标签 → 切回来，滚动位置回到顶部。
 *
 * 根因在 DesktopLayout 的页面区：只渲染 activeTab（`activeTab?.url && ...`），
 * 切标签 = 卸载 PageViewer/iframe，切回 = 重新建 iframe 并重新加载页面。
 * 滚动位置属于 iframe 的 browsing context，浏览上下文一换就归零。
 *
 * 这里用**真实 PageViewer**（server 模式只渲染 <iframe>）做最小复现：
 * 同一个 tab 切走再切回，承载页面的 iframe 节点与 contentWindow 必须还是同一个对象。
 * 用 iframe 身份而不是真的滚一段，是因为 jsdom 不做布局、没有可滚动的视口；
 * 同一个 browsing context 是滚动位置得以保留的充要前提。
 *
 * 但光“不卸载”还不够：真实 Chromium（headed）在祖先 display:none 时会把 iframe
 * 的滚动位置重置为 0（headless Chrome 不复现）。所以非活动包装层必须保留布局盒，
 * 用 visibility:hidden 隐藏——下面的样式断言就是防这个回归。
 */
import { describe, it, expect, vi } from "vitest";
import { render } from "@testing-library/react";
import "@testing-library/jest-dom";
import { DesktopLayout } from "./DesktopLayout.js";
import { makeDesktopLayoutProps } from "./desktopLayoutProps.fixture.js";
import type { Tab } from "../TabBar/TabBar.js";

// 只砍掉与本用例无关的重型邻居；PageViewer 保持真实（要测的就是它的 iframe 生命周期）。
vi.mock("../KnowledgeMap/KnowledgeMap.js", () => ({ KnowledgeMap: () => <div /> }));
vi.mock("../ChatPanel/ChatPanel.js", () => ({ ChatPanel: () => <div /> }));
vi.mock("./SharedOverlays.js", () => ({ SharedOverlays: () => <div /> }));

const PAGE_A = "/api/pages/test-user/math/a.html";
const PAGE_B = "/api/pages/test-user/math/b.html";

const TABS: Tab[] = [
  { id: "map", title: "知识地图" },
  { id: "page-a", title: "页面 A", url: PAGE_A, type: "page" },
  { id: "page-b", title: "页面 B", url: PAGE_B, type: "page" },
];

function renderWithActive(activeTabId: string) {
  const activeTab = TABS.find((tab) => tab.id === activeTabId);
  return render(
    <DesktopLayout {...makeDesktopLayoutProps({ tabs: TABS, activeTabId, activeTab })} />,
  );
}

function rerenderWithActive(
  rerender: ReturnType<typeof render>["rerender"],
  activeTabId: string,
  tabs: Tab[] = TABS,
) {
  const activeTab = tabs.find((tab) => tab.id === activeTabId);
  rerender(<DesktopLayout {...makeDesktopLayoutProps({ tabs, activeTabId, activeTab })} />);
}

function iframeFor(container: HTMLElement, url: string): HTMLIFrameElement | null {
  return container.querySelector<HTMLIFrameElement>(`iframe[src="${url}"]`);
}

describe("DesktopLayout：页面标签切换保活", () => {
  it("切到别的标签再切回，页面 iframe 保活（滚动位置不丢）", () => {
    const { container, rerender } = renderWithActive("page-a");
    const firstA = iframeFor(container, PAGE_A);
    expect(firstA).not.toBeNull();
    const firstWindow = firstA!.contentWindow;

    // 切到 B：用户只是切标签，A 的浏览上下文不应被销毁。
    rerenderWithActive(rerender, "page-b");
    const hiddenA = iframeFor(container, PAGE_A);
    expect(hiddenA, "切走后 A 的 iframe 不应被卸载").toBe(firstA);
    expect(hiddenA?.contentWindow, "A 的 browsing context 不应被重建").toBe(firstWindow);
    const hiddenWrapper = hiddenA?.closest("[data-page-tab]") as HTMLElement | null;
    expect(hiddenWrapper, "非活动标签应隐藏而不是消失").not.toBeNull();
    // 不能用 display:none 隐藏：真实 Chromium（headed）在 display:none 时会重置
    // iframe 的滚动位置，切回来 scrollY 已经是 0。必须保留布局盒，用 visibility 隐藏。
    expect(hiddenWrapper!.style.display, "隐藏标签不能用 display:none（会丢 iframe 滚动位置）").not.toBe("none");
    expect(hiddenWrapper).toHaveStyle({ visibility: "hidden", pointerEvents: "none" });

    // 切回 A：必须还是同一个 iframe（滚动位置就保存在它里面）。
    rerenderWithActive(rerender, "page-a");
    expect(iframeFor(container, PAGE_A)).toBe(firstA);
    expect(iframeFor(container, PAGE_A)?.closest("[data-page-tab]")).toHaveStyle({ visibility: "visible" });
  });

  it("保活不泄漏：关闭标签后它的 iframe 被卸载", () => {
    const { container, rerender } = renderWithActive("page-a");
    expect(iframeFor(container, PAGE_A)).not.toBeNull();

    const remaining = TABS.filter((tab) => tab.id !== "page-a");
    rerenderWithActive(rerender, "map", remaining);

    expect(iframeFor(container, PAGE_A)).toBeNull();
  });
});
