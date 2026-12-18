import { useEffect, useMemo, useState } from "react";
import type { Tab } from "../TabBar/TabBar.js";

/** 页面类标签：有 URL 且不是错题本（错题本是独立视图，不承载可滚动的 iframe）。 */
function isPageTab(tab: Tab): boolean {
  return Boolean(tab.url) && tab.type !== "wrongbook";
}

/**
 * 页面标签保活集合。
 *
 * PageViewer 的 iframe 一旦卸载，iframe 内部的状态（滚动位置、表单、动画）
 * 就随 browsing context 一起丢失。所以页面标签首次激活后保持挂载，
 * 切走只隐藏，切回原样可见。
 *
 * 隐藏必须用 visibility:hidden（保留布局盒），不能用 display:none：
 * 真实 Chromium（headed）在祖先 display:none 时会把 iframe 的滚动位置重置为 0，
 * 切回来还是会回到顶部（headless Chrome 不复现，别只信 headless）。
 *
 * 只保活“访问过”的标签而不是全部：恢复会话时可能有几十个持久化标签，
 * 一次全部挂载会把每个页面都加载一遍。关闭的标签会被立即剔除。
 */
export function useKeepAliveTabIds(tabs: Tab[], activeTabId: string): ReadonlySet<string> {
  const [visited, setVisited] = useState<ReadonlySet<string>>(() => new Set());

  const pageTabIds = useMemo(
    () => new Set(tabs.filter(isPageTab).map((tab) => tab.id)),
    [tabs],
  );

  useEffect(() => {
    setVisited((prev) => {
      const next = new Set([...prev].filter((id) => pageTabIds.has(id)));
      if (pageTabIds.has(activeTabId)) next.add(activeTabId);
      if (next.size === prev.size && [...next].every((id) => prev.has(id))) return prev;
      return next;
    });
  }, [pageTabIds, activeTabId]);

  // 同步并入当前激活标签：首次打开时 effect 还没跑，不能让页面闪空一帧。
  return useMemo(() => {
    const alive = new Set([...visited].filter((id) => pageTabIds.has(id)));
    if (pageTabIds.has(activeTabId)) alive.add(activeTabId);
    return alive;
  }, [visited, pageTabIds, activeTabId]);
}
