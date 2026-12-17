import { useSyncExternalStore } from "react";
import {
  getActiveNoteChatProvider,
  subscribeNoteChatProviders,
  type ActiveNoteChatProvider,
} from "../services/notes/note-chat-context.js";

/**
 * 订阅指定笔记页的聊天目标 provider。传入 null 时明确返回 null，避免地图
 * 标签页误用已注册的笔记 provider。
 */
export function useActiveNoteChatProvider(tabId: string | null): ActiveNoteChatProvider | null {
  return useSyncExternalStore(
    subscribeNoteChatProviders,
    () => (tabId ? getActiveNoteChatProvider(tabId) : null),
    () => (tabId ? getActiveNoteChatProvider(tabId) : null),
  );
}
