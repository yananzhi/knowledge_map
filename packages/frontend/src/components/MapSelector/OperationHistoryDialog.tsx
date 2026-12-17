import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  MapOperationPreview,
  MapOperationType,
  MapOperationView,
} from "@knowledge-world/shared";
import { useMapsOptional } from "../../contexts/MapContext.js";
import { getUserId } from "../../services/config.js";
import {
  apiConfirmOperation,
  apiGetOperation,
  apiListOperations,
  apiPreviewOperation,
} from "../../services/api/operations.js";

export interface OperationHistoryDialogProps {
  open: boolean;
  onClose: () => void;
  /** 撤销成功后通知父级刷新（地图数据 + 管理列表）。 */
  onChanged?: () => void;
}

type Step = "list" | "detail" | "undo-preview";

const TYPE_KEY: Record<MapOperationType, string> = {
  copy: "typeCopy",
  move: "typeMove",
  "zip-import": "typeZipImport",
  "directory-import": "typeDirectoryImport",
  "copy-undo": "typeCopyUndo",
  "move-undo": "typeMoveUndo",
  "create-map": "typeCreateMap",
};

const STATUS_KEY: Record<string, string> = {
  completed: "statusCompleted",
  failed: "statusFailed",
  cancelled: "statusCancelled",
  prepared: "statusPrepared",
  committing: "statusCommitting",
};

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString();
  } catch {
    return iso;
  }
}

/** 可撤销：已完成的复制/移入（反向操作类型存在）。 */
function canUndo(view: MapOperationView): boolean {
  return (
    view.operation.status === "completed" &&
    (view.operation.type === "copy" || view.operation.type === "move")
  );
}

/**
 * 操作记录弹窗（P2-2b）：地图管理 → 操作记录。
 *
 * 列表（近 50 条）→ 详情（类型/源→目标/编号变化/结果）→
 * 已完成的 copy/move 可[预览撤销]→[确认撤销]。撤销被拦时展示服务端解释。
 */
export function OperationHistoryDialog({ open, onClose, onChanged }: OperationHistoryDialogProps) {
  const { t } = useTranslation();
  const mapsCtx = useMapsOptional();
  const userId = mapsCtx?.userId ?? getUserId();

  const [step, setStep] = useState<Step>("list");
  const [items, setItems] = useState<MapOperationView[]>([]);
  const [detail, setDetail] = useState<MapOperationView | null>(null);
  const [undoPreview, setUndoPreview] = useState<MapOperationPreview | null>(null);
  const [undoOperationId, setUndoOperationId] = useState<string | null>(null);
  const [undoToken, setUndoToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadList = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await apiListOperations(userId, { limit: 50 });
      setItems(result.operations ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [userId]);

  useEffect(() => {
    if (!open) return;
    setStep("list");
    setDetail(null);
    setUndoPreview(null);
    setUndoOperationId(null);
    setUndoToken(null);
    setNotice(null);
    void loadList();
  }, [open, loadList]);

  const openDetail = useCallback(
    async (operationId: string) => {
      setBusy(true);
      setError(null);
      try {
        const view = await apiGetOperation(userId, operationId);
        setDetail(view);
        setStep("detail");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [userId],
  );

  const startUndoPreview = useCallback(async () => {
    if (!detail || (detail.operation.type !== "copy" && detail.operation.type !== "move")) return;
    setBusy(true);
    setError(null);
    try {
      const result = await apiPreviewOperation(userId, {
        type: `${detail.operation.type}-undo` as "copy-undo" | "move-undo",
        source_map_id: detail.operation.source_map_id,
        target_map_id: detail.operation.target_map_id,
        parent_id: "root",
        input: { original_operation_id: detail.operation.operation_id },
      });
      setUndoPreview(result.preview);
      setUndoOperationId(result.operation.operation_id);
      setUndoToken(result.preview.preview_token);
      setStep("undo-preview");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [detail, userId]);

  const confirmUndo = useCallback(async () => {
    if (!undoOperationId || !undoToken) return;
    const currentOperation = detail;
    setBusy(true);
    setError(null);
    try {
      const result = await apiConfirmOperation(userId, undoOperationId, undoToken);
      if (result.status !== "completed") {
        setError(t("transfer.previewChanged"));
        return;
      }
      setNotice(t("operationHistory.undoSuccess"));
      setStep("list");
      setDetail(null);
      setUndoPreview(null);
      await loadList();
      onChanged?.();
      window.dispatchEvent(new CustomEvent("kw:map-operation-undone", {
        detail: {
          operationId: undoOperationId,
          sourceMapId: currentOperation?.operation.source_map_id ?? null,
          targetMapId: currentOperation?.operation.target_map_id ?? null,
        },
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }, [undoOperationId, undoToken, userId, loadList, onChanged, t]);

  if (!open) return null;

  const typeLabel = (type: MapOperationType): string =>
    t(`operationHistory.${TYPE_KEY[type] ?? "typeCopy"}`);
  const statusLabel = (status: string): string =>
    t(`operationHistory.${STATUS_KEY[status] ?? "statusPrepared"}`);

  return (
    <div
      data-testid="op-history"
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0,0,0,0.25)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 1100,
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          width: 440,
          maxWidth: "94vw",
          maxHeight: "82vh",
          overflow: "auto",
          background: "#fff",
          borderRadius: 8,
          boxShadow: "0 8px 30px rgba(0,0,0,0.2)",
          padding: 16,
          fontSize: 13,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", marginBottom: 12 }}>
          <strong style={{ flex: 1, fontSize: 15 }}>
            {step === "list" ? t("operationHistory.title") : t("operationHistory.detailTitle")}
          </strong>
          <button type="button" onClick={onClose} aria-label={t("common.close")} style={{ border: "none", background: "none", fontSize: 18, cursor: "pointer" }}>
            ×
          </button>
        </div>

        {notice && (
          <div style={{ color: "#2e7d32", marginBottom: 8 }} data-testid="op-history-notice">
            {notice}
          </div>
        )}
        {error && (
          <div style={{ color: "#c62828", marginBottom: 8, whiteSpace: "pre-line" }} data-testid="op-history-error">
            {error}
          </div>
        )}
        {busy && <div style={{ color: "#999", marginBottom: 8 }}>{t("operationHistory.loading")}</div>}

        {step === "list" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {items.length === 0 && !busy && (
              <div data-testid="op-history-empty" style={{ color: "#999" }}>
                {t("operationHistory.empty")}
              </div>
            )}
            {items.map((view) => (
              <button
                key={view.operation.operation_id}
                type="button"
                data-testid="op-history-item"
                onClick={() => void openDetail(view.operation.operation_id)}
                style={{
                  textAlign: "left",
                  border: "1px solid #eee",
                  borderRadius: 6,
                  background: "#fff",
                  padding: "6px 8px",
                  cursor: "pointer",
                  fontSize: 12,
                }}
              >
                <div>
                  <strong>{typeLabel(view.operation.type)}</strong>
                  {" · "}
                  <span style={{ color: "#666" }}>{statusLabel(view.operation.status)}</span>
                </div>
                <div style={{ color: "#333", marginTop: 2 }}>
                  {view.operation.summary ?? view.operation.operation_id}
                </div>
                <div style={{ color: "#999", marginTop: 2 }}>{formatTime(view.operation.updated_at)}</div>
              </button>
            ))}
          </div>
        )}

        {step !== "list" && detail && (
          <div data-testid="op-detail">
            <div style={{ marginBottom: 6 }}>
              <strong>{typeLabel(detail.operation.type)}</strong>
              {" · "}
              <span style={{ color: "#666" }}>{statusLabel(detail.operation.status)}</span>
            </div>
            <div style={{ marginBottom: 6, color: "#333" }}>
              {t("operationHistory.routeLabel")}：
              {t("operationHistory.route", {
                source: detail.source_map_name ?? detail.operation.source_map_id ?? "-",
                target: detail.target_map_name ?? detail.operation.target_map_id ?? "-",
              })}
            </div>
            {detail.operation.summary && (
              <div style={{ marginBottom: 6, color: "#333" }}>
                {t("operationHistory.summaryLabel")}：{detail.operation.summary}
              </div>
            )}
            {detail.operation.objects.length > 0 && (
              <div style={{ marginBottom: 6, color: "#333" }}>
                {t("operationHistory.idMapLabel")}：
                <div style={{ marginTop: 4, fontSize: 12, color: "#666" }}>
                  {detail.operation.objects.slice(0, 10).map((o) => (
                    <div key={`${o.source_id}→${o.target_id}`}>
                      {o.source_id} → {o.target_id}
                    </div>
                  ))}
                  {detail.operation.objects.length > 10 && (
                    <div>{t("operationHistory.moreObjects", { count: detail.operation.objects.length - 10 })}</div>
                  )}
                </div>
              </div>
            )}
            <div style={{ marginBottom: 6, color: "#333", fontSize: 12 }}>
              {t("operationHistory.snapshotLabel")}：
              {detail.operation.source_snapshot?.status ?? "-"}
              {" / "}
              {detail.operation.target_snapshot?.status ?? "-"}
            </div>
            {detail.operation.error && (
              <div style={{ marginBottom: 6, color: "#c62828" }}>
                {t("operationHistory.errorLabel")}：{detail.operation.error}
              </div>
            )}

            {step === "undo-preview" && undoPreview && (
              <div
                data-testid="op-undo-preview"
                style={{
                  border: "1px solid #e0a000",
                  background: "#fff8e1",
                  borderRadius: 6,
                  padding: 8,
                  marginBottom: 8,
                }}
              >
                <div style={{ marginBottom: 4 }}>{undoPreview.summary}</div>
                {undoPreview.effects.map((effect, index) => (
                  <div key={index} style={{ fontSize: 12, color: "#555" }}>
                    {effect.label}
                    {typeof effect.count === "number" ? `（${effect.count}）` : ""}
                  </div>
                ))}
                {undoPreview.warnings.map((warning, index) => (
                  <div key={index} style={{ fontSize: 12, color: "#e65100" }}>
                    {warning}
                  </div>
                ))}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
              <button
                type="button"
                onClick={() => {
                  setStep("list");
                  setDetail(null);
                  setUndoPreview(null);
                }}
                style={{ padding: "6px 14px", border: "1px solid #ddd", borderRadius: 4, background: "#fff", cursor: "pointer", fontSize: 13 }}
              >
                {t("operationHistory.back")}
              </button>
              {step === "detail" && canUndo(detail) && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void startUndoPreview()}
                  data-testid="op-preview-undo"
                  style={{ padding: "6px 14px", border: "1px solid #4a90d9", borderRadius: 4, background: "#fff", color: "#4a90d9", cursor: "pointer", fontSize: 13 }}
                >
                  {t("operationHistory.previewUndo")}
                </button>
              )}
              {step === "undo-preview" && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void confirmUndo()}
                  data-testid="op-confirm-undo"
                  style={{ padding: "6px 14px", border: "none", borderRadius: 4, background: "#4a90d9", color: "#fff", cursor: "pointer", fontSize: 13, fontWeight: 600 }}
                >
                  {t("operationHistory.confirmUndo")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
