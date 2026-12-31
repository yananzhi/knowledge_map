import {
  BlockNoteViewRaw,
  SuggestionMenuController,
  getDefaultReactSlashMenuItems,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
  type SuggestionMenuProps,
} from "@blocknote/react";
import "@blocknote/core/style.css";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { noteEditorSchema } from "./note-editor-schema.js";
import { sanitizePastedHtml } from "./note-paste-safety.js";
import { BlockNoteMarkdownAdapter, type NoteEditorAdapter, type NoteMarkdownReadResult } from "./note-editor-adapter.js";
import { collectClipboardImageFiles, type PastedNoteImage } from "./note-clipboard-images.js";
import {
  NOTE_EDITOR_SHORTCUT_ROWS,
  localizeNoteEditorSlashItems,
  toNoteEditorHelpCommands,
} from "./note-editor-help.js";
import { noteEditorSuggestionMiddleware } from "./note-editor-suggestion-middleware.js";
import "./note-editor-view.css";
import { TableDialog } from "./TableDialog.js";
import { TableTools } from "./TableTools.js";
import { FormatTools } from "./FormatTools.js";
import { LinkTool } from "./LinkTool.js";
import { NoteSearch } from "./NoteSearch.js";
import { OutlineTool } from "./OutlineTool.js";
import { SourceTool } from "./SourceTool.js";
import { ImageTool } from "./ImageTool.js";
import { MathTool } from "./MathTool.js";
import { MathReadOnly } from "./note-editor-schema.js";
import type { NoteEditor } from "./note-editor-schema.js";
import { searchExtension } from "./note-search.js";
import { codeCopyExtension } from "./code-copy.js";
import { quoteEnterExtension } from "./note-quote-enter.js";
import { mathShortcutExtension } from "./note-math-shortcuts.js";
import "./note-tools.css";
import "./math-dialog.css";

type NoteEditorSlashItem = DefaultReactSuggestionItem & { readonly key: string };

const suggestionFloatingOptions = {
  useFloatingOptions: {
    middleware: noteEditorSuggestionMiddleware,
  },
};

function NoteEditorSuggestionMenu({
  items,
  selectedIndex,
  onItemClick,
}: SuggestionMenuProps<NoteEditorSlashItem>) {
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const menu = menuRef.current;
    if (!menu || selectedIndex === undefined) return;
    const selected = menu.querySelector<HTMLElement>(
      `[data-suggestion-index="${selectedIndex}"]`,
    );
    if (!selected) return;
    const menuRect = menu.getBoundingClientRect();
    const itemRect = selected.getBoundingClientRect();
    if (itemRect.top < menuRect.top) {
      menu.scrollTop -= menuRect.top - itemRect.top;
    } else if (itemRect.bottom > menuRect.bottom) {
      menu.scrollTop += itemRect.bottom - menuRect.bottom;
    }
  }, [items, selectedIndex]);
  if (items.length === 0) return null;
  return (
    <div
      ref={menuRef}
      id="bn-suggestion-menu"
      className="note-editor-suggestion-menu"
      role="listbox"
    >
      {items.map((item, index) => (
        <div
          key={item.title}
          id={`bn-suggestion-menu-item-${index}`}
          data-suggestion-index={index}
          role="option"
          aria-selected={index === selectedIndex}
          className={index === selectedIndex
            ? "note-editor-suggestion-menu-item note-editor-suggestion-menu-item-selected"
            : "note-editor-suggestion-menu-item"}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onItemClick?.(item)}
        >
          {item.icon ? <span className="note-editor-suggestion-menu-icon">{item.icon}</span> : null}
          <span className="note-editor-suggestion-menu-text">
            <strong>{item.title}</strong>
            {item.subtext ? <small>{item.subtext}</small> : null}
          </span>
          {item.badge ? <kbd>{item.badge}</kbd> : null}
        </div>
      ))}
    </div>
  );
}

export interface NoteEditorViewProps {
  readonly markdown: string;
  /** 大纲折叠状态的后端内存归属（用户 + 笔记）。 */
  readonly outlineUserId?: string;
  readonly outlineNoteUid?: string;
  /**
   * Changes only when the parent wants the editor to reload `markdown` from
   * scratch (first open, confirmed merge, restore). Saving a draft or a server
   * receipt must not change it: remount would discard the undo stack.
   */
  readonly documentToken?: string | number;
  readonly readOnly?: boolean;
  readonly renderToolbar?: (adapter: NoteEditorAdapter) => ReactNode;
  readonly onAdapterReady?: (adapter: NoteEditorAdapter | null) => void;
  readonly onMarkdownChange?: (result: NoteMarkdownReadResult) => void;
  /** Uploads pasted image files and returns the managed note asset paths. */
  readonly onPasteImages?: (files: readonly File[]) => Promise<readonly PastedNoteImage[]>;
  /** Resolves note-relative image paths to browser-readable URLs. */
  readonly resolveFileUrl?: (url: string) => Promise<string>;
}

export function NoteEditorView({
  markdown,
  outlineUserId,
  outlineNoteUid,
  documentToken,
  readOnly = false,
  renderToolbar,
  onAdapterReady,
  onMarkdownChange,
  onPasteImages,
  resolveFileUrl,
}: NoteEditorViewProps) {
  const { t } = useTranslation();
  const onPasteImagesRef = useRef(onPasteImages);
  onPasteImagesRef.current = onPasteImages;
  const resolveFileUrlRef = useRef(resolveFileUrl);
  resolveFileUrlRef.current = resolveFileUrl;
  const uploadEpoch = useRef(0);
  useEffect(() => () => { uploadEpoch.current++; }, [documentToken, readOnly]);
  const [uploadError, setUploadError] = useState(false);
  const insertImages = async (targetEditor: NoteEditor, files: readonly File[]) => {
    if (!targetEditor.isEditable || !onPasteImagesRef.current) return;
    const epoch = uploadEpoch.current;
    const reference = targetEditor.getTextCursorPosition().block;
    setUploadError(false);
    try {
      const images = await onPasteImagesRef.current(files);
      if (!images.length || epoch !== uploadEpoch.current || !targetEditor.isEditable) return;
      const target = targetEditor.getBlock(reference.id);
      if (!target) { setUploadError(true); return; }
      targetEditor.insertBlocks(images.map((image) => ({
        type: "image" as const,
        props: { url: image.path, name: image.name },
      })), target, "after");
    } catch {
      if (epoch === uploadEpoch.current) setUploadError(true);
    }
  };
  const editor = useCreateBlockNote({
    schema: noteEditorSchema,
    extensions: [searchExtension, codeCopyExtension, quoteEnterExtension, mathShortcutExtension],
    resolveFileUrl: async (url) => {
      const resolver = resolveFileUrlRef.current;
      return resolver ? resolver(url) : url;
    },
    pasteHandler: ({ event, editor, defaultPasteHandler }) => {
      const clipboard = event.clipboardData;
      const imageFiles = collectClipboardImageFiles(clipboard);
      if (imageFiles.length > 0 && onPasteImagesRef.current) {
        void insertImages(editor, imageFiles);
        return true;
      }
      if (!clipboard || clipboard.types.includes("Files") || clipboard.types.includes("text/markdown") || clipboard.types.includes("vscode-editor-data")) {
        return defaultPasteHandler();
      }

      const htmlType = clipboard.types.includes("blocknote/html") ? "blocknote/html" : "text/html";
      if (!clipboard.types.includes(htmlType)) {
        return defaultPasteHandler();
      }

      editor.pasteHTML(sanitizePastedHtml(clipboard.getData(htmlType)));
      return true;
    },
  }, [documentToken]);
  const [adapter, setAdapter] = useState<NoteEditorAdapter | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [tableOpen, setTableOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const defaultSlashItems = useMemo(() => getDefaultReactSlashMenuItems(editor).map((item) =>
    "key" in item && item.key === "table" ? { ...item, onItemClick: () => setTableOpen(true) } : item
  ), [editor]);
  const translate = useCallback(
    (key: string, fallback: string) => t(key, { defaultValue: fallback }),
    [t],
  );
  const getSlashItems = useCallback(
    async (query: string) => localizeNoteEditorSlashItems(defaultSlashItems, query, translate),
    [defaultSlashItems, translate],
  );
  const helpCommands = useMemo(
    () => toNoteEditorHelpCommands(localizeNoteEditorSlashItems(defaultSlashItems, "", translate)),
    [defaultSlashItems, translate],
  );
  const markdownRef = useRef(markdown);
  markdownRef.current = markdown;
  const onAdapterReadyRef = useRef(onAdapterReady);
  onAdapterReadyRef.current = onAdapterReady;
  const onMarkdownChangeRef = useRef(onMarkdownChange);
  onMarkdownChangeRef.current = onMarkdownChange;

  useEffect(() => {
    const nextAdapter = new BlockNoteMarkdownAdapter(editor);
    try {
      nextAdapter.loadMarkdown(markdownRef.current);
      setLoadError(null);
      setAdapter(nextAdapter);
      onAdapterReadyRef.current?.(nextAdapter);
      onMarkdownChangeRef.current?.(nextAdapter.readMarkdown());
      const unsubscribe = nextAdapter.subscribe((result) => onMarkdownChangeRef.current?.(result));
      return () => {
        unsubscribe();
        nextAdapter.dispose();
        onAdapterReadyRef.current?.(null);
      };
    } catch (error) {
      nextAdapter.dispose();
      const message = error instanceof Error ? error.message : "Unable to open Markdown";
      setLoadError(message);
      onAdapterReadyRef.current?.(null);
      onMarkdownChangeRef.current?.({ status: "blocked", sourceMarkdown: markdownRef.current, reason: message });
      return undefined;
    }
  }, [editor, documentToken]);

  useEffect(() => {
    adapter?.setReadOnly(readOnly);
  }, [adapter, readOnly]);

  useEffect(() => {
    editor.isEditable = !readOnly;
    setTableOpen(false);
  }, [editor, readOnly, documentToken]);

  useEffect(() => {
    if (!helpOpen) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setHelpOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [helpOpen]);

  return (
    <section className="note-editor-view" data-testid="note-editor-view" onKeyDownCapture={(event) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f"
        && !(event.target instanceof Element && event.target.closest("dialog[open]"))) {
        event.preventDefault();
        setSearchOpen(true);
        event.currentTarget.querySelector<HTMLInputElement>(".note-search input")?.select();
      }
    }}>
      {adapter && renderToolbar ? <div className="note-editor-toolbar">{renderToolbar(adapter)}</div> : null}
      {loadError ? <p role="alert">笔记无法安全打开：{loadError}</p> : null}
      {adapter && <div className="note-tools" key={documentToken}>
        <div className="note-tool-strip">
          {!readOnly && <>
            <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => setTableOpen(true)}
              aria-label={t("noteEditor.insertTable")}>{t("noteEditor.slash.table")}</button>
            {tableOpen && <TableDialog editor={editor} onClose={() => {
              setTableOpen(false);
              editor.focus();
            }} />}
            <FormatTools editor={editor} />
            <LinkTool editor={editor} />
            <MathTool editor={editor} />
            {onPasteImages && <ImageTool onFiles={(files) => void insertImages(editor, files)} />}
          </>}
          <button type="button" aria-pressed={searchOpen} onClick={() => setSearchOpen(!searchOpen)}>
            {t("noteEditor.find")}
          </button>
          <SourceTool adapter={adapter} />
          <button type="button" data-testid="note-editor-help-button"
            aria-label={t("noteEditor.helpButton")} title={t("noteEditor.helpButton")}
            onClick={() => setHelpOpen(true)}>?</button>
        </div>
        {uploadError && !readOnly && <span role="alert">{t("noteEditor.imageError")}</span>}
        {searchOpen && <NoteSearch editor={editor} readOnly={readOnly} onClose={() => {
          setSearchOpen(false);
          editor.focus();
        }} />}
      </div>}
      <div className="note-editor-workspace">
      {adapter && <OutlineTool editor={editor} userId={outlineUserId} noteUid={outlineNoteUid} />}
      <div className="note-editor-content" data-testid="note-editor">
        {adapter && !readOnly && <TableTools editor={editor} />}
        <MathReadOnly.Provider value={readOnly || !!loadError}>
        <BlockNoteViewRaw editor={editor} editable={!readOnly && !loadError}>
          <SuggestionMenuController
            triggerCharacter="/"
            getItems={getSlashItems}
            suggestionMenuComponent={NoteEditorSuggestionMenu}
            floatingUIOptions={suggestionFloatingOptions}
          />
          <SuggestionMenuController
            triggerCharacter="\\"
            getItems={getSlashItems}
            suggestionMenuComponent={NoteEditorSuggestionMenu}
            floatingUIOptions={suggestionFloatingOptions}
          />
        </BlockNoteViewRaw>
        </MathReadOnly.Provider>
      </div>
      </div>
      {helpOpen ? (
        <div
          className="note-editor-help-backdrop"
          role="presentation"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) setHelpOpen(false);
          }}
        >
          <section
            className="note-editor-help-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t("noteEditor.helpTitle")}
          >
            <header className="note-editor-help-header">
              <h2>{t("noteEditor.helpTitle")}</h2>
              <button type="button" onClick={() => setHelpOpen(false)}>
                {t("noteEditor.helpClose")}
              </button>
            </header>
            <p className="note-editor-help-hint">{t("noteEditor.helpCommandHint")}</p>
            <h3>{t("noteEditor.helpCommandsTitle")}</h3>
            <ul className="note-editor-help-commands">
              {helpCommands.map((command) => (
                <li key={command.key}>
                  <span>
                    <strong>{command.title}</strong>
                    {command.description ? <small>{command.description}</small> : null}
                  </span>
                  {command.shortcut ? <kbd>{command.shortcut}</kbd> : null}
                </li>
              ))}
            </ul>
            <h3>{t("noteEditor.helpShortcutsTitle")}</h3>
            <dl className="note-editor-help-shortcuts">
              {NOTE_EDITOR_SHORTCUT_ROWS.map((row) => (
                <div key={row.id}>
                  <dt><kbd>{row.keys}</kbd></dt>
                  <dd>{t(row.labelKey)}</dd>
                </div>
              ))}
            </dl>
          </section>
        </div>
      ) : null}
    </section>
  );
}
