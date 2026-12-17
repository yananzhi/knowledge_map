import { useEditorState } from "@blocknote/react";
import { useTranslation } from "react-i18next";
import type { NoteEditor } from "./note-editor-schema.js";

const marks = [
  ["bold", "bold", <b>B</b>], ["italic", "italic", <i>I</i>],
  ["strike", "strike", <s>S</s>], ["code", "inlineCode", <code>&lt;/&gt;</code>],
] as const;
const blocks = [
  ["paragraph", "paragraph"], ["quote", "quote"], ["bulletListItem", "bullet_list"],
  ["numberedListItem", "numbered_list"], ["checkListItem", "check_list"],
] as const;
const levels = [1, 2, 3, 4, 5, 6] as const;

export function FormatTools({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const { styles, type, canFormat } = useEditorState({ editor, selector: () => {
    const block = editor.getTextCursorPosition().block;
    const type = block.type === "heading" ? "h" + block.props.level : block.type;
    const canFormat = block.type !== "codeBlock" && block.content !== undefined;
    return { styles: editor.getActiveStyles(), type, canFormat };
  } });
  const canConvert = blocks.some(([key]) => key === type) || levels.some((n) => "h" + n === type);
  const changeBlock = (value: string) => {
    const block = editor.getTextCursorPosition().block;
    const level = levels.find((n) => "h" + n === value);
    const entry = blocks.find(([key]) => key === value);
    if (level) editor.updateBlock(block, { type: "heading", props: { level } });
    if (entry) editor.updateBlock(block, { type: entry[0] });
    editor.focus();
  };
  return <>
    {(["undo", "redo"] as const).map((key) => (
      <button key={key} type="button" aria-label={t("noteEditor.shortcuts." + key)}
        title={t("noteEditor.shortcuts." + key)} onMouseDown={(event) => event.preventDefault()}
        onClick={() => { editor[key](); editor.focus(); }}>{key === "undo" ? "↶" : "↷"}</button>
    ))}
    <select aria-label={t("noteEditor.blockType")} value={canConvert ? type : ""} disabled={!canConvert}
      onChange={(event) => changeBlock(event.currentTarget.value)}>
      {!canConvert && <option value="">—</option>}
      {blocks.map(([key, label]) => <option key={key} value={key}>{t("noteEditor.slash." + label)}</option>)}
      {levels.map((level) => <option key={level} value={"h" + level}>H{level}</option>)}
    </select>
    {marks.map(([style, label, icon]) => (
      <button key={style} type="button" title={t("noteEditor.shortcuts." + label)}
        aria-label={t("noteEditor.shortcuts." + label)} aria-pressed={!!styles[style]} disabled={!canFormat}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => { editor.toggleStyles({ [style]: true }); editor.focus(); }}>{icon}</button>
    ))}
  </>;
}
