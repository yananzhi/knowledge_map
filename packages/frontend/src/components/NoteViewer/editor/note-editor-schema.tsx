import {
  BlockNoteSchema,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  type Block,
  type BlockNoteEditor,
  type InlineContent,
  type PartialBlock,
} from "@blocknote/core";
import { createReactBlockSpec, createReactInlineContentSpec } from "@blocknote/react";
import katex from "katex";
import { createContext, useContext, useEffect, useState } from "react";
import "katex/dist/katex.min.css";

interface MathPreviewProps {
  readonly formula: string;
  readonly displayMode?: boolean;
}

export const MathReadOnly = createContext(false);

export function MathPreview({ formula, displayMode = false }: MathPreviewProps) {
  const html = katex.renderToString(formula, {
    displayMode,
    throwOnError: false,
    trust: false,
    strict: "ignore",
    maxExpand: 1000,
    maxSize: 20,
  });

  return <span className={displayMode ? "note-math-preview note-math-preview-display" : "note-math-preview"} dangerouslySetInnerHTML={{ __html: html }} />;
}

const mathBlock = createReactBlockSpec(
  {
    type: "math",
    content: "none",
    propSchema: { formula: { default: "" } },
  },
  {
    render: function MathBlock({ block, editor }) {
      const readOnly = useContext(MathReadOnly);
      const [editing, setEditing] = useState(block.props.formula.length === 0);
      const [draftFormula, setDraftFormula] = useState(block.props.formula);

      useEffect(() => setDraftFormula(block.props.formula), [block.props.formula]);

      const save = () => {
        editor.updateBlock(block, { props: { formula: draftFormula } });
        setEditing(false);
        editor.focus();
      };

      return (
        <div className="note-math-block" contentEditable={false} data-note-math-block>
          {readOnly ? <MathPreview formula={block.props.formula} displayMode /> : editing ? (
            <div role="group" aria-label="编辑独立公式">
              <label>
                公式
                <input aria-label="独立公式源码" value={draftFormula} onChange={(event) => setDraftFormula(event.currentTarget.value)} />
              </label>
              <MathPreview formula={draftFormula} displayMode />
              <button type="button" onClick={save}>应用公式</button>
              <button type="button" onClick={() => { setDraftFormula(block.props.formula); setEditing(false); }}>取消</button>
            </div>
          ) : (
            <button type="button" aria-label="编辑独立公式" onMouseDown={(event) => event.preventDefault()} onClick={() => setEditing(true)}>
              <MathPreview formula={block.props.formula} displayMode />
            </button>
          )}
        </div>
      );
    },
    toExternalHTML: function MathBlockExternal({ block }) {
      return <span>{"$$\n" + block.props.formula + "\n$$"}</span>;
    },
  },
);

const inlineMath = createReactInlineContentSpec(
  {
    type: "inlineMath",
    content: "none",
    propSchema: { formula: { default: "" } },
  },
  {
    render: function InlineMath({ inlineContent, updateInlineContent }) {
      const readOnly = useContext(MathReadOnly);
      const [editing, setEditing] = useState(false);
      const [draftFormula, setDraftFormula] = useState(inlineContent.props.formula);

      useEffect(() => setDraftFormula(inlineContent.props.formula), [inlineContent.props.formula]);

      const save = () => {
        updateInlineContent({ type: "inlineMath", props: { formula: draftFormula } });
        setEditing(false);
      };

      return (
        <span className="note-inline-math" contentEditable={false} data-note-inline-math>
          {readOnly ? <MathPreview formula={inlineContent.props.formula} /> : editing ? (
            <span role="group" aria-label="编辑行内公式">
              <input aria-label="行内公式源码" value={draftFormula} onChange={(event) => setDraftFormula(event.currentTarget.value)} />
              <MathPreview formula={draftFormula} />
              <button type="button" onClick={save}>应用</button>
              <button type="button" onClick={() => { setDraftFormula(inlineContent.props.formula); setEditing(false); }}>取消</button>
            </span>
          ) : (
            <button type="button" aria-label="编辑行内公式" onMouseDown={(event) => event.preventDefault()} onClick={() => setEditing(true)}>
              <MathPreview formula={inlineContent.props.formula} />
            </button>
          )}
        </span>
      );
    },
    toExternalHTML: function InlineMathExternal({ inlineContent }) {
      return <span>{"$" + inlineContent.props.formula + "$"}</span>;
    },
  },
);

const protectedMarkdownBlock = createReactBlockSpec(
  {
    type: "protectedMarkdown",
    content: "none",
    propSchema: {
      markdown: { default: "" },
      reason: { default: "extension" },
    },
  },
  {
    render: function ProtectedMarkdown({ block }) {
      return (
        <section className="note-protected-markdown" contentEditable={false} data-note-protected-markdown>
          <p>未支持的 Markdown，原文保留</p>
          <pre>{block.props.markdown}</pre>
        </section>
      );
    },
  },
);

export const noteEditorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    math: mathBlock(),
    protectedMarkdown: protectedMarkdownBlock(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    inlineMath,
  },
});

export type NoteBlock = Block<
  typeof noteEditorSchema.blockSchema,
  typeof noteEditorSchema.inlineContentSchema,
  typeof noteEditorSchema.styleSchema
>;

export type NoteInlineContent = InlineContent<typeof noteEditorSchema.inlineContentSchema, typeof noteEditorSchema.styleSchema>;

export type NotePartialBlock = PartialBlock<
  typeof noteEditorSchema.blockSchema,
  typeof noteEditorSchema.inlineContentSchema,
  typeof noteEditorSchema.styleSchema
>;

export type NoteEditor = BlockNoteEditor<
  typeof noteEditorSchema.blockSchema,
  typeof noteEditorSchema.inlineContentSchema,
  typeof noteEditorSchema.styleSchema
>;
