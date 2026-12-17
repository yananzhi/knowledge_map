import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import type { KnowledgeNode, MapOperationPreview, MapSummary } from "@knowledge-world/shared";
import { getUserId } from "../../services/config.js";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { useMapsOptional } from "../../contexts/MapContext.js";
import {
  apiCancelOperation,
  apiConfirmOperation,
  apiGetMapExplicit,
  apiListMaps,
  apiPreviewOperation,
} from "../../services/api/index.js";

interface ParentOption {
  id: string;
  label: string;
  depth: number;
}

export interface TransferModalProps {
  open: boolean;
  /** 源节点（多选时收敛为闭合子树根，由后端处理）。 */
  nodeIds: string[];
  sourceMapId?: string | null;
  /**
   * P2-2a 跨图粘贴初值：cut→move、copy→copy；目标默认当前图。
   * 缺席时保持原行为（copy + 首个可用目标）。
   */
  initialMode?: "copy" | "move";
  initialTargetMapId?: string | null;
  onClose: () => void;
  onComplete?: (operationId: string) => void;
}

type TransferMode = "copy" | "move";

function buildParentOptions(
  nodes: Record<string, KnowledgeNode & { has_html?: boolean }>,
): ParentOption[] {
  const options: ParentOption[] = [];
  const visited = new Set<string>();
  const walk = (id: string, depth: number): void => {
    if (visited.has(id)) return;
    visited.add(id);
    const node = nodes[id];
    if (!node) return;
    options.push({ id, label: node.label, depth });
    for (const childId of node.children) walk(childId, depth + 1);
  };
  for (const id of Object.keys(nodes)) {
    if (nodes[id] && !nodes[id].parent) walk(id, 0);
  }
  return options;
}

export function TransferModal({
  open,
  nodeIds,
  sourceMapId,
  initialMode,
  initialTargetMapId,
  onClose,
  onComplete,
}: TransferModalProps) {
  const { t } = useTranslation();
  const isMobile = useIsMobile();
  const mapsCtx = useMapsOptional();
  const userId = mapsCtx?.userId ?? getUserId();
  const effectiveSourceMapId = sourceMapId ?? mapsCtx?.currentMapId ?? null;

  const [mode, setMode] = useState<TransferMode>("copy");
  const [maps, setMaps] = useState<MapSummary[]>([]);
  const [targetMapId, setTargetMapId] = useState<string | null>(null);
  const [parentOptions, setParentOptions] = useState<ParentOption[]>([]);
  const [parentId, setParentId] = useState("root");
  const [preview, setPreview] = useState<MapOperationPreview | null>(null);
  const [operationId, setOperationId] = useState<string | null>(null);
  const [previewToken, setPreviewToken] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** P2-3b：预览刷新中标记（换模式/目标/父节点后新预览到达前，旧预览置灰+提示）。 */
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = useCallback(() => {
    setPreview(null);
    setOperationId(null);
    setPreviewToken(null);
    setError(null);
    setBusy(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    if (!open) {
      reset();
      return;
    }
    setMode(initialMode ?? "copy");
    let cancelled = false;
    void apiListMaps(userId)
      .then((catalog) => {
        if (cancelled) return;
        const active = catalog.maps.filter(
          (map) => map.status === "active" && map.id !== effectiveSourceMapId,
        );
        setMaps(active);
        // 跨图粘贴默认落当前图（仍在列表内才用，否则回退首个可用目标）。
        // 有明确初值时强制覆盖（防复用上次弹窗残留的目标）；无初值沿用旧行为。
        const preferred =
          initialTargetMapId && active.some((map) => map.id === initialTargetMapId)
            ? initialTargetMapId
            : null;
        if (preferred) {
          setTargetMapId(preferred);
        } else {
          setTargetMapId((current) => current ?? active[0]?.id ?? null);
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, userId, effectiveSourceMapId, initialMode, initialTargetMapId, reset]);

  useEffect(() => {
    if (!open || !targetMapId) return;
    let cancelled = false;
    void apiGetMapExplicit(userId, targetMapId)
      .then((data) => {
        if (cancelled) return;
        setParentOptions(buildParentOptions(data.nodes));
        setParentId("root");
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [open, userId, targetMapId]);

  // nodeIds 常由父组件以内联数组字面量传入，引用每次渲染都变。
  // 用内容派生的稳定 key 作为依赖，避免内容不变的重渲染反复创建预览操作记录。
  const nodeIdsKey = nodeIds.join("\u0000");
  const roots = useMemo(
    () => (nodeIdsKey === "" ? [] : nodeIdsKey.split("\u0000")),
    [nodeIdsKey],
  );

  const canPreview = useMemo(
    () =>
      open &&
      Boolean(effectiveSourceMapId) &&
      Boolean(targetMapId) &&
      roots.length > 0,
    [open, effectiveSourceMapId, targetMapId, roots],
  );

  useEffect(() => {
    if (!canPreview || !targetMapId || !effectiveSourceMapId) return;
    let cancelled = false;
    setRefreshing(true);
    const timer = setTimeout(() => {
      setBusy(true);
      void apiPreviewOperation(userId, {
        type: mode,
        source_map_id: effectiveSourceMapId,
        target_map_id: targetMapId,
        parent_id: parentId,
        input: { roots },
      })
        .then((result) => {
          if (cancelled) return;
          setPreview(result.preview);
          setOperationId(result.operation.operation_id);
          setPreviewToken(result.preview.preview_token);
          setError(null);
          setRefreshing(false);
        })
        .catch((err: unknown) => {
          if (cancelled) return;
          setPreview(null);
          setOperationId(null);
          setPreviewToken(null);
          setError(err instanceof Error ? err.message : String(err));
          setRefreshing(false);
        })
        .finally(() => {
          if (!cancelled) setBusy(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // busy 故意不进依赖：请求期间 setBusy(true) 若触发 effect cleanup，
    // 会把在途响应判为 cancelled，界面永久停在「处理中…」。
  }, [canPreview, targetMapId, effectiveSourceMapId, mode, parentId, roots, userId]);

  const handleConfirm = useCallback(async () => {
    if (!operationId || !previewToken) return;
    setBusy(true);
    setError(null);
    try {
      const result = await apiConfirmOperation(userId, operationId, previewToken);
      if (result.status !== "completed") {
        setError(t("transfer.previewChanged"));
        setBusy(false);
        return;
      }
      onComplete?.(operationId);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }, [operationId, previewToken, userId, t, onComplete, onClose]);

  const handleClose = useCallback(() => {
    if (operationId && previewToken) {
      void apiCancelOperation(userId, operationId, previewToken).catch(() => undefined);
    }
    onClose();
  }, [operationId, previewToken, userId, onClose]);

  if (!open) return null;

  const title = mode === "copy" ? t("transfer.titleCopy") : t("transfer.titleMove");

  return (
    <div
      style={{
        position: "fixed", inset: 0, zIndex: 1000,
        background: "rgba(0,0,0,0.35)", display: "flex",
        alignItems: isMobile ? "flex-end" : "center",
        justifyContent: "center",
      }}
      onClick={handleClose}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: isMobile ? "16px 16px 0 0" : 8,
          padding: 24,
          width: isMobile ? "100%" : 460,
          maxHeight: isMobile ? "90vh" : undefined,
          overflowY: isMobile ? "auto" : undefined,
          boxShadow: "0 4px 24px rgba(0,0,0,0.2)",
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <div style={{ fontSize: 16, fontWeight: 600, marginBottom: 12 }}>{title}</div>

        <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
          {(["copy", "move"] as const).map((value) => (
            <button
              key={value}
              type="button"
              onClick={() => setMode(value)}
              style={{
                padding: "5px 12px", fontSize: 13, borderRadius: 4, cursor: "pointer",
                border: mode === value ? "1px solid #1976d2" : "1px solid #ccc",
                background: mode === value ? "#e3f2fd" : "#fff",
              }}
            >
              {value === "copy" ? t("transfer.copy") : t("transfer.move")}
            </button>
          ))}
        </div>

        <label style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
          {t("transfer.targetMap")}
        </label>
        <select
          data-testid="transfer-target-map"
          value={targetMapId ?? ""}
          onChange={(event) => setTargetMapId(event.target.value || null)}
          style={{ width: "100%", padding: "6px 8px", fontSize: 13, marginBottom: 12 }}
        >
          {maps.length === 0 && <option value="">{t("transfer.noTarget")}</option>}
          {maps.map((map) => (
            <option key={map.id} value={map.id}>{map.name}</option>
          ))}
        </select>

        <label style={{ fontSize: 13, display: "block", marginBottom: 4 }}>
          {t("transfer.parent")}
        </label>
        <select
          data-testid="transfer-parent"
          value={parentId}
          onChange={(event) => setParentId(event.target.value)}
          style={{ width: "100%", padding: "6px 8px", fontSize: 13, marginBottom: 12 }}
        >
          <option value="root">{t("import.rootOption")}</option>
          {parentOptions.map((option) => (
            <option key={option.id} value={option.id}>
              {"  ".repeat(option.depth)}{option.label}
            </option>
          ))}
        </select>

        {error && (
          <div style={{
            fontSize: 13, color: "#d32f2f", background: "#ffebee",
            padding: "8px 12px", borderRadius: 4, marginBottom: 12,
          }} data-testid="transfer-error">
            {error}
          </div>
        )}

        {refreshing && (
          <div
            data-testid="transfer-refreshing"
            style={{ fontSize: 12, color: "#1976d2", marginBottom: 8 }}
          >
            {t("transfer.refreshing")}
          </div>
        )}

        {preview && (
          <div
            style={{ marginBottom: 12, opacity: refreshing ? 0.5 : 1 }}
            data-testid="transfer-preview"
          >
            <div style={{ fontSize: 13, marginBottom: 6 }}>{preview.summary}</div>
            {preview.effects.map((effect, index) => (
              <div key={`${effect.kind}-${index}`} style={{ fontSize: 12, color: "#555" }}>
                · {effect.label}
              </div>
            ))}
            {preview.warnings.map((warning) => (
              <div key={warning} style={{ fontSize: 12, color: "#e65100", marginTop: 4 }}>
                {warning}
              </div>
            ))}
          </div>
        )}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
          <button type="button" onClick={handleClose} style={{ padding: "6px 14px" }}>
            {t("transfer.cancel")}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={!preview || busy}
            style={{ padding: "6px 14px", background: "#1976d2", color: "#fff", border: "none", borderRadius: 4 }}
          >
            {busy ? t("transfer.busy") : mode === "copy" ? t("transfer.confirmCopy") : t("transfer.confirmMove")}
          </button>
        </div>
      </div>
    </div>
  );
}
