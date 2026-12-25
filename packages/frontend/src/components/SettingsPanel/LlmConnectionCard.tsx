import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { LlmModel } from "@knowledge-world/shared";
import type { PublicLlmConnection } from "../../services/api/llm-connections.js";
import { ModelAction, ModelIcon } from "../ModelIcon.js";

export function LlmConnectionCard({ source, active, busy, menuOpen, onMenuToggle, onMenuClose, edit, add, copy, toggleDefault, download, remove,
  setDefaultModel, testModel, editModel, copyParams, removeModel, testResult }: {
  source: PublicLlmConnection; active: boolean; busy: boolean;
  menuOpen: boolean; onMenuToggle: () => void; onMenuClose: () => void;
  edit: () => void; add: () => void; copy: () => void; toggleDefault: () => void; download: () => void; remove: () => void;
  setDefaultModel: (model: string) => void; testModel: (model: string) => void;
  editModel: (model: LlmModel) => void; copyParams: (model: LlmModel) => void; removeModel: (model: LlmModel) => void;
  testResult?: (model: string) => string | undefined;
}) {
  const { t } = useTranslation();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onMenuClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      onMenuClose();
      triggerRef.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen, onMenuClose]);
  const label = (key: string) => t(`settings.connections.${key}`);
  const action = (run: () => void) => () => {
    onMenuClose();
    run();
  };
  return <article className="kw-connection-card" data-active={active}>
    <header className="kw-connection-heading">
      <span className="kw-connection-symbol"><ModelIcon name="server" size={20} /></span>
      <div className="kw-connection-identity"><strong>{source.name}</strong><small title={source.base_url}>{source.base_url}</small></div>
      {active && <span className="kw-default-tag"><ModelIcon name="check" size={12} />{label("globalDefault")}</span>}
    </header>
    <div className="kw-connection-models">
      {source.models.map(row => {
        const isDefault = row.model === source.default_model;
        const status = testResult?.(row.model);
        return <div className="kw-connection-model-row" data-default={isDefault} key={row.model}>
          <div className="kw-connection-model-identity">
            <ModelIcon name="chip" size={14} />
            <span title={row.model}>{row.model}</span>
            {isDefault && <span className="kw-model-default-tag">{label("defaultBadge")}</span>}
          </div>
          <div className="kw-llm-actions kw-model-row-actions">
            <ModelAction compact icon="star" label={label(isDefault ? "defaultModel" : "setDefaultModel")}
              disabled={busy || isDefault} onClick={() => setDefaultModel(row.model)} />
            <ModelAction compact icon="pulse" label={label("test")} onClick={() => testModel(row.model)} />
            <ModelAction compact icon="sliders" label={label("parameters")} onClick={() => editModel(row)} />
            <ModelAction compact icon="copy" label={label("copyParams")} onClick={() => copyParams(row)} />
            <ModelAction compact icon="trash" className="danger" label={label("remove")}
              disabled={busy || source.models.length <= 1} onClick={() => removeModel(row)} />
          </div>
          {status && <small role="status">{status}</small>}
        </div>;
      })}
    </div>
    <footer className="kw-connection-tools">
      <ModelAction icon="plus" label={label("addModel")} onClick={add} />
      <div className="kw-llm-actions">
        <ModelAction compact icon="edit" label={t("settings.edit")} onClick={edit} />
        <ModelAction compact icon="copy" label={label("copyConnection")} onClick={copy} />
        <div className="kw-connection-more" ref={menuRef}>
          <button ref={triggerRef} type="button" className="kw-connection-more-trigger" aria-label={label("more")} title={label("more")}
            aria-haspopup="menu" aria-expanded={menuOpen} onClick={onMenuToggle}><ModelIcon name="more" /></button>
          {menuOpen && <div className="kw-connection-options" role="menu">
            <ModelAction role="menuitem" icon="star" label={label(active ? "clearGlobal" : "setGlobal")} disabled={busy} onClick={action(toggleDefault)} />
            <ModelAction role="menuitem" icon="download" label={label("export")} onClick={action(download)} />
            <ModelAction role="menuitem" icon="trash" className="danger" label={t("settings.delete")} disabled={busy} onClick={action(remove)} />
          </div>}
        </div>
      </div>
    </footer>
  </article>;
}
