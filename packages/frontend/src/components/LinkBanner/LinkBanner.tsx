import { useTranslation } from "react-i18next";
import type { LinkInfo } from "../../services/api/index.js";

interface LinkBannerProps {
  linkInfo: LinkInfo;
  onJump: (targetId: string) => void;
}

/** V15：软链接页签顶部的只读横幅（说明来源 + 跳转原文）。桌面/移动共用。 */
export function LinkBanner({ linkInfo, onJump }: LinkBannerProps) {
  const { t } = useTranslation();
  return (
    <div
      data-testid="link-banner"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "6px 12px",
        background: "#f0f4ff",
        borderBottom: "1px solid #d6e0ff",
        fontSize: 13,
        color: "#33415c",
      }}
    >
      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        🔗 {t("map.linkBanner", { label: linkInfo.linkLabel, target: linkInfo.targetLabel })}
      </span>
      <button
        data-testid="link-banner-jump"
        onClick={() => onJump(linkInfo.targetId)}
        style={{
          flexShrink: 0,
          padding: "4px 12px",
          border: "1px solid #4a90d9",
          borderRadius: 4,
          background: "#fff",
          color: "#4a90d9",
          cursor: "pointer",
          fontSize: 13,
        }}
      >
        {t("map.linkBannerJump")}
      </button>
    </div>
  );
}
