import type { LastPage } from "@knowledge-world/shared";
import type { Tab } from "../components/TabBar/TabBar.js";

// ---------------------------------------------------------------------------
// view-state 纯逻辑（无 React依赖，可单测）：lastPage 采集 + LWW 比较 + 本地 rev 存取
// ---------------------------------------------------------------------------

/** 本地已同步 water-mark：全局包 + 每个会话包各自的上次同步时间戳（服务端时间）。 */
export interface ViewStateRev {
  global?: string;
  bySession: Record<string, string>;
}

export function viewStateRevKey(userId: string): string {
  return `knowledge-world:ui:${userId}:viewStateRev`;
}

/**
 * 浏览器指纹（clientId）：一 tab 一号，sessionStorage 存活期（同 tab 刷新不变，
 * 新 tab / 无痕为新号）。PUT 时上报，后端存档，用于多端互相覆盖时定位是哪一边写的。
 */
export function getViewClientId(): string {
  try {
    const KEY = "knowledge-world:view-client-id";
    let id = sessionStorage.getItem(KEY);
    if (!id) {
      id = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      sessionStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    return "tab-unknown";
  }
}

export function readLocalRev(userId: string): ViewStateRev {
  try {
    const stored = localStorage.getItem(viewStateRevKey(userId));
    if (!stored) return { bySession: {} };
    const parsed = JSON.parse(stored) as Partial<ViewStateRev>;
    return {
      global: typeof parsed.global === "string" ? parsed.global : undefined,
      bySession:
        parsed.bySession && typeof parsed.bySession === "object" ? parsed.bySession : {},
    };
  } catch {
    return { bySession: {} };
  }
}

export function writeLocalRev(userId: string, rev: ViewStateRev): void {
  try {
    localStorage.setItem(viewStateRevKey(userId), JSON.stringify(rev));
  } catch { /* quota / 私有模式：同步水位丢失只会导致下次多推一次，无害 */ }
}

/**
 * 服务端包是否比本地新（整包 LWW）。
 * ISO 8601 UTC 字符串可直接按字典序比较；server 缺失 → false；local 缺失 → true。
 */
export function isScopeNewer(
  serverTs: string | undefined,
  localTs: string | undefined,
): boolean {
  if (!serverTs) return false;
  if (!localTs) return true;
  return serverTs > localTs;
}

/** 从 page tab 的 url（/api/pages/{user}/{nodeId}/{file}）解析 nodeId/htmlFile。 */
function parsePageUrl(url: string): { nodeId: string; htmlFile: string } | null {
  const m = url.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/]+)$/);
  if (!m) return null;
  return { nodeId: m[1]!, htmlFile: m[2]! };
}

/**
 * 按 activeTab 采集 lastPage（“记住最近页面”语义）：
 * - active 为 page/wrongbook → 快照当前页；
 * - active 为 map/help/preview/未知 → 保留上一次（prev）。
 */
export function pickLastPage(
  tabs: Tab[],
  activeTabId: string,
  prev: LastPage | null,
): LastPage | null {
  const active = tabs.find((t) => t.id === activeTabId);
  if (!active) return prev;
  if (active.type === "wrongbook" && active.wrongbookNodeId) {
    return {
      tabId: active.id,
      title: active.title,
      type: "wrongbook",
      wrongbookNodeId: active.wrongbookNodeId,
    };
  }
  if (active.type === "note" && active.noteScope && active.noteNodeId && active.noteUid) {
    return {
      tabId: active.id,
      title: active.title,
      type: "note",
      noteScope: active.noteScope,
      noteNodeId: active.noteNodeId,
      noteUid: active.noteUid,
    };
  }
  if (active.url && (active.type === undefined || active.type === "page")) {
    const parsed = parsePageUrl(active.url);
    if (!parsed) return prev;
    return {
      tabId: active.id,
      title: active.title,
      url: active.url,
      type: "page",
      nodeId: parsed.nodeId,
      htmlFile: parsed.htmlFile,
    };
  }
  return prev;
}
