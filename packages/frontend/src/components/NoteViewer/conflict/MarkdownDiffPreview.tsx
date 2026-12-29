import { useEffect, useMemo, useState } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import type { PluggableList } from "unified";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkCjkFriendly from "remark-cjk-friendly/parseOnly";
import type { NoteDiffAnnotation } from "../../../services/notes/note-conflict-diff.js";
import { rehypeWrapMathMarks, remarkSourceMark } from "./remarkSourceMark.js";

export interface MarkdownDiffPreviewProps {
  readonly markdown: string;
  readonly annotations?: readonly NoteDiffAnnotation[];
  readonly activeGroupId?: string | null;
  readonly onSelectGroup?: (groupId: string) => void;
  /** Resolve `./assets/hash.ext` to a displayable URL. Resolve null to fall back to alt text. */
  readonly resolveImageUrl?: (url: string) => Promise<string | null>;
  readonly testId?: string;
}

interface NoteImageProps {
  readonly src?: string;
  readonly alt?: string;
  readonly title?: string;
  readonly resolveImageUrl?: (url: string) => Promise<string | null>;
}

function NoteImage({ src, alt, title, resolveImageUrl }: NoteImageProps) {
  const [resolved, setResolved] = useState<{ src: string; ok: boolean } | null>(null);

  useEffect(() => {
    if (!src) return;
    if (!resolveImageUrl) {
      setResolved({ src, ok: true });
      return;
    }
    let cancelled = false;
    void resolveImageUrl(src)
      .then((url) => {
        if (cancelled) return;
        if (url) setResolved({ src: url, ok: true });
        else setResolved({ src, ok: false });
      })
      .catch(() => {
        if (!cancelled) setResolved({ src, ok: false });
      });
    return () => {
      cancelled = true;
    };
  }, [resolveImageUrl, src]);

  if (!src) return null;
  if (resolved && !resolved.ok) {
    return <span className="note-conflict-image-fallback">{alt ?? src}</span>;
  }
  const displaySrc = resolved?.ok ? resolved.src : src;
  return <img src={displaySrc} alt={alt ?? ""} title={title} />;
}

/**
 * Renders note Markdown with source-line diff marks. All highlighting comes
 * from `remarkSourceMark` during the mdast -> hast pass; there is no text
 * search over rendered DOM.
 */
export function MarkdownDiffPreview({
  markdown,
  annotations = [],
  activeGroupId = null,
  onSelectGroup,
  resolveImageUrl,
  testId,
}: MarkdownDiffPreviewProps) {
  const activeGroup = activeGroupId ?? "";
  const components = useMemo<Components>(() => ({
    img: ({ src, alt, title }) => (
      <NoteImage
        src={typeof src === "string" ? src : undefined}
        alt={alt}
        title={title}
        resolveImageUrl={resolveImageUrl}
      />
    ),
  }), [resolveImageUrl]);

  const remarkPlugins = useMemo<PluggableList>(() => {
    const markPlugin: [typeof remarkSourceMark, { annotations: readonly NoteDiffAnnotation[]; activeGroupId: string | null }] = [
      remarkSourceMark,
      { annotations, activeGroupId: activeGroup || null },
    ];
    return [remarkGfm, remarkMath, remarkCjkFriendly, markPlugin];
  }, [activeGroup, annotations]);

  return (
    <div
      className="note-conflict-markdown"
      data-testid={testId}
      onClick={(event) => {
        if (!onSelectGroup) return;
        const target = event.target as HTMLElement | null;
        const marked = target?.closest?.("[data-mark-ids]") as HTMLElement | null;
        const ids = marked?.getAttribute("data-mark-ids")?.trim().split(/\s+/).filter(Boolean) ?? [];
        const first = ids[0];
        if (first) onSelectGroup(first);
      }}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={[rehypeWrapMathMarks, rehypeKatex]}
        components={components}
      >
        {markdown}
      </ReactMarkdown>
    </div>
  );
}
