import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteScope, NoteSnapshot } from "@knowledge-world/shared";
import { apiReadNote } from "../../../services/api/index.js";
import {
  analyzeNoteConflict,
  annotationsForSide,
  buildConflictSourceLines,
  type NoteConflictGroup,
  type NoteConflictGroupKind,
  type NoteConflictSnippet,
  type NoteDiffSide,
} from "../../../services/notes/note-conflict-diff.js";
import { MarkdownDiffPreview } from "./MarkdownDiffPreview.js";
import "./NoteConflictView.css";

export interface NoteConflictBase {
  readonly revision: string;
  readonly markdown: string;
}

export interface NoteConflictViewProps {
  readonly scope: NoteScope;
  /** Original nodeId prop (keeps soft-link read-only semantics). */
  readonly nodeId: string;
  readonly noteUid: string;
  readonly base: NoteConflictBase | null;
  readonly localMarkdown: string;
  readonly localRevision: string;
  readonly draftWriteFailed?: boolean;
  readonly onClose: () => void;
  readonly onReloadLatest: (remote: NoteSnapshot) => Promise<boolean>;
  readonly resolveImageUrl?: (url: string) => Promise<string | null>;
}

type ConflictTab = "local" | "remote" | "base";
type ViewMode = "rendered" | "source";

function shortRevision(revision: string): string {
  const stripped = revision.replace(/^sha256:/, "");
  return stripped.slice(0, 8) || "—";
}

function lineRangeText(startLine: number, endLine: number): string {
  if (startLine >= endLine) return String(startLine);
  return `${startLine}-${endLine}`;
}

function snippetIsEmpty(snippet: NoteConflictSnippet): boolean {
  return snippet.startLine > snippet.endLine;
}

function kindLabel(kind: NoteConflictGroupKind, t: (key: string) => string): string {
  if (kind === "conflict") return t("note.conflictKindConflict");
  if (kind === "local-only") return t("note.conflictKindLocal");
  if (kind === "remote-only") return t("note.conflictKindRemote");
  return t("note.conflictTabLocal");
}

function SnippetBlock({
  label,
  snippet,
  emptyText,
  t,
}: {
  readonly label: string;
  readonly snippet: NoteConflictSnippet;
  readonly emptyText: string;
  readonly t: (key: string, options?: Record<string, unknown>) => string;
}) {
  const empty = snippetIsEmpty(snippet);
  return (
    <div className="note-conflict-snippet">
      <div className="note-conflict-snippet-head">
        <span>{label}</span>
        {!empty && (
          <span className="note-conflict-snippet-lines">
            {t("note.conflictLineRange", { range: lineRangeText(snippet.startLine, snippet.endLine) })}
          </span>
        )}
      </div>
      {empty ? (
        <p className="note-conflict-snippet-empty">{emptyText}</p>
      ) : (
        <pre className="note-conflict-snippet-text">{snippet.markdown}</pre>
      )}
    </div>
  );
}

function GroupCard({
  group,
  selected,
  onSelect,
  t,
}: {
  readonly group: NoteConflictGroup;
  readonly selected: boolean;
  readonly onSelect: (groupId: string) => void;
  readonly t: (key: string, options?: Record<string, unknown>) => string;
}) {
  return (
    <button
      type="button"
      className={`note-conflict-item note-conflict-item-${group.kind}${selected ? " selected" : ""}`}
      data-testid="note-conflict-item"
      data-group-id={group.id}
      data-group-kind={group.kind}
      aria-pressed={selected}
      onClick={() => onSelect(group.id)}
    >
      <div className="note-conflict-item-head">
        <span className={`note-conflict-badge note-conflict-badge-${group.kind}`}>
          {kindLabel(group.kind, t)}
        </span>
        <span className="note-conflict-item-range">
          {t("note.conflictLineRange", { range: lineRangeText(group.base.startLine, group.base.endLine) })}
        </span>
      </div>
      <SnippetBlock
        label={t("note.conflictLabelBase")}
        snippet={group.base}
        emptyText={t("note.conflictDeletedBase")}
        t={t}
      />
      {group.localChanged && (
        <SnippetBlock
          label={t("note.conflictLabelLocal")}
          snippet={group.local}
          emptyText={t("note.conflictDeletedLocal")}
          t={t}
        />
      )}
      {group.remoteChanged && (
        <SnippetBlock
          label={t("note.conflictLabelRemote")}
          snippet={group.remote}
          emptyText={t("note.conflictDeletedRemote")}
          t={t}
        />
      )}
    </button>
  );
}

export function NoteConflictView({
  scope,
  nodeId,
  noteUid,
  base,
  localMarkdown,
  localRevision,
  draftWriteFailed = false,
  onClose,
  onReloadLatest,
  resolveImageUrl,
}: NoteConflictViewProps) {
  const { t } = useTranslation();
  const [remote, setRemote] = useState<NoteSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<ConflictTab>("local");
  const [viewMode, setViewMode] = useState<ViewMode>("rendered");
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [reloading, setReloading] = useState(false);
  const previewRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadRemote = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const next = await apiReadNote(scope, nodeId, noteUid);
      if (!mountedRef.current) return;
      setRemote(next);
    } catch (err) {
      if (!mountedRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [nodeId, noteUid, scope]);

  useEffect(() => {
    void loadRemote();
  }, [loadRemote]);

  const analysis = useMemo(
    () => analyzeNoteConflict({
      base: base ? base.markdown : null,
      local: localMarkdown,
      remote: remote?.markdown ?? "",
    }),
    [base, localMarkdown, remote],
  );

  const groups = analysis.groups.filter((group) => group.kind !== "same");
  const conflictGroups = groups.filter((group) => group.kind === "conflict");
  const localOnlyGroups = groups.filter((group) => group.kind === "local-only");
  const remoteOnlyGroups = groups.filter((group) => group.kind === "remote-only");

  const currentMarkdown = tab === "local"
    ? analysis.local
    : tab === "remote"
      ? analysis.remote
      : analysis.base ?? "";

  const currentAnnotations = annotationsForSide(analysis, tab as NoteDiffSide);

  useEffect(() => {
    if (!selectedGroupId || viewMode !== "rendered") return;
    const container = previewRef.current;
    if (!container) return;
    const selector = `[data-mark-ids~="${selectedGroupId}"]`;
    const target = container.querySelector(selector) as HTMLElement | null;
    if (target && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [selectedGroupId, tab, viewMode, currentMarkdown]);

  const handleReloadLatest = useCallback(async () => {
    if (!remote || reloading) return;
    setReloading(true);
    try {
      await onReloadLatest(remote);
    } finally {
      if (mountedRef.current) setReloading(false);
    }
  }, [onReloadLatest, reloading, remote]);

  const handleCopy = useCallback(async () => {
    try {
      await navigator.clipboard?.writeText(localMarkdown);
      if (!mountedRef.current) return;
      setCopied(true);
      window.setTimeout(() => {
        if (mountedRef.current) setCopied(false);
      }, 2000);
    } catch {
      // Clipboard is best-effort and purely local.
    }
  }, [localMarkdown]);

  const sourceLines = useMemo(
    () => buildConflictSourceLines(currentMarkdown, currentAnnotations),
    [currentAnnotations, currentMarkdown],
  );

  return (
    <section
      className="note-conflict-view"
      data-testid="note-conflict-view"
      role="dialog"
      aria-label={t("note.conflictViewTitle")}
    >
      <header className="note-conflict-header">
        <div className="note-conflict-heading">
          <h2>{t("note.conflictViewTitle")}</h2>
          <div className="note-conflict-versions">
            <span data-testid="note-conflict-local-version">
              {t("note.conflictLocalVersion", { revision: shortRevision(localRevision) })}
            </span>
            {remote && (
              <span data-testid="note-conflict-remote-version">
                {t("note.conflictRemoteVersion", { revision: shortRevision(remote.revision) })}
              </span>
            )}
          </div>
        </div>
        <div className="note-conflict-actions">
          <button type="button" data-testid="note-conflict-back" onClick={onClose}>
            {t("note.conflictBackToEditor")}
          </button>
          <button
            type="button"
            data-testid="note-conflict-copy-local"
            onClick={() => void handleCopy()}
          >
            {copied ? t("note.conflictCopied") : t("note.conflictCopyLocal")}
          </button>
          <button
            type="button"
            className="note-conflict-primary"
            data-testid="note-conflict-load-latest"
            disabled={!remote || loading || reloading}
            onClick={() => void handleReloadLatest()}
          >
            {t("note.conflictLoadLatest")}
          </button>
        </div>
      </header>

      {draftWriteFailed && (
        <p className="note-conflict-alert" role="alert" data-testid="note-conflict-draft-failed">
          {t("note.draftWriteFailed")}
        </p>
      )}

      {loading && (
        <div className="note-conflict-state" role="status">{t("note.conflictLoading")}</div>
      )}

      {!loading && error && (
        <div className="note-conflict-state" role="alert">
          <p>{t("note.conflictLoadFailed", { error })}</p>
          <button type="button" data-testid="note-conflict-retry" onClick={() => void loadRemote()}>
            {t("note.retry")}
          </button>
        </div>
      )}

      {!loading && !error && remote && (
        <>
          {!base ? (
            <div className="note-conflict-degraded">
              <p className="note-conflict-missing-base" role="status">
                {t("note.conflictMissingBase")}
              </p>
              <div className="note-conflict-degraded-columns">
                <div className="note-conflict-degraded-column">
                  <h3>{t("note.conflictTabLocal")}</h3>
                  <MarkdownDiffPreview
                    markdown={analysis.local}
                    resolveImageUrl={resolveImageUrl}
                    testId="note-conflict-preview-local"
                  />
                </div>
                <div className="note-conflict-degraded-column">
                  <h3>{t("note.conflictTabRemote")}</h3>
                  <MarkdownDiffPreview
                    markdown={analysis.remote}
                    resolveImageUrl={resolveImageUrl}
                    testId="note-conflict-preview-remote"
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="note-conflict-body">
              <div className="note-conflict-main">
                <div className="note-conflict-toolbar">
                  <div className="note-conflict-tabs" role="tablist">
                    {(["local", "remote", "base"] as const).map((item) => (
                      <button
                        key={item}
                        type="button"
                        role="tab"
                        aria-selected={tab === item}
                        data-testid={`note-conflict-tab-${item}`}
                        className={tab === item ? "active" : undefined}
                        onClick={() => setTab(item)}
                      >
                        {item === "local"
                          ? t("note.conflictTabLocal")
                          : item === "remote"
                            ? t("note.conflictTabRemote")
                            : t("note.conflictTabBase")}
                      </button>
                    ))}
                  </div>
                  <div className="note-conflict-mode">
                    <button
                      type="button"
                      data-testid="note-conflict-mode-rendered"
                      className={viewMode === "rendered" ? "active" : undefined}
                      aria-pressed={viewMode === "rendered"}
                      onClick={() => setViewMode("rendered")}
                    >
                      {t("note.conflictViewRendered")}
                    </button>
                    <button
                      type="button"
                      data-testid="note-conflict-mode-source"
                      className={viewMode === "source" ? "active" : undefined}
                      aria-pressed={viewMode === "source"}
                      onClick={() => setViewMode("source")}
                    >
                      {t("note.conflictViewSource")}
                    </button>
                  </div>
                </div>
                <div className="note-conflict-preview" data-testid="note-conflict-preview" ref={previewRef}>
                  {viewMode === "rendered" ? (
                    <MarkdownDiffPreview
                      markdown={currentMarkdown}
                      annotations={currentAnnotations}
                      activeGroupId={selectedGroupId}
                      onSelectGroup={setSelectedGroupId}
                      resolveImageUrl={resolveImageUrl}
                    />
                  ) : (
                    <div className="note-conflict-source" data-testid="note-conflict-source">
                      {sourceLines.map((line) => {
                        const classNames = [
                          "note-conflict-source-line",
                          line.kind ? `note-conflict-source-${line.kind}` : "",
                          line.groupIds.includes(selectedGroupId ?? "") ? "note-conflict-source-active" : "",
                        ].filter(Boolean).join(" ");
                        return (
                          <div
                            key={line.lineNumber}
                            className={classNames}
                            data-mark-ids={line.groupIds.length > 0 ? line.groupIds.join(" ") : undefined}
                          >
                            <span className="note-conflict-source-number">{line.lineNumber}</span>
                            <code>{line.text}</code>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>

              <aside className="note-conflict-sidebar" data-testid="note-conflict-list">
                {conflictGroups.length === 0 && (
                  <p className="note-conflict-no-overlap" role="status">{t("note.conflictNoOverlap")}</p>
                )}
                {conflictGroups.length > 0 && (
                  <section className="note-conflict-section">
                    <h3>{t("note.conflictGroupConflict", { count: conflictGroups.length })}</h3>
                    {conflictGroups.map((group) => (
                      <GroupCard
                        key={group.id}
                        group={group}
                        selected={selectedGroupId === group.id}
                        onSelect={setSelectedGroupId}
                        t={t}
                      />
                    ))}
                  </section>
                )}
                {localOnlyGroups.length > 0 && (
                  <section className="note-conflict-section">
                    <h3>{t("note.conflictGroupLocal", { count: localOnlyGroups.length })}</h3>
                    {localOnlyGroups.map((group) => (
                      <GroupCard
                        key={group.id}
                        group={group}
                        selected={selectedGroupId === group.id}
                        onSelect={setSelectedGroupId}
                        t={t}
                      />
                    ))}
                  </section>
                )}
                {remoteOnlyGroups.length > 0 && (
                  <section className="note-conflict-section">
                    <h3>{t("note.conflictGroupRemote", { count: remoteOnlyGroups.length })}</h3>
                    {remoteOnlyGroups.map((group) => (
                      <GroupCard
                        key={group.id}
                        group={group}
                        selected={selectedGroupId === group.id}
                        onSelect={setSelectedGroupId}
                        t={t}
                      />
                    ))}
                  </section>
                )}
              </aside>
            </div>
          )}
        </>
      )}
    </section>
  );
}
