import { useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { LatexSourceInput } from "./LatexSourceInput.js";
import { MathPreview } from "./MathPreview.js";
import { NoteDialog } from "./NoteDialog.js";

function readWrappedFormula(text: string) {
  const source = text.trim();
  const delimiters = [
    ["$$", "$$", true], ["$", "$", false],
    ["\\[", "\\]", true], ["\\(", "\\)", false],
  ] as const;
  for (const [open, close, display] of delimiters) {
    if (!source.startsWith(open) || !source.endsWith(close)) continue;
    const formula = source.slice(open.length, -close.length).trim();
    // Do not treat multiple formulas or surrounding prose as one expression.
    if (!formula || formula.includes(open) || formula.includes(close)) return null;
    return { formula, display };
  }
  return null;
}

type MathDialogProps = {
  readonly onApply: (formula: string, display: boolean) => void;
  readonly onCancel: () => void;
} & (
  | { readonly kind: "insert"; readonly canInline: boolean }
  | { readonly kind: "edit"; readonly display: boolean; readonly formula: string }
);

export function MathDialog(props: MathDialogProps) {
  const { t } = useTranslation();
  const input = useRef<HTMLTextAreaElement>(null);
  const sourceId = useId();
  const [display, setDisplay] = useState(props.kind === "edit" ? props.display : !props.canInline);
  const [draft, setDraft] = useState(props.kind === "edit" ? props.formula : "");
  const [caret, setCaret] = useState(0);
  const nextSlot = draft.indexOf("{}", caret);
  const jumpToSlot = () => {
    input.current?.focus();
    input.current?.setSelectionRange(nextSlot + 1, nextSlot + 1);
  };
  const inserting = props.kind === "insert" || !props.formula;
  const title = inserting ? t("noteEditor.insertMath")
    : t(display ? "noteEditor.editDisplayMath" : "noteEditor.editInlineMath");
  const apply = t(inserting ? "noteEditor.insert" : "noteEditor.apply");
  const formula = draft.trim();

  const cancel = () => {
    input.current?.closest("dialog")?.close();
    props.onCancel();
  };

  // Keep the dialog outside BlockNote's contenteditable, including its paste and selection handlers.
  return createPortal(
    <NoteDialog title={title} onClose={cancel} initialFocus={input} className="note-math-dialog">
      <form onSubmit={(event) => {
        event.preventDefault();
        if (!formula) return;
        event.currentTarget.closest("dialog")?.close();
        props.onApply(display ? formula : formula.replace(/\r?\n/g, " "), display);
      }}>
        <div className="note-math-preview-bar">
          <span>
            <svg aria-hidden="true" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8">
              <path d="M2 12S5.5 5 12 5s10 7 10 7-3.5 7-10 7S2 12 2 12Z" />
              <circle cx="12" cy="12" r="3" />
            </svg>
            {t("noteEditor.mathPreview")}
          </span>
          {props.kind === "insert" && (
            <div className="note-math-modes" role="radiogroup" aria-label={t("noteEditor.mathMode")}>
              {[false, true].map((block) => (
                <label key={String(block)}>
                  <input type="radio" name="mathMode" checked={display === block}
                    disabled={!block && !props.canInline} onChange={() => setDisplay(block)}
                    onClick={(event) => { if (event.detail) input.current?.focus(); }} />
                  {t(block ? "noteEditor.displayMath" : "noteEditor.inlineMath")}
                </label>
              ))}
            </div>
          )}
        </div>
        <div className="note-math-canvas">
          <MathPreview formula={draft} displayMode={display} editing />
        </div>
        <div className="note-math-source-bar">
          <label htmlFor={sourceId}>LaTeX</label>
          {nextSlot >= 0
            ? <button type="button" onClick={jumpToSlot}>{t("noteEditor.mathSlotHint")} <kbd>Tab</kbd></button>
            : <span>{t("noteEditor.mathHint")}</span>}
        </div>
        <LatexSourceInput id={sourceId} inputRef={input}
          onSelect={(event) => setCaret(event.currentTarget.selectionEnd)}
          onNextSlot={nextSlot >= 0 ? jumpToSlot : undefined}
          aria-label={t(display ? "noteEditor.displaySource" : "noteEditor.inlineSource")}
          value={draft} onValueChange={setDraft} placeholder="x^2 + y^2 = r^2"
          onPaste={(event) => {
            const { selectionStart, selectionEnd } = event.currentTarget;
            if (selectionStart !== 0 || selectionEnd !== draft.length) return;
            const pasted = readWrappedFormula(event.clipboardData.getData("text/plain"));
            if (!pasted) return;
            event.preventDefault();
            setDraft(pasted.formula);
            if (props.kind === "insert" && props.canInline) setDisplay(pasted.display);
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || (event.shiftKey && display)) return;
            event.preventDefault();
            if (!event.shiftKey) event.currentTarget.form?.requestSubmit();
          }} />
        <footer>
          <span className="note-math-keys">
            <kbd>Enter</kbd> {apply}
            {display && <><kbd>Shift + Enter</kbd> {t("noteEditor.mathNewline")}</>}
          </span>
          <button type="button" onClick={cancel}>{t("common.cancel")}</button>
          <button type="submit" disabled={!formula}>{apply}</button>
        </footer>
      </form>
    </NoteDialog>,
    document.body,
  );
}
