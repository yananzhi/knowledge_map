import type { NoteChatTarget, NoteScope, SelectionContext } from "@knowledge-world/shared";
import { createNoteRequestId } from "./request-id.js";

/** 当前笔记页能提供的目标部分；请求号按每次发送单独生成。 */
export type ActiveNoteChatTarget = Omit<NoteChatTarget, "requestId">;

export interface ActiveNoteChatProvider {
  readonly tabId: string;
  readonly scope: NoteScope;
  /** 发送前等待人工稿成功；失败时调用方应保留输入且不发送。 */
  flush: () => Promise<boolean>;
  /** 返回发送时的最新已保存稿目标；笔记尚未就绪时返回 null。 */
  getTarget: (selectionContexts?: readonly SelectionContext[]) => ActiveNoteChatTarget | null;
  /**
   * Optional explicit refusal when the target exists but cannot be used safely
   * (for example a selection that cannot be mapped to Markdown source offsets).
   */
  getTargetError?: (selectionContexts?: readonly SelectionContext[]) => string | null;
  /** AI 应用成功后，在本机无未保存修改时从服务端重新装载正文。 */
  refreshFromServer?: () => Promise<boolean>;
}

export type NoteChatTargetResolution =
  | { readonly status: "none" }
  | { readonly status: "not-ready" }
  | { readonly status: "blocked"; readonly reason: string }
  | { readonly status: "ready"; readonly target: NoteChatTarget };

const providers = new Map<string, ActiveNoteChatProvider>();
let currentTabId: string | null = null;
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of listeners) listener();
}

/** Subscribe to active-provider registration changes (used by the chat reference bar). */
export function subscribeNoteChatProviders(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function registerActiveNoteChatProvider(provider: ActiveNoteChatProvider): () => void {
  providers.set(provider.tabId, provider);
  currentTabId = provider.tabId;
  notifyListeners();
  return () => {
    if (providers.get(provider.tabId) !== provider) return;
    providers.delete(provider.tabId);
    if (currentTabId === provider.tabId) currentTabId = null;
    notifyListeners();
  };
}

export function getActiveNoteChatProvider(tabId?: string | null): ActiveNoteChatProvider | null {
  if (tabId) return providers.get(tabId) ?? null;
  return currentTabId ? providers.get(currentTabId) ?? null : null;
}

export async function resolveActiveNoteChatTarget(
  tabId?: string | null,
  requestId: string = createNoteRequestId(),
  selectionContexts?: readonly SelectionContext[],
): Promise<NoteChatTargetResolution> {
  const provider = getActiveNoteChatProvider(tabId);
  if (!provider) return { status: "none" };

  let flushed: boolean;
  try {
    flushed = await provider.flush();
  } catch (err) {
    console.warn("[note-chat] failed to finish saving the active note", err instanceof Error ? err.message : String(err));
    return { status: "not-ready" };
  }
  if (!flushed) return { status: "not-ready" };

  // 划选菜单发起的提问使用右键时捕获的选区快照，不因实时选区丢失/不可映射而拒发消息。
  const targetError = selectionContexts && selectionContexts.length > 0
    ? undefined
    : provider.getTargetError?.();
  if (targetError) return { status: "blocked", reason: targetError };
  const target = provider.getTarget(selectionContexts);
  if (!target) return { status: "not-ready" };
  return { status: "ready", target: { ...target, requestId } };
}

/** 仅测试使用：清空注册表，避免用例间共享活动笔记。 */
export function resetActiveNoteChatProviders(): void {
  providers.clear();
  currentTabId = null;
  notifyListeners();
}
