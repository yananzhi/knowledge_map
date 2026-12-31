import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ModelIcon, type ModelIconName } from "../ModelIcon.js";

interface DialogProps {
  title: string;
  children: ReactNode;
  onClose: () => void;
  workspace?: boolean;
  busy?: boolean;
  icon?: ModelIconName;
  issue?: string;
  footer?: ReactNode;
  submitLabel?: string;
  disabled?: boolean;
  onSubmit?: () => void;
}

export function LlmDialog({ title, children, onClose, workspace, busy, icon, issue, footer, submitLabel, disabled, onSubmit }: DialogProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    dialog.querySelector<HTMLElement>("[data-focus]")?.focus({ preventScroll: true });
    return () => dialog.close?.();
  }, []);
  return <dialog ref={ref} aria-label={title} className={workspace ? "kw-llm-workspace" : "kw-llm-dialog"}
    onKeyDown={event => event.stopPropagation()}
    onCancel={event => { event.preventDefault(); if (!busy) onClose(); }}>
    <form onSubmit={event => { event.preventDefault(); if (!busy && !disabled) onSubmit?.(); }}>
      <header className="llm-dialog-header">
        {icon && <span className="llm-symbol"><ModelIcon name={icon} size={20} /></span>}
        <strong>{title}</strong>
        <button type="button" className="llm-flat is-compact" aria-label={t("common.close")} disabled={busy} onClick={onClose}>×</button>
      </header>
      <div className="llm-body">{children}</div>
      {issue && <div role="alert">{issue}</div>}
      {!workspace && <footer>
        {footer}
        <button type="button" disabled={busy} onClick={onClose}>{t("common.cancel")}</button>
        {onSubmit && <button className="kw-primary" disabled={busy || disabled}>{submitLabel ?? t("common.save")}</button>}
      </footer>}
    </form>
  </dialog>;
}
