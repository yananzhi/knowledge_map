/**
 * Slash-menu commands and keyboard shortcuts that the note editor actually
 * exposes. Kept free of React so the help panel can be tested independently.
 */
export const NOTE_EDITOR_SLASH_KEYS = [
  "paragraph",
  "heading",
  "heading_2",
  "heading_3",
  "heading_4",
  "heading_5",
  "heading_6",
  "toggle_heading",
  "toggle_heading_2",
  "toggle_heading_3",
  "quote",
  "toggle_list",
  "numbered_list",
  "bullet_list",
  "check_list",
  "table",
  "code_block",
  "divider",
] as const;

const supportedSlashKeys: ReadonlySet<string> = new Set(NOTE_EDITOR_SLASH_KEYS);

type SlashItemLike = {
  readonly title: string;
  readonly subtext?: string;
  readonly aliases?: readonly string[];
  readonly badge?: string;
  readonly key?: string;
};

export interface NoteEditorShortcutRow {
  readonly id: string;
  readonly keys: string;
  readonly labelKey: string;
}

/**
 * Shortcuts are limited to bindings exposed by BlockNote's note editor or its
 * TipTap marks. `Mod` is Ctrl on Windows/Linux and Cmd on macOS.
 */
export const NOTE_EDITOR_SHORTCUT_ROWS: readonly NoteEditorShortcutRow[] = [
  { id: "openCommands", keys: "/", labelKey: "noteEditor.shortcuts.openCommands" },
  { id: "undo", keys: "Ctrl/⌘+Z", labelKey: "noteEditor.shortcuts.undo" },
  { id: "redo", keys: "Ctrl/⌘+Shift+Z / Ctrl/⌘+Y", labelKey: "noteEditor.shortcuts.redo" },
  { id: "bold", keys: "Ctrl/⌘+B", labelKey: "noteEditor.shortcuts.bold" },
  { id: "italic", keys: "Ctrl/⌘+I", labelKey: "noteEditor.shortcuts.italic" },
  { id: "underline", keys: "Ctrl/⌘+U", labelKey: "noteEditor.shortcuts.underline" },
  { id: "strike", keys: "Ctrl/⌘+Shift+S", labelKey: "noteEditor.shortcuts.strike" },
  { id: "inlineCode", keys: "Ctrl/⌘+E", labelKey: "noteEditor.shortcuts.inlineCode" },
  { id: "math", keys: "Ctrl/⌘+Shift+M", labelKey: "noteEditor.shortcuts.math" },
  { id: "mathBlock", keys: "$$ + Enter", labelKey: "noteEditor.shortcuts.mathBlock" },
  { id: "paragraph", keys: "Ctrl/⌘+Alt+0", labelKey: "noteEditor.shortcuts.paragraph" },
  { id: "heading", keys: "Ctrl/⌘+Alt+1…6", labelKey: "noteEditor.shortcuts.heading" },
  { id: "quote", keys: "Ctrl/⌘+Alt+Q", labelKey: "noteEditor.shortcuts.quote" },
  { id: "toggleList", keys: "Ctrl/⌘+Shift+6", labelKey: "noteEditor.shortcuts.toggleList" },
  { id: "numberedList", keys: "Ctrl/⌘+Shift+7", labelKey: "noteEditor.shortcuts.numberedList" },
  { id: "bulletList", keys: "Ctrl/⌘+Shift+8", labelKey: "noteEditor.shortcuts.bulletList" },
  { id: "checkList", keys: "Ctrl/⌘+Shift+9", labelKey: "noteEditor.shortcuts.checkList" },
  { id: "indent", keys: "Tab / Shift+Tab", labelKey: "noteEditor.shortcuts.indent" },
  { id: "moveBlock", keys: "Ctrl/⌘+Shift+↑/↓", labelKey: "noteEditor.shortcuts.moveBlock" },
  { id: "selectAll", keys: "Ctrl/⌘+A", labelKey: "noteEditor.shortcuts.selectAll" },
  { id: "newBlock", keys: "Enter", labelKey: "noteEditor.shortcuts.newBlock" },
  { id: "lineBreak", keys: "Shift+Enter", labelKey: "noteEditor.shortcuts.lineBreak" },
  { id: "paste", keys: "Ctrl/⌘+C / Ctrl/⌘+V", labelKey: "noteEditor.shortcuts.paste" },
  { id: "save", keys: "Ctrl/⌘+S", labelKey: "noteEditor.shortcuts.save" },
];

export interface NoteEditorHelpCommand {
  readonly key: string;
  readonly title: string;
  readonly description: string;
  readonly shortcut?: string;
}

export function localizeNoteEditorSlashItems<T extends SlashItemLike>(
  items: readonly T[],
  query: string,
  translate: (key: string, fallback: string) => string,
): Array<T & { readonly key: string }> {
  const normalizedQuery = query.trim().toLowerCase();
  const localized: Array<T & { readonly key: string }> = [];
  for (const item of items) {
    if (!item.key || !supportedSlashKeys.has(item.key)) continue;
    const title = translate(`noteEditor.slash.${item.key}`, item.title);
    const description = translate(`noteEditor.slashDesc.${item.key}`, item.subtext ?? "");
    const aliases = [
      ...(item.aliases ?? []),
      item.title,
      item.subtext ?? "",
      title,
      description,
    ].filter((alias) => alias.length > 0);
    if (normalizedQuery) {
      const matches = [title, description, ...aliases]
        .some((candidate) => candidate.toLowerCase().includes(normalizedQuery));
      if (!matches) continue;
    }
    localized.push({
      ...item,
      key: item.key,
      title,
      ...(description ? { subtext: description } : {}),
      ...(aliases.length > 0 ? { aliases } : {}),
    });
  }
  return localized;
}

export function toNoteEditorHelpCommands(
  items: readonly { readonly key: string; readonly title: string; readonly subtext?: string; readonly badge?: string }[],
): NoteEditorHelpCommand[] {
  return items.map((item) => ({
    key: item.key,
    title: item.title,
    description: item.subtext ?? "",
    ...(item.badge ? { shortcut: item.badge } : {}),
  }));
}
