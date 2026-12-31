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
import { createContext, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import { MathDialog } from "./MathDialog.js";
import { MathPreview } from "./MathPreview.js";

export { MathPreview };
export const MathReadOnly = createContext(false);

interface EditableMathProps {
  readonly formula: string;
  readonly display: boolean;
  readonly onApply: (formula: string) => void;
  readonly onCancel: () => void;
}

function EditableMath({ formula, display, onApply, onCancel }: EditableMathProps) {
  const { t } = useTranslation();
  const readOnly = useContext(MathReadOnly);
  const [editing, setEditing] = useState(display && !formula);
  const preview = <MathPreview formula={formula} displayMode={display} />;
  if (readOnly) return preview;
  const label = t(display ? "noteEditor.editDisplayMath" : "noteEditor.editInlineMath");
  return <>
    <button type="button" aria-label={label} title={label} aria-haspopup="dialog"
      onMouseDown={(event) => event.preventDefault()} onClick={() => setEditing(true)}>
      {preview}
    </button>
    {editing && <MathDialog kind="edit" display={display} formula={formula}
      onApply={(value) => {
        setEditing(false);
        onApply(value);
      }}
      onCancel={() => {
        setEditing(false);
        onCancel();
      }} />}
  </>;
}

const mathBlock = createReactBlockSpec(
  {
    type: "math",
    content: "none",
    propSchema: { formula: { default: "" } },
  },
  {
    render: function MathBlock({ block, editor }) {
      return (
        <div className="note-math-block" contentEditable={false} data-note-math-block>
          <EditableMath display formula={block.props.formula}
            onApply={(formula) => {
              editor.updateBlock(block, { props: { formula } });
              editor.focus();
            }}
            onCancel={() => {
              // $$ 和快捷键创建的占位块只在编辑期间存在。
              if (!block.props.formula.trim()) editor.removeBlocks([block.id]);
              editor.focus();
            }} />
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
    render: function InlineMath({ inlineContent, updateInlineContent, editor }) {
      return (
        <span className="note-inline-math" contentEditable={false} data-note-inline-math>
          <EditableMath display={false} formula={inlineContent.props.formula}
            onApply={(formula) => {
              updateInlineContent({ type: "inlineMath", props: { formula } });
              editor.focus();
            }}
            onCancel={() => editor.focus()} />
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
