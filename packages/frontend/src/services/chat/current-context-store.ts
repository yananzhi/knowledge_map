import type { Tab } from "../../components/TabBar/TabBar.js";

export type ChatContextType = "note" | "page" | "exam";

export interface ChatNoteCandidate {
  kind: "note";
  nodeId: string;
  noteUid: string;
  title: string;
  tabId?: string;
  readOnly?: boolean;
  /** Note identity scope (user/map) captured from the tab; used when targeting the note for summarize/write. */
  scope?: { userId: string; mapId: string | null };
  openedAt: number;
}

export interface ChatPageCandidate {
  kind: "page" | "exam";
  nodeId: string;
  htmlFile: string;
  title: string;
  nodeType?: string;
  tabId?: string;
  openedAt: number;
}

export type ChatContextCandidate = ChatNoteCandidate | ChatPageCandidate;

export interface ChatContextSnapshot {
  note: ChatNoteCandidate | null;
  page: ChatPageCandidate | null;
  exam: ChatPageCandidate | null;
  recent: {
    note: ChatNoteCandidate[];
    page: ChatPageCandidate[];
    exam: ChatPageCandidate[];
  };
}

interface PersistedState {
  current: { note: string | null; page: string | null; exam: string | null };
  recent: { note: ChatNoteCandidate[]; page: ChatPageCandidate[]; exam: ChatPageCandidate[] };
}

export const CHAT_CONTEXT_RECENT_LIMIT = 10;
const STORAGE_PREFIX = "knowledge-world:ui:";

function emptyPersistedState(): PersistedState {
  return {
    current: { note: null, page: null, exam: null },
    recent: { note: [], page: [], exam: [] },
  };
}

export function noteCandidateKey(nodeId: string, noteUid: string): string {
  return `${nodeId}:${noteUid}`;
}

export function pageCandidateKey(nodeId: string, htmlFile: string): string {
  return `${nodeId}:${htmlFile}`;
}

export function candidateKey(candidate: ChatContextCandidate): string {
  return candidate.kind === "note"
    ? noteCandidateKey(candidate.nodeId, candidate.noteUid)
    : pageCandidateKey(candidate.nodeId, candidate.htmlFile);
}

function storageKeyFor(userId: string, mapId: string | null): string {
  return `${STORAGE_PREFIX}${userId}:chatContext:v1:${mapId ?? "_"}`;
}

function loadState(key: string): PersistedState {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return emptyPersistedState();
    const parsed = JSON.parse(raw) as Partial<PersistedState> | null;
    if (!parsed || typeof parsed !== "object") return emptyPersistedState();
    const base = emptyPersistedState();
    const recent = parsed.recent ?? base.recent;
    const clean = <T extends ChatContextCandidate>(list: unknown): T[] =>
      Array.isArray(list)
        ? list.filter((x): x is T => !!x && typeof x === "object" && typeof (x as { title?: unknown }).title === "string").slice(0, CHAT_CONTEXT_RECENT_LIMIT)
        : [];
    const current = parsed.current ?? base.current;
    return {
      current: {
        note: typeof current.note === "string" ? current.note : null,
        page: typeof current.page === "string" ? current.page : null,
        exam: typeof current.exam === "string" ? current.exam : null,
      },
      recent: {
        note: clean<ChatNoteCandidate>(recent.note),
        page: clean<ChatPageCandidate>(recent.page),
        exam: clean<ChatPageCandidate>(recent.exam),
      },
    };
  } catch {
    return emptyPersistedState();
  }
}

function resolveCurrent<T extends ChatContextCandidate>(recent: T[], key: string | null): T | null {
  if (!key) return null;
  return recent.find((item) => candidateKey(item) === key) ?? null;
}

function buildSnapshot(state: PersistedState): ChatContextSnapshot {
  return {
    note: resolveCurrent(state.recent.note, state.current.note),
    page: resolveCurrent(state.recent.page, state.current.page),
    exam: resolveCurrent(state.recent.exam, state.current.exam),
    recent: {
      note: state.recent.note.slice(),
      page: state.recent.page.slice(),
      exam: state.recent.exam.slice(),
    },
  };
}

let activeStorageKey: string | null = null;
let state: PersistedState = emptyPersistedState();
let snapshot: ChatContextSnapshot = buildSnapshot(state);
const listeners = new Set<() => void>();

function emit(): void {
  snapshot = buildSnapshot(state);
  for (const listener of listeners) listener();
}

function persist(): void {
  if (!activeStorageKey) return;
  try {
    localStorage.setItem(activeStorageKey, JSON.stringify(state));
  } catch { /* quota / private mode：上下文仍保留在内存，不阻塞聊天 */ }
}

/** 配置当前 用户 + 地图 的上下文存储；首次或切换地图时从 localStorage 恢复已存槽位/最近列表。 */
export function configureCurrentContextStore(userId: string, mapId: string | null): void {
  const key = storageKeyFor(userId, mapId);
  if (key === activeStorageKey) return;
  activeStorageKey = key;
  state = loadState(key);
  emit();
}

/** 测试用：重置模块状态与内存 listeners。 */
export function resetCurrentContextStoreForTests(): void {
  activeStorageKey = null;
  state = emptyPersistedState();
  snapshot = buildSnapshot(state);
  listeners.clear();
}

export function subscribeCurrentContextStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getCurrentContextSnapshot(): ChatContextSnapshot {
  return snapshot;
}

function parsePageIdentity(tab: Tab): { nodeId: string; htmlFile: string } | null {
  if (!tab.url) return null;
  const patterns = [
    /\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/?#]+)(?:[?#].*)?$/,
    /\/api\/users\/[^/]+\/maps\/[^/]+\/pages\/([^/]+)\/(?:viz\/)?([^/?#]+)(?:[?#].*)?$/,
  ];
  for (const pattern of patterns) {
    const m = tab.url.match(pattern);
    if (m) {
      try {
        return { nodeId: decodeURIComponent(m[1]!), htmlFile: decodeURIComponent(m[2]!) };
      } catch {
        return { nodeId: m[1]!, htmlFile: m[2]! };
      }
    }
  }
  return null;
}

/** 把一个标签页映射为上下文候选；非三槽对象（map/help/wrongbook/preview/依赖图）返回 null。 */
export function candidateFromTab(tab: Tab | null | undefined): ChatContextCandidate | null {
  if (!tab || tab.id === "map") return null;
  const now = Date.now();
  if (tab.type === "note") {
    if (!tab.noteNodeId || !tab.noteUid) return null;
    return {
      kind: "note",
      nodeId: tab.noteNodeId,
      noteUid: tab.noteUid,
      title: tab.title || tab.noteNodeId,
      tabId: tab.id,
      ...(tab.noteReadOnly ? { readOnly: true } : {}),
      ...(tab.noteScope ? { scope: { userId: tab.noteScope.userId, mapId: tab.noteScope.mapId } } : {}),
      openedAt: now,
    };
  }
  const isPageTab = tab.type === "page" || (tab.type === undefined && !tab.url?.includes("/manual/"));
  if (!isPageTab) return null;
  const identity = parsePageIdentity(tab);
  if (!identity) return null;
  const nodeType = tab.nodeType;
  if (nodeType === "page:note" || nodeType === "page:wrongbook") return null;
  const kind: "page" | "exam" = nodeType === "page:quiz" ? "exam" : "page";
  return {
    kind,
    nodeId: identity.nodeId,
    htmlFile: identity.htmlFile,
    title: tab.title || identity.nodeId,
    ...(nodeType ? { nodeType } : {}),
    tabId: tab.id,
    openedAt: now,
  };
}

function upsertAndSelect(candidate: ChatContextCandidate): void {
  const type: ChatContextType = candidate.kind;
  const key = candidateKey(candidate);
  const list = state.recent[type] as ChatContextCandidate[];
  const existingIndex = list.findIndex((item) => candidateKey(item) === key);
  const previous = existingIndex >= 0 ? list[existingIndex] : undefined;
  // 保留原 openedAt 排序？重新打开/激活即刷新时间并置顶（"最后一次打开"）。
  const merged = { ...(previous ?? {}), ...candidate, openedAt: candidate.openedAt } as ChatContextCandidate;
  const next = [merged, ...list.filter((item) => candidateKey(item) !== key)].slice(0, CHAT_CONTEXT_RECENT_LIMIT);
  (state.recent as Record<ChatContextType, ChatContextCandidate[]>)[type] = next;
  state.current[type] = key;
  persist();
  emit();
}

/**
 * 打开/激活一个标签页：自动更新对应槽位（最后一次打开）。
 * 只处理笔记 / 学习页面 / 考试（page:quiz）；清空后的槽位只有出现新的同类打开/激活时才回填。
 */
export function recordOpenedTab(tab: Tab | null | undefined): void {
  const candidate = candidateFromTab(tab);
  if (!candidate) return;
  upsertAndSelect(candidate);
}

/** 用户在列表里手动切换槽位；key=null 表示清空显示为空。 */
export function selectCurrentContext(type: ChatContextType, key: string | null): void {
  if (key === null) {
    clearCurrentContext(type);
    return;
  }
  const found = (state.recent[type] as ChatContextCandidate[]).find((item) => candidateKey(item) === key);
  if (!found) return;
  state.current[type] = key;
  persist();
  emit();
}

/** 清空槽位（× / 不指定）：保持为空，不会自动回填；recent 列表保留供手动恢复。 */
export function clearCurrentContext(type: ChatContextType): void {
  if (state.current[type] === null) return;
  state.current[type] = null;
  persist();
  emit();
}

/** 发送前构造 current_context：三键恒在，空槽为 null。 */
export function buildCurrentContextPayload(snap: ChatContextSnapshot): {
  note: { nodeId: string; noteUid: string; title: string; readOnly?: boolean } | null;
  page: { nodeId: string; htmlFile: string; title: string; nodeType?: string } | null;
  exam: { nodeId: string; htmlFile: string; title: string; nodeType?: string } | null;
} {
  return {
    note: snap.note
      ? {
          nodeId: snap.note.nodeId,
          noteUid: snap.note.noteUid,
          title: snap.note.title,
          ...(snap.note.readOnly ? { readOnly: true } : {}),
        }
      : null,
    page: snap.page
      ? {
          nodeId: snap.page.nodeId,
          htmlFile: snap.page.htmlFile,
          title: snap.page.title,
          ...(snap.page.nodeType ? { nodeType: snap.page.nodeType } : {}),
        }
      : null,
    exam: snap.exam
      ? {
          nodeId: snap.exam.nodeId,
          htmlFile: snap.exam.htmlFile,
          title: snap.exam.title,
          nodeType: snap.exam.nodeType ?? "page:quiz",
        }
      : null,
  };
}
