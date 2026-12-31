import katex from "katex";
import "katex/dist/katex.min.css";
import { useTranslation } from "react-i18next";

interface MathPreviewProps {
  readonly formula: string;
  readonly displayMode?: boolean;
  readonly editing?: boolean;
}

export function MathPreview({ formula, displayMode = false, editing = false }: MathPreviewProps) {
  const { t } = useTranslation();
  if (editing && !formula.trim()) {
    return <span className="note-math-empty">{t("noteEditor.mathEmpty")}</span>;
  }
  let html: string;
  try {
    html = katex.renderToString(formula, {
      displayMode,
      throwOnError: editing,
      trust: false,
      strict: "ignore",
      maxExpand: 1000,
      maxSize: 20,
    });
  } catch (error) {
    if (!editing) return <span>{formula}</span>;
    const position = error instanceof katex.ParseError ? error.position : undefined;
    return <span className="note-math-error" role="status">
      {position === undefined
        ? t("noteEditor.mathError")
        : t("noteEditor.mathErrorAt", { position: position + 1 })}
    </span>;
  }
  return <span className={displayMode ? "note-math-preview note-math-preview-display" : "note-math-preview"}
    dangerouslySetInnerHTML={{ __html: html }} />;
}
