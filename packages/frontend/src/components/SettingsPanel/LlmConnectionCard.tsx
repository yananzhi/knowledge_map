import { useTranslation } from "react-i18next";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import { ModelAction, ModelIcon } from "../ModelIcon.js";

export function LlmConnectionCard({ source, active, busy, edit, add, copy, toggleDefault, download, remove }: {
  source: PublicLlmConnection; active: boolean; busy: boolean;
  edit: () => void; add: () => void; copy: () => void; toggleDefault: () => void; download: () => void; remove: () => void;
}) {
  const { t } = useTranslation();
  const label = (key: string) => t(`settings.connections.${key}`);
  return <article className="kw-connection-card" data-active={active}>
    <header className="kw-connection-heading">
      <span className="kw-connection-symbol"><ModelIcon name="server" size={20} /></span>
      <div className="kw-connection-identity"><strong>{source.name}</strong><small title={source.base_url}>{source.base_url}</small></div>
      {active && <span className="kw-default-tag"><ModelIcon name="check" size={12} />{label("globalDefault")}</span>}
    </header>
    <div className="kw-connection-model"><ModelIcon name="chip" /><span title={source.default_model}>{source.default_model}</span>
      <small>{source.models.length} {label("models")}</small></div>
    <footer className="kw-connection-tools">
      <ModelAction icon="plus" label={label("addModel")} onClick={add} />
      <div className="kw-llm-actions">
        <ModelAction compact icon="edit" label={t("settings.edit")} onClick={edit} />
        <ModelAction compact icon="copy" label={label("copyConnection")} onClick={copy} />
        <details className="kw-connection-more"><summary aria-label={label("more")} title={label("more")}><ModelIcon name="more" /></summary>
          <div className="kw-connection-options">
            <ModelAction icon="star" label={label(active ? "clearGlobal" : "setGlobal")} disabled={busy} onClick={toggleDefault} />
            <ModelAction icon="download" label={label("export")} onClick={download} />
            <ModelAction icon="trash" className="danger" label={t("settings.delete")} disabled={busy} onClick={remove} />
          </div>
        </details>
      </div>
    </footer>
  </article>;
}
