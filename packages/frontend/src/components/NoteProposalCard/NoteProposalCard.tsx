import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  ChatNoteProposalRef,
  NoteMergeResolution,
  NoteProposal,
  NoteScope,
} from "@knowledge-world/shared";
import {
  apiApplyNoteProposal,
  apiDismissNoteProposal,
  apiGetNoteProposal,
} from "../../services/api/index.js";
import type { ActiveNoteChatProvider } from "../../services/notes/note-chat-context.js";
import {
  reconcileResolutions,
  type NoteProposalResolutions,
} from "../../services/notes/note-proposal-resolution.js";
import { createNoteRequestId } from "../../services/notes/request-id.js";
import { NoteProposalConflictReview } from "./NoteProposalConflictReview.js";

export const NOTE_PROPOSAL_POLL_INTERVAL_MS = 2000;
export const NOTE_PROPOSAL_POLL_MAX_ATTEMPTS = 30;
export const NOTE_PROPOSAL_AUTO_APPLY_POLL_MAX_ATTEMPTS = 150;

export interface NoteProposalCardProps {
  readonly proposal: ChatNoteProposalRef;
  readonly scope: NoteScope;
  /** 只对本次页面实时收到、尚未结算的建议为 true；历史重开不自动补做。 */
  readonly autoApply?: boolean;
  readonly activeNoteProvider?: ActiveNoteChatProvider | null;
  readonly onAutoApplySettled?: (proposalId: string) => void;
  readonly onMapUpdate?: (updatedNodeIds?: string[]) => void;
  readonly onOpenNote?: (nodeId: string, label: string, noteUid: string, scope: NoteScope) => void;
  readonly onLocateNode?: (nodeId: string) => void;
}

interface ApplyProposalOptions {
  readonly interactive: boolean;
  readonly review?: {
    readonly previewToken: string;
    readonly previewRevision: string;
    readonly resolutions: NoteProposalResolutions;
  };
  readonly recompare?: boolean;
}

const STATUS_KEYS: Record<NoteProposal["status"], string> = {
  pending: "chat.noteProposalPending",
  ready: "chat.noteProposalReady",
  needs_review: "chat.noteProposalNeedsReview",
  blocked: "chat.noteProposalBlocked",
  applying: "chat.noteProposalApplying",
  applied: "chat.noteProposalApplied",
  unchanged: "chat.noteProposalUnchanged",
  dismissed: "chat.noteProposalDismissed",
  invalid: "chat.noteProposalInvalid",
};

export function NoteProposalCard({
  proposal: proposalRef,
  scope,
  autoApply = false,
  activeNoteProvider = null,
  onAutoApplySettled,
  onMapUpdate,
  onOpenNote,
  onLocateNode,
}: NoteProposalCardProps) {
  const { t } = useTranslation();
  const { userId, mapId } = scope;
  const [proposal, setProposal] = useState<NoteProposal | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [dismissing, setDismissing] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const [resolutions, setResolutions] = useState<NoteProposalResolutions>({});
  const [reviewCollapsed, setReviewCollapsed] = useState(false);
  const autoApplyRef = useRef(autoApply);
  autoApplyRef.current = autoApply;
  const autoAttemptedRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const applyingRef = useRef(false);
  const dismissingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    let timer: number | undefined;
    let attempts = 0;
    const maxAttempts = autoApplyRef.current
      ? NOTE_PROPOSAL_AUTO_APPLY_POLL_MAX_ATTEMPTS
      : NOTE_PROPOSAL_POLL_MAX_ATTEMPTS;

    const run = async () => {
      setLoading(true);
      try {
        const next = await apiGetNoteProposal({ userId, mapId }, proposalRef.proposalId);
        if (cancelled) return;
        setProposal(next);
        setResolutions((prev) => (
          next.status === "needs_review" && next.conflicts
            ? reconcileResolutions(next.conflicts, prev)
            : {}
        ));
        setReviewCollapsed(false);
        setError(null);
        setLoading(false);
        if ((next.status === "pending" || next.status === "applying") && attempts < maxAttempts) {
          attempts += 1;
          timer = window.setTimeout(() => { void run(); }, NOTE_PROPOSAL_POLL_INTERVAL_MS);
        }
      } catch (err) {
        if (cancelled) return;
        setLoading(false);
        setError(err instanceof Error ? err.message : String(err));
      }
    };

    void run();
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [mapId, proposalRef.proposalId, refreshNonce, userId]);

  const applyProposal = useCallback(async (
    targetProposal: NoteProposal,
    options: ApplyProposalOptions,
  ): Promise<void> => {
    const { interactive, review, recompare } = options;
    const allowed = targetProposal.status === "ready"
      || (targetProposal.status === "needs_review" && (review !== undefined || recompare === true));
    if (applyingRef.current || dismissingRef.current || targetProposal.kind !== "change" || !allowed) {
      return;
    }
    const provider = activeNoteProvider;
    const target = targetProposal.target;
    if (!provider || !target) {
      if (interactive && mountedRef.current) setError(t("chat.noteProposalApplyUnavailable"));
      return;
    }
    if (provider.scope.userId !== target.userId || provider.scope.mapId !== target.mapId) {
      if (interactive && mountedRef.current) setError(t("chat.noteProposalApplyUnavailable"));
      return;
    }
    const before = provider.getTarget();
    if (
      !before
      || before.nodeId !== target.nodeId
      || before.noteUid !== target.noteUid
      || before.readOnly
    ) {
      if (interactive && mountedRef.current) setError(t("chat.noteProposalApplyUnavailable"));
      return;
    }

    applyingRef.current = true;
    if (mountedRef.current) {
      setApplying(true);
      setError(null);
      setNotice(null);
    }
    try {
      let flushed = false;
      try {
        flushed = await provider.flush();
      } catch (err) {
        if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
        return;
      }
      if (!mountedRef.current) return;
      if (!flushed) {
        setError(t("chat.noteProposalSaveRequired"));
        return;
      }

      if (review || recompare) {
        if (provider.refreshFromServer) {
          let refreshed = false;
          try {
            refreshed = await provider.refreshFromServer();
          } catch (err) {
            if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
            return;
          }
          if (!mountedRef.current) return;
          if (!refreshed) {
            setError(t("chat.noteProposalRefreshFailed"));
            return;
          }
        }
      }

      const current = provider.getTarget();
      if (
        !current
        || current.nodeId !== target.nodeId
        || current.noteUid !== target.noteUid
        || current.revision === undefined
        || current.readOnly
      ) {
        if (interactive) setError(t("chat.noteProposalApplyUnavailable"));
        return;
      }

      if (review && current.revision !== review.previewRevision) {
        setError(t("chat.noteProposalReviewStale"));
        return;
      }

      const result = await apiApplyNoteProposal(
        { userId, mapId },
        proposalRef.proposalId,
        {
          requestId: createNoteRequestId(),
          noteUid: current.noteUid,
          baseRevision: review ? review.previewRevision : current.revision,
          ...(review
            ? {
                previewToken: review.previewToken,
                resolutions: review.resolutions,
              }
            : {}),
        },
      );
      if (!mountedRef.current) return;
      if (result.status === "applied" || result.status === "unchanged") {
        const refreshed = await provider.refreshFromServer?.();
        if (!mountedRef.current) return;
        setProposal((prev) => prev
          ? {
            ...prev,
            status: result.status,
            resultRevision: result.revision,
            ...(result.status === "applied" ? { resultCommit: result.commit } : {}),
            conflicts: undefined,
            previewToken: undefined,
            previewRevision: undefined,
          }
          : prev);
        setResolutions({});
        setReviewCollapsed(false);
        if (refreshed === false) setNotice(t("chat.noteProposalRefreshSkipped"));
      } else {
        setProposal((prev) => prev
          ? {
            ...prev,
            status: "needs_review",
            conflicts: result.conflicts,
            previewToken: result.previewToken,
            previewRevision: result.currentRevision,
          }
          : prev);
        setResolutions((prev) => reconcileResolutions(result.conflicts, prev));
        setReviewCollapsed(false);
        if (recompare) setNotice(t("chat.noteProposalRecompared"));
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  }, [activeNoteProvider, mapId, proposalRef.proposalId, t, userId]);

  const applyCreateProposal = useCallback(async (
    targetProposal: NoteProposal,
  ): Promise<void> => {
    if (
      applyingRef.current
      || dismissingRef.current
      || targetProposal.kind !== "create"
      || targetProposal.status !== "ready"
    ) {
      return;
    }
    applyingRef.current = true;
    if (mountedRef.current) {
      setApplying(true);
      setError(null);
      setNotice(null);
    }
    try {
      const result = await apiApplyNoteProposal(
        { userId, mapId },
        proposalRef.proposalId,
        { requestId: createNoteRequestId() },
      );
      if (!mountedRef.current) return;
      if (result.status === "applied" || result.status === "unchanged") {
        setProposal((prev) => prev
          ? {
            ...prev,
            status: result.status,
            resultRevision: result.revision,
            ...(result.status === "applied" ? { resultCommit: result.commit } : {}),
            ...(result.nodeId && result.noteUid
              ? {
                  target: {
                    userId,
                    mapId,
                    nodeId: result.nodeId,
                    noteUid: result.noteUid,
                  },
                }
              : {}),
            conflicts: undefined,
            previewToken: undefined,
            previewRevision: undefined,
            errorCode: undefined,
          }
          : prev);
        if (result.nodeId) onMapUpdate?.([result.nodeId]);
      } else {
        setError(t("chat.noteProposalCreateNeedsReview"));
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      applyingRef.current = false;
      if (mountedRef.current) setApplying(false);
    }
  }, [mapId, onMapUpdate, proposalRef.proposalId, t, userId]);

  useEffect(() => {
    if (!proposal) return;
    if (proposal.kind !== "change") return;
    if (proposal.status === "pending" || proposal.status === "applying") return;
    if (autoAttemptedRef.current === proposalRef.proposalId) return;
    if (proposal.status !== "ready") {
      autoAttemptedRef.current = proposalRef.proposalId;
      onAutoApplySettled?.(proposalRef.proposalId);
      return;
    }
    if (!autoApply) return;
    autoAttemptedRef.current = proposalRef.proposalId;
    // 先结算再执行：即使卡片重挂或消息快照替换，也不会再次自动应用。
    onAutoApplySettled?.(proposalRef.proposalId);
    void applyProposal(proposal, { interactive: false });
  }, [applyProposal, autoApply, onAutoApplySettled, proposal, proposalRef.proposalId]);

  const status: NoteProposal["status"] | "loading" | "error" = applying
    ? "applying"
    : error
      ? "error"
      : proposal?.status ?? (loading ? "loading" : "error");
  const changeCount = proposal?.changeCount ?? proposalRef.changeCount;
  const proposalKind = proposal?.kind ?? proposalRef.kind;
  const statusKey = status === "loading"
    ? "chat.noteProposalLoading"
    : status === "error"
      ? "chat.noteProposalError"
      : STATUS_KEYS[status];
  const showRefresh = !applying
    && (status === "error" || status === "pending" || status === "applying");
  const hasInlineDismiss = status === "needs_review"
    && Boolean(proposal?.conflicts)
    && !reviewCollapsed;
  const showDismiss = !applying
    && !dismissing
    && proposal !== null
    && !hasInlineDismiss
    && (status === "ready"
      || status === "pending"
      || status === "blocked"
      || (status === "needs_review" && !proposal.conflicts));
  const showApply = status === "ready" && proposal?.kind === "change";
  const showCreateApply = status === "ready" && proposal?.kind === "create";
  const showOpenCreated = !applying
    && (status === "applied" || status === "unchanged")
    && proposal?.kind === "create"
    && Boolean(proposal.target)
    && Boolean(onOpenNote);
  const showLocateCreated = !applying
    && (status === "applied" || status === "unchanged")
    && proposal?.kind === "create"
    && Boolean(proposal.target)
    && Boolean(onLocateNode);
  const showOpenApplied = !applying
    && (status === "applied" || status === "unchanged")
    && proposal?.kind === "change"
    && Boolean(proposal.target)
    && Boolean(onOpenNote);
  const canApply = Boolean(activeNoteProvider) && !applyingRef.current;

  const handleManualApply = () => {
    if (!proposal || applyingRef.current) return;
    onAutoApplySettled?.(proposalRef.proposalId);
    void applyProposal(proposal, { interactive: true });
  };

  const handleCreateApply = () => {
    if (!proposal || applyingRef.current) return;
    void applyCreateProposal(proposal);
  };

  const handleOpenCreatedNote = () => {
    if (!proposal || !proposal.target || !onOpenNote) return;
    onOpenNote(
      proposal.target.nodeId,
      proposal.title || t("note.defaultName"),
      proposal.target.noteUid,
      { userId: proposal.target.userId, mapId: proposal.target.mapId },
    );
  };

  const handleLocateCreatedNote = () => {
    if (!proposal || !proposal.target || !onLocateNode) return;
    onLocateNode(proposal.target.nodeId);
  };

  const handleResolutionChange = (conflictId: string, resolution: NoteMergeResolution) => {
    setResolutions((prev) => ({ ...prev, [conflictId]: resolution }));
  };

  const handleConfirmResolutions = () => {
    if (!proposal || applyingRef.current) return;
    if (
      proposal.status !== "needs_review"
      || !proposal.previewToken
      || !proposal.previewRevision
      || !proposal.conflicts
      || proposal.conflicts.length === 0
    ) {
      setError(t("chat.noteProposalReviewUnavailable"));
      return;
    }
    const payload: NoteProposalResolutions = {};
    for (const conflict of proposal.conflicts) {
      const resolution = resolutions[conflict.id] ?? { choice: "keep_current" };
      if (resolution.choice === "manual" && resolution.markdown === undefined) {
        setError(t("chat.noteProposalManualRequired"));
        return;
      }
      payload[conflict.id] = resolution;
    }
    void applyProposal(proposal, {
      interactive: true,
      review: {
        previewToken: proposal.previewToken,
        previewRevision: proposal.previewRevision,
        resolutions: payload,
      },
    });
  };

  const handleRecompare = () => {
    if (!proposal || applyingRef.current) return;
    void applyProposal(proposal, { interactive: true, recompare: true });
  };

  const handleDismiss = async () => {
    if (!proposal || applyingRef.current || dismissingRef.current) return;
    dismissingRef.current = true;
    setDismissing(true);
    setError(null);
    setNotice(null);
    try {
      const next = await apiDismissNoteProposal({ userId, mapId }, proposalRef.proposalId);
      if (!mountedRef.current) return;
      setProposal(next);
      setResolutions({});
      setReviewCollapsed(false);
      onAutoApplySettled?.(proposalRef.proposalId);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      dismissingRef.current = false;
      if (mountedRef.current) setDismissing(false);
    }
  };

  return (
    <div
      data-testid="note-proposal-card"
      data-proposal-id={proposalRef.proposalId}
      data-status={status}
      style={{
        marginTop: 6,
        marginBottom: 6,
        padding: "8px 10px",
        borderRadius: 6,
        border: "1px solid #dbe7f2",
        backgroundColor: "#fbfdff",
        fontSize: 12,
        color: "#34536d",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <strong>{t("chat.noteProposalTitle")}</strong>
        {proposalKind === "create" ? (
          <span style={{ color: "#6b8195" }}>{t("chat.noteProposalCreateKind")}</span>
        ) : (
          <span style={{ color: "#6b8195" }}>
            {t("chat.noteProposalChangeCount", { count: changeCount })}
          </span>
        )}
      </div>
      <div data-testid="note-proposal-status" aria-live="polite" style={{ marginTop: 4 }}>
        {t(statusKey)}
      </div>
      {proposal?.kind === "create" && (
        <div data-testid="note-proposal-create-target" style={{ marginTop: 4, color: "#34536d" }}>
          {t("chat.noteProposalCreateTarget", {
            title: proposal.title ?? "",
            parent: proposal.parentLabel ?? proposal.parentId ?? "",
          })}
        </div>
      )}
      {proposal?.summary && (
        <div style={{ marginTop: 4, color: "#5b7083" }}>{proposal.summary}</div>
      )}
      {proposal?.status === "needs_review" && proposal.conflicts && !reviewCollapsed && (
        <NoteProposalConflictReview
          conflicts={proposal.conflicts}
          resolutions={resolutions}
          disabled={applying || dismissing}
          onChange={handleResolutionChange}
          onConfirm={handleConfirmResolutions}
          onRecompare={handleRecompare}
          onDefer={() => setReviewCollapsed(true)}
          onDismiss={() => { void handleDismiss(); }}
        />
      )}
      {proposal?.status === "needs_review" && proposal.conflicts && reviewCollapsed && (
        <div
          data-testid="note-proposal-review-deferred"
          style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}
        >
          <span style={{ color: "#8a6d3b" }}>{t("chat.noteProposalReviewDeferred")}</span>
          <button
            type="button"
            data-testid="note-proposal-resume-review"
            onClick={() => setReviewCollapsed(false)}
            disabled={applying || dismissing}
            style={{
              padding: "2px 8px",
              border: "1px solid #c6d7e6",
              borderRadius: 4,
              backgroundColor: "#fff",
              color: "#45657f",
              fontSize: 12,
              cursor: applying || dismissing ? "default" : "pointer",
            }}
          >
            {t("chat.noteProposalResumeReview")}
          </button>
        </div>
      )}
      {error && (
        <div style={{ marginTop: 4, color: "#b54747" }}>{error}</div>
      )}
      {notice && (
        <div style={{ marginTop: 4, color: "#8a6d3b" }}>{notice}</div>
      )}
      {showCreateApply && (
        <button
          type="button"
          data-testid="note-proposal-create-apply"
          onClick={handleCreateApply}
          disabled={applying}
          style={{
            marginTop: 6,
            marginRight: 6,
            padding: "2px 8px",
            border: "1px solid #a9c6df",
            borderRadius: 4,
            backgroundColor: "#eef6fd",
            color: "#2f5b7f",
            fontSize: 12,
            cursor: applying ? "default" : "pointer",
          }}
        >
          {t("chat.noteProposalCreateApply")}
        </button>
      )}
      {showOpenCreated && (
        <button
          type="button"
          data-testid="note-proposal-open-created"
          onClick={handleOpenCreatedNote}
          style={{
            marginTop: 6,
            marginRight: 6,
            padding: "2px 8px",
            border: "1px solid #a9c6df",
            borderRadius: 4,
            backgroundColor: "#eef6fd",
            color: "#2f5b7f",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          {t("chat.noteProposalOpenCreated")}
        </button>
      )}
      {showLocateCreated && (
        <button
          type="button"
          data-testid="note-proposal-locate-created"
          onClick={handleLocateCreatedNote}
          style={{
            marginTop: 6,
            marginRight: 6,
            padding: "2px 8px",
            border: "1px solid #a9c6df",
            borderRadius: 4,
            backgroundColor: "#eef6fd",
            color: "#2f5b7f",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          {t("chat.noteProposalLocateCreated")}
        </button>
      )}
      {showOpenApplied && proposal?.target && (
        <button
          type="button"
          data-testid="note-proposal-open-note"
          onClick={() => onOpenNote?.(
            proposal.target!.nodeId,
            proposal.target!.nodeId,
            proposal.target!.noteUid,
            proposal.target!,
          )}
          style={{
            marginTop: 6,
            marginRight: 6,
            padding: "2px 8px",
            border: "1px solid #a9c6df",
            borderRadius: 4,
            backgroundColor: "#eef6fd",
            color: "#2f5b7f",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          {t("chat.noteProposalOpenNote")}
        </button>
      )}
      {showApply && activeNoteProvider && (
        <button
          type="button"
          data-testid="note-proposal-apply"
          onClick={handleManualApply}
          disabled={!canApply}
          style={{
            marginTop: 6,
            marginRight: 6,
            padding: "2px 8px",
            border: "1px solid #a9c6df",
            borderRadius: 4,
            backgroundColor: "#eef6fd",
            color: "#2f5b7f",
            fontSize: 12,
            cursor: canApply ? "pointer" : "default",
          }}
        >
          {t("chat.noteProposalApply")}
        </button>
      )}
      {showApply && !activeNoteProvider && (
        <div data-testid="note-proposal-apply-unavailable" style={{ marginTop: 4, color: "#8a6d3b" }}>
          {t("chat.noteProposalApplyUnavailable")}
        </div>
      )}
      {showRefresh && (
        <button
          type="button"
          data-testid="note-proposal-refresh"
          onClick={() => setRefreshNonce((value) => value + 1)}
          style={{
            marginTop: 6,
            padding: "2px 8px",
            border: "1px solid #c6d7e6",
            borderRadius: 4,
            backgroundColor: "#fff",
            color: "#45657f",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          {t("chat.noteProposalRefresh")}
        </button>
      )}
      {showDismiss && (
        <button
          type="button"
          data-testid="note-proposal-dismiss"
          onClick={() => { void handleDismiss(); }}
          disabled={dismissing}
          style={{
            marginTop: 6,
            marginLeft: showRefresh ? 6 : 0,
            padding: "2px 8px",
            border: "1px solid #e0c9c9",
            borderRadius: 4,
            backgroundColor: "#fff",
            color: "#8a4b4b",
            fontSize: 12,
            cursor: dismissing ? "default" : "pointer",
          }}
        >
          {t("chat.noteProposalDismiss")}
        </button>
      )}
    </div>
  );
}
