import { useTranslation } from "react-i18next";
import type { LatexTemplate } from "./latex-autocomplete.js";
import { getLatexCommand, renderLatexCommandPreview, type LatexCommandDefinition } from "./latex-commands.js";

function scriptCommand(name: "^" | "_", sample: string): LatexCommandDefinition {
  return { name, sample, template: name + "{}", cursorOffset: 2 };
}

function limitsCommand(name: "\\sum" | "\\int"): LatexTemplate {
  return { name, sample: name, template: name + "_{}^{}{}", cursorOffset: name.length + 2, selectionSlot: "last" };
}

const templates = [
  ["fraction", getLatexCommand("\\frac"), "\\frac{a}{b}"],
  ["root", getLatexCommand("\\sqrt")],
  ["superscript", scriptCommand("^", "x^{n}")],
  ["subscript", scriptCommand("_", "x_{i}")],
  ["sum", limitsCommand("\\sum")],
  ["integral", limitsCommand("\\int")],
  ["pi", getLatexCommand("\\pi")],
  ["infinity", getLatexCommand("\\infty")],
] as const;

export function MathTemplates({ onPick }: { readonly onPick: (command: LatexTemplate) => void }) {
  const { t } = useTranslation();
  return (
    <div className="note-math-templates" role="group" aria-label={t("noteEditor.mathTemplates")}>
      {templates.map(([key, command, sample]) => {
        if (!command) return null;
        const html = renderLatexCommandPreview(sample ?? command.sample);
        const label = t("noteEditor.mathSymbols." + key);
        return <button key={key} type="button" aria-label={label} title={label + "  " + command.template}
          onMouseDown={(event) => event.preventDefault()} onClick={() => onPick(command)}>
          {html ? <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: html }} /> : command.name}
        </button>;
      })}
    </div>
  );
}
