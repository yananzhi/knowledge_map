import { useTranslation } from "react-i18next";
import type { ShareExportPreview } from "@knowledge-world/shared";

export interface ExportPreviewDialogProps {
  readonly open: boolean;
  readonly preview: ShareExportPreview | null;
  readonly exporting?: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

/**
 * Read-only export confirmation. The numbers and digest come from the same
 * resolved package as the download; the hook sends the digest back on confirm.
 */
export function ExportPreviewDialog({
  open,
  preview,
  exporting = false,
  onCancel,
  onConfirm,
}: ExportPreviewDialogProps) {
  const { t } = useTranslation();
  if (!open || !preview) return null;
  const unresolved = preview.missing_note_assets + preview.external_note_images;

  return (
    <div
      data-testid="export-preview-overlay"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1150,
        background: "rgba(0,0,0,0.35)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !exporting) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="export-preview-title"
        data-testid="export-preview-dialog"
        style={{
          width: "min(460px, calc(100vw - 32px))",
          maxHeight: "calc(100vh - 48px)",
          overflow: "auto",
          borderRadius: 10,
          background: "#fff",
          padding: 18,
          boxShadow: "0 12px 36px rgba(0,0,0,0.2)",
        }}
      >
        <h2 id="export-preview-title" style={{ margin: "0 0 8px", fontSize: 16 }}>
          {t("exportDialog.title")}
        </h2>
        <p style={{ margin: "0 0 12px", fontSize: 12, color: "#5b7083" }}>
          {t("exportDialog.savedOnly")}
        </p>
        <dl
          style={{
            display: "grid",
            gridTemplateColumns: "1fr auto",
            gap: "6px 16px",
            margin: 0,
            fontSize: 13,
          }}
        >
          <dt>{t("exportDialog.nodes")}</dt><dd>{preview.node_count}</dd>
          <dt>{t("exportDialog.html")}</dt><dd>{preview.html_count}</dd>
          <dt>{t("exportDialog.notes")}</dt><dd>{preview.note_count}</dd>
          <dt>{t("exportDialog.assets")}</dt><dd>{preview.note_asset_count}</dd>
          <dt>{t("exportDialog.missing")}</dt><dd>{preview.missing_note_assets}</dd>
          <dt>{t("exportDialog.external")}</dt><dd>{preview.external_note_images}</dd>
          <dt>{t("exportDialog.entries")}</dt><dd>{preview.entry_count}</dd>
          <dt>{t("exportDialog.bytes")}</dt><dd>{preview.total_bytes}</dd>
        </dl>
        {unresolved > 0 && (
          <div
            data-testid="export-preview-unresolved"
            style={{
              marginTop: 12,
              padding: "8px 10px",
              borderRadius: 6,
              background: "#fff8e6",
              color: "#7a5a18",
              fontSize: 12,
            }}
          >
            {t("exportDialog.unresolvedWarning", {
              missing: preview.missing_note_assets,
              external: preview.external_note_images,
            })}
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 16 }}>
          <button
            type="button"
            data-testid="export-preview-cancel"
            onClick={onCancel}
            disabled={exporting}
            style={{ padding: "5px 12px", borderRadius: 6, border: "1px solid #d0dbe6", background: "#fff" }}
          >
            {t("exportDialog.cancel")}
          </button>
          <button
            type="button"
            data-testid="export-preview-confirm"
            onClick={onConfirm}
            disabled={exporting}
            style={{ padding: "5px 12px", borderRadius: 6, border: "none", background: "#2f6f9f", color: "#fff" }}
          >
            {exporting ? t("exportDialog.exporting") : t("exportDialog.confirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
