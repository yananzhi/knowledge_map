import {
  BlockNoteSchema,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
  type Block,
  type BlockNoteEditor,
  type InlineContent,
  type PartialBlock,
} from "@blocknote/core";
import { createReactBlockSpec, createReactInlineContentSpec } from "@blocknote/react";
import katex from "katex";
import { createContext, useContext, useEffect, useState } from "react";
import "katex/dist/katex.min.css";
import { LatexSourceInput } from "./LatexSourceInput.js";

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
        const formula = draftFormula.trim();
        if (!formula) return;
        editor.updateBlock(block, { props: { formula } });
        setEditing(false);
        editor.focus();
      };

      const cancel = () => {
        setDraftFormula(block.props.formula);
        setEditing(false);
        if (!block.props.formula.trim()) {
          // 空公式块只应存在于编辑期间：取消时直接移除，避免留下空的占位块。
          editor.removeBlocks([block.id]);
          editor.focus();
        }
      };

      return (
        <div className="note-math-block" contentEditable={false} data-note-math-block>
          {readOnly ? <MathPreview formula={block.props.formula} displayMode /> : editing ? (
            <div role="group" aria-label="编辑独立公式">
              <label>
                公式
                <LatexSourceInput aria-label="独立公式源码" autoFocus value={draftFormula}
                  onValueChange={setDraftFormula}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") { event.preventDefault(); save(); }
                    else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
                  }} />
              </label>
              <MathPreview formula={draftFormula} displayMode />
              <button type="button" onClick={save} disabled={!draftFormula.trim()}>应用公式</button>
              <button type="button" onClick={cancel}>取消</button>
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
        const formula = draftFormula.trim();
        if (!formula) return;
        updateInlineContent({ type: "inlineMath", props: { formula } });
        setEditing(false);
      };

      const cancel = () => {
        setDraftFormula(inlineContent.props.formula);
        setEditing(false);
      };

      return (
        <span className="note-inline-math" contentEditable={false} data-note-inline-math>
          {readOnly ? <MathPreview formula={inlineContent.props.formula} /> : editing ? (
            <span role="group" aria-label="编辑行内公式">
              <LatexSourceInput aria-label="行内公式源码" autoFocus value={draftFormula}
                onValueChange={setDraftFormula}
                onKeyDown={(event) => {
                  if (event.key === "Enter") { event.preventDefault(); save(); }
                  else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); cancel(); }
                }} />
              <MathPreview formula={draftFormula} />
              <button type="button" onClick={save} disabled={!draftFormula.trim()}>应用</button>
              <button type="button" onClick={cancel}>取消</button>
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

const inlineImage = createReactInlineContentSpec(
  {
    type: "inlineImage",
    content: "none",
    propSchema: {
      url: { default: "" },
      alt: { default: "" },
      title: { default: "" },
      href: { default: "" },
    },
  },
  {
    render: function InlineImage({ inlineContent }) {
      const { url, alt, title, href } = inlineContent.props;
      const image = (
        <img src={url} alt={alt} title={title || undefined} />
      );
      return (
        <span className="note-inline-image" contentEditable={false} data-note-inline-image>
          {href ? (
            <a href={href} target="_blank" rel="noopener noreferrer nofollow">{image}</a>
          ) : image}
        </span>
      );
    },
    toExternalHTML: function InlineImageExternal({ inlineContent }) {
      const { url, alt, title, href } = inlineContent.props;
      return (
        <span>
          {href ? <a href={href}><img src={url} alt={alt} title={title || undefined} /></a> : <img src={url} alt={alt} title={title || undefined} />}
        </span>
      );
    },
  },
);

const richQuoteBlock = createReactBlockSpec(
  {
    type: "richQuote",
    content: "none",
    propSchema: {},
  },
  {
    render: function RichQuoteBlock() {
      return <span className="note-rich-quote-anchor" contentEditable={false} data-note-rich-quote />;
    },
    toExternalHTML: function RichQuoteBlockExternal({
      childrenRef,
    }: {
      childrenRef: (node: HTMLElement | null) => void;
    }) {
      return <blockquote ref={childrenRef} />;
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

// BlockNote's default code mark excludes every other mark (bold, italic,
// links, ...). CommonMark allows code spans inside emphasis/links and GFM
// tables; relaxing the exclusion keeps the mark combination representable in
// the editor while preserving the existing input rules and rendering.
const relaxedCodeMark = defaultStyleSpecs.code.implementation.mark.extend({
  excludes: "",
});
const relaxedCodeStyle: (typeof defaultStyleSpecs)["code"] = {
  config: defaultStyleSpecs.code.config,
  implementation: {
    ...defaultStyleSpecs.code.implementation,
    mark: relaxedCodeMark,
  },
};

export const noteEditorSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    math: mathBlock(),
    richQuote: richQuoteBlock(),
    protectedMarkdown: protectedMarkdownBlock(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    inlineMath,
    inlineImage,
  },
  styleSpecs: {
    ...defaultStyleSpecs,
    code: relaxedCodeStyle,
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
