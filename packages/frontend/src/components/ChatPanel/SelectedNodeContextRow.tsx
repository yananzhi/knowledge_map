import type { KnowledgeNode } from "@knowledge-world/shared";
import { useTranslation } from "react-i18next";

export interface SelectedNodeContextRowProps {
  selectedNode?: Pick<KnowledgeNode, "id" | "label"> | null;
  onClear?: () => void;
}

export function SelectedNodeIcon() {
  return (
    <svg className="kw-ctx-ic" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="8" y="3" width="8" height="6" rx="1" />
      <path d="M12 9v5M5 17v-3h14v3" />
      <rect x="2" y="17" width="6" height="4" rx="1" />
      <rect x="16" y="17" width="6" height="4" rx="1" />
    </svg>
  );
}

/** Reflects the actual map selection; content slots may point to the same node. */
export function SelectedNodeContextRow({ selectedNode, onClear }: SelectedNodeContextRowProps) {
  const { t } = useTranslation();
  const label = t("chat.currentContext.node");
  return (
    <div className={`kw-ctx-row${selectedNode ? "" : " is-empty"}`} data-testid="current-context-row-node">
      <div
        className="kw-ctx-main kw-ctx-node-main"
        title={selectedNode ? `${selectedNode.label} (${selectedNode.id})` : t("chat.currentContext.nodeHint")}
      >
        <span className="kw-ctx-icon"><SelectedNodeIcon /></span>
        <span className="kw-ctx-label">{label}：</span>
        <span className={`kw-ctx-value${selectedNode ? "" : " empty"}`}>{selectedNode?.label ?? t("chat.currentContext.empty")}</span>
      </div>
      {selectedNode && onClear && (
        <button
          type="button"
          className="kw-ctx-clear"
          data-testid="current-context-clear-node"
          aria-label={t("chat.currentContext.clearAria", { label })}
          title={t("chat.currentContext.clearAria", { label })}
          onClick={onClear}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
            <path d="M6 6l12 12M18 6 6 18" />
          </svg>
        </button>
      )}
    </div>
  );
}
