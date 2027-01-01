import React, { useState, useRef, useEffect, useCallback, useImperativeHandle, useMemo } from "react";
import { useTranslation } from "react-i18next";
import {
  apiSendMessage,
  apiAbortChat,
  apiListSessions,
  apiGetSession,
  apiCompactSession,
  apiCreateSession,
  apiActivateSession,
  apiDeleteSession,
  apiUpdateSessionTitle,
  apiGetGuidance,
  apiGetConfig,
  apiGetTurnStatus,
  apiSubmitAskResponse,
  apiGetPendingAsk,
  apiGetBatchProgress,
  apiListSessionBatches,
  apiGetSessionCacheStats,
  apiGetLlmCatalog,
  apiSummarizeNoteFromMessage,
  type ToolResultItem,
  type AskUserPayload,
  type SessionCacheView,
  type ChatImageUpload,
  type EffectiveModel,
  type LlmCatalogEntry,
} from "../../services/api/index.js";
import { getDefaultBaseUrl } from "../../services/api/transport.js";
import type { ValidationWarning } from "../../services/transport.js";
import { updateValidationWarnings } from "./validation-warnings.js";
import { AskUserCard } from "../AskUserCard/AskUserCard.js";
import { useChatSyncPoller } from "../../hooks/useChatSyncPoller.js";
import { usePersistedState } from "../../hooks/usePersistedState.js";
import { useActiveNoteChatProvider } from "../../hooks/useActiveNoteChatProvider.js";
import { NoteProposalCard } from "../NoteProposalCard/NoteProposalCard.js";
import { getUserId } from "../../services/config.js";
import { getCurrentMapId, registerMapSwitchGuard } from "../../services/map-scope.js";
import { confirmDialog } from "../AppDialog/index.js";
import { useMapsOptional } from "../../contexts/MapContext.js";
import {
  resolveLastSessionId,
  writeLastSessionId,
  clearLastSessionId,
} from "../../services/chat-local-keys.js";
import { sessionHandoffId, resolveInitialSession, clearSessionHint } from "../../services/session-hint.js";
import { ToolResultCard } from "../ToolResultCard/ToolResultCard.js";
import { ModelSeat } from "./ModelSeat.js";
import { ModelIcon } from "../ModelIcon.js";
import { CurrentContextRows } from "./CurrentContextRows.js";
import "./ChatComposer.css";
import {
  buildCurrentContextPayload,
  configureCurrentContextStore,
  getCurrentContextSnapshot,
  recordOpenedTab,
  selectCurrentContext,
  clearCurrentContext,
  subscribeCurrentContextStore,
  type ChatContextSnapshot,
} from "../../services/chat/current-context-store.js";
import { SessionList } from "../SessionList/SessionList.js";
import { MessageContent } from "./MessageContent.js";
import { StatsPills } from "./StatsPills.js";
import { TurnStatsFooter } from "./TurnStatsFooter.js";
import { BatchProgressPanel } from "../BatchProgressPanel/BatchProgressPanel.js";
import { BatchInlineStatus } from "./BatchInlineStatus.js";
import { friendlyErrorMsg, toLocalMessage, formatPlaceholderTitle, messageBatchIds, parseNoteProposalRef } from "./chat-helpers.js";
import type { SessionMeta, ChatGuidanceWord, NoteScope, SelectionContext, CurrentContext, FALLBACK_GUIDANCE as FALLBACK_GUIDANCE_TYPE } from "@knowledge-world/shared";
import { describeSelectionLocation, describeSelectionSource } from "../../services/selection/selection-format.js";
import { FALLBACK_GUIDANCE, SELECTION_CONTEXTS_MAX, SELECTION_INSTRUCTION_MAX_CHARS } from "@knowledge-world/shared";
import {
  getActiveNoteChatProvider,
  resolveActiveNoteChatTarget,
  type NoteChatTargetResolution,
} from "../../services/notes/note-chat-context.js";
import { createNoteRequestId } from "../../services/notes/request-id.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { formatRelativeTime, shouldShowTimeSeparator, formatSeparatorTime } from "../../utils/time.js";
import { playNotifySound, stopNotifySound, unlockNotifyAudio } from "../../utils/notify-sound.js";
import { batchProgressReducer, type BatchProgressState } from "./batch-progress-reducer.js";
import type { BatchProgressEvent } from "./batch-progress-types.js";
import { batchSnapshotToEvents, isBatchSnapshotTerminal } from "./batch-snapshot.js";
import "katex/dist/katex.min.css";

export interface ChatPanelHandle {
  sendMessage: (text: string) => void;
  /** 划选菜单直接发送：带选区上下文（文本 + 来源/位置），立即发往当前会话。 */
  sendMessageWithSelection: (text: string, selectionContext: SelectionContext) => void;
  /** 划选菜单「填入到会话」：只把选区卡片与可选要求填入输入区，不发送；可多次累积。 */
  addSelectionToInput: (prompt: string, selectionContext: SelectionContext) => void;
  /** Cross-device view-state restore: load a session by id (same path as clicking it). */
  loadSessionById: (sessionId: string) => Promise<void>;  /**
   * 外部**预填**输入框（不发送）：如 Skill 管理面板的「用对话创建」——
   * 用户要能先改一改那句话再发，所以这里只填不发（发由用户按发送键 / 或调用方改调 sendMessage）。
   */
  prefillInput: (text: string) => void;
  /** Re-fetch LLM config and update llmConfigured state (e.g. after SettingsPanel saves) */
  refreshConfig: (openModelPicker?: boolean) => Promise<void>;
}

interface ChatPanelProps {
  onMapUpdate?: (updatedNodeIds?: string[]) => void;
  /** Notified when streaming starts/stops — lets the parent pause map sync polling. */
  onStreamingChange?: (streaming: boolean) => void;
  selectedNodeId?: string | null;
  selectedNodeLabel?: string;
  onClearSelectedNode?: () => void;
  /** Single active tab snapshot (from Layout.activeTab). Null means map or no tab. */
  activeTab?: import("../TabBar/TabBar.js").Tab | null;
  /** All open tabs (Layout) — used to classify active tab into current-note/page/exam slots. */
  tabs?: import("../TabBar/TabBar.js").Tab[];
  /** Active tab id (Layout) — with `tabs`, lets the chat panel observe activation changes reliably. */
  activeTabId?: string;
  onOpenPage?: (url: string, title?: string) => void;
  onOpenNote?: (nodeId: string, label: string, noteUid: string, readOnly: boolean, scope: NoteScope) => void;
  onLocateNode?: (nodeId: string) => void;
  onOpenSettings?: () => void;
  onManageModels?: (configId?: string) => void;
  /** Open a help/manual page by page_id (e.g. "faq", "settings-guide") */
  onOpenHelpPage?: (pageId: string) => void;
  /**
   * Notified when the active session changes — lets Layout mirror it for view-state sync.
   * baseline=true 表示非手势恢复（挂载 LS/缓存恢复、远端应用），Layout 只镜像不推送；
   * 手势切换（点选/新建/删除）传 false（默认），Layout 落盘旧视图。
   */
  onActiveSessionChange?: (sessionId: string | null, baseline?: boolean) => void;
}

export interface ChatMessage {
  role: "user" | "assistant";
  content: string;
  tool_results?: ToolResultItem[];
  ts?: string;
  /** Server-persisted message id — stable React key for incremental replace. */
  id?: string;
  /** Server-persisted terminal status — drives interrupted/error rendering. */
  status?: "complete" | "streaming" | "interrupted" | "error";
  /** 本消息携带的图片（2026-09-28 chat images）。
   *  落盘元信息经会话接口返回；`dataUrl` 仅刚发送的乐观消息本地预览用。 */
  images?: Array<{ id: string; mediaType: string; name?: string; dataUrl?: string }>;
  /** 消息种类（P0-3）：model-switch = 切模型 notice，渲染为灰色分隔带而非气泡。 */
  kind?: "model-switch";
  /** 本轮划选引用上下文（单卡片/旧数据；用户消息气泡上方渲染引用卡片）。 */
  selection_context?: SelectionContext;
  /** 一条消息携带多张划选引用卡片（「填入到会话」累积后发送）。 */
  selection_contexts?: SelectionContext[];
  /** 本轮聊天输入区三槽（当前笔记 / 当前学习页面 / 当前考试）快照。 */
  current_context?: CurrentContext;
}

/** 待发送图片（本地 state，未上传）。 */
export interface PendingImage {
  localId: string;
  mediaType: ChatImageUpload["mediaType"];
  /** dataURL（含前缀），缩略图渲染 + 发送载荷都用它。 */
  dataUrl: string;
  name: string;
}

const IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif";
const IMAGE_MIME_SET = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
const PENDING_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const PENDING_IMAGE_MAX_COUNT = 8;

function withoutSelectionInstruction(context: SelectionContext): SelectionContext {
  if (context.instruction === undefined) return context;
  const next = { ...context };
  delete next.instruction;
  return next;
}

/** 卡片自带要求写入 context；空白要求视为未填写。 */
function withSelectionInstruction(context: SelectionContext, raw: string): SelectionContext {
  if (!raw.trim()) return withoutSelectionInstruction(context);
  return { ...context, instruction: raw };
}

/** 发送前把卡片要求规范化（trim 后再落盘/发模型；空白要求移除字段）。 */
function normalizeSelectionContext(context: SelectionContext): SelectionContext {
  if (context.instruction === undefined) return context;
  const trimmed = context.instruction.trim();
  if (!trimmed) return withoutSelectionInstruction(context);
  return trimmed === context.instruction ? context : { ...context, instruction: trimmed };
}

let pendingImageCounter = 0;

const USER_ID = getUserId();
const VISIBLE_MESSAGE_COUNT = 50;
// NOTE: last-session 本机指针已按图分桶，见 services/chat-local-keys.ts
// （resolve/write/clearLastSessionId）。此处不再保留全局 LS_KEY 常量——
// 任何直接拼 `study_ai_last_session_*` 字符串的新代码都是 bug。
/**
 * 校验/视觉审核横幅正文的封顶高度。报告是长文本且按 turn 累积，不封顶会吃光整列
 * （详见渲染处注释与 ChatPanel.visual-review-banner-layout.test.tsx）。
 * 40vh：小窗口下按视口收缩，保证 Messages 与输入区永远留得住。
 */
const VALIDATION_BANNER_MAX_HEIGHT = "40vh";

// Bug1: Session 提示词跨 Session 错位（A 的 chips 点后发到 B）。
// 在修好会话隔离前彻底禁用：不再请求 guidance、不渲染 chips。
// 后续要恢复时把此开关改回 true 并补上会话作用域绑定 + 切 Session 清理。
const SESSION_GUIDANCE_ENABLED = false;

// ---------------------------------------------------------------------------
// Draft persistence — per-session localStorage keys
// ---------------------------------------------------------------------------

function getDraftKey(sessionId: string | null): string {
  // 草稿按「地图 + 会话」分键：不同图的同名 sessionId 不会串。
  const scope = getCurrentMapId() ?? "_";
  return `knowledge-world:chat:${USER_ID}:${scope}:draft:${sessionId ?? "_new_"}`;
}

// ---------------------------------------------------------------------------
// Remount cache — module-level variable that survives component unmount/remount
// within the same page load (but not page refresh). Used when the Layout
// switches between desktop and mobile JSX trees (which unmounts ChatPanel).
// ---------------------------------------------------------------------------

interface RemountCache {
  activeSessionId: string | null;
  allMessages: ChatMessage[];
  streaming: boolean;
  input: string;
  streamingSessionId: string | null;
  /** S11：批次进度钉顶 state，防 desktop/mobile 切换 unmount 丢状态（面板下沉后由 ChatPanel 自持）。 */
  batchProgress: BatchProgressState | null;
  /** B方案：全量 batch 进度表（batchId → state）。内联状态条的数据源；
   *  desktop/mobile 切换经 _remountCache 恢复（消息关联靠 tool_results.batch_id 落盘）。 */
  batchMap: Record<string, BatchProgressState>;
  /** ask_user 挂起卡片，同页 desktop↔mobile 切换不丢（后端内存无关）。 */
  pendingAsk: AskUserPayload | null;
}

let _remountCache: RemountCache | null = null;

/** Clear the remount cache — used in tests to isolate test cases. */
export function _clearRemountCache(): void {
  _remountCache = null;
}

/** 解析 ask_user 的 tool_call_start args 为卡片载荷；非法返回 null。
 * 空卡片口径与后端 execute 校验同源（options 与 allow_free_text 至少其一为真）：
 * 模型漏传 options 时不等后端的 error，直接不弹卡——否则用户会看到一个无选项、
 * 提交点不了的空卡片闪一下（等 error 到达才被替换）。 */
export function parseAskUserArgs(callId: string, args: unknown): AskUserPayload | null {
  if (!args || typeof args !== "object") return null;
  const a = args as Record<string, unknown>;
  if (typeof a.question !== "string" || !a.question) return null;
  // askId 由后端 execute 生成，前端此时未知：先用 call_id 占位，
  // POST 提交前必须已收到后端 ask_id？不——ask_id 与 call_id 不同。
  // 实际 ask_id 经 tool_call_start 无法得知，因此卡片提交走两步：
  // 先 GET pending-ask 取 ask_id，再 POST。若后端重启则 pending 为空，卡片置不可提交。
  // 此处 ask_id 暂填 call_id，提交时用 pending-ask 矫正（见 handleAskSubmit）。
  const options = Array.isArray(a.options)
    ? (a.options as unknown[]).filter((o): o is string => typeof o === "string")
    : [];
  const allowFreeText = a.allow_free_text === true;
  // 空卡不弹：无选项又无自由文本的 ask 提交不了（canSubmit 恒 false），
  // 后端 execute 必报校验失败；前端不等 error，直接不弹。
  if (options.length === 0 && !allowFreeText) return null;
  return {
    ask_id: callId,
    call_id: callId,
    question: a.question,
    options,
    allow_free_text: allowFreeText,
    option_mode: a.option_mode === "multiple" ? "multiple" : "single",
    ...(typeof a.placeholder === "string" && a.placeholder ? { placeholder: a.placeholder } : {}),
    required: a.required === false ? false : true,
    timeout_mode: a.timeout_mode === "none" ? "none" : "short",
  };
}

function tabToActivePage(tab?: import("../TabBar/TabBar.js").Tab | null): import("../../services/api/chat.js").ActivePagePayload | null {
  if (!tab) return null;
  if (tab.id === "map") {
    return { tabId: "map", title: tab.title || "知识地图", type: "map" };
  }
  const type = tab.type ?? (tab.url?.includes("/manual/") ? "help" : "page");
  let nodeId: string | undefined;
  let htmlFile: string | undefined;
  if (tab.url) {
    const m = tab.url.match(/\/api\/pages\/[^/]+\/([^/]+)\/(?:viz\/)?([^/?#]+)(?:[?#].*)?$/);
    if (m) {
      nodeId = m[1];
      htmlFile = m[2];
    }
  }
  if (type === "wrongbook" && tab.wrongbookNodeId) {
    nodeId = tab.wrongbookNodeId;
  }
  return {
    tabId: tab.id,
    title: tab.title || "未命名页面",
    type,
    ...(tab.url ? { url: tab.url } : {}),
    ...(nodeId ? { nodeId } : {}),
    ...(htmlFile ? { htmlFile } : {}),
  };
}

export const ChatPanel = React.forwardRef<ChatPanelHandle, ChatPanelProps>(function ChatPanel({ onMapUpdate, onStreamingChange, selectedNodeId, selectedNodeLabel, onClearSelectedNode, activeTab, tabs, activeTabId, onOpenPage, onOpenNote, onLocateNode, onOpenSettings, onManageModels, onOpenHelpPage, onActiveSessionChange }, ref) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();
  // 会话—地图硬绑定（前端半）：本面板只认本图的会话。
  // 切图 = 整页重载，所以挂载时冻结一次即可；无 Provider（V0/单测）为 null，走 legacy 全局行为。
  const mapsCtx = useMapsOptional();
  const [lsMapId] = useState<string | null>(() => mapsCtx?.currentMapId ?? null);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => _remountCache?.activeSessionId ?? null
  );
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [sessionListCollapsed, setSessionListCollapsed] = useState(true);
  const [allMessages, setAllMessages] = useState<ChatMessage[]>(
    () => _remountCache?.allMessages ?? []
  );
  const [visibleCount, setVisibleCount] = useState(VISIBLE_MESSAGE_COUNT);
  const [loadingSession, setLoadingSession] = useState(false);
  const [input, setInput] = useState<string>(
    () => _remountCache?.input ?? (() => {
      // Fallback: read draft from localStorage for the last active session
      const lastSessionId = resolveLastSessionId(lsMapId);
      try { return localStorage.getItem(getDraftKey(lastSessionId)) ?? ""; }
      catch { return ""; }
    })()
  );
  const [streaming, setStreaming] = useState(
    () => _remountCache?.streaming ?? false
  );
  // F02：对话进行中切图先确认（整页重载会中断当前 SSE 显示）。
  const streamingRef = useRef(streaming);
  streamingRef.current = streaming;
  useEffect(() => {
    return registerMapSwitchGuard(
      () => !streamingRef.current || confirmDialog({
        title: t("appDialog.confirmTitle"),
        message: "对话仍在进行，切换地图会中断当前对话显示。继续？",
        tone: "warning",
      }),
    );
  }, [t]);
  /** 待发送图片（2026-09-28 chat images）：本地 FileReader 结果，发送时随文本上传，发送后清空。 */
  const [pendingImages, setPendingImages] = useState<PendingImage[]>([]);
  const pendingImagesRef = useRef<PendingImage[]>([]);
  pendingImagesRef.current = pendingImages;
  /** 「填入到会话」累积的划选引用卡片；发送成功后随消息清空。 */
  const [pendingSelections, setPendingSelections] = useState<SelectionContext[]>([]);
  const pendingSelectionsRef = useRef<SelectionContext[]>([]);
  pendingSelectionsRef.current = pendingSelections;
  const updatePendingSelections = useCallback((next: SelectionContext[]) => {
    pendingSelectionsRef.current = next;
    setPendingSelections(next);
  }, []);
  const updatePendingSelectionInstruction = useCallback((index: number, raw: string) => {
    updatePendingSelections(pendingSelectionsRef.current.map((context, i) => (
      i === index ? withSelectionInstruction(context, raw) : context
    )));
  }, [updatePendingSelections]);
  // 当前界面上下文三槽（当前笔记 / 当前学习页面 / 当前考试）：按用户+地图持久化；
  // 清空后保持为空，只有打开/激活同类对象或手动选择才变化。
  const [chatContext, setChatContext] = useState<ChatContextSnapshot>(() => {
    configureCurrentContextStore(USER_ID, lsMapId);
    return getCurrentContextSnapshot();
  });
  const chatContextRef = useRef(chatContext);
  chatContextRef.current = chatContext;
  useEffect(() => {
    configureCurrentContextStore(USER_ID, lsMapId);
    setChatContext(getCurrentContextSnapshot());
    return subscribeCurrentContextStore(() => setChatContext(getCurrentContextSnapshot()));
  }, [lsMapId]);
  const observedTab = useMemo(() => {
    if (tabs && activeTabId) return tabs.find((tab) => tab.id === activeTabId) ?? activeTab ?? null;
    return activeTab ?? null;
  }, [tabs, activeTabId, activeTab]);
  const lastRecordedTabRef = useRef<string | null>(null);
  useEffect(() => {
    if (!observedTab) return;
    const signature = `${observedTab.id}:${observedTab.type ?? ""}`;
    if (lastRecordedTabRef.current === signature) return;
    lastRecordedTabRef.current = signature;
    recordOpenedTab(observedTab);
  }, [observedTab]);
  const currentNoteCandidate = chatContext.note;
  const currentNoteChatProvider = useActiveNoteChatProvider(currentNoteCandidate?.tabId ?? null);
  const noteScope = useMemo<NoteScope>(() => ({ userId: USER_ID, mapId: lsMapId }), [lsMapId]);
  type NoteSummaryMode = "detailed" | "classic" | "memory";
  const [summaryMenuKey, setSummaryMenuKey] = useState<string | null>(null);
  const [summarizingKey, setSummarizingKey] = useState<string | null>(null);
  const [answerSummaryErrors, setAnswerSummaryErrors] = useState<Record<string, string>>({});
  const [answerSummaryApplied, setAnswerSummaryApplied] = useState<Record<string, NoteSummaryMode>>({});
  const handleSummarizeAnswerToNote = useCallback(async (
    msg: { id?: string; content: string },
    index: number,
    mode: NoteSummaryMode,
  ) => {
    if (!currentNoteCandidate || !currentNoteChatProvider || !activeSessionId) return;
    const messageKey = msg.id ?? String(index);
    const targetScope = currentNoteCandidate.scope ?? noteScope;
    setSummarizingKey(messageKey);
    setAnswerSummaryApplied((prev) => {
      const next = { ...prev };
      delete next[messageKey];
      return next;
    });
    setAnswerSummaryErrors((prev) => {
      const next = { ...prev };
      delete next[messageKey];
      return next;
    });
    try {
      let flushed = false;
      try {
        flushed = await currentNoteChatProvider.flush();
      } catch (err) {
        throw new Error(err instanceof Error ? err.message : t("chat.summarizeToNoteSaveRequired"));
      }
      if (!flushed) throw new Error(t("chat.summarizeToNoteSaveRequired"));
      const liveTarget = currentNoteChatProvider.getTarget();
      if (
        !liveTarget
        || liveTarget.kind !== "existing"
        || !liveTarget.nodeId
        || !liveTarget.noteUid
        || !liveTarget.revision
        || liveTarget.readOnly
        || liveTarget.nodeId !== currentNoteCandidate.nodeId
        || liveTarget.noteUid !== currentNoteCandidate.noteUid
      ) {
        throw new Error(t("chat.summarizeToNoteUnavailable"));
      }
      let answerId = msg.id;
      if (!answerId) {
        const { session: current } = await apiGetSession(USER_ID, activeSessionId);
        if (!current) throw new Error(t("chat.summarizeToNoteFailed"));
        const persisted = [...current.messages]
          .reverse()
          .find((message) => message.role === "assistant" && message.content === msg.content);
        answerId = persisted?.id;
      }
      if (!answerId) throw new Error(t("chat.summarizeToNoteFailed"));
      const selection = typeof window !== "undefined"
        ? window.getSelection()?.toString().trim() ?? ""
        : "";
      const selectedText = selection && msg.content.includes(selection) ? selection : undefined;
      const result = await apiSummarizeNoteFromMessage(targetScope, {
        requestId: createNoteRequestId(),
        sessionId: activeSessionId,
        answerId,
        mode,
        ...(selectedText ? { selectedText } : {}),
        target: {
          kind: "existing",
          nodeId: liveTarget.nodeId,
          noteUid: liveTarget.noteUid,
          baseRevision: liveTarget.revision,
        },
      });
      setAnswerSummaryApplied((prev) => ({ ...prev, [messageKey]: result.mode }));
      const refreshed = await currentNoteChatProvider.refreshFromServer?.();
      if (refreshed === false) {
        setAnswerSummaryErrors((prev) => ({
          ...prev,
          [messageKey]: t("chat.summarizeToNoteRefreshSkipped"),
        }));
      }
    } catch (error) {
      setAnswerSummaryApplied((prev) => {
        const next = { ...prev };
        delete next[messageKey];
        return next;
      });
      setAnswerSummaryErrors((prev) => ({
        ...prev,
        [messageKey]: error instanceof Error ? error.message : t("chat.summarizeToNoteFailed"),
      }));
    } finally {
      setSummarizingKey(null);
    }
  }, [currentNoteCandidate, currentNoteChatProvider, activeSessionId, noteScope, t]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  /** 把用户选中的文件并入待发送（格式/大小/数量门；非法只提示不阻断合法项）。 */
  const addPendingFiles = useCallback((files: Iterable<File>) => {
    for (const file of files) {
      if (!IMAGE_MIME_SET.has(file.type)) {
        setStatus(t("chat.unsupportedImage", { name: file.name }));
        continue;
      }
      if (file.size > PENDING_IMAGE_MAX_BYTES) {
        setStatus(t("chat.imageTooLarge", { name: file.name }));
        continue;
      }
      if (pendingImagesRef.current.length >= PENDING_IMAGE_MAX_COUNT) {
        setStatus(t("chat.tooManyImages", { max: PENDING_IMAGE_MAX_COUNT }));
        break;
      }
      const localId = `local_${Date.now()}_${++pendingImageCounter}`;
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = typeof reader.result === "string" ? reader.result : "";
        if (!dataUrl) return;
        const item: PendingImage = {
          localId,
          mediaType: file.type as PendingImage["mediaType"],
          dataUrl,
          name: file.name,
        };
        pendingImagesRef.current = [...pendingImagesRef.current, item];
        setPendingImages(pendingImagesRef.current);
      };
      reader.readAsDataURL(file);
    }
  }, [t]);
  // Notify parent of streaming state changes (e.g. to pause map sync polling).
  const onStreamingChangeRef = useRef(onStreamingChange);
  onStreamingChangeRef.current = onStreamingChange;
  useEffect(() => {
    onStreamingChangeRef.current?.(streaming);
  }, [streaming]);
  // Notify parent of active session changes is done EXPLICITLY at each trigger
  // (mount restore / user switch / create / delete / remote apply) with a
  // baseline flag — never via a state-watch effect, so a slow mount restore
  // can't undo a remote apply or push stale state (cross-device clobber).
  const onActiveSessionChangeRef = useRef(onActiveSessionChange);
  onActiveSessionChangeRef.current = onActiveSessionChange;
  // 批次进度 state。批次任务的 SSE batch_* 事件经 reducer 累积成
  // BatchProgressState。原由 Layout 层持有防 desktop/mobile 切换 unmount 丢状态，
  // 面板下沉进 ChatPanel 后改由 _remountCache 承担 unmount 恢复（同 allMessages）。
  // 标题 ▾ popover 直接消费此 state（B方案下它是 batchMap 的派生：最新有动静的 batch）。
  const [batchProgress, setBatchProgress] = useState<BatchProgressState | null>(
    () => _remountCache?.batchProgress ?? null
  );
  // ref 版本供 streaming 回调内 reduce（避免闭包陈旧）
  const batchProgressRef = useRef<BatchProgressState | null>(batchProgress);
  const reduceBatchProgress = useCallback((event: BatchProgressEvent) => {
    const next = batchProgressReducer(batchProgressRef.current, event);
    batchProgressRef.current = next;
    setBatchProgress(next);
  }, []);
  // B方案：全量 batch 进度表。内联状态条按消息关联的 batchId 从这里取数；
  // 发新消息不清（旧任务继续在后台跑，旧消息的条继续更新），切会话才清空。
  const [batchMap, setBatchMap] = useState<Record<string, BatchProgressState>>(
    () => _remountCache?.batchMap ?? {}
  );
  const batchMapRef = useRef<Record<string, BatchProgressState>>(batchMap);
  /** 本次挂载已响过终态音的 batch（SSE/轮询双通道去重，恢复历史终态不响靠 prev 规则）。 */
  const soundedBatchIdsRef = useRef<Set<string>>(new Set());
  /**
   * 按 batchId 归并一个进度事件。state 落 batchMap（内联条数据源），同时把
   * 最新有动静的 batch 同步到 batchProgress（标题 popover 派生，单 batch
   * 场景与旧行为一致）。终态提示音只走轮询通道（见 startPollingBatchProgress），
   * 此处不发声，避免 turn 内 SSE batch_done 与 turn done 双响。
   */
  const reduceBatchProgressFor = useCallback((batchId: string, event: BatchProgressEvent) => {
    const prev = batchMapRef.current[batchId] ?? null;
    const next = batchProgressReducer(prev, event);
    if (!next) return;
    const key = next.batchId || batchId;
    batchMapRef.current = { ...batchMapRef.current, [key]: next };
    setBatchMap(batchMapRef.current);
    batchProgressRef.current = next;
    setBatchProgress(next);
  }, []);
  /**
   * SSE 无 batchId 事件（subtask_* 只带 taskId）的归属判定：
   * 自带 batchId 的直接用 → 本 turn 起过 batch 的用它 → map 里恰好只有一个
   * 未终态 batch 的用它 → 都命中不了回 null（调用方走旧单例路径兜底）。
   */
  const sseBatchRef = useRef<string | null>(null);
  const resolveEventBatchId = useCallback((event: BatchProgressEvent): string | null => {
    if ("batchId" in event && typeof event.batchId === "string" && event.batchId) {
      return event.batchId;
    }
    if (sseBatchRef.current) return sseBatchRef.current;
    const live = Object.entries(batchMapRef.current).filter(
      ([, st]) => st.status === "running" || st.status === "reviewing",
    );
    if (live.length === 1) return live[0][0];
    return null;
  }, []);
  // B方案：per-batch 独立轮询器（同会话多 batch 各跑各的 loop；assistant 恢复
  // 轮询仍走共享 pollAbortRef/pollTimerRef，两边互不掐死）。
  const batchPollersRef = useRef(new Map<string, { controller: AbortController; timer: ReturnType<typeof setTimeout> | null }>());
  const stopAllBatchPollers = useCallback(() => {
    for (const p of batchPollersRef.current.values()) {
      p.controller.abort();
      if (p.timer) clearTimeout(p.timer);
    }
    batchPollersRef.current.clear();
  }, []);
  /**
   * 清空本会话 batch 状态。切会话/新建/删除时调；**同会话发新消息不清**
   * （B方案：旧任务继续在后台跑，旧消息的内联条继续更新）。
   */
  const clearBatchMap = useCallback(() => {
    stopAllBatchPollers();
    sseBatchRef.current = null;
    batchMapRef.current = {};
    setBatchMap({});
    batchProgressRef.current = null;
    setBatchProgress(null);
  }, [stopAllBatchPollers]);
  // Phase5：标题 ▾ 下拉 popover 开关（ESC 关闭；点外部由 overlay 捕获关闭）。
  const [batchPanelOpen, setBatchPanelOpen] = useState(false);
  useEffect(() => {
    if (!batchPanelOpen) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setBatchPanelOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [batchPanelOpen]);
  // ask_user 挂起卡片：由 tool_call_start（tool_name==="ask_user"）驱动，
  // tool_call_end（同 call_id）清除。streaming 期间输入框禁用。
  const [pendingAsk, setPendingAsk] = useState<AskUserPayload | null>(
    () => _remountCache?.pendingAsk ?? null
  );
  const pendingAskRef = useRef<AskUserPayload | null>(pendingAsk);
  pendingAskRef.current = pendingAsk;
  const [status, setStatus] = useState(() => _remountCache?.streaming ? t("chat.reconnecting") : "");
  const [contextWarning, setContextWarning] = useState<{ message_count: number; suggestion: string } | null>(null);
  /** 页面校验 / 视觉审核警告（`html_validation_warning` 事件）。
   *  按节点/文件/来源更新终态；成功清理本来源，用户点 ✕ 整体关闭。
   *  没有这个展示，用户在 UI 上完全看不到审核 degraded/skipped（真机事故复现）。 */
  const [validationWarnings, setValidationWarnings] = useState<ValidationWarning[]>([]);
  const [guidanceWords, setGuidanceWords] = useState<ChatGuidanceWord[]>([]);
  /** Display toggle for persisted tool cards. Persisted per user in localStorage
   *  (display preference only — data always persists server-side). Defaults to
   *  visible so tool executions and their links survive reload/align. */
  const [showToolCards, setShowToolCards] = usePersistedState(
    `knowledge-world:ui:${USER_ID}:showToolCards`,
    true,
  );
  /** 轮次完成提示音开关。默认打开（用户决策 2026-09-21），前端偏好，localStorage 持久化。 */
  const [notifySound, setNotifySound] = usePersistedState(
    `knowledge-world:ui:${USER_ID}:notifySound`,
    true,
  );
  // ref 镜像：streaming 回调闭包内读最新开关，避免 completeCurrentMessage 依赖它变身份
  const notifySoundRef = useRef(notifySound);
  notifySoundRef.current = notifySound;
  /** 已响过待操作音的 ask call_id：重挂载复建卡片不重复响，只认本次 turn 新 tool_call_start */
  const soundedAskIdsRef = useRef<Set<string>>(new Set());
  /** error-done（done{error:true}）：地图仍按 done 精确刷新，但提示音用异常音 */
  const doneSoundOverrideRef = useRef<"error" | null>(null);
  const [globalLlmConfigured, setGlobalLlmConfigured] = useState(true);
  const [modelSwitchPending, setModelSwitchPending] = useState(false);
  const [modelPickerRequest, setModelPickerRequest] = useState(0);
  // P0-4 模型座位：目录 + 当前会话生效模型（均可为 null = 未加载/无会话）。
  const [modelCatalog, setModelCatalog] = useState<LlmCatalogEntry[]>([]);
  const [catalogActiveLlm, setCatalogActiveLlm] = useState<string | null>(null);
  const [effectiveModel, setEffectiveModel] = useState<EffectiveModel | null>(null);
  const llmConfigured = globalLlmConfigured || !!effectiveModel?.model;
  // M7-T15：会话缓存视图（失败/404/无数据 → null → 状态栏不渲染；静默无提示）。
  const [cacheView, setCacheView] = useState<SessionCacheView | null>(null);
  const refreshCacheView = useCallback(async (sessionId: string | null) => {
    if (!sessionId) {
      setCacheView(null);
      return;
    }
    setCacheView(await apiGetSessionCacheStats(USER_ID, sessionId));
  }, []);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const loadIdRef = useRef(0);
  const alignIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const compactAbortRef = useRef<AbortController | null>(null);
  // SSE 存活标记：区分"正常流（提交后等 tool_call_end 清卡）"与
  // "parked（SSE 已死，tool_call_end 永不到）"。send 置 true；
  // onDone/onError/fetch-throw 置 false；新实例初始 false
  // （remount/刷新后本实例从无 SSE）。
  const sseAliveRef = useRef(false);
  const guidanceAbortRef = useRef<AbortController | null>(null);
  const guidanceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Ref that mirrors activeSessionId so streaming callbacks can read the
  // current value without stale closures. Updated via useEffect whenever
  // activeSessionId changes.
  const activeSessionIdRef = useRef<string | null>(null);
  useEffect(() => { activeSessionIdRef.current = activeSessionId; }, [activeSessionId]);

  // M7-T15：会话打开 GET 一次会话缓存视图（失败静默 → null → 状态栏不渲染）。
  useEffect(() => {
    void refreshCacheView(activeSessionId);
  }, [activeSessionId, refreshCacheView]);

  // Ref tracking which session initiated the current stream. Set when
  // handleSend starts, cleared on onDone. Used to prevent streaming
  // content from appearing in a different session if the user switches
  // while the agent is still running.
  const streamingSessionIdRef = useRef<string | null>(null);
  // 忙时排队：程序化发送（测验页评估等）在忙时进入队列，空闲后自动补发。
  // 后台：静默丢弃导致用户点了评估却无事发生（页面转圈、后端无请求），且无任何日志可查。
  // 队列只保留一条（最新意图为准），补发时校验会话未切换，串会话则丢弃。
  const queuedMessageRef = useRef<{ text: string; sid: string; selectionContexts: SelectionContext[] } | null>(null);
  const prevStreamingRef = useRef(false);
  useEffect(() => {
    if (prevStreamingRef.current && !streaming) {
      const q = queuedMessageRef.current;
      queuedMessageRef.current = null;
      if (q) {
        if (activeSessionIdRef.current === q.sid) {
          void handleSendWithMessage(q.text, q.selectionContexts);
        } else {
          console.warn("[ChatPanel] queued message dropped (session switched)");
        }
      }
    }
    prevStreamingRef.current = streaming;
  });
  // True while this turn is queued behind another operation holding the write
  // lock (scheme B). Set by onQueued, cleared on the first onChunk (turn started).
  const isQueuedRef = useRef(false);
  // True once onError has appended a specific error block to the current
  // assistant message this turn. Guards onDone(error:true) from appending a
  // second generic block — the backend now persists the specific wording and
  // marks done as failed, so both events fire for the same failure. Reset at
  // each send.
  const errorAppendedRef = useRef(false);

  // Ref for polling backend when streaming was interrupted by remount
  const pollAbortRef = useRef<AbortController | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Cancel any in-progress polling. */
  const cancelPolling = useCallback(() => {
    if (pollAbortRef.current) {
      pollAbortRef.current.abort();
      pollAbortRef.current = null;
    }
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  // Ref that mirrors current state for the remount cache — updated every render
  // so it's always current when the component unmounts.
  const remountCacheRef = useRef<RemountCache | null>(null);

  // Save state to remount cache on unmount so a new ChatPanel instance can restore it.
  // Also cancel any in-progress polling (the new instance will start its own if needed).
  useEffect(() => {
    return () => {
      if (remountCacheRef.current) {
        _remountCache = {
          ...remountCacheRef.current,
          allMessages: [...remountCacheRef.current.allMessages],
        };
      }
      // Cancel polling — refs are safe to access in cleanup without the callback
      if (pollAbortRef.current) {
        pollAbortRef.current.abort();
        pollAbortRef.current = null;
      }
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
      // B方案：batch 独立轮询器也停掉（新实例按 batchMap 续跑，见 mount 恢复）。
      for (const p of batchPollersRef.current.values()) {
        p.controller.abort();
        if (p.timer) clearTimeout(p.timer);
      }
      batchPollersRef.current.clear();
    };
  }, []);

  // ---------------------------------------------------------------------------
  // Draft persistence: sync input to localStorage (debounced 300ms)
  // ---------------------------------------------------------------------------

  const draftWriteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (draftWriteTimerRef.current) clearTimeout(draftWriteTimerRef.current);
    draftWriteTimerRef.current = setTimeout(() => {
      try {
        const key = getDraftKey(activeSessionId);
        if (input) {
          localStorage.setItem(key, input);
        } else {
          localStorage.removeItem(key);
        }
      } catch { /* ignore storage errors */ }
    }, 300);
    return () => {
      if (draftWriteTimerRef.current) {
        clearTimeout(draftWriteTimerRef.current);
        // Flush on unmount
        try {
          const key = getDraftKey(activeSessionId);
          if (input) localStorage.setItem(key, input);
          else localStorage.removeItem(key);
        } catch { /* ignore */ }
      }
    };
  }, [input, activeSessionId]);

  // When session changes, load the draft for the new session
  const prevActiveSessionRef = useRef<string | null>(_remountCache?.activeSessionId ?? null);
  useEffect(() => {
    if (prevActiveSessionRef.current !== activeSessionId) {
      const prev = prevActiveSessionRef.current;
      prevActiveSessionRef.current = activeSessionId;
      const newDraft = (() => {
        try { return localStorage.getItem(getDraftKey(activeSessionId)) ?? ""; }
        catch { return ""; }
      })();
      // 首次激活（会话尚未落定 → 异步恢复出的会话）**不得吞掉用户已经输入的内容**：
      // 挂载时 activeSessionId 为 null，恢复会话是异步的，落地时用户可能已经在输入框里
      // 打了字、或被「用对话创建」预填了句子——那是用户当前的输入意图，草稿加载无权清掉。
      // 显式切换会话（prev 非空）仍照常加载目标会话的草稿，行为不变。
      setInput((current) => (prev === null && current !== "" ? current : newDraft));
    }
  }, [activeSessionId]);

  // Re-fetch LLM config and update llmConfigured state
  const refreshConfig = useCallback(async (openModelPicker = false) => {
    apiGetConfig(USER_ID).then((config) => {
      setGlobalLlmConfigured(!!config.active_llm && !!config.llms?.[config.active_llm]);
    }).catch(() => {
      // On error, assume configured (optimistic) — backend will return proper error
      setGlobalLlmConfigured(true);
    });
    // P0-4：同步刷新模型目录 + 当前会话生效模型（设置页保存后座位不 stale）。
    // Best-effort：单元测试的 api mock 可能没提供该函数（生产恒存在），缺席则跳过。
    try {
      const catalogApi = apiGetLlmCatalog as unknown as typeof apiGetLlmCatalog | undefined;
      const catalog = await catalogApi?.(USER_ID);
      if (catalog) {
        setModelCatalog(catalog.models);
        setCatalogActiveLlm(catalog.active_llm);
        if (openModelPicker) setModelPickerRequest(value => value + 1);
      }
    } catch {
      // non-critical — 同上（mock 缺函数时）
    }
    const sid = activeSessionIdRef.current;
    if (sid) {
      apiGetSession(USER_ID, sid).then(({ effective_model }) => {
        if (effective_model && activeSessionIdRef.current === sid) setEffectiveModel(effective_model);
      }).catch(() => { /* non-critical */ });
    }
  }, []);

  // Expose imperative handle for parent to send messages programmatically
  useImperativeHandle(ref, () => ({
    sendMessage: handleSendWithMessage,
    sendMessageWithSelection: (text: string, selectionContext: SelectionContext) => {
      void handleSendWithMessage(text, selectionContext);
    },
    addSelectionToInput: (prompt: string, selectionContext: SelectionContext) => {
      if (pendingSelectionsRef.current.length >= SELECTION_CONTEXTS_MAX) {
        setStatus(t("selection.cardLimitReached", {
          max: SELECTION_CONTEXTS_MAX,
          defaultValue: `单条消息最多引用 ${SELECTION_CONTEXTS_MAX} 张卡片，请先发送或移除部分卡片`,
        }));
        return;
      }
      const trimmed = prompt.trim();
      const nextContext = trimmed
        ? withSelectionInstruction(selectionContext, trimmed)
        : selectionContext;
      updatePendingSelections([...pendingSelectionsRef.current, nextContext]);
      textareaRef.current?.focus();
    },
    loadSessionById: (sessionId: string) => loadSession(sessionId, { baseline: true }),
    prefillInput: (text: string) => {
      setInput(text);
      // 聚焦输入框：用户点完「用对话创建」立刻能接着改这句话
      textareaRef.current?.focus();
    },
    refreshConfig,
  }));

  // Load session list from backend
  const refreshSessionList = useCallback(async () => {
    try {
      const data = await apiListSessions(USER_ID);
      setSessions(data.sessions);
    } catch (err) {
      // non-critical — session list refresh failure shouldn't block chat
      console.warn("[ChatPanel] refreshSessionList failed (non-critical):", err instanceof Error ? err.message : String(err));
    }
  }, []);

  // ---------------------------------------------------------------------------
  // Unified message completion — every path that ends streaming MUST go through
  // this function. Guarantees the "Terminal State Three Promises":
  //   1. streaming will be set to false (user can always type again)
  //   2. map will be refreshed when potentially dirty (never miss a map update)
  //   3. streamingSessionIdRef is cleared (no stale session reference)
  // ---------------------------------------------------------------------------

  /**
   * Complete the current streaming message and return to idle state.
   *
   * @param reason  Why the message ended:
   *   - 'done':    SSE done event received (normal or error done from backend)
   *   - 'error':   SSE error event or fetch exception
   *   - 'stop':    User clicked stop button
   *   - 'timeout': Polling for assistant reply timed out
   * @param updatedNodes  Node IDs that were modified by the agent (only for 'done')
   * @param forceMapRefresh  When true, always refresh the map regardless of reason.
   *   Used when we can't determine whether map-modifying tools ran (e.g., polling
   *   recovery where SSE done event was lost).
   */
  const completeCurrentMessage = useCallback((reason: "done" | "error" | "stop" | "timeout", updatedNodes?: string[], forceMapRefresh?: boolean) => {
    setStreaming(false);
    setStatus("");
    streamingSessionIdRef.current = null;
    abortRef.current = null;
    setPendingAsk(null);
    // B方案：turn 结束即释放 SSE batch 归属（后台进度此后只走轮询；下个 turn 的
    // 无 batchId 事件不再误挂到上个 batch，归属不明时走单活 batch/单例兜底）。
    sseBatchRef.current = null;

    // Map refresh guarantee:
    // - 'done' with updatedNodes → precise refresh (best case)
    // - 'done' without updatedNodes + forceMapRefresh → full refresh
    //   (used by polling recovery where we lost the SSE done event)
    // - 'error' / 'stop' / 'timeout' → always refresh (backend may have partially
    //   executed map-modifying tools before the interruption)
    // - 'done' without updatedNodes and no forceMapRefresh → no auto-refresh
    //   (the caller handles fallback check based on tool_results)
    if (reason === "done" && updatedNodes?.length) {
      onMapUpdate?.(updatedNodes);
    } else if (reason !== "done" || forceMapRefresh) {
      // Non-normal completion or forced refresh: the backend may have modified
      // the map. Always refresh as a safety measure.
      onMapUpdate?.();
    }

    refreshSessionList();
    // M7-T15：每次 done 后 GET 一次（best-effort，不阻塞；失败静默）。
    if (reason === "done") {
      void refreshCacheView(activeSessionIdRef.current);
    }
    // 轮次完成提示音：done→完成音，error/timeout→异常音；stop（用户主动打断）静默。
    // 挂在收敛点：onDone/onError/轮询恢复/超时全覆盖。best-effort，内部永不抛错。
    // doneSoundOverride：error-done 走 done 的地图语义，但响异常音（onDone 置位，此处消费）。
    if (notifySoundRef.current && (reason === "done" || reason === "error" || reason === "timeout")) {
      const override = doneSoundOverrideRef.current;
      doneSoundOverrideRef.current = null;
      playNotifySound(override ?? (reason === "done" ? "done" : "error"));
    }
  }, [onMapUpdate, refreshSessionList, refreshCacheView]);

  // Cancel current stream (user-initiated stop)
  const handleStop = useCallback(() => {
    const sessionId = streamingSessionIdRef.current ?? activeSessionIdRef.current;
    console.warn(`[abort-debug] handleStop clicked`, {
      sessionId,
      hadAbortRef: !!abortRef.current,
      abortRefAborted: abortRef.current?.signal.aborted ?? null,
    });
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    sseAliveRef.current = false;
    // Application-layer abort channel (dual-redundant with controller.abort()):
    // tell the backend to stop this session's turn EVEN IF the fetch abort did
    // not tear down the connection (HTTP/2 / proxy / Electron quirks). Sent
    // even when abortRef is null (poll-recovery state — the backend may still
    // be processing a turn that we lost the stream for). Fire-and-forget.
    if (sessionId) {
      void apiAbortChat(USER_ID, sessionId)
        .catch((err) => {
          console.warn("[abort-debug] apiAbortChat failed (best-effort)", {
            sessionId, error: err instanceof Error ? err.message : String(err),
          });
        });
    }
    // Cancel any pending polling (e.g., reconnection poll after streaming interruption)
    cancelPolling();
    // The interrupted content persists on the backend (status: interrupted) and
    // other pages converge via revision polling — no local decoration.
    // BUG-2 fix: handleStop must also refresh the map — the backend may have
    // already executed map-modifying tools before the user clicked stop.
    completeCurrentMessage("stop");
  }, [cancelPolling, completeCurrentMessage]);

  const autoResize = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    // 最大高度由 CSS 按右侧聊天栏高度的 3/5 封顶（见 ChatComposer.css），超出后内部滚动
    el.style.height = el.scrollHeight + "px";
  }, []);

  useEffect(() => {
    autoResize();
  }, [input, autoResize]);

  const displayedMessages = allMessages.slice(Math.max(0, allMessages.length - visibleCount));

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [allMessages]);

  // ---------------------------------------------------------------------------
  // Unified polling: check backend for assistant reply when SSE was interrupted
  // ---------------------------------------------------------------------------

  /**
   * Start polling `apiGetSession` every 2s until the last message is an
   * assistant reply. This is used in two scenarios:
   *   1. loadSession detected a trailing user message (page refresh during streaming)
   *   2. remount from cache while streaming was active (SSE connection lost)
   *
   * Only one poll loop runs at a time — calling this cancels any previous poll.
   */
  /**
   * 查询后端该 session 是否仍有挂起 ask（ask_user 挂起中）。
   * 有则返回 payload（含 ask_id，可直接重建卡片）；无挂起或查询失败返回 null。
   * fail-safe：连不上后端时按"无 ask"处理，走既有放弃语义（见 D2）。
   * question 为空的非法 payload 同样视为无 ask（D6 empty-1）；
   * ask_id 为空同样视为无 ask（无 ask_id 的卡片不可提交，保留只会卡死）。
   */
  const getBackendPendingAsk = useCallback(async (sessionId: string): Promise<AskUserPayload | null> => {
    try {
      const pending = await apiGetPendingAsk(USER_ID, sessionId);
      const ask = pending.ask;
      if (
        ask &&
        typeof ask.ask_id === "string" && ask.ask_id.length > 0 &&
        typeof ask.question === "string" && ask.question.length > 0
      ) return ask;
      return null;
    } catch {
      return null;
    }
  }, []);

  const startPollingForAssistantReply = useCallback((sessionId: string) => {
    // Cancel any existing poll first
    cancelPolling();

    const pollController = new AbortController();
    pollAbortRef.current = pollController;

    // Safety limit: stop polling after MAX_POLL_ATTEMPTS attempts.
    // This prevents infinite polling when the backend saved the user message
    // but the agent-flow exits early (e.g., LLM config parse failure,
    // missing API key) without ever producing an assistant reply.
    const MAX_POLL_ATTEMPTS = 30; // ~60 seconds at 2s intervals
    // Consecutive network failures above this threshold mean the backend is
    // likely down (process crashed / network dropped), not just slow. Stop
    // retrying silently and surface a clear "server unreachable" notice so the
    // user knows to check the app / network — instead of polling forever with
    // only a console.warn (Case C3). Each successful poll resets the counter.
    const MAX_CONSECUTIVE_NET_FAILURES = 5; // ~15s of failures at 3s retry
    let attempts = 0;
    let consecutiveNetFailures = 0;

    const poll = async (): Promise<void> => {
      if (pollController.signal.aborted) return;
      attempts++;
      if (attempts > MAX_POLL_ATTEMPTS) {
        // keepalive（R2）：后端仍有挂起 ask（none 档等用户作答）→ 这不是
        // "永远等不到"，重置计数继续等；卡片若意外丢失顺手重建。
        // 无 ask → 照旧放弃（short 已超时续跑 / 已在他端应答 / abort / 重启）。
        const ask = await getBackendPendingAsk(sessionId);
        if (pollController.signal.aborted) return;
        if (ask) {
          console.warn("[ChatPanel] poll: backend ask still pending, keep waiting (reset attempts)");
          setPendingAsk((prev) => prev ?? { ...ask, call_id: ask.ask_id });
          attempts = 0;
          pollTimerRef.current = setTimeout(poll, 2000);
          return;
        }
        // Give up — the backend never persisted an assistant reply (e.g. LLM
        // config failure). No local decoration: the session file is the truth
        // (multi-page consistency, D7) and may hold an interrupted/error
        // status from the abort channel. Just end streaming + refresh map.
        completeCurrentMessage("timeout");
        return;
      }
      try {
        const { session } = await apiGetSession(USER_ID, sessionId);
        // The request succeeded — the backend is reachable. Reset the
        // consecutive-network-failure counter (a later blip starts from 0).
        consecutiveNetFailures = 0;
        if (!session || pollController.signal.aborted) {
          completeCurrentMessage("timeout");
          return;
        }
        const messages = session.messages.map(toLocalMessage);
        const lastMsg = messages[messages.length - 1];
        if (lastMsg?.role === "assistant") {
          // Backend finished — update and stop.
          // Note: content may be empty (e.g., tool-only response with no text),
          // but the presence of an assistant message means the backend has
          // completed processing.
          setAllMessages(messages);
          // When SSE is interrupted (backend killed/restarted), we lose the
          // done event with updated_nodes. The backend may have modified the
          // map (e.g., create_node) before the SSE dropped, so completeCurrentMessage
          // with forceMapRefresh=true triggers a full refresh.
          completeCurrentMessage("done", undefined, true);
          return;
        }
        // Still processing — schedule next poll
        pollTimerRef.current = setTimeout(poll, 2000);
      } catch (err) {
        // Network error during poll. A single blip is expected (the backend
        // may be restarting) — retry. But sustained failures mean the backend
        // is down (Case C3: server crashed and won't recover on its own). Stop
        // retrying silently forever and surface a clear notice so the user
        // knows to check the app / network instead of staring at "waiting".
        consecutiveNetFailures++;
        console.warn(`[ChatPanel] poll failed (${consecutiveNetFailures}/${MAX_CONSECUTIVE_NET_FAILURES} consecutive):`, err instanceof Error ? err.message : String(err));
        if (consecutiveNetFailures >= MAX_CONSECUTIVE_NET_FAILURES) {
          setAllMessages((prev) => {
            const updated = [...prev];
            const last = updated[updated.length - 1];
            const notice = `*${t("chat.backendUnreachable")}*`;
            if (last?.role === "assistant") {
              updated[updated.length - 1] = {
                ...last,
                content: last.content ? `${last.content}\n\n---\n${notice}` : notice,
              };
            } else {
              updated.push({ role: "assistant", content: notice, ts: new Date().toISOString() });
            }
            return updated;
          });
          // Force a map refresh (backend may have partially completed before
          // dying) and return to idle — no more silent retrying.
          completeCurrentMessage("error");
          return;
        }
        pollTimerRef.current = setTimeout(poll, 3000);
      }
    };

    // Start polling after a short delay
    pollTimerRef.current = setTimeout(poll, 1500);
  }, [cancelPolling, completeCurrentMessage, getBackendPendingAsk]);

  // ---------------------------------------------------------------------------
  // Batch progress polling (A 项)：Skill 后台 Job 与聊天 SSE 脱钩，turn 结束即关流。
  // start_batch 的 tool_call_end 带 data.batch_id（后端透传）→ 轮询快照端点，
  // 快照差分喂 reducer，面板从"已启动"走完 pending→running→completed 全过程。
  // 与 startPollingForAssistantReply 共用 poll refs（同时只跑一个 loop）。
  // ---------------------------------------------------------------------------

  /**
   * Start polling `apiGetBatchProgress` every 3s until the batch reaches a
   * terminal status. B方案：per-batch 独立 loop（同会话多 batch 并存，各跑各的；
   * 已在跑的 batch 不重复起 loop）。停条件：终态快照 / 会话切换 / attempt 上限
   * (~10min) / 连续网络失败。终态 transition 配提示音（恢复历史终态不响）。
   */
  const startPollingBatchProgress = useCallback((batchId: string) => {
    // 同一 batch 只跑一个 loop（重复 tool_call_end/SSE 重放不叠加）。
    if (batchPollersRef.current.has(batchId)) return;
    // 旧优先级保留：batch 真相优先于 assistant 恢复轮询（assistant 那条停了会自己恢复）。
    cancelPolling();

    const controller = new AbortController();
    const slot: { controller: AbortController; timer: ReturnType<typeof setTimeout> | null } = {
      controller,
      timer: null,
    };
    batchPollersRef.current.set(batchId, slot);
    const pollSessionId = activeSessionIdRef.current;

    const MAX_POLL_ATTEMPTS = 200; // ~10min at 3s intervals（大批次兜底）
    const MAX_CONSECUTIVE_NET_FAILURES = 5;
    let attempts = 0;
    let consecutiveNetFailures = 0;

    const stop = () => {
      if (batchPollersRef.current.get(batchId) === slot) {
        batchPollersRef.current.delete(batchId);
      }
    };

    const poll = async (): Promise<void> => {
      if (controller.signal.aborted) { stop(); return; }
      // 用户切会话 → 停（新会话的批次由 restoreSessionBatches 接管）。
      if (activeSessionIdRef.current !== pollSessionId) { stop(); return; }
      attempts++;
      if (attempts > MAX_POLL_ATTEMPTS) { stop(); return; }
      try {
        const snap = await apiGetBatchProgress(USER_ID, batchId);
        consecutiveNetFailures = 0;
        if (controller.signal.aborted) { stop(); return; }
        if (activeSessionIdRef.current !== pollSessionId) { stop(); return; }
        const prev = batchMapRef.current[batchId] ?? null;
        const wasLive = prev !== null && (prev.status === "running" || prev.status === "reviewing");
        for (const e of batchSnapshotToEvents(prev, snap)) {
          reduceBatchProgressFor(batchId, e);
        }
        // 终态快照已喂 batch_done → 停（内联条保留终态徽章）。
        if (isBatchSnapshotTerminal(snap)) {
          // B方案终态提示音：本次亲眼看着跑成终态才响。会话恢复拉回的历史终态
          // （prev=null）不打扰；completed→done 音，failed/interrupted→error 音。
          if (wasLive && notifySoundRef.current && !soundedBatchIdsRef.current.has(batchId)) {
            soundedBatchIdsRef.current.add(batchId);
            playNotifySound(snap.status === "completed" ? "done" : "error");
          }
          stop();
          return;
        }
        slot.timer = setTimeout(poll, 3000);
      } catch {
        // 404（batch 被清）也算失败一次：连续失败超限则静默停，保留最后状态。
        consecutiveNetFailures++;
        if (consecutiveNetFailures >= MAX_CONSECUTIVE_NET_FAILURES) { stop(); return; }
        slot.timer = setTimeout(poll, 3000);
      }
    };

    slot.timer = setTimeout(poll, 1500);
  }, [cancelPolling, reduceBatchProgressFor]);

  // ---------------------------------------------------------------------------
  // 会话 batch 恢复：TaskBatch.parentSessionId 落盘即真相，tool_results.batch_id
  // 落盘即消息↔任务关联真相。切到某会话时按发起会话拉全量列表：
  // - 每个 batch 取快照喂 batchMap（消息内联条按 batch_id 自动对上号，无需手动挂）
  // - 未终态的逐个续轮询（per-batch 独立 loop）；终态只展示不轮询、不响提示音
  // - 内存已有活状态的 batch 不覆盖（本 turn 刚起的优先）
  // - 派生 popover 取"最新未终态优先，否则最新终态"
  // 旧 mock（无 apiListSessionBatches 导出）下抛错即静默返回，不影响既有路径。
  // ---------------------------------------------------------------------------
  const restoreSessionBatches = useCallback(async (sessionId: string, thisLoad: number) => {
    let rows;
    try {
      rows = await apiListSessionBatches(USER_ID, sessionId);
    } catch {
      return;
    }
    if (loadIdRef.current !== thisLoad) return;
    if (activeSessionIdRef.current !== sessionId) return;
    if (!rows || rows.length === 0) return;
    const isTerminalRow = (s: string) => s === "completed" || s === "failed" || s === "interrupted";
    // 列表 updatedAt 倒序（最新在前）：终态先喂、未终态后喂 → 派生 popover 落在最新未终态。
    const ordered = [...rows].reverse();
    const feedOrder = [...ordered.filter((r) => isTerminalRow(r.status)), ...ordered.filter((r) => !isTerminalRow(r.status))];
    for (const target of feedOrder) {
      if (loadIdRef.current !== thisLoad) return;
      if (activeSessionIdRef.current !== sessionId) return;
      // 本 turn 刚起的活状态不覆盖（内存真相优先）。
      if (batchMapRef.current[target.batch_id]) continue;
      let snap;
      try {
        snap = await apiGetBatchProgress(USER_ID, target.batch_id);
      } catch {
        // 快照没了（batch 被清）→ 跳过该 batch，其余继续。
        continue;
      }
      if (loadIdRef.current !== thisLoad) return;
      if (activeSessionIdRef.current !== sessionId) return;
      if (batchMapRef.current[target.batch_id]) continue;
      // prev=null → transition 判定不成立 → 历史终态不响提示音（T7）。
      for (const e of batchSnapshotToEvents(null, snap)) {
        reduceBatchProgressFor(target.batch_id, e);
      }
      if (!isBatchSnapshotTerminal(snap)) {
        startPollingBatchProgress(target.batch_id);
      }
    }
  }, [startPollingBatchProgress, reduceBatchProgressFor]);

  // ask_user 提交：先 GET pending-ask 取后端真 ask_id，再 POST 回答。
  // （tool_call_start 的 args 是 LLM 入参，不含后端生成的 ask_id；同 session
  // 同一时刻最多一个挂起 ask，故 GET 即当前卡片所对，无歧义。）
  // 注意：本回调依赖 startPollingForAssistantReply，故必须声明在其之后，
  // 否则 render 时依赖数组求值命中 TDZ（Cannot access before initialization）。
  const handleAskSubmit = useCallback(async (payload: { selected_options: string[]; free_text: string; skipped?: boolean }) => {
    const sid = streamingSessionIdRef.current ?? activeSessionIdRef.current;
    if (!sid) return;
    const pending = await apiGetPendingAsk(USER_ID, sid);
    const askId = pending.ask?.ask_id ?? pendingAskRef.current?.ask_id;
    if (!askId) {
      // 后端已无挂起（超时/重启）：卡片不再可提交，清掉等后续 tool_call_end/done。
      setPendingAsk(null);
      return;
    }
    try {
      await apiSubmitAskResponse(USER_ID, sid, { ask_id: askId, ...payload });
    } catch (err) {
      // 404 = ask 已超时或重复提交：清卡片（tool_call_end 会随后到达，无需抛错打断）。
      const msg = err instanceof Error ? err.message : String(err);
      if (/404/.test(msg)) {
        setPendingAsk(null);
        return;
      }
      throw err;
    }
    // D4 parked-submit：SSE 已死（sseAlive=false）时等不到 tool_call_end 来清卡 →
    // 主动清卡并转入轮询等收尾；正常流（SSE 活）不动，等 tool_call_end 按既有语义清卡。
    if (!sseAliveRef.current) {
      setPendingAsk(null);
      startPollingForAssistantReply(sid);
    }
  }, [startPollingForAssistantReply]);

  // Load a specific session.
  // baseline=true：非手势恢复（挂载 LS 恢复、远端应用），父组件只镜像不推送。
  const loadSession = useCallback(async (sessionId: string, opts?: { baseline?: boolean }) => {
    const thisLoad = ++loadIdRef.current;
    setLoadingSession(true);
    try {
      const { session, effective_model } = await apiGetSession(USER_ID, sessionId);
      if (loadIdRef.current !== thisLoad) return; // stale
      // P0-4：会话生效模型随加载刷新（座位 trigger 渲染用）。
      if (effective_model) setEffectiveModel(effective_model);
      // 会话隔离：停止旧会话的恢复轮询（防旧数据覆盖新视图，
      // 也防 keepalive 把旧 ask 卡片 set 回新会话）。
      // handleSessionSelect 已在调用前取消，此处覆盖 delete/remote 等其他入口。
      cancelPolling();
      // 会话—地图硬绑定（前端半）：归属与本图不符的会话视为不存在。
      // 后端按目录隔离本就不该返回这种会话；此处是 fail-loud 防线
      // （防同 ID 串图、手工搬运文件等极端错位展示给用户）。
      let verifiedSession = session;
      if (verifiedSession?.map_id && lsMapId && verifiedSession.map_id !== lsMapId) {
        console.warn("[ChatPanel] refusing cross-map session (treating as not-found)", {
          requested: sessionId, fileMapId: verifiedSession.map_id, currentMapId: lsMapId,
        });
        verifiedSession = null;
      }
      if (verifiedSession) {
        const messages = verifiedSession.messages.map(toLocalMessage);
        setAllMessages(messages);
        setVisibleCount(VISIBLE_MESSAGE_COUNT);
        setActiveSessionId(sessionId);
        activeSessionIdRef.current = sessionId;
        // 切换会话时清空上一会话的 batch 状态（map + 派生 popover + 轮询）。
        // 新 session 的批次按 parentSessionId 全量恢复（在跑续轮询 / 终态展示），
        // 旧 session 的条与徽章不应残留。
        clearBatchMap();
        // 会话隔离：旧 ask 卡片不带到新会话（新建/切换时未回答的选择框残留 bug）。
        // 新会话若有挂起 ask，在下方 turn 恢复逻辑中经后端重建。
        setPendingAsk(null);
        void restoreSessionBatches(sessionId, thisLoad);
        writeLastSessionId(lsMapId, sessionId);
        // Handoff consumed: the URL no longer needs to carry the intent (a
        // refresh now restores the same session from localStorage).
        clearSessionHint(sessionId);
        onActiveSessionChangeRef.current?.(sessionId, opts?.baseline ?? false);
        try { await apiActivateSession(USER_ID, sessionId); } catch { /* non-critical */ }

        // If the last message is from the user with no assistant reply (or the
        // last message is still a streaming snapshot), the backend may still be
        // processing this message (e.g. after a page refresh during streaming).
        // D8: consult turn status first — "idle" means the turn already ended
        // (the assistant message was persisted with a terminal status, or was
        // never written, e.g. LLM config failure): align once and render the
        // file as-is instead of blind-polling for ~60s. queued/running keeps
        // the legacy poll loop as the fallback.
        const lastMsg = messages[messages.length - 1];
        if (lastMsg?.role === "user" || lastMsg?.status === "streaming") {
          let turnRunning = true;
          try {
            const turn = await apiGetTurnStatus(USER_ID, sessionId);
            if (loadIdRef.current !== thisLoad) return; // stale
            if (turn?.status === "idle") {
              turnRunning = false;
              // Turn ended — re-pull once (the terminal write may have landed
              // between the load and this check) and render the file as-is.
              const { session: aligned, effective_model: alignedEffective } = await apiGetSession(USER_ID, sessionId);
              if (loadIdRef.current !== thisLoad) return;
              if (aligned) {
                setAllMessages(aligned.messages.map(toLocalMessage));
              }
              if (alignedEffective) setEffectiveModel(alignedEffective);
            }
          } catch {
            // Turn status unavailable — fall through to the legacy poll loop.
          }
          if (turnRunning) {
            setStreaming(true);
            setStatus(t("chat.waitingForReply"));
            // ask_user 恢复：turn 仍在跑且后端有挂起 ask，重建卡片
            // （call_id 已随旧 SSE 丢失，用 ask_id 占位；done 时统一清理）。
            try {
              const pending = await apiGetPendingAsk(USER_ID, sessionId);
              if (loadIdRef.current !== thisLoad) return; // stale
              if (pending.ask) {
                setPendingAsk({ ...pending.ask, call_id: pending.ask.ask_id });
              }
            } catch { /* 无挂起则保持普通 streaming 恢复 */ }
            startPollingForAssistantReply(sessionId);
          }
        }
      } else {
        setActiveSessionId(null);
        activeSessionIdRef.current = null;
        setAllMessages([]);
        clearBatchMap();
        setPendingAsk(null);
        setEffectiveModel(null);
        clearLastSessionId(lsMapId);
        onActiveSessionChangeRef.current?.(null, opts?.baseline ?? false);
      }
    } catch (err) {
      if (loadIdRef.current !== thisLoad) return;
      // leave current state on error
      console.warn("[ChatPanel] loadSession failed (keeping current state):", err instanceof Error ? err.message : String(err));
    } finally {
      if (loadIdRef.current === thisLoad) {
        setLoadingSession(false);
      }
    }
  }, [restoreSessionBatches, clearBatchMap, cancelPolling, lsMapId]);

  // ---------------------------------------------------------------------------
  // Multi-page consistency: align with server truth (revision polling)
  // ---------------------------------------------------------------------------

  /**
   * Re-pull the ACTIVE session and replace allMessages with the server snapshot.
   * Called by the chat revision poller when another page/window wrote to the
   * session (multi-page consistency, D6). Never called while this window is
   * streaming (the poller is paused then — SSE is the live source).
   * Guarded against racing a session switch: a stale response is dropped.
   */
  const alignWithServer = useCallback(async () => {
    const sid = activeSessionIdRef.current;
    if (!sid) return;
    const thisAlign = ++alignIdRef.current;
    try {
      const { session, effective_model } = await apiGetSession(USER_ID, sid);
      if (alignIdRef.current !== thisAlign) return; // superseded by a newer align
      if (!session) return;
      // 会话—地图硬绑定：轮询对齐同样拒绝串图快照（同 loadSession 的 fail-loud 防线）。
      if (session.map_id && lsMapId && session.map_id !== lsMapId) {
        console.warn("[ChatPanel] alignWithServer dropping cross-map snapshot", {
          sid, fileMapId: session.map_id, currentMapId: lsMapId,
        });
        return;
      }
      // Only apply if the user hasn't switched sessions meanwhile.
      if (activeSessionIdRef.current !== sid) return;
      setAllMessages(session.messages.map(toLocalMessage));
      if (effective_model) setEffectiveModel(effective_model);
    } catch (err) {
      console.warn("[ChatPanel] alignWithServer failed (will retry on next poll):", err instanceof Error ? err.message : String(err));
    }
  }, [lsMapId]);

  // Revision poller: paused while this window streams (SSE is the live source);
  // on resume after done/error/abort it polls immediately → revision mismatch →
  // align → server truth (incl. interrupted status from another page's abort).
  useChatSyncPoller({
    userId: USER_ID,
    sessionId: activeSessionId,
    paused: streaming,
    onStale: () => { void alignWithServer(); },
  });

  // Check LLM config on mount
  useEffect(() => {
    refreshConfig();
  }, []);

  // On mount: restore from remount cache if available, otherwise load from backend
  useEffect(() => {
    const wasStreaming = _remountCache?.streaming ?? false;
    const cachedSessionId = _remountCache?.activeSessionId;

    // Clear the cache after it's been consumed by useState initializers
    _remountCache = null;

    if (cachedSessionId) {
      // Restored from cache — still need to refresh session list
      refreshSessionList();
      console.info("[view-state] chat mount", { remountCache: cachedSessionId });

      // Ensure localStorage and active session ID are in sync with the cache
      writeLastSessionId(lsMapId, cachedSessionId);
      onActiveSessionChangeRef.current?.(cachedSessionId, true);

      // Ensure the active session is activated on the backend
      try { apiActivateSession(USER_ID, cachedSessionId); } catch { /* non-critical */ }

      // B方案：remount 缓存里有 batchMap（desktop↔mobile 切换）→ 未终态的续轮询；
      // 空（刷新/首次挂载）→ 按会话全量恢复。
      const cachedBatches = Object.values(batchMapRef.current);
      if (cachedBatches.length > 0) {
        for (const st of cachedBatches) {
          if (st.status === "running" || st.status === "reviewing") {
            startPollingBatchProgress(st.batchId);
          }
        }
      } else {
        void restoreSessionBatches(cachedSessionId, loadIdRef.current);
      }

      if (wasStreaming) {
        // SSE connection was lost during remount. Poll backend for completion.
        setStatus(t("chat.reconnecting"));
        startPollingForAssistantReply(cachedSessionId);
      }
    } else {
      // Normal mount: an explicit URL handoff (?session=…) wins over the
      // browser's last-session memory — pages that push content into a new
      // session (Debug self-check) hand off the id that way.
      const urlHint = sessionHandoffId();
      const lastId = resolveInitialSession({ urlHint, localStorageHint: resolveLastSessionId(lsMapId) });
      console.info("[view-state] chat mount", { lsHint: lastId, urlHint });
      if (lastId) {
        loadSession(lastId, { baseline: true });
      }
      refreshSessionList();
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const handleSessionSelect = useCallback(async (sessionId: string) => {
    if (sessionId === activeSessionId) {
      setSessionListCollapsed(true);
      return;
    }
    // Cancel any pending streaming reconnection poll
    cancelPolling();
    await loadSession(sessionId);
    setSessionListCollapsed(true);
  }, [activeSessionId, loadSession]);

  const handleNewSession = useCallback(async () => {
    try {
      const { session } = await apiCreateSession(USER_ID, {
        node_id: selectedNodeId ?? undefined,
      });
      // 会话隔离：停止旧会话恢复轮询 + 清空旧 ask 卡片（同 loadSession）。
      cancelPolling();
      setActiveSessionId(session.id);
      activeSessionIdRef.current = session.id;
      setAllMessages([]);
      setVisibleCount(VISIBLE_MESSAGE_COUNT);
      // 新会话清空上一会话 batch 状态（同 loadSession）
      clearBatchMap();
      setPendingAsk(null);
      writeLastSessionId(lsMapId, session.id);
      onActiveSessionChangeRef.current?.(session.id, false);
      await refreshSessionList();
      setSessionListCollapsed(true);
    } catch (err) {
      // error creating
      console.warn("[ChatPanel] handleNewSession createSession failed:", err instanceof Error ? err.message : String(err));
    }
  }, [selectedNodeId, refreshSessionList, clearBatchMap, cancelPolling, lsMapId]);

  const handleDeleteSession = useCallback(async (sessionId: string) => {
    try {
      await apiDeleteSession(USER_ID, sessionId);
      // Clean up draft for deleted session
      try { localStorage.removeItem(getDraftKey(sessionId)); } catch { /* ignore */ }
      if (sessionId === activeSessionId) {
        const remaining = sessions.filter((s) => s.id !== sessionId && !s.archived);
        if (remaining.length > 0) {
          await loadSession(remaining[0].id);
        } else {
          // 删光会话：同新建，停轮询 + 清 ask 卡片（loadSession 分支由其内部处理）。
          cancelPolling();
          setActiveSessionId(null);
          activeSessionIdRef.current = null;
          setAllMessages([]);
          clearBatchMap();
          setPendingAsk(null);
          clearLastSessionId(lsMapId);
          onActiveSessionChangeRef.current?.(null, false);
        }
      }
      await refreshSessionList();
    } catch (err) {
      // error deleting
      console.warn("[ChatPanel] handleDeleteSession failed:", err instanceof Error ? err.message : String(err));
    }
  }, [activeSessionId, sessions, loadSession, refreshSessionList, cancelPolling, lsMapId]);

  const handleSessionTitleUpdate = useCallback(async (sessionId: string, title: string) => {
    if (!title) return;
    try {
      await apiUpdateSessionTitle(USER_ID, sessionId, title, "user");
      await refreshSessionList();
    } catch (err) {
      // error updating title
      console.warn("[ChatPanel] handleSessionTitleUpdate failed:", err instanceof Error ? err.message : String(err));
    }
  }, [refreshSessionList]);

  async function handleSendWithMessage(text: string, selectionInput?: SelectionContext | readonly SelectionContext[]) {
    const normalizedText = text.trim();
    if (normalizedText === "/compact") {
      const sid = activeSessionIdRef.current;
      if (!sid) {
        setStatus(t("chat.compact.noSession", { defaultValue: "没有可压缩的会话" }));
        return;
      }
      if (streaming || pendingAskRef.current) {
        setStatus(t("chat.compact.busy", { defaultValue: "当前会话正在执行，稍后再试" }));
        return;
      }
      if (compactAbortRef.current) {
        setStatus(t("chat.compact.running", { defaultValue: "正在压缩会话…" }));
        return;
      }
      const controller = new AbortController();
      compactAbortRef.current = controller;
      const cancelOnSessionChange = (): void => {
        if (activeSessionIdRef.current !== sid) controller.abort();
      };
      const timer = window.setInterval(cancelOnSessionChange, 100);
      setStatus(t("chat.compact.running", { defaultValue: "正在压缩会话…" }));
      try {
        await apiCompactSession(USER_ID, sid, controller.signal);
        if (activeSessionIdRef.current === sid) setStatus(t("chat.compact.done", { defaultValue: "会话压缩完成" }));
      } catch (error) {
        if (controller.signal.aborted) {
          if (activeSessionIdRef.current === sid) setStatus(t("chat.compact.cancelled", { defaultValue: "已取消会话压缩" }));
        } else if (activeSessionIdRef.current === sid) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.includes("no-compaction-range")) {
            setStatus(t("chat.compact.nothingToCompact", { defaultValue: "当前没有可压缩的早期对话" }));
          } else if (message.includes("session-busy")) {
            setStatus(t("chat.compact.busy", { defaultValue: "当前会话正忙，稍后再试" }));
          } else {
            setStatus(t("chat.compact.failed", { defaultValue: "会话压缩失败" }));
          }
        }
      } finally {
        window.clearInterval(timer);
        if (compactAbortRef.current === controller) compactAbortRef.current = null;
      }
      return;
    }
    // 纯文本为空但有待发送图片/划选卡片时允许发送；之后若文本仍空用默认提示词。
    const imagesToSend = pendingImagesRef.current;
    const passedContexts: SelectionContext[] = selectionInput
      ? (Array.isArray(selectionInput) ? [...selectionInput] : [selectionInput as SelectionContext])
      : [];
    const selectionContexts: SelectionContext[] = [
      ...pendingSelectionsRef.current,
      ...passedContexts,
    ].map(normalizeSelectionContext);
    // 后端硬限制单条消息最多 SELECTION_CONTEXTS_MAX 张卡片；超限时前端先拦截并提示，
    // 避免用户积累后再发送才收到 400，且保留卡片让用户自行删减。
    if (selectionContexts.length > SELECTION_CONTEXTS_MAX) {
      setStatus(t("selection.cardLimitReached", {
        max: SELECTION_CONTEXTS_MAX,
        defaultValue: `单条消息最多引用 ${SELECTION_CONTEXTS_MAX} 张卡片，请先发送或移除部分卡片`,
      }));
      return;
    }
    if (!text && selectionContexts.length > 0) {
      text = t("selection.defaultPrompt");
    }
    if (!text && imagesToSend.length === 0) return;
    const selectionFields: Pick<ChatMessage, "selection_context" | "selection_contexts"> =
      selectionContexts.length === 1
        ? { selection_context: selectionContexts[0]! }
        : selectionContexts.length > 1
          ? { selection_contexts: selectionContexts }
          : {};
    if (modelSwitchPending || (effectiveModel?.vision === false && imagesToSend.length > 0)) return;
    // 用户手势：解锁提示音 AudioContext（自动播放策略要求手势后 resume）
    unlockNotifyAudio();
    // 发新消息 = 用户已接管，掐掉正在连响的 10s 提示音（打字/点击已被 document 级
    // 监听覆盖，这里兜住 Enter 发送与排队补发等程序化路径）
    stopNotifySound();
    if (streaming) {
      // 忙时程序化发送不再静默丢弃：排队等空闲补发（串会话则丢弃，见补发 effect）。
      const sid = activeSessionIdRef.current;
      if (!sid) {
        console.warn("[ChatPanel] sendMessage dropped while streaming (no active session)");
        return;
      }
      if (queuedMessageRef.current) {
        console.warn("[ChatPanel] sendMessage queue overwritten by newer message");
      }
      queuedMessageRef.current = { text, sid, selectionContexts };
      if (pendingSelectionsRef.current.length > 0) updatePendingSelections([]);
      setStatus(t("chat.errors.queued"));
      console.warn("[ChatPanel] sendMessage queued while streaming, will flush when idle");
      return;
    }

    // Clear guidance words when user sends a message
    setGuidanceWords([]);

    // If LLM is not configured, show a friendly assistant reply instead of sending to backend
    if (!llmConfigured) {
      const now = new Date().toISOString();
      setAllMessages((prev) => [
        ...prev,
        { role: "user" as const, content: text, ts: now, ...selectionFields },
        {
          role: "assistant" as const,
          content: t("chat.llmNotConfiguredMsg"),
          ts: now,
        },
      ]);
      setInput("");
      if (pendingSelectionsRef.current.length > 0) updatePendingSelections([]);
      return;
    }

    // Ensure active session
    let sid = activeSessionId;
    if (!sid) {
      try {
        const { session } = await apiCreateSession(USER_ID, {
          node_id: selectedNodeId ?? undefined,
        });
        sid = session.id;
        setActiveSessionId(sid);
        // 同步更新 ref，避免 isStillStreamingSession 在 useEffect 提交前读到陈旧值
        // （fake timer / 快速事件下 useEffect 可能滞后，导致 onBatchProgress 等回调
        // 被 isStillStreamingSession() 误判为跨 session 而丢弃）。
        activeSessionIdRef.current = sid;
        writeLastSessionId(lsMapId, sid!);
        await refreshSessionList();
      } catch {
        return;
      }
    }

    // 当前笔记槽位是本轮唯一笔记目标：
    // · 笔记仍在标签页打开（有 live provider）→ 先 flush 拿最新 revision，失败则保留输入不发送；
    // · 槽位来自最近列表且无 provider → 不发 noteTarget，由后端按 current_context.note 读最新快照绑定。
    const noteCandidate = chatContextRef.current.note;
    let noteTargetResult: NoteChatTargetResolution = { status: "none" };
    if (noteCandidate?.tabId) {
      const provider = getActiveNoteChatProvider(noteCandidate.tabId);
      if (provider) {
        noteTargetResult = await resolveActiveNoteChatTarget(
          noteCandidate.tabId,
          undefined,
          selectionContexts.length > 0 ? selectionContexts : undefined,
        );
        // provider 必须对应当前笔记槽位（防旧 tabId 对应到另一篇笔记）。
        if (
          noteTargetResult.status === "ready"
          && (noteTargetResult.target.kind !== "existing"
            || noteTargetResult.target.nodeId !== noteCandidate.nodeId
            || noteTargetResult.target.noteUid !== noteCandidate.noteUid)
        ) {
          noteTargetResult = { status: "none" };
        }
      }
    }
    if (noteTargetResult.status === "not-ready") {
      if (selectionContexts.length === 0) {
        setStatus(t("chat.noteTargetNotReady"));
        return;
      }
    } else if (noteTargetResult.status === "blocked") {
      if (selectionContexts.length === 0) {
        setStatus(noteTargetResult.reason);
        return;
      }
    }
    const noteTarget = noteTargetResult.status === "ready" ? noteTargetResult.target : undefined;
    const currentContextPayload = buildCurrentContextPayload(chatContextRef.current);

    setInput("");
    if (pendingSelectionsRef.current.length > 0) updatePendingSelections([]);
    // Clear draft from localStorage
    try { localStorage.removeItem(getDraftKey(sid)); } catch { /* ignore */ }
    setStreaming(true);
    setStatus(t("chat.aiReplying"));
    streamingSessionIdRef.current = sid;
    isQueuedRef.current = false;
    errorAppendedRef.current = false;
    // B方案：同会话发新消息不清 batch 状态——旧 batch 继续在后台跑，
    // 旧消息的内联条继续更新，聊天框本身不受影响（Turn 级 streaming 照常走）。
    setPendingAsk(null);

    // Cancel any pending streaming reconnection poll
    cancelPolling();

    const controller = new AbortController();
    abortRef.current = controller;

    const userMsg: ChatMessage = {
      role: "user",
      content: text,
      ts: new Date().toISOString(),
      ...selectionFields,
      current_context: currentContextPayload,
      // 乐观回显：服务端 id 回来前用本地 dataUrl 渲染；onDone 后走会话重载对齐真实 id。
      ...(imagesToSend.length > 0
        ? {
            images: imagesToSend.map((p) => ({
              id: p.localId,
              mediaType: p.mediaType,
              name: p.name,
              dataUrl: p.dataUrl,
            })),
          }
        : {}),
    };
    const assistantMsg: ChatMessage = { role: "assistant", content: "", tool_results: [], ts: new Date().toISOString() };
    setAllMessages((prev) => [...prev, userMsg, assistantMsg]);
    // 待发送图片已随本消息发出（乐观消息持有 dataUrl 副本），清空 rail。
    if (imagesToSend.length > 0) {
      pendingImagesRef.current = [];
      setPendingImages([]);
    }

    const isStillStreamingSession = () =>
      activeSessionIdRef.current === streamingSessionIdRef.current;

    try {
    sseAliveRef.current = true;
    // dataUrl 含 `data:<mime>;base64,` 前缀：后端 decodeUploadData 兼容剥离，
    // 这里按逗号切分只发裸 base64（减小载荷，语义与 ChatImageUpload.data 一致）。
    const uploadImages: ChatImageUpload[] | undefined = imagesToSend.length > 0
      ? imagesToSend.map((p) => ({
          mediaType: p.mediaType,
          data: p.dataUrl.includes(",") ? p.dataUrl.slice(p.dataUrl.indexOf(",") + 1) : p.dataUrl,
          name: p.name,
        }))
      : undefined;
    await apiSendMessage(
      USER_ID,
      text,
      {
        onChunk: (chunk) => {
          if (controller.signal.aborted) return;
          if (!isStillStreamingSession()) return;
          // First chunk after a "queued" status means the lock was acquired and
          // the turn is now actually running — flip the status off "排队中" so it
          // doesn't mislead the user while content is streaming in.
          if (isQueuedRef.current) {
            isQueuedRef.current = false;
            setStatus(t("chat.aiReplying"));
          }
          setAllMessages((prev) => {
            const updated = [...prev];
            const last = updated[updated.length - 1];
            if (last?.role === "assistant") {
              updated[updated.length - 1] = { ...last, content: last.content + chunk };
            }
            return updated;
          });
        },
        onDone: (data) => {
          console.warn(`[map-debug] ChatPanel onDone, data:`, data, `has onMapUpdate: ${!!onMapUpdate}`);
          sseAliveRef.current = false;
          if (controller.signal.aborted) return;
          if (isStillStreamingSession()) {
            // Skip the generic block when onError already appended the
            // specific wording this turn (backend persists the same text).
            if (data?.error && !errorAppendedRef.current) {
              setAllMessages((prev) => {
                const updated = [...prev];
                const last = updated[updated.length - 1];
                if (last?.role === "assistant") {
                  const prefix = last.content ? "\n\n---\n" : "";
                  updated[updated.length - 1] = {
                    ...last,
                    content: last.content + `${prefix}**${t("chat.errorLabel")}**: ${t("chat.requestFailed")}`,
                  };
                }
                return updated;
              });
            }
            setAllMessages((prev) => {
              const updated = [...prev];
              const last = updated[updated.length - 1];
              if (last?.role === "assistant" && last.tool_results) {
                const resolved = last.tool_results.map((tr) =>
                  tr.status === "loading" ? { ...tr, status: "error" as const, display: tr.display + ` (${t("chat.noResultReceived")})` } : tr
                );
                updated[updated.length - 1] = { ...last, tool_results: resolved };
              }
              return updated;
            });
          }
          // Unified terminal state — guarantees streaming ends + map refreshes
          // error-done：地图仍按 done 语义精确刷新，提示音改异常音（收敛点内消费）
          if (data?.error) doneSoundOverrideRef.current = "error";
          completeCurrentMessage("done", data?.updated_nodes);
          // Fallback: if done without updated_nodes but map-modifying tools ran,
          // do a full refresh. This check runs after completeCurrentMessage which
          // already handles the updated_nodes case. Only the "no updated_nodes but
          // dirty tools" gap remains.
          if (!data?.updated_nodes?.length && onMapUpdate) {
            setAllMessages((prev) => {
              const lastMsg = prev[prev.length - 1];
              if (lastMsg?.tool_results?.length) {
                const hasMapModifyingTool = lastMsg.tool_results.some(
                  (tr) => tr.status !== "loading" && tr.tool_name !== "record_progress"
                    && tr.tool_name !== "search_nodes" && tr.tool_name !== "get_node"
                    && tr.tool_name !== "update_mastery",
                );
                console.warn(`[map-debug] onDone: no updated_nodes, hasMapModifyingTool=${hasMapModifyingTool}, tool_results=`, lastMsg.tool_results?.map((t) => t.tool_name));
                if (hasMapModifyingTool) {
                  setTimeout(() => {
                    console.warn(`[map-debug] onDone: fallback calling onMapUpdate()`);
                    onMapUpdate();
                  }, 0);
                }
              }
              return prev;
            });
          }
          setTimeout(refreshSessionList, 5000);
          setTimeout(refreshSessionList, 10000);
        },
        onError: (error, errorType) => {
          if (controller.signal.aborted) return;
          sseAliveRef.current = false;
          if (isStillStreamingSession()) {
            setAllMessages((prev) => {
              const updated = [...prev];
              const last = updated[updated.length - 1];
              if (last?.role === "assistant") {
                const displayMsg = friendlyErrorMsg(t, error, errorType);
                const prefix = last.content ? "\n\n---\n" : "";
                updated[updated.length - 1] = {
                  ...last,
                  content: last.content + `${prefix}${t("chat.errorPrefix")} ${displayMsg}`,
                };
              }
              return updated;
            });
            errorAppendedRef.current = true;
          }
          // BUG-1 fix: onError must also refresh the map — the backend may have
          // already executed map-modifying tools before the error occurred.
          // R4：SSE 断了但后端 turn 可能仍在跑（ask_user 挂起 + 占锁最典型）：
          // 先查挂起 ask，有则转入轮询等收尾、保留卡片；无则照旧 error 收尾。
          const sid = streamingSessionIdRef.current ?? activeSessionIdRef.current;
          if (sid && isStillStreamingSession()) {
            void (async () => {
              const ask = await getBackendPendingAsk(sid);
              // race-2：查询期间用户 Stop/切会话 → 不复活轮询。
              if (controller.signal.aborted || !isStillStreamingSession() || streamingSessionIdRef.current !== sid) return;
              if (ask) {
                setPendingAsk((prev) => prev ?? { ...ask, call_id: ask.ask_id });
                setStatus(t("chat.reconnecting"));
                startPollingForAssistantReply(sid);
                return;
              }
              completeCurrentMessage("error");
            })();
            return;
          }
          completeCurrentMessage("error");
        },
        onQueued: (data) => {
          if (controller.signal.aborted) return;
          // Server queued this turn behind another operation holding the write
          // lock (scheme B). Show a status so the user knows it's waiting, not
          // hung. When the lock is acquired the backend proceeds and normal
          // text/tool events arrive, overwriting this status.
          isQueuedRef.current = true;
          setStatus(data?.message ?? t("chat.errors.queued"));
        },
        onIntent: (intent) => {
          console.warn(`[map-debug] ChatPanel onIntent, type=${intent.type}, has onMapUpdate: ${!!onMapUpdate}`);
          if (intent.type !== "chat" && onMapUpdate) {
            onMapUpdate();
          }
        },
        onToolCallStart: (data) => {
          console.warn(`[map-debug] onToolCallStart: tool=${data.tool_name} call_id=${data.call_id}`);
          if (!isStillStreamingSession()) return;
          if (data.tool_name === "ask_user") {
            const ask = parseAskUserArgs(data.call_id, data.args);
            if (ask) {
              setPendingAsk(ask);
              // 待操作提示音：本次 turn 新到的 ask 才响（复建卡片/重复事件不响）
              if (notifySoundRef.current && !soundedAskIdsRef.current.has(data.call_id)) {
                soundedAskIdsRef.current.add(data.call_id);
                playNotifySound("ask");
              }
            }
          }
          setAllMessages((prev) => {
            const updated = [...prev];
            const last = updated[updated.length - 1];
            if (last?.role === "assistant") {
              const toolResults = [...(last.tool_results || [])];
              toolResults.push({
                call_id: data.call_id,
                tool_name: data.tool_name,
                display: t("chat.toolRunning", { toolName: data.tool_name }),
                status: "loading",
              });
              updated[updated.length - 1] = { ...last, tool_results: toolResults };
            }
            return updated;
          });
        },
        onToolCallEnd: (data) => {
          console.warn(`[map-debug] onToolCallEnd: call_id=${data.call_id} tool=${data.result?.display?.slice(0, 30)}`);
          if (!isStillStreamingSession()) return;
          if (pendingAskRef.current && data.call_id === pendingAskRef.current.call_id) {
            setPendingAsk(null);
          }
          // B方案：start_batch 成功 → 后台 Job 已起但 SSE 随 turn 关流，
          // 用透传的 batch_id 启动 per-batch 快照轮询；batch_id 同时写进本条
          // tool_result（后随 turn 落盘，会话重开即消息↔任务关联真相）。
          const batchId = data.result.tool_name === "start_batch"
            ? data.result.data?.batch_id
            : undefined;
          if (typeof batchId === "string" && batchId.length > 0) {
            sseBatchRef.current = batchId;
            startPollingBatchProgress(batchId);
          }
          const noteProposal = parseNoteProposalRef(data.result.tool_name, data.result.data);
          if (data.result.tool_name === "edit_note" && data.result.result === "success") {
            void currentNoteChatProvider?.refreshFromServer?.().catch((error: unknown) => {
              console.warn("[ChatPanel] failed to refresh note after edit_note:", error instanceof Error ? error.message : String(error));
            });
          }
          setAllMessages((prev) => {
            const updated = [...prev];
            const last = updated[updated.length - 1];
            if (last?.role === "assistant") {
              const toolResults = (last.tool_results || []).map((tr) =>
                tr.call_id === data.call_id
                  ? {
                      ...tr,
                      display: data.result.display || tr.display,
                      detail: data.result.detail,
                      rejection_reason: data.result.rejection_reason,
                      link: data.result.link,
                      duration_ms: data.result.duration_ms,
                      // B方案：start_batch 的 batch_id 写进卡片（落盘即关联真相，
                      // 内联条靠 messageBatchIds 认出这条消息）。
                      ...(data.result.tool_name === "start_batch" && typeof batchId === "string" && batchId.length > 0
                        ? { batch_id: batchId }
                        : {}),
                      ...(noteProposal ? { noteProposal } : {}),
                      status: (data.result.result === "rejected"
                        ? "rejected"
                        : data.result.result === "error"
                          ? "error"
                          : "success") as ToolResultItem["status"],
                    }
                  : tr
              );
              updated[updated.length - 1] = { ...last, tool_results: toolResults };
            }
            return updated;
          });
        },
        onSessionTitle: (sessionId, title) => {
          setSessions((prev) =>
            prev.map((s) => s.id === sessionId ? { ...s, title } : s)
          );
        },
        onContextWarning: (data) => {
          setContextWarning(data);
        },
        onValidationWarning: (data) => {
          if (controller.signal.aborted) return;
          if (!isStillStreamingSession()) return;
          setValidationWarnings((prev) => updateValidationWarnings(prev, data));
        },
        onChatGuidance: (words) => {
          if (!SESSION_GUIDANCE_ENABLED) return;
          if (controller.signal.aborted) return;
          if (!isStillStreamingSession()) return;
          if (import.meta.env.DEV) {
            console.log("[guidance] received:", words);
          }
          setGuidanceWords(words);
        },
        onBatchProgress: (event) => {
          if (controller.signal.aborted) return;
          if (!isStillStreamingSession()) return;
          // B方案：事件按 batchId 归并进 batchMap（内联条数据源）。
          const target = resolveEventBatchId(event);
          if (target) {
            reduceBatchProgressFor(target, event);
          } else {
            // 归属不明（极端乱序）→ 走旧单例路径兜底，至少 popover 可见。
            reduceBatchProgress(event);
          }
        },
      },
      selectedNodeId,
      sid,
      tabToActivePage(activeTab ?? null),
      undefined,
      controller.signal,
      uploadImages,
      noteTarget,
      selectionContexts.length === 1 ? selectionContexts[0] : undefined,
      selectionContexts.length > 1 ? selectionContexts : undefined,
      currentContextPayload,
    );
    abortRef.current = null;
  } catch (err) {
    // BUG-3 fix: fetch itself threw (network error, DNS failure, etc.).
    // The SSE callbacks (onDone/onError) were never invoked, so streaming
    // would be stuck at true without this catch. Ensure terminal state.
    sseAliveRef.current = false;
    if (!controller.signal.aborted) {
      setAllMessages((prev) => {
        const updated = [...prev];
        const last = updated[updated.length - 1];
        if (last?.role === "assistant") {
          const prefix = last.content ? "\n\n---\n" : "";
          updated[updated.length - 1] = {
            ...last,
            content: last.content + `${prefix}**${t("chat.errorLabel")}**: ${t("chat.networkError")}`,
          };
        }
        return updated;
      });
      // R4-catch：fetch 在 tool_call_start 之后抛错（传输层中途断裂）时，
      // 后端 turn 可能仍在跑（ask_user 挂起 + 占锁最典型）：同 onError，先查
      // 挂起 ask，有则转入轮询等收尾、保留卡片；无则照旧 error 收尾。
      // （收尾时服务端快照覆盖本地装饰，后续 poll-done 会替换全量消息。）
      const sid = streamingSessionIdRef.current ?? activeSessionIdRef.current;
      if (sid && isStillStreamingSession()) {
        const ask = await getBackendPendingAsk(sid);
        // race-2：查询期间用户 Stop/切会话 → 不复活轮询（Stop 侧已收尾）。
        if (controller.signal.aborted || !isStillStreamingSession() || streamingSessionIdRef.current !== sid) return;
        if (ask) {
          setPendingAsk((prev) => prev ?? { ...ask, call_id: ask.ask_id });
          setStatus(t("chat.reconnecting"));
          startPollingForAssistantReply(sid);
          return;
        }
      }
      completeCurrentMessage("error");
    }
  }
  }

  async function handleSend() {
    const text = input.trim();
    // 有待发送图片/划选卡片时允许无文本发送。
    if ((!text && pendingImagesRef.current.length === 0 && pendingSelectionsRef.current.length === 0) || streaming || modelSwitchPending) return;
    await handleSendWithMessage(text);
  }

  const currentCatalogModel = modelCatalog.find(entry => effectiveModel
    ? entry.config_id === effectiveModel.config_id && entry.model === effectiveModel.model
    : entry.is_active);
  const contextWindow = currentCatalogModel?.context_window_tokens;
  const estimatedTokens = contextWindow
    ? Math.ceil((allMessages.reduce((sum, message) => sum + message.content.length, 0) + input.length) / 3.5)
      + (currentCatalogModel?.max_tokens ?? 0)
    : 0;
  const canSend = !modelSwitchPending && (input.trim().length > 0 || pendingImages.length > 0 || pendingSelections.length > 0)
    && !((effectiveModel?.vision ?? currentCatalogModel?.vision) === false && pendingImages.length > 0);

  const activeSessionTitle = activeSessionId
    ? (sessions.find((s) => s.id === activeSessionId)?.title || formatPlaceholderTitle(t, i18n.language, sessions.find((s) => s.id === activeSessionId)?.created_at))
    : t("chat.newSession");

  // --- Guidance word effects ---

  // Blank session: 2-second timer then request guidance.
  // Only manages guidance when in a blank session (allMessages.length === 0).
  // When messages exist, guidanceWords is managed by onChatGuidance callback
  // and handleSendWithMessage (which clears on send).
  useEffect(() => {
    // Clean up previous timer and abort
    if (guidanceTimerRef.current) clearTimeout(guidanceTimerRef.current);
    if (guidanceAbortRef.current) guidanceAbortRef.current.abort();
    // Bug1: Session 提示词已禁用 — 不启动空白 Session 定时器，不请求 guidance
    if (!SESSION_GUIDANCE_ENABLED) {
      setGuidanceWords([]);
      return;
    }

    if (allMessages.length === 0 && !loadingSession && !streaming && !input.trim() && llmConfigured) {
      guidanceTimerRef.current = setTimeout(async () => {
        const controller = new AbortController();
        guidanceAbortRef.current = controller;
        try {
          const { words } = await apiGetGuidance(USER_ID, selectedNodeId, controller.signal);
          if (!controller.signal.aborted) {
            setGuidanceWords(words);
            if (import.meta.env.DEV) {
              console.log("[guidance] blank session received:", words);
            }
          }
        } catch (err) {
          if (!controller.signal.aborted) {
            console.warn("[ChatPanel] apiGetGuidance failed, using fallback:", err instanceof Error ? err.message : String(err));
            setGuidanceWords(FALLBACK_GUIDANCE);
          }
        }
      }, 2000);
    } else if (allMessages.length === 0) {
      // Blank session but streaming or typing: clear guidance
      setGuidanceWords([]);
    }
    // When messages exist (>0), don't touch guidanceWords —
    // it's managed by onChatGuidance callback and handleSendWithMessage

    return () => {
      if (guidanceTimerRef.current) clearTimeout(guidanceTimerRef.current);
      if (guidanceAbortRef.current) guidanceAbortRef.current.abort();
    };
  }, [allMessages.length, loadingSession, streaming, selectedNodeId]);

  // User starts typing: cancel pending guidance timer and abort any in-flight request
  useEffect(() => {
    if (input.trim()) {
      if (guidanceTimerRef.current) clearTimeout(guidanceTimerRef.current);
      if (guidanceAbortRef.current) guidanceAbortRef.current.abort();
      setGuidanceWords([]);
    }
  }, [input]);

  // Chip click handler (Bug1: 已禁用 — 空实现防止 stale 闭包误发到错误 Session)
  const handleGuidanceClick = useCallback((_word: ChatGuidanceWord) => {
    if (!SESSION_GUIDANCE_ENABLED) return;
    handleSendWithMessage(_word.message);
  }, []);

  // Update remount cache on every render so it's always current at unmount time
  remountCacheRef.current = {
    activeSessionId,
    allMessages,
    streaming,
    input,
    streamingSessionId: streamingSessionIdRef.current,
    batchProgress: batchProgressRef.current,
    batchMap: batchMapRef.current,
    pendingAsk,
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0 }}>
      {/* Session header + list */}
      <SessionList
        sessions={sessions}
        activeSessionId={activeSessionId}
        onSessionSelect={handleSessionSelect}
        onSessionDelete={handleDeleteSession}
        onNewSession={handleNewSession}
        onSessionTitleUpdate={handleSessionTitleUpdate}
        collapsed={sessionListCollapsed}
        onToggleCollapse={() => setSessionListCollapsed(!sessionListCollapsed)}
        batchRunningCount={batchProgress && (batchProgress.status === "running" || batchProgress.status === "reviewing")
          ? Math.max(1, Object.values(batchProgress.tasks).filter((x) => x.status === "running").length)
          : 0}
        batchTerminalStatus={batchProgress && (batchProgress.status === "completed" || batchProgress.status === "failed" || batchProgress.status === "interrupted")
          ? batchProgress.status
          : null}
        batchPanelOpen={batchPanelOpen}
        onToggleBatchPanel={() => setBatchPanelOpen((v) => !v)}
      />
      {/* Phase5：后台 batch 任务 popover（标题 ▾ 下拉；复用完整 BatchProgressPanel 任务树；
          点外部/ESC 关闭；无 batchProgress 时不渲染内容）。 */}
      {batchPanelOpen && batchProgress && (
        <div style={{ flexShrink: 0, position: "relative" }}>
          <div
            role="presentation"
            data-testid="batch-panel-overlay"
            onClick={() => setBatchPanelOpen(false)}
            style={{ position: "fixed", inset: 0, zIndex: 150, background: "transparent" }}
          />
          <div
            role="dialog"
            aria-label={t("batch.panelTitle")}
            data-testid="batch-panel-popover"
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              zIndex: 151,
              background: "#fff",
              borderBottom: "1px solid #e5e7eb",
              boxShadow: "0 8px 24px rgba(0,0,0,0.12)",
              maxHeight: 320,
              overflowY: "auto",
            }}
          >
            <BatchProgressPanel progress={batchProgress} />
          </div>
        </div>
      )}

      {/* Context warning banner */}
      {contextWarning && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "8px 12px",
            background: "#fffbe6",
            borderBottom: "1px solid #ffe58f",
            fontSize: 13,
            lineHeight: 1.5,
            flexShrink: 0,
          }}
        >
          <span style={{ flex: 1 }}>
            💡 {t("chat.contextWarning", { count: contextWarning.message_count })}
          </span>
          <button
            onClick={() => {
              setContextWarning(null);
              handleNewSession();
            }}
            style={{
              padding: "2px 10px",
              border: "1px solid #d9d9d9",
              borderRadius: 4,
              background: "#fff",
              cursor: "pointer",
              fontSize: 12,
              whiteSpace: "nowrap",
            }}
          >
            {t("chat.newSessionButton")}
          </button>
          <button
            onClick={() => setContextWarning(null)}
            aria-label={t("common.close")}
            style={{
              padding: "2px 6px",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              fontSize: 14,
              color: "#999",
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Validation warning banner（HTML 结构校验 / 截图视觉审核结论）。
          红色区别于黄色的 contextWarning：这里是"有问题需要你知道"，
          包括视觉审核 degraded/skipped（以前这些在 UI 上完全不可见）。

          ⚠️ 正文必须**封顶 + 内部滚动**：这块是 `flexShrink: 0` 的兄弟节点，视觉审核报告
          又是一整篇长文本（真机单条 finding 就几百字，且本数组按 turn/按节点累积），
          不封顶它就拿满内容高度 —— 整列里唯一能压的 `flex:1; minHeight:0` 的 Messages
          会被压到 0，再长就把输入区顶出容器、被根的 overflow:hidden 裁掉。
          Chromium 实测（1440×900）：报告 1042 字 → 横幅 704px / Messages 87px；
          2904 字 → 横幅 1815px / Messages 24px / 输入框 bottom 1949 > 视口 900（输入框消失）。
          回归用例：ChatPanel.visual-review-banner-layout.test.tsx */}
      {validationWarnings.length > 0 && (
        <div
          data-testid="validation-warning-banner"
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: 8,
            padding: "8px 12px",
            background: "#fff1f0",
            borderBottom: "1px solid #ffccc7",
            fontSize: 13,
            lineHeight: 1.5,
            flexShrink: 0,
          }}
        >
          <div
            data-testid="validation-warning-scroll"
            style={{
              flex: 1,
              // flex 项默认 min-width:auto：不给 0，长串（JS 错误栈 / 长 URL）会把横幅横向撑开
              minWidth: 0,
              maxHeight: VALIDATION_BANNER_MAX_HEIGHT,
              overflowY: "auto",
              overscrollBehavior: "contain",
              whiteSpace: "pre-wrap",
              // 长 ASCII token 也得能断（与消息气泡 :2095 同款处理）
              wordBreak: "break-word",
              overflowWrap: "anywhere",
            }}
          >
            ⚠️ {t("chat.validationWarningTitle")}
            {validationWarnings.map((w, i) => (
              <span key={i} style={{ display: "block", marginTop: 4 }}>
                {w.errors.map((e, j) => (
                  <span key={j} style={{ display: "block" }}>
                    {e}
                  </span>
                ))}
              </span>
            ))}
          </div>
          <button
            onClick={() => setValidationWarnings([])}
            aria-label={t("common.close")}
            style={{
              padding: "2px 6px",
              border: "none",
              background: "transparent",
              cursor: "pointer",
              fontSize: 14,
              color: "#999",
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>
      )}

      {/* LLM not configured warning */}
      {!llmConfigured && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "10px 12px",
            background: "#fff3e0",
            borderBottom: "1px solid #ffe0b2",
            fontSize: 13,
            lineHeight: 1.5,
            flexShrink: 0,
          }}
        >
          <span style={{ flex: 1 }}>
            ⚠️ {t("chat.llmNotConfiguredBanner")}{onOpenHelpPage ? (
              <a
                href="#"
                onClick={(e) => { e.preventDefault(); onOpenHelpPage("quick-start"); }}
                style={{ color: "#4a90d9", textDecoration: "underline", cursor: "pointer" }}
              >
                📖 {t("chat.viewTutorial")}
              </a>
            ) : `📖 ${t("chat.viewTutorial")}`}
          </span>
          <button
            onClick={onOpenSettings}
            style={{
              padding: "2px 10px",
              border: "1px solid #4a90d9",
              borderRadius: 4,
              background: "#fff",
              color: "#4a90d9",
              cursor: "pointer",
              fontSize: 12,
              whiteSpace: "nowrap",
            }}
          >
            {t("chat.goToSettings")}
          </button>
        </div>
      )}

      {/* Phase5：钉顶面板已搬进标题 ▾ 下拉 popover（见 SessionList 下方），此处不再钉顶渲染。 */}

      {/* Messages */}
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 12 }}>
        {loadingSession && (
          <div style={{ color: "#999", fontSize: 13, textAlign: "center", marginTop: 20 }}>
            {t("chat.loadingSession")}
          </div>
        )}
        {!loadingSession && allMessages.length === 0 && (
          <div style={{ color: "#999", fontSize: 13, textAlign: "center", marginTop: 40 }}>
            {t("chat.greeting")}
          </div>
        )}
        {visibleCount < allMessages.length && (
          <button
            onClick={() => setVisibleCount((c) => c + VISIBLE_MESSAGE_COUNT)}
            style={{
              display: "block",
              margin: "0 auto 12px",
              padding: "6px 16px",
              border: "1px solid #ddd",
              borderRadius: 14,
              background: "#f8f8f8",
              cursor: "pointer",
              fontSize: 12,
              color: "#666",
            }}
          >
            {t("chat.loadEarlier")}
          </button>
        )}
        {displayedMessages.map((msg, i) => {
          // P0-3 切模型 notice：灰色分隔带（不占气泡，不计时间分隔）。
          if (msg.kind === "model-switch") {
            return (
              <div
                key={msg.id ?? i}
                data-testid="model-switch-divider"
                style={{ display: "flex", alignItems: "center", gap: 10, margin: "14px 0 10px" }}
              >
                <span style={{ flex: 1, height: 1, background: "#e0e0e0" }} />
                <span style={{ fontSize: 11, color: "#999", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "90%" }}>
                  {msg.content}
                </span>
                <span style={{ flex: 1, height: 1, background: "#e0e0e0" }} />
              </div>
            );
          }
          const prevMsg = i > 0 ? displayedMessages[i - 1] : null;
          const isLastMsg = i === displayedMessages.length - 1;
          const isStreamingMsg = (streaming || msg.status === "streaming") && msg.role === "assistant" && isLastMsg;
          const showSeparator =
            prevMsg?.ts && msg.ts && shouldShowTimeSeparator(prevMsg.ts, msg.ts);
          const relativeTime = msg.ts ? formatRelativeTime(msg.ts) : "";
          const showTimestamp = !isStreamingMsg && !!relativeTime;

          const isUser = msg.role === "user";
          const messageKey = msg.id ?? String(i);
          const bubbleBg = isUser ? "#dcf8c6" : "#f0f0f0";

          return (
            <React.Fragment key={msg.id ?? i}>
              {showSeparator && (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    margin: "14px 0 10px",
                  }}
                >
                  <span style={{ flex: 1, height: 1, background: "#e0e0e0" }} />
                  <span
                    style={{
                      fontSize: 11,
                      color: "#bbb",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {formatSeparatorTime(msg.ts!)}
                  </span>
                  <span style={{ flex: 1, height: 1, background: "#e0e0e0" }} />
                </div>
              )}
              <div
                style={{
                  marginBottom: 10,
                  textAlign: isUser ? "right" : "left",
                }}
              >
                <div
                  className="chat-markdown"
                  style={{
                    position: "relative",
                    display: "inline-block",
                    padding: showTimestamp ? "8px 12px 20px" : "8px 12px",
                    borderRadius: 8,
                    backgroundColor: bubbleBg,
                    maxWidth: "85%",
                    fontSize: 14,
                    wordBreak: "break-word",
                    lineHeight: 1.6,
                    textAlign: "left",
                  }}
                >
                  {/* 划选引用卡片（结构化 selection_context / selection_contexts）：来源 + 位置 + 选中文本 */}
                  {[
                    ...(msg.selection_context ? [msg.selection_context] : []),
                    ...(msg.selection_contexts ?? []),
                  ].map((context, contextIndex) => (
                    <div className="selection-context-card" data-testid="selection-context-card" key={contextIndex}>
                      <div className="selection-context-meta" data-testid="selection-context-source">
                        {describeSelectionSource(context.source, t)}
                        {(() => {
                          const locationText = describeSelectionLocation(context, t);
                          return locationText ? <span> · {locationText}</span> : null;
                        })()}
                      </div>
                      <div className="selection-context-text" data-testid="selection-context-text">
                        {context.text}
                      </div>
                      {context.instruction && (
                        <div className="selection-context-instruction" data-testid="selection-context-instruction">
                          <span className="selection-context-instruction-label">{t("selection.cardRequirement")}</span>
                          <span className="selection-context-instruction-text">{context.instruction.trim()}</span>
                        </div>
                      )}
                    </div>
                  ))}
                  {/* 消息图片（2026-09-28 chat images）：乐观消息用本地 dataUrl，历史用附件路由 */}
                  {msg.images && msg.images.length > 0 && (
                    <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: msg.content ? 6 : 0 }}>
                      {msg.images.map((img) => (
                        <img
                          key={img.id}
                          src={img.dataUrl ?? `${getDefaultBaseUrl()}/api/chat/${USER_ID}/attachments/${img.id}`}
                          alt={img.name ?? ""}
                          style={{
                            maxWidth: "100%",
                            maxHeight: 220,
                            borderRadius: 6,
                            border: "1px solid rgba(0,0,0,0.08)",
                          }}
                        />
                      ))}
                    </div>
                  )}
                  <MessageContent
                    content={msg.content}
                    streaming={isStreamingMsg}
                    onOpenHelpPage={onOpenHelpPage}
                    onOpenSettings={onOpenSettings}
                    onOpenPage={onOpenPage}
                    t={t}
                  />
                  {!isUser && !isStreamingMsg && currentNoteCandidate && currentNoteChatProvider && (
                    <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                      <button
                        type="button"
                        data-testid={`summarize-to-note-${msg.id ?? messageKey}`}
                        disabled={summarizingKey === messageKey}
                        aria-haspopup="menu"
                        aria-expanded={summaryMenuKey === messageKey}
                        onClick={() => {
                          setSummaryMenuKey((prev) => (prev === messageKey ? null : messageKey));
                        }}
                        style={{
                          padding: "2px 8px",
                          border: "1px solid #a9c6df",
                          borderRadius: 4,
                          backgroundColor: "#fff",
                          color: "#2f5b7f",
                          fontSize: 12,
                          cursor: summarizingKey === messageKey ? "default" : "pointer",
                        }}
                      >
                        {summarizingKey === messageKey
                          ? t("chat.summarizingToNote")
                          : t("chat.summarizeToNote")}
                      </button>
                      {summaryMenuKey === messageKey && summarizingKey !== messageKey && (
                        <div
                          role="menu"
                          data-testid={`summarize-to-note-menu-${messageKey}`}
                          style={{
                            display: "inline-flex",
                            gap: 4,
                            padding: 4,
                            border: "1px solid #d9d9d9",
                            borderRadius: 6,
                            backgroundColor: "#fff",
                            boxShadow: "0 2px 8px rgba(0,0,0,0.08)",
                          }}
                        >
                          {(["detailed", "classic", "memory"] as const).map((mode) => (
                            <button
                              key={mode}
                              type="button"
                              role="menuitem"
                              data-testid={`summarize-to-note-${messageKey}-${mode}`}
                              onClick={() => {
                                setSummaryMenuKey(null);
                                void handleSummarizeAnswerToNote(msg, i, mode);
                              }}
                              style={{
                                padding: "2px 8px",
                                border: "1px solid #e3e3e3",
                                borderRadius: 4,
                                backgroundColor: "#f8fafc",
                                color: "#2f5b7f",
                                fontSize: 12,
                                cursor: "pointer",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {t(`chat.summarizeMode${mode.charAt(0).toUpperCase()}${mode.slice(1)}`)}
                            </button>
                          ))}
                        </div>
                      )}
                      {answerSummaryApplied[messageKey] && (
                        <span
                          data-testid={`summarize-to-note-applied-${messageKey}`}
                          style={{ fontSize: 12, color: "#2e7d32" }}
                        >
                          {t("chat.summarizeToNoteApplied", {
                            mode: t(`chat.summarizeMode${answerSummaryApplied[messageKey]!.charAt(0).toUpperCase()}${answerSummaryApplied[messageKey]!.slice(1)}`),
                          })}
                        </span>
                      )}
                    </div>
                  )}
                  {answerSummaryErrors[messageKey] && (
                    <div
                      data-testid={`summarize-to-note-error-${messageKey}`}
                      style={{ marginTop: 4, color: "#b54747", fontSize: 12 }}
                    >
                      {answerSummaryErrors[messageKey]}
                    </div>
                  )}
                  {(msg.status === "interrupted" || msg.status === "error") && (
                    <div
                      style={{
                        marginTop: 6,
                        fontSize: 12,
                        color: msg.status === "error" ? "#d32f2f" : "#b26a00",
                        fontWeight: 600,
                      }}
                    >
                      {msg.status === "interrupted" ? t("chat.interrupted") : t("chat.errorLabel")}
                    </div>
                  )}
                  {/* M7-T15：仅末条 assistant 气泡挂末轮三数（历史气泡无可靠 linkage，不伪造） */}
                  {!isUser && isLastMsg && !isStreamingMsg && (
                    <TurnStatsFooter
                      turn={cacheView && cacheView.turns.length > 0
                        ? cacheView.turns[cacheView.turns.length - 1]
                        : null}
                      t={t}
                    />
                  )}
                  {msg.tool_results
                    // ask_user 提交后留痕：终态卡显示“用户已回答；已选：X”（随 session 持久化，
                    // 刷新/切会话仍可见）。loading 态隐藏——交互由 AskUserCard 承载，避免重复。
                    ?.filter((tr) => tr.status !== "rejected" && !(tr.tool_name === "ask_user" && tr.status === "loading"))
                    .map((tr) => (
                      <React.Fragment key={tr.call_id}>
                        {showToolCards && (
                          <ToolResultCard
                            {...tr}
                            onLinkClick={
                              onOpenPage
                                ? (link: string) => onOpenPage(link, tr.display)
                                : undefined
                            }
                          />
                        )}
                        {tr.noteProposal && (
                          <NoteProposalCard
                            proposal={tr.noteProposal}
                            scope={noteScope}
                            activeNoteProvider={currentNoteChatProvider}
                            onMapUpdate={onMapUpdate}
                            onOpenNote={onOpenNote
                              ? (nodeId, label, noteUid, targetScope) => {
                                  onOpenNote(nodeId, label, noteUid, false, targetScope);
                                }
                              : undefined}
                            onLocateNode={onLocateNode}
                          />
                        )}
                      </React.Fragment>
                    ))}
                  {showTimestamp && (
                    <span
                      style={{
                        position: "absolute",
                        bottom: 4,
                        [isUser ? "right" : "left"]: 12,
                        fontSize: 11,
                        color: "#999",
                        whiteSpace: "nowrap",
                        lineHeight: 1,
                      }}
                    >
                      {relativeTime}
                    </span>
                  )}
                  {/* B方案：发起过后台 batch 的 assistant 消息 → 每 batch 一条内联状态条
                      （后台概念：Turn 早结束了，任务还在跑，条一直活到终态，随会话持久化）。 */}
                  {!isUser && messageBatchIds(msg).map((bid) => (
                    <BatchInlineStatus key={bid} batchId={bid} progress={batchMap[bid] ?? null} />
                  ))}
                </div>
              </div>
            </React.Fragment>
          );
        })}
        {pendingAsk && (
          <AskUserCard ask={pendingAsk} onSubmit={handleAskSubmit} />
        )}
        <div ref={messagesEndRef} />
      </div>

      {/* Guidance chips (Bug1: SESSION_GUIDANCE_ENABLED=false 已禁用，不渲染) */}
      {SESSION_GUIDANCE_ENABLED && guidanceWords.length > 0 && !streaming && (
        <div style={{
          display: "flex",
          flexWrap: "wrap",
          gap: 6,
          padding: "8px 12px",
          borderTop: "1px solid #f0f0f0",
          flexShrink: 0,
        }}>
          {guidanceWords.map((w, i) => (
            <button
              key={i}
              onClick={() => handleGuidanceClick(w)}
              aria-label={w.text}
              style={{
                padding: "4px 12px",
                border: "1px solid #d9d9d9",
                borderRadius: 14,
                background: "#f8f8f8",
                cursor: "pointer",
                fontSize: isMobile ? 12 : 13,
                color: "#333",
                whiteSpace: "nowrap",
                lineHeight: 1.5,
              }}
            >
              {w.text}
            </button>
          ))}
        </div>
      )}

      {/* Input area — v2 原型：圆角输入卡片 + 合并模型条 + 当前上下文 + 最底部状态栏 */}
      <div className={`kw-chat-input-area${isMobile ? " is-mobile" : ""}`}>
        {contextWindow && estimatedTokens > contextWindow && (
          <div role="status" className="kw-chat-input-warning" style={{ color: "#8a6d00" }}>
            {t("chat.modelSeat.contextWarning", { defaultValue: "The estimated {{estimated}} tokens exceed this model's {{limit}} token window. You can select a model with a larger window.", estimated: estimatedTokens, limit: contextWindow })}
          </div>
        )}
        {(effectiveModel?.vision ?? currentCatalogModel?.vision) === false && pendingImages.length > 0 && (
          <div role="status" className="kw-chat-input-warning">
            {t("chat.modelSeat.pendingImages", { defaultValue: "This model cannot read the attached images. Choose an image-capable model or remove the images." })}
          </div>
        )}
        {/* 当前上下文：独立可折叠卡片，位于输入消息框上方（不与输入框同框） */}
        <CurrentContextRows
          snapshot={chatContext}
          selectedNode={selectedNodeId ? { id: selectedNodeId, label: selectedNodeLabel ?? selectedNodeId } : null}
          onClearSelectedNode={onClearSelectedNode}
          onSelect={(type, key) => selectCurrentContext(type, key)}
          onClear={(type) => clearCurrentContext(type)}
        />
        <div className="kw-composer">
          {/* 填入到会话的划选引用卡片（可累积多张，发送后随消息发出） */}
          {pendingSelections.length > 0 && (
            <div
              data-testid="pending-selection-cards"
              className="kw-pending-zone"
              style={{
                display: "flex",
                flexDirection: "column",
                gap: 6,
                maxHeight: 200,
                overflowY: "auto",
                // .kw-composer > * 默认 flex-shrink: 0；输入区被 60% 封顶时，
                // 卡片区必须可收缩并内部滚动，否则会把工具栏和底部状态栏顶出可视区
                flexShrink: 1,
                minHeight: 0,
              }}
            >
              {pendingSelections.map((context, index) => (
                <div
                  key={index}
                  className="selection-context-card"
                  data-testid="pending-selection-card"
                  style={{ position: "relative", marginBottom: 0, paddingRight: 28 }}
                >
                  <button
                    type="button"
                    data-testid={`pending-selection-remove-${index}`}
                    aria-label={t("selection.removeFilled")}
                    title={t("selection.removeFilled")}
                    onClick={() => updatePendingSelections(pendingSelectionsRef.current.filter((_, i) => i !== index))}
                    style={{
                      position: "absolute",
                      top: 4,
                      right: 4,
                      width: 18,
                      height: 18,
                      padding: 0,
                      border: "none",
                      borderRadius: "50%",
                      background: "transparent",
                      color: "#6b8195",
                      fontSize: 14,
                      lineHeight: 1,
                      cursor: "pointer",
                    }}
                  >
                    ×
                  </button>
                  <div className="selection-context-meta" data-testid="pending-selection-source">
                    {describeSelectionSource(context.source, t)}
                    {(() => {
                      const locationText = describeSelectionLocation(context, t);
                      return locationText ? <span> · {locationText}</span> : null;
                    })()}
                  </div>
                  <div className="selection-context-text" data-testid="pending-selection-text">
                    {context.text}
                  </div>
                  <div className="selection-context-instruction">
                    <span className="selection-context-instruction-label">{t("selection.cardRequirement")}</span>
                    <textarea
                      className="selection-context-instruction-input"
                      data-testid={`pending-selection-instruction-${index}`}
                      aria-label={t("selection.cardRequirement")}
                      placeholder={t("selection.cardRequirementPlaceholder")}
                      value={context.instruction ?? ""}
                      rows={1}
                      maxLength={SELECTION_INSTRUCTION_MAX_CHARS}
                      onChange={(e) => updatePendingSelectionInstruction(index, e.target.value)}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
          {/* 待发送图片 rail（2026-09-28 chat images）：缩略图 + 删除，发送后清空 */}
          {pendingImages.length > 0 && (
            <div
              role="group"
              aria-label={t("chat.pendingAttachments")}
              className="kw-pending-zone"
              style={{
                display: "flex",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              {pendingImages.map((p) => (
                <div key={p.localId} style={{ position: "relative", width: 56, height: 56 }}>
                  <img
                    src={p.dataUrl}
                    alt={p.name}
                    style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 6, border: "1px solid #e0e0e0" }}
                  />
                  <button
                    onClick={() => {
                      pendingImagesRef.current = pendingImagesRef.current.filter((x) => x.localId !== p.localId);
                      setPendingImages(pendingImagesRef.current);
                    }}
                    aria-label={t("chat.removeImage", { name: p.name })}
                    style={{
                      position: "absolute",
                      top: -6,
                      right: -6,
                      width: 18,
                      height: 18,
                      borderRadius: "50%",
                      border: "1px solid #ccc",
                      background: "#fff",
                      color: "#666",
                      fontSize: 11,
                      lineHeight: 1,
                      cursor: "pointer",
                      padding: 0,
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          {/* 文件选择（隐藏 input，+ 按钮触发） */}
          <input
            ref={fileInputRef}
            type="file"
            accept={IMAGE_ACCEPT}
            multiple
            style={{ display: "none" }}
            aria-hidden="true"
            tabIndex={-1}
            onChange={(e) => {
              if (e.target.files && e.target.files.length > 0) {
                addPendingFiles(Array.from(e.target.files));
              }
              e.target.value = "";
            }}
          />
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onPaste={(e) => {
              const files = Array.from(e.clipboardData?.files ?? []).filter((f) => f.type.startsWith("image/"));
              if (files.length > 0) {
                e.preventDefault();
                addPendingFiles(files);
              }
            }}
            placeholder={pendingAsk ? t("chat.waitingForAskResponse") : streaming ? t("chat.aiReplying") : !llmConfigured ? t("chat.placeholderConfigureFirst") : isMobile ? t("chat.placeholderMobile") : t("chat.placeholderDesktop")}
            disabled={streaming || pendingAsk !== null}
            rows={1}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                handleSend();
              }
            }}
          />

          <div className="kw-toolbar">
            <div className="kw-toolbar-left">
              {/* 图片附件入口：+ 按钮放最左（与 OpenCode 底栏一致）；也支持输入框粘贴 */}
              {!streaming && pendingAsk === null && (
                <button
                  type="button"
                  data-testid="chat-attach-btn"
                  onClick={() => fileInputRef.current?.click()}
                  className="kw-attach-btn"
                  title={t("chat.attachImage")}
                  aria-label={t("chat.attachImage")}
                >
                  <ModelIcon name="plus" size={15} />
                </button>
              )}
              <ModelSeat
                catalog={modelCatalog}
                activeLlmName={catalogActiveLlm}
                effective={effectiveModel}
                sessionId={activeSessionId}
                streaming={streaming}
                sessionHasImages={allMessages.some((m) => (m.images?.length ?? 0) > 0)}
                onManage={onManageModels}
                onPendingChange={setModelSwitchPending}
                openRequest={modelPickerRequest}
                onUnavailable={refreshConfig}
                onChanged={(eff) => setEffectiveModel(eff)}
                onSessionCreated={(sid) => {
                  void refreshSessionList();
                  void loadSession(sid);
                }}
              />
            </div>
            <div className="kw-toolbar-right">
              {streaming ? (
                <button
                  type="button"
                  data-testid="chat-stop-btn"
                  onClick={handleStop}
                  className="kw-send-btn kw-stop-btn"
                  title={t("chat.stopGeneration")}
                  aria-label={t("chat.stopGeneration")}
                >
                  <svg width={isMobile ? 18 : 14} height={isMobile ? 18 : 14} viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <rect x="6" y="6" width="12" height="12" rx="2" />
                  </svg>
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="chat-send-btn"
                  onClick={handleSend}
                  disabled={!canSend}
                  className="kw-send-btn"
                  title={t("chat.send")}
                  aria-label={t("chat.send")}
                >
                  <svg width={isMobile ? 18 : 16} height={isMobile ? 18 : 16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M12 19V5M5 12l7-7 7 7" />
                  </svg>
                </button>
              )}
            </div>
          </div>

        </div>

        {/* 最底部状态栏：统计 + 工具卡片 / 提示音 常驻（不再收进菜单） */}
        <div className="kw-composer-status" data-testid="chat-status-bar" aria-label={t("chat.composerStatusAria", { defaultValue: "状态与显示选项" })}>
          {status && (
            <span className="kw-composer-status-text" role="status">{status}</span>
          )}
          {status === t("chat.compact.running", { defaultValue: "正在压缩会话…" }) && compactAbortRef.current && (
            <button type="button" onClick={() => compactAbortRef.current?.abort()} aria-label={t("chat.stopGeneration")}>
              {t("chat.stopGeneration")}
            </button>
          )}
          {cacheView !== null && cacheView.hitRate !== null && (
            <div style={{ display: "flex", alignItems: "center", minWidth: 0, maxWidth: "100%" }}>
              <StatsPills view={cacheView} t={t} />
            </div>
          )}
          <span className="kw-composer-status-checks">
            <label className="kw-composer-status-check">
              <input
                type="checkbox"
                checked={showToolCards}
                onChange={(e) => setShowToolCards(e.target.checked)}
                aria-label={t("chat.showToolCards")}
              />
              {t("chat.showToolCards")}
            </label>
            <label className="kw-composer-status-check">
              <input
                type="checkbox"
                checked={notifySound}
                onChange={(e) => setNotifySound(e.target.checked)}
                aria-label={t("chat.notifySound")}
              />
              {t("chat.notifySound")}
            </label>
          </span>
        </div>
      </div>
    </div>
  );
});
