import { useCallback, useEffect, useRef, useState, useSyncExternalStore, type ComponentType, type MouseEvent as ReactMouseEvent } from "react";
import { useTranslation } from "react-i18next";
import type { NoteRevision, NoteScope, NoteSnapshot, SelectionContext } from "@knowledge-world/shared";
import { apiDeleteNode, apiReadNote, apiReadNoteAsset, apiSaveNote, NoteApiError } from "../../services/api/index.js";
import {
  deleteNoteDraft,
  listNoteDraftsForNote,
  noteDraftKey,
  readNoteDraft,
  writeNoteDraft,
  type NoteDraftRecord,
} from "../../services/notes/draft-store.js";
import type { NoteEditorAdapter, NoteMarkdownReadResult, NoteMarkdownSelectionResult } from "./editor/note-editor-adapter.js";
import type { NoteEditorViewProps } from "./editor/NoteEditorView.js";
import { createNoteRequestId } from "../../services/notes/request-id.js";
import { registerActiveNoteChatProvider } from "../../services/notes/note-chat-context.js";
import { getActiveDraftInstanceIds, registerActiveDraftInstance } from "../../services/notes/draft-instances.js";
import { buildNoteDownload, triggerBlobDownload } from "../../services/notes/note-download.js";
import { useNoteRevisionHeartbeat } from "../../hooks/useNoteRevisionHeartbeat.js";
import { NoteConflictView } from "./conflict/NoteConflictView.js";
import { NoteHistoryPanel } from "./NoteHistoryPanel.js";
import { createNoteImageApiQueue, type NoteImageQueue } from "./editor/note-images.js";
import type { PastedNoteImage } from "./editor/note-clipboard-images.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { confirmDialog } from "../AppDialog/index.js";
import { getRangeAnchorRect } from "../SelectionMenu/selection-menu-position.js";
import { extractDomSelection } from "../../services/selection/dom-selection.js";
import { buildNoteSelectionContext } from "../../services/selection/context-builders.js";
import {
  getSelectionAskSnapshot,
  openSelectionAsk,
  subscribeSelectionAsk,
} from "../../services/selection/selection-ask-store.js";
import {
  applySelectionHighlight,
  clearSelectionHighlight,
} from "../../services/selection/selection-highlight.js";
import "./NoteViewer.css";

type NoteEditorViewComponent = ComponentType<NoteEditorViewProps>;
type NoteEditorViewModule = typeof import("./editor/NoteEditorView.js");

let noteEditorViewModulePromise: Promise<NoteEditorViewModule> | undefined;

/**
 * Loads the heavy BlockNote editor chunk once and shares it across mounts.
 * NoteViewer kicks this off as soon as it mounts (in parallel with the note
 * request) instead of rendering through `React.lazy`: a suspended lazy
 * boundary adds a scheduler delay before the editor can render, even when the
 * chunk is already downloaded.
 */
export function loadNoteEditorViewModule(): Promise<NoteEditorViewModule> {
  noteEditorViewModulePromise ??= import("./editor/NoteEditorView.js");
  return noteEditorViewModulePromise;
}

function isSafeUtf16Boundary(text: string, index: number): boolean {
  if (index <= 0 || index >= text.length) return true;
  const before = text.charCodeAt(index - 1);
  const after = text.charCodeAt(index);
  return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
}

function isValidMarkdownRange(markdown: string, range: { readonly from: number; readonly to: number }): boolean {
  if (!Number.isInteger(range.from) || !Number.isInteger(range.to)) return false;
  if (range.from < 0 || range.to > markdown.length || range.from > range.to) return false;
  return isSafeUtf16Boundary(markdown, range.from) && isSafeUtf16Boundary(markdown, range.to);
}

function createPreviewObjectUrl(blob: Blob): string | null {
  return typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
}

function revokePreviewObjectUrl(url: string): void {
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

type NoteSaveState = "idle" | "dirty" | "saving" | "saved" | "error" | "conflict" | "blocked";

export interface NoteViewerProps {
  readonly scope: NoteScope;
  /** Node the user opened (a real note or a soft link pointing at one). */
  readonly nodeId: string;
  readonly noteUid: string;
  readonly initialReadOnly?: boolean;
  /** After a revert/undo remount, never auto-apply a local draft; show it for confirmation. */
  readonly requireDraftConfirmation?: boolean;
  readonly tabId?: string;
  /** True only while this note tab is the active, visible page. Defaults to false. */
  readonly active?: boolean;
  /** Keep document.title in sync with the note title (standalone /note page). */
  readonly syncDocumentTitle?: boolean;
  readonly onNavigateBack?: () => void;
}

function getOrCreateEditorInstanceId(tabId: string): string {
  const storageKey = `kw-note-editor-instance:${tabId}`;
  try {
    const existing = sessionStorage.getItem(storageKey);
    if (existing) return existing;
    const created = createNoteRequestId();
    sessionStorage.setItem(storageKey, created);
    return created;
  } catch {
    return createNoteRequestId();
  }
}

export function NoteViewer({ scope, nodeId, noteUid, initialReadOnly = false, requireDraftConfirmation = false, tabId, active = false, syncDocumentTitle = false, onNavigateBack }: NoteViewerProps) {
  const { t } = useTranslation();
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [loadError, setLoadError] = useState("");
  const [snapshot, setSnapshot] = useState<NoteSnapshot | null>(null);
  const [readOnly, setReadOnly] = useState(initialReadOnly);
  const [saveState, setSaveState] = useState<NoteSaveState>("idle");
  const [saveError, setSaveError] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [editorSource, setEditorSource] = useState("");
  const [editorToken, setEditorToken] = useState(0);
  const [NoteEditorView, setNoteEditorView] = useState<NoteEditorViewComponent | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [localDraft, setLocalDraft] = useState<NoteDraftRecord | null>(null);
  const [notice, setNotice] = useState("");
  const [draftWriteFailed, setDraftWriteFailed] = useState(false);
  const [remoteChanged, setRemoteChanged] = useState(false);
  const [conflictKind, setConflictKind] = useState<"note" | "preview" | null>(null);
  const [conflictViewOpen, setConflictViewOpen] = useState(false);
  const [syncStopped, setSyncStopped] = useState(false);
  const resolvedTabId = tabId ?? `${scope.userId}:${scope.mapId ?? ""}:${nodeId}:${noteUid}`;
  const [editorInstanceId] = useState(() => getOrCreateEditorInstanceId(resolvedTabId));

  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const noteUidRef = useRef(noteUid);
  noteUidRef.current = noteUid;
  const draftIdentityRef = useRef({
    userId: scope.userId,
    mapId: scope.mapId,
    noteUid,
    tabId: resolvedTabId,
    editorInstanceId,
  });
  draftIdentityRef.current = {
    userId: scope.userId,
    mapId: scope.mapId,
    noteUid,
    tabId: resolvedTabId,
    editorInstanceId,
  };
  const initialReadOnlyRef = useRef(initialReadOnly);
  const requireDraftConfirmationRef = useRef(requireDraftConfirmation);
  requireDraftConfirmationRef.current = requireDraftConfirmation;
  initialReadOnlyRef.current = initialReadOnly;
  const snapshotRef = useRef<NoteSnapshot | null>(null);
  const revisionRef = useRef("");
  const savedMarkdownRef = useRef("");
  const currentMarkdownRef = useRef("");
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  const dirtyRef = useRef(false);
  const blockedRef = useRef(false);
  const conflictRef = useRef(false);
  const conflictKindRef = useRef<"note" | "preview" | null>(null);
  const inFlightRef = useRef(false);
  const pendingRef = useRef(false);
  const applyingRef = useRef(false);
  const editBaseRef = useRef<{ revision: string; markdown: string } | null>(null);
  const preservedDraftCountRef = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const historyOpenRef = useRef(historyOpen);
  historyOpenRef.current = historyOpen;
  const conflictViewOpenRef = useRef(conflictViewOpen);
  conflictViewOpenRef.current = conflictViewOpen;
  const adapterRef = useRef<NoteEditorAdapter | null>(null);
  const isMobile = useIsMobile();
  const noteBodyRef = useRef<HTMLDivElement>(null);
  const buildSelectionContext = useCallback((): SelectionContext | null => {
    const root = noteBodyRef.current;
    const snap = snapshotRef.current;
    if (!root || !snap) return null;
    const extracted = extractDomSelection(root);
    if (!extracted) return null;
    const mapped = adapterRef.current?.readMarkdownSelection();
    const markdownSelection = mapped?.status === "ready" ? mapped.selection : undefined;
    return buildNoteSelectionContext(
      { nodeId: snap.nodeId, noteUid: snap.noteUid, label: snap.label, revision: snap.revision },
      extracted,
      markdownSelection,
    );
  }, []);
  const ownHighlightRef = useRef(false);
  const selectionAsk = useSyncExternalStore(subscribeSelectionAsk, getSelectionAskSnapshot, getSelectionAskSnapshot);
  useEffect(() => {
    if (!ownHighlightRef.current) return;
    const source = selectionAsk?.context.source;
    const stillOwn = source?.type === "note"
      && source.nodeId === nodeId
      && source.noteUid === noteUid;
    if (!stillOwn) {
      ownHighlightRef.current = false;
      clearSelectionHighlight();
    }
  }, [nodeId, noteUid, selectionAsk]);
  useEffect(() => () => {
    if (ownHighlightRef.current) {
      ownHighlightRef.current = false;
      clearSelectionHighlight();
    }
  }, []);
  const handleNoteContextMenu = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const selection = window.getSelection();
    const range = selection && selection.rangeCount > 0 && !selection.isCollapsed
      ? selection.getRangeAt(0).cloneRange()
      : null;
    const context = buildSelectionContext();
    if (!context) {
      if (ownHighlightRef.current) {
        ownHighlightRef.current = false;
        clearSelectionHighlight();
      }
      return;
    }
    event.preventDefault();
    clearSelectionHighlight();
    ownHighlightRef.current = range ? applySelectionHighlight(range) : false;
    const anchorRect = getRangeAnchorRect(range);
    openSelectionAsk({
      context,
      anchor: { x: event.clientX, y: event.clientY, ...(anchorRect ? { rect: anchorRect } : {}) },
      mode: "menu",
    });
  }, [buildSelectionContext]);
  useEffect(() => {
    if (!isMobile || active === false) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const schedule = () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        const context = buildSelectionContext();
        if (!context) return;
        const selection = window.getSelection();
        const rect = getRangeAnchorRect(selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null);
        openSelectionAsk({
          context,
          anchor: rect
            ? {
                x: rect.left + rect.width / 2,
                y: rect.bottom,
                rect,
              }
            : { x: 0, y: 0 },
          mode: "pill",
        });
      }, 300);
    };
    document.addEventListener("selectionchange", schedule);
    document.addEventListener("touchend", schedule);
    return () => {
      if (timer) clearTimeout(timer);
      document.removeEventListener("selectionchange", schedule);
      document.removeEventListener("touchend", schedule);
    };
  }, [isMobile, active, buildSelectionContext]);
  const quietTimerRef = useRef<number | null>(null);
  const maxTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const firstDirtyAtRef = useRef<number | null>(null);
  const retryCountRef = useRef(0);
  const attemptRef = useRef<{
    markdown: string;
    requestId: string;
    baseRevision: string;
    uploadIds: string[];
    seq: number;
  } | null>(null);
  const imageQueueRef = useRef<NoteImageQueue | null>(null);
  const stagedImageUrlsRef = useRef(new Map<string, string>());
  const localSeqRef = useRef(0);
  const ackedSeqRef = useRef(0);
  const draftSeqRef = useRef(0);
  const draftChainRef = useRef<Promise<void>>(Promise.resolve());
  const draftQuietTimerRef = useRef<number | null>(null);
  const draftMaxTimerRef = useRef<number | null>(null);
  const unmountedRef = useRef(false);
  const loadGeneration = useRef(0);
  const refreshFromServerRef = useRef<(() => Promise<boolean>) | null>(null);
  const sendRef = useRef<() => Promise<boolean>>(async () => false);

  const clearTimers = useCallback(() => {
    if (quietTimerRef.current !== null) {
      window.clearTimeout(quietTimerRef.current);
      quietTimerRef.current = null;
    }
    if (maxTimerRef.current !== null) {
      window.clearTimeout(maxTimerRef.current);
      maxTimerRef.current = null;
    }
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  }, []);

  const clearDraftTimers = useCallback(() => {
    if (draftQuietTimerRef.current !== null) {
      window.clearTimeout(draftQuietTimerRef.current);
      draftQuietTimerRef.current = null;
    }
    if (draftMaxTimerRef.current !== null) {
      window.clearTimeout(draftMaxTimerRef.current);
      draftMaxTimerRef.current = null;
    }
  }, []);

  const enqueueDraft = useCallback((operation: () => Promise<void>) => {
    draftChainRef.current = draftChainRef.current.then(operation).catch(() => undefined);
  }, []);

  const writeDraftNow = useCallback((force = false) => {
    const seq = localSeqRef.current;
    if (seq <= 0) return;
    if (!force && seq <= draftSeqRef.current) return;
    const current = currentMarkdownRef.current;
    const baseMarkdown = savedMarkdownRef.current;
    if (current === baseMarkdown) return;
    const identity = draftIdentityRef.current;
    const record: NoteDraftRecord = {
      ...identity,
      key: noteDraftKey(identity),
      baseRevision: revisionRef.current,
      baseMarkdown,
      currentMarkdown: current,
      seq,
      updatedAt: new Date().toISOString(),
    };
    clearDraftTimers();
    enqueueDraft(async () => {
      const ok = await writeNoteDraft(record);
      if (ok) {
        draftSeqRef.current = Math.max(draftSeqRef.current, record.seq);
        if (!unmountedRef.current) setDraftWriteFailed(false);
      } else if (!unmountedRef.current) {
        setDraftWriteFailed(true);
      }
    });
  }, [clearDraftTimers, enqueueDraft]);

  const scheduleDraftSave = useCallback(() => {
    if (draftMaxTimerRef.current === null) {
      draftMaxTimerRef.current = window.setTimeout(() => {
        draftMaxTimerRef.current = null;
        writeDraftNow();
      }, 2000);
    }
    if (draftQuietTimerRef.current !== null) window.clearTimeout(draftQuietTimerRef.current);
    draftQuietTimerRef.current = window.setTimeout(() => {
      draftQuietTimerRef.current = null;
      writeDraftNow();
    }, 300);
  }, [writeDraftNow]);

  const setConflictKindBoth = useCallback((kind: "note" | "preview" | null) => {
    conflictKindRef.current = kind;
    setConflictKind(kind);
  }, []);

  const load = useCallback(async () => {
    const generation = ++loadGeneration.current;
    const isStale = () => unmountedRef.current || generation !== loadGeneration.current;
    setPhase("loading");
    setLoadError("");
    setSaveError("");
    setNotice("");
    setLocalDraft(null);
    try {
      const next = await apiReadNote(scopeRef.current, nodeId, noteUidRef.current);
      if (isStale()) return;
      const identity = draftIdentityRef.current;
      const key = noteDraftKey(identity);
      const draft = await readNoteDraft(identity);
      if (isStale()) return;
      const forced = !next.canWrite;
      const nextReadOnly = forced || initialReadOnlyRef.current;
      let source = next.markdown;
      let restoredFromDraft = false;
      let restoredDraftSeq = 0;
      let pendingDraft: NoteDraftRecord | null = null;
      if (draft) {
        if (draft.currentMarkdown === next.markdown) {
          void deleteNoteDraft(key);
        } else if (
          draft.baseRevision === next.revision
          && !nextReadOnly
          && !requireDraftConfirmationRef.current
        ) {
          source = draft.currentMarkdown;
          restoredFromDraft = true;
          restoredDraftSeq = draft.seq;
        } else {
          pendingDraft = draft;
        }
      } else {
        // A closed tab left its draft under the old tab/editor identity. Keep
        // it visible as a pending local draft instead of silently losing it;
        // the user can compare and choose to load or discard it.
        const orphanDrafts = await listNoteDraftsForNote({
          userId: identity.userId,
          mapId: identity.mapId,
          noteUid: identity.noteUid,
        });
        if (isStale()) return;
        const activeInstances = getActiveDraftInstanceIds();
        pendingDraft = orphanDrafts.find((record) => (
          record.editorInstanceId !== identity.editorInstanceId
          && !activeInstances.has(record.editorInstanceId)
          && record.currentMarkdown !== next.markdown
        )) ?? null;
      }
      snapshotRef.current = next;
      revisionRef.current = next.revision;
      savedMarkdownRef.current = next.markdown;
      currentMarkdownRef.current = source;
      dirtyRef.current = restoredFromDraft;
      blockedRef.current = false;
      conflictRef.current = false;
      conflictKindRef.current = null;
      editBaseRef.current = { revision: next.revision, markdown: next.markdown };
      attemptRef.current = null;
      localSeqRef.current = restoredDraftSeq;
      ackedSeqRef.current = 0;
      draftSeqRef.current = restoredDraftSeq;
      clearTimers();
      clearDraftTimers();
      setSnapshot(next);
      setEditorSource(source);
      setEditorToken((token) => token + 1);
      setLocalDraft(pendingDraft);
      readOnlyRef.current = nextReadOnly;
      setReadOnly(nextReadOnly);
      setSaveState(restoredFromDraft ? "dirty" : "saved");
      setNotice(restoredFromDraft ? t("note.draftRestored") : "");
      setDraftWriteFailed(false);
      setConflictKind(null);
      setRemoteChanged(false);
      setConflictViewOpen(false);
      setSyncStopped(false);
      setPhase("ready");
    } catch (error) {
      if (isStale()) return;
      const message = error instanceof Error ? error.message : String(error);
      setLoadError(message);
      setPhase("error");
    }
  }, [clearDraftTimers, clearTimers, nodeId, t]);

  useEffect(() => registerActiveDraftInstance({
    userId: scope.userId,
    mapId: scope.mapId,
    noteUid,
    tabId: resolvedTabId,
    editorInstanceId,
  }), [scope.userId, scope.mapId, noteUid, resolvedTabId, editorInstanceId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let cancelled = false;
    void loadNoteEditorViewModule().then(
      (module) => {
        if (!cancelled) setNoteEditorView(() => module.NoteEditorView);
      },
      (error: unknown) => {
        if (!cancelled) {
          console.error("[NoteViewer] failed to load note editor chunk:", error);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!syncDocumentTitle) return;
    document.title = snapshot?.label ?? t("note.badge");
  }, [snapshot?.label, syncDocumentTitle, t]);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      clearTimers();
      clearDraftTimers();
    };
  }, [clearDraftTimers, clearTimers]);

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (dirtyRef.current && !readOnlyRef.current) {
        event.preventDefault();
        event.returnValue = "";
      }
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);

  useEffect(() => () => {
    // Best effort on tab close: the browser may cancel these requests, but the
    // IndexedDB draft remains available for the next open.
    if (dirtyRef.current) {
      writeDraftNow();
      const snap = snapshotRef.current;
      if (snap && !readOnlyRef.current && !blockedRef.current && !inFlightRef.current) {
        void apiSaveNote(scopeRef.current, snap.nodeId, {
          requestId: createNoteRequestId(),
          noteUid: noteUidRef.current,
          baseRevision: revisionRef.current,
          markdown: currentMarkdownRef.current,
          uploadIds: [...(imageQueueRef.current?.getReadyUploadIds() ?? [])],
          retainedMissingPaths: [],
        }).catch(() => undefined);
      }
    }
  }, [writeDraftNow]);

  useEffect(() => () => {
    for (const url of stagedImageUrlsRef.current.values()) revokePreviewObjectUrl(url);
    stagedImageUrlsRef.current.clear();
  }, []);

  const ensureImageQueue = useCallback((): NoteImageQueue => {
    const snap = snapshotRef.current;
    if (!snap) throw new Error(t("note.saveFailed"));
    if (!imageQueueRef.current) {
      imageQueueRef.current = createNoteImageApiQueue({
        scope: scopeRef.current,
        nodeId,
        noteUid: snap.noteUid,
      });
    }
    return imageQueueRef.current;
  }, [nodeId, t]);

  const handlePasteImages = useCallback(async (
    files: readonly File[],
  ): Promise<readonly PastedNoteImage[]> => {
    if (readOnlyRef.current || !snapshotRef.current) return [];
    try {
      const queue = ensureImageQueue();
      const ids = queue.addMany(files);
      await queue.whenIdle();
      const byId = new Map(queue.getItems().map((item) => [item.id, item] as const));
      const items = ids.map((id) => byId.get(id));
      const failed = items.find((item) => item?.status === "failed");
      if (failed) {
        setNotice(t("note.pasteImageFailed", { error: failed.error ?? "" }));
      }
      const images: PastedNoteImage[] = [];
      for (const [index, item] of items.entries()) {
        if (!item || !item.path) continue;
        if (item.status !== "ready" && item.status !== "published") continue;
        const file = files[index];
        if (file && !stagedImageUrlsRef.current.has(item.path)) {
          const previewUrl = createPreviewObjectUrl(file);
          if (previewUrl) stagedImageUrlsRef.current.set(item.path, previewUrl);
        }
        images.push({ path: item.path, name: item.name });
      }
      return images;
    } catch (error) {
      setNotice(t("note.pasteImageFailed", {
        error: error instanceof Error ? error.message : String(error),
      }));
      return [];
    }
  }, [ensureImageQueue, t]);

  const resolveNoteFileUrl = useCallback(async (url: string): Promise<string> => {
    const staged = stagedImageUrlsRef.current.get(url);
    if (staged) return staged;
    const match = /^\.\/assets\/([^/?#]+)$/.exec(url);
    if (!match) return url;
    try {
      const blob = await apiReadNoteAsset(
        scopeRef.current,
        nodeId,
        noteUidRef.current,
        match[1]!,
      );
      const objectUrl = createPreviewObjectUrl(blob);
      if (!objectUrl) return url;
      stagedImageUrlsRef.current.set(url, objectUrl);
      return objectUrl;
    } catch {
      return url;
    }
  }, [nodeId]);

  const scheduleRetry = useCallback((delayMs: number) => {
    if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
    retryTimerRef.current = window.setTimeout(() => {
      retryTimerRef.current = null;
      if (!unmountedRef.current && !readOnlyRef.current) void sendRef.current();
    }, delayMs);
  }, []);

  const send = useCallback(async (): Promise<boolean> => {
    if (readOnlyRef.current || blockedRef.current || conflictRef.current) return false;
    const snap = snapshotRef.current;
    if (!snap) return false;
    if (applyingRef.current) {
      pendingRef.current = true;
      return false;
    }
    if (inFlightRef.current) {
      pendingRef.current = true;
      return false;
    }
    const markdown = currentMarkdownRef.current;
    let attempt = attemptRef.current;
    if (!attempt || attempt.markdown !== markdown) {
      attempt = {
        markdown,
        requestId: createNoteRequestId(),
        baseRevision: revisionRef.current,
        uploadIds: [...(imageQueueRef.current?.getReadyUploadIds() ?? [])],
        seq: localSeqRef.current,
      };
      attemptRef.current = attempt;
    }
    if (attempt.markdown === savedMarkdownRef.current) {
      dirtyRef.current = false;
      attemptRef.current = null;
      setSaveState("saved");
      return true;
    }
    inFlightRef.current = true;
    setSaveState("saving");
    setSaveError("");
    try {
      const result = await apiSaveNote(scopeRef.current, snap.nodeId, {
        requestId: attempt.requestId,
        noteUid: noteUidRef.current,
        baseRevision: attempt.baseRevision,
        markdown: attempt.markdown,
        uploadIds: attempt.uploadIds,
        retainedMissingPaths: [],
      });
      if (unmountedRef.current) return true;
      imageQueueRef.current?.markPublished(attempt.uploadIds);
      ackedSeqRef.current = Math.max(ackedSeqRef.current, attempt.seq);
      revisionRef.current = result.snapshot.revision;
      savedMarkdownRef.current = result.snapshot.markdown;
      snapshotRef.current = result.snapshot;
      editBaseRef.current = { revision: result.snapshot.revision, markdown: result.snapshot.markdown };
      setSnapshot(result.snapshot);
      setRemoteChanged(false);
      attemptRef.current = null;
      retryCountRef.current = 0;
      firstDirtyAtRef.current = null;
      clearTimers();
      if (currentMarkdownRef.current === result.snapshot.markdown) {
        dirtyRef.current = false;
        clearDraftTimers();
        setNotice("");
        const draftKey = noteDraftKey(draftIdentityRef.current);
        enqueueDraft(async () => {
          await deleteNoteDraft(draftKey);
        });
        setSaveState("saved");
      } else {
        dirtyRef.current = true;
        writeDraftNow(true);
        setSaveState("dirty");
        quietTimerRef.current = window.setTimeout(() => {
          quietTimerRef.current = null;
          void send();
        }, 1000);
      }
      return true;
    } catch (error) {
      if (unmountedRef.current) return false;
      writeDraftNow(true);
      const apiError = error instanceof NoteApiError ? error : null;
      if (apiError?.code === "NOTE_CONFLICT" || apiError?.code === "PREVIEW_STALE") {
        conflictRef.current = true;
        setConflictKindBoth(apiError.code === "NOTE_CONFLICT" ? "note" : "preview");
        dirtyRef.current = true;
        attemptRef.current = null;
        setSaveState("conflict");
        setSaveError(apiError.message);
        return false;
      }
      if (apiError?.code === "NOTE_READ_ONLY" || apiError?.code === "NOTE_IDENTITY_CHANGED") {
        attemptRef.current = null;
        readOnlyRef.current = true;
        setReadOnly(true);
        setSaveState("error");
        setSaveError(apiError.message);
        return false;
      }
      if (apiError && apiError.status >= 400 && apiError.status < 500 && apiError.status !== 423 && apiError.status !== 429) {
        attemptRef.current = null;
        setSaveState("error");
        setSaveError(apiError.message || t("note.saveFailed"));
        return false;
      }
      setSaveState("error");
      setSaveError(apiError?.message ?? (error instanceof Error ? error.message : t("note.saveFailed")));
      const delays = [2000, 5000, 15000, 30000];
      const delay = delays[Math.min(retryCountRef.current, delays.length - 1)] ?? 30000;
      retryCountRef.current += 1;
      scheduleRetry(delay);
      return false;
    } finally {
      inFlightRef.current = false;
      if (pendingRef.current && !unmountedRef.current) {
        pendingRef.current = false;
        setSaveState("dirty");
        if (quietTimerRef.current === null) {
          quietTimerRef.current = window.setTimeout(() => {
            quietTimerRef.current = null;
            void send();
          }, 0);
        }
      }
    }
  }, [clearDraftTimers, clearTimers, enqueueDraft, scheduleRetry, setConflictKindBoth, t, writeDraftNow]);
  sendRef.current = send;

  useEffect(() => {
    if (saveState !== "dirty") return;
    if (retryTimerRef.current !== null) return;
    const timer = window.setTimeout(() => {
      if (dirtyRef.current && !readOnlyRef.current) void send();
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [saveState, send]);

  const scheduleSave = useCallback(() => {
    if (readOnlyRef.current || blockedRef.current || conflictRef.current) return;
    const now = Date.now();
    if (firstDirtyAtRef.current === null) {
      firstDirtyAtRef.current = now;
      if (maxTimerRef.current !== null) window.clearTimeout(maxTimerRef.current);
      maxTimerRef.current = window.setTimeout(() => {
        maxTimerRef.current = null;
        if (dirtyRef.current && !readOnlyRef.current) void send();
      }, 5000);
    }
    if (quietTimerRef.current !== null) window.clearTimeout(quietTimerRef.current);
    quietTimerRef.current = window.setTimeout(() => {
      quietTimerRef.current = null;
      if (dirtyRef.current && !readOnlyRef.current) void send();
    }, 1000);
  }, [send]);

  const handleMarkdownChange = useCallback((result: NoteMarkdownReadResult) => {
    if (result.status === "blocked") {
      blockedRef.current = true;
      setSaveState("blocked");
      setSaveError(result.reason);
      return;
    }
    blockedRef.current = false;
    currentMarkdownRef.current = result.markdown;
    if (readOnlyRef.current) {
      setSaveState("saved");
      setSaveError("");
      return;
    }
    if (result.markdown !== savedMarkdownRef.current) {
      localSeqRef.current += 1;
      setNotice("");
      scheduleDraftSave();
    }
    if (conflictRef.current) {
      setSaveState("conflict");
      return;
    }
    if (result.markdown === savedMarkdownRef.current) {
      dirtyRef.current = false;
      firstDirtyAtRef.current = null;
      clearTimers();
      clearDraftTimers();
      const draftKey = noteDraftKey(draftIdentityRef.current);
      enqueueDraft(async () => {
        await deleteNoteDraft(draftKey);
      });
      setRemoteChanged(false);
      setSaveState("saved");
      setSaveError("");
      return;
    }
    if (!dirtyRef.current) {
      dirtyRef.current = true;
    }
    if (saveState !== "saving") setSaveState("dirty");
    scheduleSave();
  }, [clearDraftTimers, clearTimers, enqueueDraft, saveState, scheduleDraftSave, scheduleSave]);

  const toggleReadOnly = useCallback(async () => {
    if (!snapshotRef.current) return;
    if (!readOnlyRef.current) {
      if (dirtyRef.current) {
        const saved = await send();
        if (!saved && dirtyRef.current) return;
      }
      readOnlyRef.current = true;
      setReadOnly(true);
      setSaveState("saved");
      return;
    }
    if (!snapshotRef.current.canWrite) return;
    readOnlyRef.current = false;
    setReadOnly(false);
  }, [send]);

  const handleDownload = useCallback(async () => {
    const snap = snapshotRef.current;
    if (!snap) return;
    const read = adapterRef.current?.readMarkdown();
    const markdown = read
      ? (read.status === "ready" ? read.markdown : read.sourceMarkdown)
      : currentMarkdownRef.current;
    try {
      const result = await buildNoteDownload({
        title: snap.label,
        markdown,
        resolveAsset: async (relativePath) => {
          const match = /^\.\/assets\/([^/]+)$/.exec(relativePath);
          if (!match) return null;
          try {
            const blob = await apiReadNoteAsset(
              scopeRef.current,
              nodeId,
              noteUidRef.current,
              match[1]!,
            );
            return new Uint8Array(await blob.arrayBuffer());
          } catch {
            return null;
          }
        },
      });
      triggerBlobDownload(result.blob, result.filename);
      const notIncluded = result.missingImages.length + result.externalImages.length;
      setNotice(notIncluded > 0 ? t("note.downloadMissing", { count: notIncluded }) : "");
    } catch (error) {
      setNotice(t("note.downloadFailed", { error: error instanceof Error ? error.message : String(error) }));
    }
  }, [nodeId, t]);

  const handleKeyDownCapture = useCallback((event: React.KeyboardEvent) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (!readOnlyRef.current && dirtyRef.current) void send();
    }
  }, [send]);

  const flushForAction = useCallback(async (): Promise<boolean> => {
    const deadline = Date.now() + 15_000;
    while ((inFlightRef.current || applyingRef.current) && Date.now() < deadline) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 50));
    }
    if (inFlightRef.current || applyingRef.current) return false;
    if (dirtyRef.current) await send();
    return !dirtyRef.current;
  }, [send]);

  // 划选菜单发送时优先复用右键瞬间捕获的选区快照：焦点移进弹层输入框后，
  // 实时选区可能丢失或不可映射，不能再回头读实时选区来判定聊天能不能发。
  const resolveNoteSelection = useCallback(
    (selectionContexts?: readonly SelectionContext[]): NoteMarkdownSelectionResult => {
      const snap = snapshotRef.current;
      if (snap && selectionContexts && selectionContexts.length > 0) {
        const matching = [...selectionContexts].reverse().find((ctx) => (
          ctx.source.type === "note"
          && ctx.source.nodeId === snap.nodeId
          && ctx.source.noteUid === snap.noteUid
        ));
        if (matching) {
          const range = matching.location.markdownSelection;
          if (range && isValidMarkdownRange(snap.markdown, range)) {
            return {
              status: "ready",
              selection: { from: range.from, to: range.to },
              selectedText: matching.text,
              markdownText: snap.markdown.slice(range.from, range.to),
            };
          }
          return { status: "empty" };
        }
      }
      return adapterRef.current?.readMarkdownSelection() ?? { status: "empty" };
    },
    [],
  );

  // 聊天发送时通过这个 provider 等待人工稿保存，再取最新已保存 revision。
  // 移动端进入聊天视图时会把笔记页保留在 hidden 容器中（仅 type=note），
  // 因此 provider 在聊天期间仍然有效。
  useEffect(() => {
    if (!tabId) return;
    return registerActiveNoteChatProvider({
      tabId,
      scope,
      flush: flushForAction,
      refreshFromServer: async () => (
        refreshFromServerRef.current ? refreshFromServerRef.current() : false
      ),
      getTarget: (selectionContexts?: readonly SelectionContext[]) => {
        const snap = snapshotRef.current;
        if (!snap || applyingRef.current) return null;
        let mapped = resolveNoteSelection(selectionContexts);
        if (mapped.status === "blocked" && selectionContexts && selectionContexts.length > 0) {
          mapped = { status: "empty" };
        }
        if (mapped.status === "blocked") return null;
        const selection = mapped.status === "ready" ? mapped.selection : undefined;
        return {
          kind: "existing",
          nodeId: snap.nodeId,
          noteUid: snap.noteUid,
          revision: snap.revision,
          source: selection ? "selection" : "page",
          intent: selection ? "replace-selection" : "append",
          ...(selection ? { selection } : {}),
          readOnly: readOnlyRef.current || !snap.canWrite || snap.linkSourceId !== null,
        };
      },
      getTargetError: (selectionContexts?: readonly SelectionContext[]) => {
        if (selectionContexts && selectionContexts.length > 0) return null;
        const mapped = adapterRef.current?.readMarkdownSelection();
        return mapped?.status === "blocked" ? t("note.selectionUnavailable") : null;
      },
    });
  }, [flushForAction, resolveNoteSelection, scope, t, tabId]);

  const handleRestored = useCallback((next: NoteSnapshot) => {
    snapshotRef.current = next;
    revisionRef.current = next.revision;
    savedMarkdownRef.current = next.markdown;
    currentMarkdownRef.current = next.markdown;
    editBaseRef.current = { revision: next.revision, markdown: next.markdown };
    dirtyRef.current = false;
    blockedRef.current = false;
    conflictRef.current = false;
    conflictKindRef.current = null;
    attemptRef.current = null;
    retryCountRef.current = 0;
    firstDirtyAtRef.current = null;
    localSeqRef.current = 0;
    ackedSeqRef.current = 0;
    draftSeqRef.current = 0;
    clearTimers();
    clearDraftTimers();
    const draftKey = noteDraftKey(draftIdentityRef.current);
    enqueueDraft(async () => {
      await deleteNoteDraft(draftKey);
    });
    setSnapshot(next);
    setEditorSource(next.markdown);
    setEditorToken((token) => token + 1);
    setSaveState("saved");
    setSaveError("");
    setConflictKind(null);
    setRemoteChanged(false);
    setConflictViewOpen(false);
    setHistoryOpen(false);
    setLocalDraft(null);
    setNotice("");
  }, [clearDraftTimers, clearTimers, enqueueDraft]);

  const isLocalClean = useCallback((): boolean => (
    !unmountedRef.current
    && phaseRef.current === "ready"
    && snapshotRef.current !== null
    && !dirtyRef.current
    && !inFlightRef.current
    && !blockedRef.current
    && !conflictRef.current
  ), []);

  const isCleanForAutoApply = useCallback((): boolean => (
    !applyingRef.current && isLocalClean()
  ), [isLocalClean]);

  const wakeAfterApplyPending = useCallback(() => {
    if (unmountedRef.current || applyingRef.current) return;
    if (!pendingRef.current) return;
    pendingRef.current = false;
    if (dirtyRef.current && !readOnlyRef.current && !blockedRef.current && !conflictRef.current) {
      setSaveState("dirty");
      if (quietTimerRef.current === null) {
        quietTimerRef.current = window.setTimeout(() => {
          quietTimerRef.current = null;
          void sendRef.current();
        }, 0);
      }
    }
  }, []);

  /**
   * Apply a fresh server snapshot without deleting any draft (the current
   * identity draft or a preserved draft). Used by heartbeat auto-sync,
   * refreshFromServer and "reload latest preserving my draft".
   */
  const applyRemoteSnapshot = useCallback((next: NoteSnapshot, noticeText = ""): boolean => {
    const current = snapshotRef.current;
    if (!current || next.nodeId !== current.nodeId || next.noteUid !== noteUidRef.current) {
      return false;
    }
    snapshotRef.current = next;
    revisionRef.current = next.revision;
    savedMarkdownRef.current = next.markdown;
    currentMarkdownRef.current = next.markdown;
    editBaseRef.current = { revision: next.revision, markdown: next.markdown };
    dirtyRef.current = false;
    blockedRef.current = false;
    conflictRef.current = false;
    conflictKindRef.current = null;
    attemptRef.current = null;
    retryCountRef.current = 0;
    firstDirtyAtRef.current = null;
    localSeqRef.current = 0;
    ackedSeqRef.current = 0;
    draftSeqRef.current = 0;
    clearTimers();
    clearDraftTimers();
    const nextReadOnly = readOnlyRef.current || !next.canWrite;
    readOnlyRef.current = nextReadOnly;
    setReadOnly(nextReadOnly);
    setSnapshot(next);
    setEditorSource(next.markdown);
    setEditorToken((token) => token + 1);
    setSaveState("saved");
    setSaveError("");
    setConflictKind(null);
    setRemoteChanged(false);
    setSyncStopped(false);
    setNotice(noticeText);
    return true;
  }, [clearDraftTimers, clearTimers]);

  const refreshFromServer = useCallback(async (): Promise<boolean> => {
    if (!isCleanForAutoApply()) return false;
    const current = snapshotRef.current;
    if (!current) return false;
    const generation = loadGeneration.current;
    applyingRef.current = true;
    try {
      const next = await apiReadNote(scopeRef.current, nodeId, noteUidRef.current);
      if (unmountedRef.current || generation !== loadGeneration.current) return false;
      if (!isLocalClean()) return false;
      if (next.nodeId !== current.nodeId || next.noteUid !== current.noteUid) return false;
      return applyRemoteSnapshot(next, t("note.updatedToLatest"));
    } catch (err) {
      console.warn(
        "[NoteViewer] failed to refresh after AI apply:",
        err instanceof Error ? err.message : String(err),
      );
      return false;
    } finally {
      applyingRef.current = false;
      wakeAfterApplyPending();
    }
  }, [applyRemoteSnapshot, isCleanForAutoApply, isLocalClean, nodeId, t, wakeAfterApplyPending]);
  refreshFromServerRef.current = refreshFromServer;

  const preserveLocalDraft = useCallback(async (): Promise<NoteDraftRecord | null> => {
    const identity = draftIdentityRef.current;
    const base = editBaseRef.current;
    const preservedIndex = preservedDraftCountRef.current + 1;
    const preservedIdentity = {
      userId: identity.userId,
      mapId: identity.mapId,
      noteUid: identity.noteUid,
      tabId: identity.tabId,
      editorInstanceId: `${identity.editorInstanceId}:preserved:${preservedIndex}`,
    };
    const record: NoteDraftRecord = {
      ...preservedIdentity,
      key: noteDraftKey(preservedIdentity),
      baseRevision: base?.revision ?? revisionRef.current,
      baseMarkdown: base?.markdown ?? savedMarkdownRef.current,
      currentMarkdown: currentMarkdownRef.current,
      seq: Math.max(localSeqRef.current, 1),
      updatedAt: new Date().toISOString(),
    };
    const ok = await writeNoteDraft(record);
    if (!ok) {
      if (!unmountedRef.current) setDraftWriteFailed(true);
      return null;
    }
    preservedDraftCountRef.current = preservedIndex;
    if (!unmountedRef.current) {
      setDraftWriteFailed(false);
      setLocalDraft(record);
    }
    return record;
  }, []);

  const reloadLatestPreservingDraft = useCallback(async (
    prefetchedRemote?: NoteSnapshot | null,
  ): Promise<boolean> => {
    if (unmountedRef.current || applyingRef.current || inFlightRef.current) return false;
    const current = snapshotRef.current;
    if (phaseRef.current !== "ready" || !current) return false;
    let next = prefetchedRemote ?? null;
    if (next && (next.nodeId !== current.nodeId || next.noteUid !== noteUidRef.current)) {
      next = null;
    }
    applyingRef.current = true;
    try {
      if (!next) {
        try {
          const fetched = await apiReadNote(scopeRef.current, nodeId, noteUidRef.current);
          const latest = snapshotRef.current;
          if (!latest || fetched.nodeId !== latest.nodeId || fetched.noteUid !== noteUidRef.current) {
            return false;
          }
          next = fetched;
        } catch (error) {
          if (!unmountedRef.current) {
            setNotice(t("note.reloadLatestFailed", {
              error: error instanceof Error ? error.message : String(error),
            }));
          }
          return false;
        }
      }
      if (unmountedRef.current) return false;
      const preserved = await preserveLocalDraft();
      if (!preserved) return false;
      if (unmountedRef.current) return false;
      if (!applyRemoteSnapshot(next)) return false;
      setConflictViewOpen(false);
      return true;
    } finally {
      applyingRef.current = false;
      wakeAfterApplyPending();
    }
  }, [applyRemoteSnapshot, nodeId, preserveLocalDraft, t, wakeAfterApplyPending]);

  const applyLatestFromServer = useCallback(async (): Promise<void> => {
    if (!isCleanForAutoApply()) return;
    const current = snapshotRef.current;
    if (!current) return;
    const generation = loadGeneration.current;
    const startRevision = revisionRef.current;
    applyingRef.current = true;
    try {
      const next = await apiReadNote(scopeRef.current, nodeId, noteUidRef.current);
      if (unmountedRef.current || generation !== loadGeneration.current) return;
      if (
        !activeRef.current
        || document.hidden
        || historyOpenRef.current
        || conflictViewOpenRef.current
      ) {
        return;
      }
      if (revisionRef.current !== startRevision) return;
      if (next.nodeId !== current.nodeId || next.noteUid !== noteUidRef.current) return;
      if (!isLocalClean()) {
        if (!unmountedRef.current) setRemoteChanged(true);
        return;
      }
      applyRemoteSnapshot(next, t("note.updatedToLatest"));
    } catch {
      // Auto-apply fetch failures stay silent; the next heartbeat probe retries.
    } finally {
      applyingRef.current = false;
      wakeAfterApplyPending();
    }
  }, [applyRemoteSnapshot, isCleanForAutoApply, isLocalClean, nodeId, t, wakeAfterApplyPending]);

  const handleRevisionFound = useCallback((revision: NoteRevision) => {
    if (unmountedRef.current) return;
    if (revision.revision === revisionRef.current) {
      setRemoteChanged(false);
      return;
    }
    if (conflictRef.current || applyingRef.current || inFlightRef.current) return;
    if (dirtyRef.current || blockedRef.current) {
      setRemoteChanged(true);
      return;
    }
    void applyLatestFromServer();
  }, [applyLatestFromServer]);

  const resolveConflictAsset = useCallback(async (url: string): Promise<string | null> => {
    const staged = stagedImageUrlsRef.current.get(url);
    if (staged) return staged;
    const match = /^\.\/assets\/([^/?#]+)$/.exec(url);
    if (!match) return url;
    try {
      const blob = await apiReadNoteAsset(
        scopeRef.current,
        nodeId,
        noteUidRef.current,
        match[1]!,
      );
      const objectUrl = createPreviewObjectUrl(blob);
      if (!objectUrl) return null;
      stagedImageUrlsRef.current.set(url, objectUrl);
      return objectUrl;
    } catch {
      return null;
    }
  }, [nodeId]);

  const loadLocalDraft = useCallback((draft: NoteDraftRecord) => {
    const oldKey = draft.key;
    const baseMarkdown = typeof draft.baseMarkdown === "string"
      ? draft.baseMarkdown
      : savedMarkdownRef.current;
    const baseRevision = typeof draft.baseRevision === "string" && draft.baseRevision.length > 0
      ? draft.baseRevision
      : revisionRef.current;
    editBaseRef.current = { revision: baseRevision, markdown: baseMarkdown };
    currentMarkdownRef.current = draft.currentMarkdown;
    localSeqRef.current = Math.max(localSeqRef.current, draft.seq);
    draftSeqRef.current = Math.max(draftSeqRef.current, draft.seq);
    dirtyRef.current = true;
    blockedRef.current = false;
    conflictRef.current = false;
    conflictKindRef.current = null;
    firstDirtyAtRef.current = Date.now();
    setEditorSource(draft.currentMarkdown);
    setEditorToken((token) => token + 1);
    setLocalDraft(null);
    setConflictKind(null);
    setRemoteChanged(false);
    setSaveState("dirty");
    setNotice(t("note.draftRestored"));
    // Re-key any draft recovered from another closed tab/editor instance under
    // the current identity before removing the stale record, so a reload
    // before the next save still finds it.
    writeDraftNow(true);
    if (oldKey !== noteDraftKey(draftIdentityRef.current)) {
      enqueueDraft(async () => {
        await deleteNoteDraft(oldKey);
      });
    }
  }, [enqueueDraft, t, writeDraftNow]);

  const discardLocalDraft = useCallback((draft: NoteDraftRecord) => {
    setLocalDraft(null);
    const key = draft.key;
    enqueueDraft(async () => {
      await deleteNoteDraft(key);
    });
  }, [enqueueDraft]);

  const handleDeleteNote = useCallback(async () => {
    if (deleting) return;
    const confirmed =
      typeof window === "undefined" ||
      (await confirmDialog({
        title: t("common.delete"),
        message: t("note.deleteConfirm", "确定将该笔记移到回收站吗？"),
        confirmLabel: t("common.delete"),
        tone: "danger",
      }));
    if (!confirmed) return;
    setDeleting(true);
    try {
      await apiDeleteNode(scope.userId, nodeId);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("kw:map-refresh-request"));
      }
      onNavigateBack?.();
    } catch (err) {
      setSaveError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }, [deleting, nodeId, onNavigateBack, scope.userId, t]);

  useNoteRevisionHeartbeat({
    enabled: phase === "ready" && active && snapshot !== null,
    paused: historyOpen || conflictViewOpen || syncStopped,
    scope,
    nodeId,
    noteUid,
    getRevision: () => revisionRef.current,
    getGeneration: () => loadGeneration.current,
    onRevision: handleRevisionFound,
    onFatal: () => {
      if (unmountedRef.current) return;
      setSyncStopped(true);
    },
  });

  const statusText = (() => {
    if (phase !== "ready") return "";
    switch (saveState) {
      case "dirty":
        return t("note.unsaved");
      case "saving":
        return t("note.saving");
      case "saved":
        return t("note.saved");
      case "error":
        return t("note.saveError");
      case "conflict":
        return t("note.conflict");
      case "blocked":
        return t("note.blocked");
      default:
        return "";
    }
  })();

  return (
    <section className="note-viewer" data-testid="note-viewer" onKeyDownCapture={handleKeyDownCapture}>
      {phase === "loading" && (
        <div className="note-viewer-state" role="status">{t("note.loading")}</div>
      )}
      {phase === "error" && (
        <div className="note-viewer-state" role="alert">
          <p>{t("note.loadFailed", { error: loadError })}</p>
          <button type="button" onClick={() => void load()}>{t("note.retry")}</button>
          {onNavigateBack && <button type="button" onClick={onNavigateBack}>{t("note.backToMap")}</button>}
        </div>
      )}
      {phase === "ready" && snapshot && (
        <>
          <header className="note-viewer-header">
            <div className="note-viewer-title" data-testid="note-title">{snapshot.label}</div>
            <div className="note-viewer-actions">
              {!snapshot.canWrite && (
                <span className="note-viewer-readonly" data-testid="note-readonly">
                  {snapshot.linkSourceId ? t("note.readOnlyReference") : t("note.readOnly")}
                </span>
              )}
              {snapshot.canWrite && (
                <button
                  type="button"
                  className="note-viewer-button"
                  onClick={() => void toggleReadOnly()}
                >
                  {readOnly ? t("note.startEditing") : t("note.switchReadOnly")}
                </button>
              )}
              <button
                type="button"
                className="note-viewer-button"
                data-testid="note-download"
                onClick={() => void handleDownload()}
              >
                {t("note.download")}
              </button>
              {snapshot.canWrite && (
                <button
                  type="button"
                  className="note-viewer-button"
                  data-testid="note-delete"
                  disabled={deleting}
                  onClick={() => void handleDeleteNote()}
                >
                  {deleting ? t("note.deleting", "删除中…") : t("note.delete", "移到回收站")}
                </button>
              )}
              <button
                type="button"
                className="note-viewer-button"
                onClick={() => setHistoryOpen(true)}
              >
                {t("note.history")}
              </button>
              <span
                className={`note-viewer-status note-viewer-status-${saveState}`}
                data-testid="note-save-status"
                role="status"
                aria-live="polite"
              >
                {statusText}
              </span>
              {saveError && <span className="note-viewer-error" role="alert">{saveError}</span>}
            </div>
          </header>
          {conflictKind === "note" && (
            <div className="note-viewer-conflict-banner" role="alert" data-testid="note-conflict-banner">
              <span>{t("note.saveConflictBanner")}</span>
              <button
                type="button"
                data-testid="note-open-conflict"
                onClick={() => setConflictViewOpen(true)}
              >
                {t("note.viewMyChanges")}
              </button>
              <button
                type="button"
                data-testid="note-reload-latest"
                onClick={() => void reloadLatestPreservingDraft()}
              >
                {t("note.reloadLatestPreservingDraft")}
              </button>
            </div>
          )}
          {conflictKind !== "note" && remoteChanged && (
            <div className="note-viewer-remote-updated" role="status" data-testid="note-remote-updated">
              <span>{t("note.remoteUpdated")}</span>
              <button
                type="button"
                data-testid="note-open-conflict"
                onClick={() => setConflictViewOpen(true)}
              >
                {t("note.viewChanges")}
              </button>
              <button
                type="button"
                data-testid="note-reload-latest"
                onClick={() => void reloadLatestPreservingDraft()}
              >
                {t("note.reloadLatestPreservingDraft")}
              </button>
            </div>
          )}
          {syncStopped && (
            <p className="note-viewer-notice note-viewer-sync-stopped" role="status" data-testid="note-sync-stopped">
              {t("note.syncStopped")}
            </p>
          )}
          {localDraft && (
            <div className="note-viewer-draft" role="alert" data-testid="note-local-draft">
              <span>{t("note.localDraftTitle")}</span>
              <span data-testid="note-local-draft-time">
                {t("note.localDraftTime", { time: new Date(localDraft.updatedAt).toLocaleString() })}
              </span>
              <button
                type="button"
                data-testid="note-local-draft-load"
                onClick={() => loadLocalDraft(localDraft)}
              >
                {t("note.loadLocalDraft")}
              </button>
              <button
                type="button"
                data-testid="note-local-draft-discard"
                onClick={() => discardLocalDraft(localDraft)}
              >
                {t("note.discardLocalDraft")}
              </button>
            </div>
          )}
          {notice && (
            <p className="note-viewer-notice" role="status">{notice}</p>
          )}
          {draftWriteFailed && (
            <p className="note-viewer-error" role="alert">{t("note.draftWriteFailed")}</p>
          )}
          <div className="note-viewer-body" ref={noteBodyRef} onContextMenu={handleNoteContextMenu}>
            {NoteEditorView ? (
              <NoteEditorView
                markdown={editorSource}
                outlineUserId={scope.userId}
                outlineNoteUid={noteUid}
                documentToken={editorToken}
                readOnly={readOnly}
                onAdapterReady={(adapter) => {
                  adapterRef.current = adapter;
                }}
                onMarkdownChange={handleMarkdownChange}
                onPasteImages={handlePasteImages}
                resolveFileUrl={resolveNoteFileUrl}
              />
            ) : (
              <p role="status">{t("note.loadingEditor")}</p>
            )}
          </div>
          {conflictViewOpen && (
            <NoteConflictView
              scope={scope}
              nodeId={nodeId}
              noteUid={noteUid}
              base={editBaseRef.current}
              localMarkdown={currentMarkdownRef.current}
              localRevision={editBaseRef.current?.revision ?? revisionRef.current}
              draftWriteFailed={draftWriteFailed}
              onClose={() => setConflictViewOpen(false)}
              onReloadLatest={reloadLatestPreservingDraft}
              resolveImageUrl={resolveConflictAsset}
            />
          )}
        </>
      )}
      {historyOpen && snapshot && (
        <NoteHistoryPanel
          scope={scope}
          nodeId={snapshot.nodeId}
          noteUid={snapshot.noteUid}
          canRestore={!readOnly && snapshot.canWrite}
          onClose={() => setHistoryOpen(false)}
          onBeforeRestore={flushForAction}
          onRestored={handleRestored}
        />
      )}
    </section>
  );
}
