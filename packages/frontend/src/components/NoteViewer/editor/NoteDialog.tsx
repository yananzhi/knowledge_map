import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";

interface NoteDialogProps {
  readonly title: string;
  readonly className?: string;
  readonly initialFocus?: RefObject<HTMLElement | null>;
  readonly children: ReactNode;
  readonly onClose: () => void;
}

export function NoteDialog({ title, className = "", initialFocus, children, onClose }: NoteDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useTranslation();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    initialFocus?.current?.focus({ preventScroll: true });
    return () => dialog?.close();
  }, [initialFocus]);
  return (
    <dialog className={`note-tool-dialog ${className}`} ref={ref} aria-label={title}
      onCancel={onClose} onKeyDown={(event) => event.stopPropagation()}>
      <header>
        <strong>{title}</strong>
        <button type="button" aria-label={t("noteEditor.helpClose")} onClick={onClose}>×</button>
      </header>
      {children}
    </dialog>
  );
}
