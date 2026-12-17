import type { MobileView } from "../MobileBottomNav/MobileBottomNav.js";
import type { Tab } from "../TabBar/TabBar.js";

/**
 * 进入聊天时只保留笔记页作为隐藏的活动页，让 NoteViewer 及其聊天目标
 * provider 继续存活。其他页签和离开聊天视图时仍按原行为回到列表。
 */
export function nextMobileSelectedPageId(
  view: MobileView,
  currentId: string | null,
  tabs: readonly Tab[],
): string | null {
  if (view !== "chat" || !currentId) return null;
  return tabs.find((tab) => tab.id === currentId)?.type === "note" ? currentId : null;
}
