import { useEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

interface NoteDialogProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly onClose: () => void;
}

export function NoteDialog({ title, children, onClose }: NoteDialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useTranslation();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog className="note-tool-dialog" ref={ref} aria-label={title}
      onCancel={onClose} onKeyDown={(event) => event.stopPropagation()}>
      <header>
        <strong>{title}</strong>
        <button type="button" aria-label={t("noteEditor.helpClose")} onClick={onClose}>×</button>
      </header>
      {children}
    </dialog>
  );
}
