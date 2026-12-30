import { TextSelection } from "@tiptap/pm/state";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { apiGetNoteOutlineState, apiPutNoteOutlineState } from "../../../services/api/index.js";
import { OutlineIconButton } from "./OutlineIconButton.js";
import {
  OutlineChevronIcon,
  OutlineCollapseToLevelIcon,
  OutlineExpandAllIcon,
  OutlineExpandNextIcon,
  OutlineLocateIcon,
} from "./outline-icons.js";
import type { NoteEditor } from "./note-editor-schema.js";
import {
  applyCollapseToLevel,
  applyExpandNext,
  applyExpandSubtree,
  applyToggleCollapse,
  buildOutlineTree,
  collectSubtreeKeys,
  flattenVisible,
  locateFocusState,
  type OutlineHeadingInput,
  type OutlineNode,
} from "./outline-tree.js";

export interface OutlineToolProps {
  readonly editor: NoteEditor;
  /** 持久化目标（用户 + 笔记）；省略时仅本地交互不请求后端。 */
  readonly userId?: string;
  readonly noteUid?: string;
}

function collectHeadings(editor: NoteEditor): OutlineHeadingInput[] {
  const entries: OutlineHeadingInput[] = [];
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textBetween(0, node.content.size, "", (leaf) => leaf.attrs.formula ?? "").trim();
      const idAttr: unknown = node.attrs.id;
      const id = typeof idAttr === "string" && idAttr.length > 0 ? idAttr : `pos:${pos}`;
      entries.push({
        id,
        pos,
        nodeSize: node.nodeSize,
        level: Number(node.attrs.level),
        text,
      });
    }
    return !node.isTextblock;
  });
  return entries;
}

function allNodeKeys(nodes: readonly OutlineNode[]): string[] {
  const keys: string[] = [];
  const walk = (list: readonly OutlineNode[]): void => {
    for (const node of list) {
      keys.push(node.key);
      walk(node.children);
    }
  };
  walk(nodes);
  return keys;
}

export function OutlineTool({ editor, userId, noteUid }: OutlineToolProps) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState(false);
  const [headings, setHeadings] = useState<OutlineHeadingInput[]>(() => collectHeadings(editor));
  const [collapsedKeys, setCollapsedKeys] = useState<Set<string>>(() => new Set());
  const [locatedKey, setLocatedKey] = useState<string | null>(null);
  const rowRefs = useRef(new Map<string, HTMLElement>());
  const mutatedRef = useRef(false);
  const saveChainRef = useRef<Promise<void>>(Promise.resolve());

  const tree = useMemo(() => buildOutlineTree(headings), [headings]);
  const rows = useMemo(() => flattenVisible(tree, collapsedKeys), [tree, collapsedKeys]);
  const persistTarget = userId && noteUid ? { userId, noteUid } : null;

  useEffect(() => {
    const refresh = () => setHeadings(collectHeadings(editor));
    const unsubscribe = editor.onChange(refresh);
    refresh();
    return unsubscribe;
  }, [editor]);

  // 文档变化后剔除已不存在的节点 key（例如标题被删除）。
  useEffect(() => {
    const valid = new Set(allNodeKeys(tree));
    setCollapsedKeys((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const key of prev) {
        if (valid.has(key)) next.add(key);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [tree]);

  useEffect(() => {
    mutatedRef.current = false;
    setCollapsedKeys(new Set());
    setLocatedKey(null);
    if (!persistTarget) return undefined;
    let cancelled = false;
    apiGetNoteOutlineState(persistTarget.userId, persistTarget.noteUid)
      .then((state) => {
        if (cancelled || mutatedRef.current) return;
        setCollapsedKeys(new Set(state.collapsedKeys));
      })
      .catch(() => {
        // 读取失败保持默认全部展开，不阻断本地交互。
      });
    return () => {
      cancelled = true;
    };
  }, [persistTarget?.userId, persistTarget?.noteUid]);

  useEffect(() => {
    if (!locatedKey) return undefined;
    const element = rowRefs.current.get(locatedKey);
    if (element) element.scrollIntoView({ block: "center" });
    const timer = window.setTimeout(() => setLocatedKey(null), 1500);
    return () => window.clearTimeout(timer);
  }, [locatedKey, rows]);

  const persist = useCallback((next: Set<string>) => {
    mutatedRef.current = true;
    setCollapsedKeys(next);
    if (!persistTarget) return;
    const { userId: targetUserId, noteUid: targetNoteUid } = persistTarget;
    const collapsed = [...next].sort();
    saveChainRef.current = saveChainRef.current
      .catch(() => undefined)
      .then(() => apiPutNoteOutlineState(targetUserId, targetNoteUid, { collapsedKeys: collapsed }))
      .then(() => undefined, () => undefined);
  }, [persistTarget?.userId, persistTarget?.noteUid]);

  const nodeLabel = (node: OutlineNode): string => {
    if (node.kind === "virtual") {
      const levelText = t(`noteEditor.outlineLevel${Math.min(node.level, 5)}`);
      return t("noteEditor.outlineVirtualPlaceholder", { levelText });
    }
    return node.text || t("noteEditor.untitled");
  };

  const handleHeadingClick = (node: OutlineNode): void => {
    if (node.pos === null) return;
    const domNode = editor.prosemirrorView.nodeDOM(node.pos);
    if (editor.isEditable) {
      editor.prosemirrorView.dispatch(editor.prosemirrorState.tr.setSelection(
        TextSelection.create(editor.prosemirrorState.doc, node.pos + 1),
      ));
      editor.focus();
    }
    if (domNode instanceof HTMLElement) domNode.scrollIntoView({ block: "center" });
  };

  const handleLocate = (): void => {
    const focusPos = editor.prosemirrorState.selection.from;
    const result = locateFocusState(tree, headings, focusPos, collapsedKeys);
    if (!result) return;
    persist(new Set(result.collapsedKeys));
    setLocatedKey(result.targetKey);
  };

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
        <OutlineChevronIcon direction={collapsed ? "right" : "left"} />
        {!collapsed && <span>{t("noteEditor.outline")}</span>}
      </button>
      {!collapsed && (
        <>
          <div className="note-outline-toolbar" role="toolbar" aria-label={t("noteEditor.outline")}>
            <OutlineIconButton
              className="note-outline-locate"
              label={t("noteEditor.outlineLocate")}
              onClick={handleLocate}
            >
              <OutlineLocateIcon />
            </OutlineIconButton>
            <span className="note-outline-toolbar-sep" aria-hidden="true" />
            {([1, 2, 3] as const).map((level) => (
              <OutlineIconButton
                key={level}
                className="note-outline-level"
                label={t(`noteEditor.outlineCollapseTo${level}`)}
                onClick={() => persist(applyCollapseToLevel(tree, level))}
              >
                <OutlineCollapseToLevelIcon level={level} />
              </OutlineIconButton>
            ))}
            <OutlineIconButton
              className="note-outline-expand-all"
              label={t("noteEditor.outlineExpandAll")}
              onClick={() => persist(new Set())}
            >
              <OutlineExpandAllIcon />
            </OutlineIconButton>
          </div>
          <nav className="note-outline" aria-label={t("noteEditor.outline")}>
            {rows.map(({ node, depth }) => {
              const hasChildren = node.children.length > 0;
              const nodeCollapsed = collapsedKeys.has(node.key);
              const label = nodeLabel(node);
              const subtreeCollapsed = hasChildren && collectSubtreeKeys(node).some((key) => collapsedKeys.has(key));
              return (
                <div
                  key={node.key}
                  data-outline-key={node.key}
                  data-outline-kind={node.kind}
                  data-outline-level={node.level}
                  className={locatedKey === node.key ? "note-outline-row note-outline-row-located" : "note-outline-row"}
                  style={{ paddingInlineStart: depth * 12 }}
                  ref={(element) => {
                    if (element) rowRefs.current.set(node.key, element);
                    else rowRefs.current.delete(node.key);
                  }}
                >
                  {hasChildren ? (
                    <OutlineIconButton
                      className="note-outline-chevron"
                      label={nodeCollapsed
                        ? t("noteEditor.outlineExpandItem", { label })
                        : t("noteEditor.outlineCollapseItem", { label })}
                      ariaExpanded={!nodeCollapsed}
                      onClick={() => persist(applyToggleCollapse(node, collapsedKeys))}
                    >
                      <OutlineChevronIcon direction={nodeCollapsed ? "right" : "down"} />
                    </OutlineIconButton>
                  ) : <span className="note-outline-chevron-spacer" aria-hidden="true" />}
                  {node.kind === "heading" ? (
                    <button
                      type="button"
                      className="note-outline-item"
                      onClick={() => handleHeadingClick(node)}
                    >{label}</button>
                  ) : (
                    <span className="note-outline-virtual-text">
                      {`░░░ ${label} ░░░`}
                    </span>
                  )}
                  {hasChildren && (
                    <span className="note-outline-item-actions">
                      <OutlineIconButton
                        className="note-outline-action"
                        label={t("noteEditor.outlineExpandNext", { label })}
                        disabled={!nodeCollapsed}
                        onClick={() => persist(applyExpandNext(node, collapsedKeys))}
                      >
                        <OutlineExpandNextIcon />
                      </OutlineIconButton>
                      <OutlineIconButton
                        className="note-outline-action"
                        label={t("noteEditor.outlineExpandSubtree", { label })}
                        disabled={!subtreeCollapsed}
                        onClick={() => persist(applyExpandSubtree(node, collapsedKeys))}
                      >
                        <OutlineExpandAllIcon />
                      </OutlineIconButton>
                    </span>
                  )}
                </div>
              );
            })}
          </nav>
        </>
      )}
    </aside>
  );
}