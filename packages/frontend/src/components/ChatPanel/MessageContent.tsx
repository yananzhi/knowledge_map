import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import type { ReactNode } from "react";
import { collapseDoubleBackslashLatex } from "@knowledge-world/shared";

/**
 * Renders a chat message's markdown content with the custom-protocol link
 * handling described in CLAUDE.md ("ReactMarkdown 会清空非标准协议 URL").
 *
 * ReactMarkdown normalizes URLs and clears href for non-standard protocols
 * (settings://, manual://). To survive that normalization we pre-process the
 * markdown: rewrite `[text](settings://)` and `[text](manual://page_id)` into
 * fake hash URLs (`#kw-settings`, `#kw-manual--page_id`), then intercept those
 * in the `a` component renderer and turn them into clickable spans that call
 * the parent-provided handlers.
 *
 * Links pointing at in-app lesson pages (`/api/pages/{userId}/{nodeId}/{file}`,
 * sometimes copied verbatim by the model from tool results as absolute URLs)
 * are intercepted too and routed through `onOpenPage`, so they open in the
 * app's PageViewer tab instead of a new browser tab.
 *
 * Extracted from ChatPanel.tsx — pure presentation, no state, no refs.
 */

/** 识别指向本应用学习页面的链接（/api/pages/{userId}/{nodeId}/{file}），返回站内路径 */
export function appPagePathOf(href: string): string | null {
  let pathname: string;
  if (/^https?:\/\//i.test(href)) {
    try {
      pathname = new URL(href).pathname;
    } catch {
      return null;
    }
  } else if (href.startsWith("/")) {
    pathname = href;
  } else {
    return null;
  }
  return /^\/api\/pages\/[^/]+\/[^/]+\/[^/]/.test(pathname) ? pathname : null;
}

/** 链接文本扁平化为纯文本（作为应用内 tab 标题） */
function linkTextOf(children: ReactNode): string | undefined {
  const parts = Array.isArray(children) ? children : [children];
  const text = parts.map((c) => (typeof c === "string" ? c : "")).join("").trim();
  return text || undefined;
}

const linkSpanStyle = {
  cursor: "pointer",
  color: "#4a90d9",
  textDecoration: "underline",
  fontWeight: 500,
} as const;

export function MessageContent({
  content,
  streaming,
  onOpenHelpPage,
  onOpenSettings,
  onOpenPage,
  t,
}: {
  content: string;
  streaming: boolean;
  onOpenHelpPage?: (pageId: string) => void;
  onOpenSettings?: () => void;
  /** 应用内打开学习页（PageViewer tab）；缺省时页面链接退回新浏览器标签 */
  onOpenPage?: (url: string, title?: string) => void;
  t: (key: string, options?: any) => string;
}) {
  if (!content && streaming) return <span>{"▍"}</span>;

  // Pre-process content: replace custom-protocol markdown links with a format
  // that ReactMarkdown won't strip (see file header for rationale).
  let processed = content;
  // Replace [text](settings://) with [text](#kw-settings)
  processed = processed.replace(
    /\[([^\]]+)\]\(settings:\/\/\)/g,
    '[$1](#kw-settings)'
  );
  // Replace [text](manual://page_id) with [text](#kw-manual--page_id)
  processed = processed.replace(
    /\[([^\]]+)\]\(manual:\/\/([^)]+)\)/g,
    '[$1](#kw-manual--$2)'
  );
  // Bug2: LLM often emits \(...\) / \[...\] delimiters, but remark-math only
  // understands $...$ / $$...$$. Normalize so KaTeX can render.
  // Inline code (`...`) and code blocks (```...```) are stashed in placeholders
  // first, so examples that explain LaTeX syntax itself (e.g. `\(x\)`) keep
  // their literal display. Unclosed delimiters (mid-streaming) are left alone
  // and render once completed.
  const codeStash: string[] = [];
  processed = processed.replace(/(```[\s\S]*?```|`[^`\n]+`)/g, (m) => {
    codeStash.push(m);
    return `KWCODESTASH${codeStash.length - 1}END`;
  });
  // LLM 有时会把 JSON 转义习惯带进聊天正文（`\\times` / `\\pi`），KaTeX 会把
  // `\\` 当换行导致命令失效（2026-09-07 实证）。已在 code-stash 之后执行，
  // 只收敛已知命令，真换行与代码块不受影响。后端 twin：html-templates.ts。
  processed = collapseDoubleBackslashLatex(processed);
  processed = processed.replace(/\\\[([\s\S]+?)\\\]/g, (_, inner) => `$$${inner}$$`);
  processed = processed.replace(/\\\(([\s\S]+?)\\\)/g, (_, inner) => `$${inner}$`);
  processed = processed.replace(/KWCODESTASH(\d+)END/g, (_, i) => codeStash[Number(i)] ?? "");

  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkMath]}
      rehypePlugins={[rehypeKatex]}
      components={{
        a: ({ href, children }) => {
          // Intercept our custom hash-based links
          if (href === "#kw-settings" && onOpenSettings) {
            return (
              <span
                role="link"
                tabIndex={0}
                onClick={onOpenSettings}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpenSettings();
                  }
                }}
                style={linkSpanStyle}
              >
                {children}
              </span>
            );
          }
          if (href?.startsWith("#kw-manual--") && onOpenHelpPage) {
            const pageId = href.replace("#kw-manual--", "");
            return (
              <span
                role="link"
                tabIndex={0}
                onClick={() => onOpenHelpPage(pageId)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpenHelpPage(pageId);
                  }
                }}
                style={linkSpanStyle}
                title={t("chat.viewManual", { pageId })}
              >
                {children}
              </span>
            );
          }
          // In-app lesson pages: open inside the app's PageViewer tab instead of
          // a new browser tab (the model often copies /api/pages/... URLs from
          // tool results into the reply body). Absolute URLs on any host are
          // normalized to the local path — page content is always served locally,
          // so this can never load a remote document.
          if (href && onOpenPage) {
            const pagePath = appPagePathOf(href);
            if (pagePath) {
              const label = linkTextOf(children);
              return (
                <span
                  role="link"
                  tabIndex={0}
                  onClick={() => onOpenPage(pagePath, label)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onOpenPage(pagePath, label);
                    }
                  }}
                  style={linkSpanStyle}
                >
                  {children}
                </span>
              );
            }
          }
          // Regular links: open in new tab
          return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
        },
      }}
    >
      {processed}
    </ReactMarkdown>
  );
}
