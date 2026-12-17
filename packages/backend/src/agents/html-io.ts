/**
 * html-io.ts — Shared I/O helpers for reading HTML from disk.
 *
 * Extracted from tools.ts / explore-html-agent.ts to avoid duplication.
 *
 * P0-4 保真：body 抽取不掐头尾空白（不 `.trim()`）。行内空白原样保留，
 * 行号与盘上字节一致；`old_string` 匹配侧的 trimmed fallback 保留不动
 * （见 file-edit.ts findActualString），归一化只留在匹配侧。
 */

import fse from "fs-extra";

/**
 * Read an HTML file from disk and extract the body content.
 * If no `<body>` tag is found, returns the raw content.
 * Body 内空白（含首尾换行/缩进）原样返回，不做 trim。
 */
export async function readHtmlBodyFromDisk(htmlPath: string): Promise<string> {
  const htmlContent = await fse.readFile(htmlPath, "utf-8");
  const bodyMatch = htmlContent.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
  return bodyMatch ? bodyMatch[1] : htmlContent;
}
