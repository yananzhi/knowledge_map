import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  apiGetMapRevision,
  apiGetTrash,
  apiRestoreNode,
  type TrashEntryView,
} from "../../services/api/index.js";
import { getUserId } from "../../services/config.js";

export interface TrashLauncherProps {
  readonly onRestored?: () => void;
}

/**
 * Minimal in-app recycle bin: lists trashed nodes, lets the user restore one
 * with an expected revision, then refreshes the map. Shared by desktop and
 * mobile layouts through SharedOverlays.
 */
export function TrashLauncher({ onRestored }: TrashLauncherProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [entries, setEntries] = useState<TrashEntryView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [restoringId, setRestoringId] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await apiGetTrash(getUserId());
      setEntries(result.entries);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  const handleRestore = async (nodeId: string) => {
    setRestoringId(nodeId);
    setError("");
    try {
      const userId = getUserId();
      const revision = await apiGetMapRevision(userId);
      const result = await apiRestoreNode(userId, nodeId, revision);
      if (!result.restored) throw new Error(t("trash.restoreFailed", "恢复失败"));
      await load();
      onRestored?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRestoringId(null);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid="trash-open"
        aria-label={t("trash.open", "回收站")}
        title={t("trash.open", "回收站")}
        onClick={() => setOpen(true)}
        style={{
          position: "fixed",
          left: 56,
          bottom: 72,
          zIndex: 60,
          width: 36,
          height: 36,
          borderRadius: "50%",
          border: "1px solid #d0d0d0",
          background: "#fff",
          cursor: "pointer",
          fontSize: 16,
        }}
      >
        🗑
      </button>
      {open && (
        <div
          role="dialog"
          aria-label={t("trash.title", "回收站")}
          data-testid="trash-panel"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: 210,
            background: "rgba(0,0,0,0.35)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
        >
          <div
            style={{
              width: "min(480px, 100%)",
              maxHeight: "70vh",
              overflow: "auto",
              background: "#fff",
              borderRadius: 8,
              padding: 16,
              boxShadow: "0 8px 24px rgba(0,0,0,0.2)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
              <strong>{t("trash.title", "回收站")}</strong>
              <button type="button" data-testid="trash-close" onClick={() => setOpen(false)}>
                {t("common.close", "关闭")}
              </button>
            </div>
            {error && (
              <div role="alert" data-testid="trash-error" style={{ color: "#c62828", marginBottom: 8 }}>
                {error}
              </div>
            )}
            {loading && !entries ? (
              <div>{t("trash.loading", "加载中…")}</div>
            ) : entries && entries.length === 0 ? (
              <div data-testid="trash-empty">{t("trash.empty", "回收站为空")}</div>
            ) : (
              <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
                {(entries ?? []).map((entry) => (
                  <li
                    key={entry.id}
                    data-testid={`trash-entry-${entry.id}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      padding: "8px 0",
                      borderBottom: "1px solid #eee",
                    }}
                  >
                    <span>
                      <span>{entry.label}</span>
                      <span style={{ color: "#888", fontSize: 12, marginLeft: 8 }}>{entry.id}</span>
                    </span>
                    <button
                      type="button"
                      data-testid={`trash-restore-${entry.id}`}
                      disabled={restoringId !== null}
                      onClick={() => void handleRestore(entry.id)}
                    >
                      {restoringId === entry.id
                        ? t("trash.restoring", "恢复中…")
                        : t("trash.restore", "恢复")}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </>
  );
}
