import { TextSelection } from "@tiptap/pm/state";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteEditor } from "./note-editor-schema.js";

function collectHeadings(editor: NoteEditor) {
  const entries: { pos: number; level: number; text: string }[] = [];
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textBetween(0, node.content.size, "", (leaf) => leaf.attrs.formula ?? "").trim();
      entries.push({ pos, text, level: Number(node.attrs.level) });
    }
    return !node.isTextblock;
  });
  return entries;
}

export function OutlineTool({ editor }: { readonly editor: NoteEditor }) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const [entries, setEntries] = useState(() => collectHeadings(editor));

  useEffect(() => {
    const refresh = () => setEntries(collectHeadings(editor));
    const unsubscribe = editor.onChange(refresh);
    refresh();
    return unsubscribe;
  }, [editor]);

  return (
    <aside className={collapsed ? "note-outline-panel note-outline-panel-collapsed" : "note-outline-panel"}>
      <button
        type="button"
        className="note-outline-toggle"
        aria-expanded={!collapsed}
        aria-label={collapsed ? t("noteEditor.expandOutline") : t("noteEditor.collapseOutline")}
        title={collapsed ? t("noteEditor.expandOutline") : t("noteEditor.collapseOutline")}
        onClick={() => setCollapsed(!collapsed)}
      >
        <span aria-hidden="true">{collapsed ? "›" : "‹"}</span>
        {!collapsed && <span>{t("noteEditor.outline")}</span>}
      </button>
      {!collapsed && (
        <nav className="note-outline" aria-label={t("noteEditor.outline")}>
          {entries.map(({ pos, level, text }) => (
            <button type="button" key={pos} style={{ paddingInlineStart: level * 12 }}
              onClick={() => {
                const node = editor.prosemirrorView.nodeDOM(pos);
                if (editor.isEditable) {
                  editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.setSelection(
                    TextSelection.create(editor.prosemirrorState.doc, pos + 1),
                  ));
                  editor.focus();
                }
                if (node instanceof HTMLElement) node.scrollIntoView({ block: "center" });
              }}>{text || t("noteEditor.untitled")}</button>
          ))}
        </nav>
      )}
    </aside>
  );
}
