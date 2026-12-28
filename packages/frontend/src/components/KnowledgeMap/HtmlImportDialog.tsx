import { useState } from "react";
import { useTranslation } from "react-i18next";
import { localizePageAssetUrls, PAGE_ASSET_PREFIX } from "@knowledge-world/shared";
import { getDefaultBaseUrl } from "../../services/api/index.js";

/**
 * 收集 HTML 中相对路径的外部资源引用（导入后会 404 的资源）。
 * 只扫 src/href 属性中的相对路径；跳过 http(s)://、//、data:、#、javascript: 等。
 */
export function scanExternalRefs(html: string): string[] {
  const seen = new Set<string>();
  const re = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1].trim();
    if (!raw) continue;
    const lower = raw.toLowerCase();
    if (
      lower.startsWith("http://") ||
      lower.startsWith("https://") ||
      lower.startsWith("//") ||
      lower.startsWith("data:") ||
      lower.startsWith("blob:") ||
      lower.startsWith("#") ||
      lower.startsWith("javascript:") ||
      lower.startsWith("mailto:") ||
      lower.startsWith("tel:") ||
      lower.startsWith("/api/page-assets/")
    ) {
      continue;
    }
    seen.add(raw);
  }
  return [...seen];
}

export interface HtmlImportDialogProps {
  open: boolean;
  nodeLabel: string;
  fileName: string;
  fileSize: number;
  content: string;
  onClose: () => void;
  onConfirm: () => Promise<void>;
}

export function HtmlImportDialog({
  open,
  nodeLabel,
  fileName,
  fileSize,
  content,
  onClose,
  onConfirm,
}: HtmlImportDialogProps) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!open) return null;

  const previewContent = localizePageAssetUrls(content, `${getDefaultBaseUrl()}${PAGE_ASSET_PREFIX}`);
  const refs = scanExternalRefs(previewContent);
  const kb = (fileSize / 1024).toFixed(1);

  const handleConfirm = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
    // 成功时保持 busy（进度条持续）直到父组件关闭对话框，避免闪烁
  };

  return (
    <div
      data-testid="html-import-dialog"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        background: "rgba(0,0,0,0.45)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
      }}
      onClick={onClose}
    >
      <div
        style={{
          background: "#fff",
          borderRadius: 10,
          width: "min(720px, 96vw)",
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 8px 32px rgba(0,0,0,0.22)",
        }}
        onClick={(e) => e.stopPropagation()}
      >
        <style>{`@keyframes htmlImportProgress { 0% { transform: translateX(-100%); } 50% { transform: translateX(120%); } 100% { transform: translateX(250%); } } @keyframes htmlImportSpin { to { transform: rotate(360deg); } }`}</style>
        <div style={{ padding: "14px 18px 10px", borderBottom: "1px solid #eee" }}>
          <div style={{ fontSize: 15, fontWeight: 700, color: "#222" }}>
            {t("map.importHtmlTitle", { label: nodeLabel })}
          </div>
          <div style={{ marginTop: 4, fontSize: 12, color: "#888" }}>
            {fileName} · {kb} KB
          </div>
        </div>
        {busy && (
          <div
            data-testid="html-import-progress"
            style={{ height: 3, background: "#e3f2fd", overflow: "hidden", flexShrink: 0 }}
          >
            <div
              style={{
                height: "100%",
                width: "40%",
                background: "#1976d2",
                animation: "htmlImportProgress 1s ease-in-out infinite",
              }}
            />
          </div>
        )}

        <div style={{ padding: "10px 18px", overflowY: "auto", flex: 1, minHeight: 0 }}>
          {refs.length > 0 && (
            <div
              data-testid="html-import-warnings"
              style={{
                marginBottom: 10,
                padding: "8px 10px",
                borderRadius: 6,
                background: "#fff8e1",
                border: "1px solid #ffe082",
                fontSize: 12,
                color: "#6d4c00",
                lineHeight: 1.6,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("map.importHtmlWarningTitle")}</div>
              <div style={{ marginBottom: 4 }}>{t("map.importHtmlWarningHint")}</div>
              <ul style={{ margin: 0, paddingLeft: 16 }}>
                {refs.map((r) => (
                  <li key={r} style={{ wordBreak: "break-all" }}>{r}</li>
                ))}
              </ul>
            </div>
          )}

          <div style={{ fontSize: 12, color: "#666", marginBottom: 6 }}>{t("map.importHtmlPreview")}</div>
          <iframe
            title="import preview"
            data-testid="html-import-preview"
            sandbox="allow-scripts"
            srcDoc={previewContent}
            style={{
              width: "100%",
              height: 360,
              border: "1px solid #ddd",
              borderRadius: 6,
              background: "#fff",
            }}
          />

          {error && (
            <div style={{ marginTop: 10, fontSize: 12, color: "#c62828", fontWeight: 600 }}>
              {error}
            </div>
          )}
        </div>

        <div
          style={{
            padding: "10px 18px",
            borderTop: "1px solid #eee",
            display: "flex",
            justifyContent: "flex-end",
            gap: 8,
          }}
        >
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            style={{
              padding: "7px 14px",
              borderRadius: 6,
              border: "1px solid #ddd",
              background: "#fff",
              color: "#333",
              cursor: busy ? "not-allowed" : "pointer",
              fontSize: 13,
            }}
          >
            {t("common.cancel")}
          </button>
          <button
            type="button"
            onClick={handleConfirm}
            disabled={busy}
            data-testid="html-import-confirm"
            style={{
              padding: "7px 14px",
              borderRadius: 6,
              border: "none",
              background: busy ? "#90caf9" : "#1976d2",
              color: "#fff",
              cursor: busy ? "not-allowed" : "pointer",
              fontSize: 13,
              fontWeight: 600,
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
            }}
          >
            {busy && (
              <span
                data-testid="html-import-spinner"
                style={{
                  display: "inline-block",
                  width: 12,
                  height: 12,
                  border: "2px solid rgba(255,255,255,0.4)",
                  borderTopColor: "#fff",
                  borderRadius: "50%",
                  animation: "htmlImportSpin 0.7s linear infinite",
                }}
              />
            )}
            {busy ? t("map.importHtmlUploading") : t("map.importHtmlConfirm")}
          </button>
        </div>
      </div>
    </div>
  );
}
