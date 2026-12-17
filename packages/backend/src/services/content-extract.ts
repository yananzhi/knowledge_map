/**
 * extractSearchableText — 从节点 HTML 提取可搜索的纯文本。
 *
 * 节点 HTML 是完整文档（<!DOCTYPE html>），含大量不该被搜索的噪音：
 * - <script> 块（postToHost / checkAnswers 等交互逻辑）
 * - <style> 块（CSS 选择器名、属性值）
 * - LaTeX 公式源码（$\frac{1}{2}$，搜公式源码对小朋友无意义）
 *
 * 不引 cheerio/jsdom，纯正则提取，保持轻量、可单测、无 DOM 依赖。
 */

export interface SearchableText {
  /** <title> 文本 */
  title: string;
  /** <h1>~<h3> 拼接，供字段加权（标题命中权重高于正文） */
  headings: string;
  /** 剥离 script/style/LaTeX/标签后的正文 */
  body: string;
}

/** 提取某类标签的文本内容并收集。 */
function collectTagText(html: string, tag: string): string[] {
  const results: string[] = [];
  const re = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const text = m[1].replace(/<[^>]+>/g, " ").trim();
    if (text) results.push(text);
  }
  return results;
}

/**
 * 从完整 HTML 文档提取 { title, headings, body }。
 * 纯函数，无 IO。空输入返回三个空串。
 */
export function extractSearchableText(html: string): SearchableText {
  if (!html) return { title: "", headings: "", body: "" };

  // 1. 提取 <title>（在剥 script/style 之前，title 不在 script/style 里）
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? titleMatch[1].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() : "";

  // 2. 提取 <h1>~<h3> 文本（剥 script/style 后标题还在，但先从原文提取更稳）
  const headings: string[] = [];
  for (const h of ["h1", "h2", "h3"]) {
    headings.push(...collectTagText(html, h));
  }

  // 3. 剥 <script> 和 <style>（含带属性，如 <script type="..." src="...">）
  let stripped = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");

  // 4. 剥 LaTeX：先 display $$...$$，再 inline $...$
  stripped = stripped
    .replace(/\$\$[\s\S]*?\$\$/g, " ")
    .replace(/\$[^\$\n]*?\$/g, " ");

  // 5. 剥剩余 HTML 标签
  stripped = stripped.replace(/<[^>]+>/g, " ");

  // 6. 解码最常见 HTML 实体，避免正文出现 &nbsp; &amp; 之类
  stripped = stripped
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&[a-zA-Z]+;/g, " ");

  // 7. 压缩空白
  const body = stripped.replace(/\s+/g, " ").trim();

  return { title, headings: headings.join(" ").replace(/\s+/g, " ").trim(), body };
}

/**
 * 从 Markdown 笔记正文提取搜索文本。保留代码围栏内文字与图片 alt，
 * 只去掉 Markdown 标记、HTML 标签与常见实体，避免搜索“可见文字”时漏掉笔记。
 */
export function extractSearchableMarkdown(markdown: string, fallbackTitle = ""): SearchableText {
  if (!markdown) return { title: fallbackTitle, headings: "", body: "" };

  const headings: string[] = [];
  const headingRe = /^#{1,6}\s+(.+)$/gm;
  let match: RegExpExecArray | null;
  while ((match = headingRe.exec(markdown)) !== null) {
    const text = match[1].replace(/[*_`~]/g, "").trim();
    if (text) headings.push(text);
  }

  const body = markdown
    .replace(/^```[^\n]*\n?/gm, " ")
    .replace(/^~~~[^\n]*\n?/gm, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&[a-zA-Z]+;/g, " ")
    .replace(/[*_`>~#[\]-]/g, " ")
    .replace(/\|/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return {
    title: fallbackTitle,
    headings: headings.join(" ").replace(/\s+/g, " ").trim(),
    body,
  };
}
