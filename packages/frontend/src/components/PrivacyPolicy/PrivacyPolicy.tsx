import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import { useTranslation } from "react-i18next";
import { useIsMobile } from "../../contexts/DeviceContext.js";
import { EULA_ZH_CN, PRIVACY_ZH_CN } from "./legal-zh-CN";
import { EULA_ZH_TW, PRIVACY_ZH_TW } from "./legal-zh-TW";
import { EULA_EN_US, PRIVACY_EN_US } from "./legal-en-US";

export type PolicyType = "privacy" | "eula";

interface PrivacyPolicyProps {
  open: boolean;
  onClose: () => void;
  /** Which document to display */
  type: PolicyType;
}

export function PrivacyPolicy({ open, onClose, type }: PrivacyPolicyProps) {
  const { t, i18n } = useTranslation();
  const isMobile = useIsMobile();

  if (!open) return null;

  const title = type === "privacy" ? t("legal.privacyPolicy") : t("legal.eula");
  let content: string;
  if (i18n.language === "zh-TW") {
    content = type === "privacy" ? PRIVACY_ZH_TW : EULA_ZH_TW;
  } else if (i18n.language === "en-US") {
    content = type === "privacy" ? PRIVACY_EN_US : EULA_EN_US;
  } else {
    content = type === "privacy" ? PRIVACY_ZH_CN : EULA_ZH_CN;
  }

  return (
    <>
      {/* Backdrop */}
      <div
        onClick={onClose}
        style={{
          position: "fixed",
          inset: 0,
          backgroundColor: "rgba(0,0,0,0.3)",
          zIndex: 200,
        }}
      />
      {/* Modal */}
      <div
        style={{
          position: "fixed",
          top: isMobile ? 0 : "50%",
          left: isMobile ? 0 : "50%",
          transform: isMobile ? undefined : "translate(-50%, -50%)",
          width: isMobile ? "100%" : 600,
          height: isMobile ? "100%" : "80vh",
          maxHeight: isMobile ? undefined : "80vh",
          backgroundColor: "#fff",
          borderRadius: isMobile ? 0 : 8,
          boxShadow: isMobile ? "none" : "0 4px 24px rgba(0,0,0,0.2)",
          zIndex: 201,
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "12px 16px",
            borderBottom: "1px solid #e0e0e0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: 16, fontWeight: 600 }}>{title}</span>
          <button
            onClick={onClose}
            aria-label={t("common.close")}
            style={{
              border: "none",
              background: "transparent",
              fontSize: 20,
              cursor: "pointer",
              color: "#999",
              lineHeight: 1,
            }}
          >
            &times;
          </button>
        </div>
        {/* Content */}
        <div
          className="policy-markdown"
          style={{
            flex: 1,
            overflow: "auto",
            padding: isMobile ? "16px 20px" : "20px 24px",
            fontSize: 15,
            lineHeight: 2,
            color: "#333",
            fontFamily: "system-ui, -apple-system, sans-serif",
          }}
        >
          <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]}>
            {content}
          </ReactMarkdown>
        </div>
      </div>
    </>
  );
}
