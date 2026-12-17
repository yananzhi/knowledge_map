/**
 * B1：后端确定性 HTML 链接追加。
 *
 * 模型在生成/修改 HTML 后经常不在正文里贴链接（纯提示词不可靠），本模块在
 * turn 收尾时做确定性兜底：本轮工具卡片里有成功页面的 link、且正文尚未包含
 * 该 URL 时，追加一段 markdown 链接（前端 MessageContent 已能拦截
 * `/api/pages/…` 站内打开，无需前端改动）。
 *
 * 纯函数：易单测；实际拼装由 agent-flow 在 persist 之前调用，
 * 并把返回值作为 text 事件补发（live 前端同步看到）。
 */

import type { ChatToolResult } from "@knowledge-world/shared";

/** 只取学习主页面：viz 内页不打扰（该功能已废弃、实际已不存在，双保险过滤）。 */
function isMainPageLink(link: string): boolean {
  return link.startsWith("/api/pages/") && !link.includes("/viz/");
}

/** 去掉 query/hash，用于"正文是否已含该链接"比较（兼容模型复制的绝对 URL）。 */
export function pageLinkPath(link: string): string {
  return link.split("?")[0]!.split("#")[0]!;
}

/** 正文是否已包含该页面链接（相对路径或任意 host 的绝对 URL 均算包含）。 */
export function contentHasPageLink(content: string, link: string): boolean {
  const path = pageLinkPath(link);
  return path.length > 0 && content.includes(path);
}

/** 链接文本消毒：单行、截断、转义 markdown 链接文本里的方括号。 */
export function sanitizeLinkLabel(display: string | undefined): string {
  const label = (display ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, 40).trim();
  const safe = label.replace(/\[/g, "［").replace(/\]/g, "］");
  return safe.length > 0 ? safe : "查看页面";
}

/**
 * 计算应追加的链接段落。无缺失返回 ""（调用方直接跳过，不污染文本）。
 *
 * @param content 本轮 assistant 正文（累计 fullContent）
 * @param cards 本轮持久化工具卡片（persistedToolResults，同 SSE 卡片一致）
 */
export function buildPageLinkAppendix(
  content: string,
  cards: ReadonlyArray<Pick<ChatToolResult, "display" | "link" | "status">>,
): string {
  const seen = new Set<string>();
  const missing: Array<{ label: string; link: string }> = [];
  for (const card of cards) {
    if (card.status !== "success") continue;
    if (typeof card.link !== "string" || !isMainPageLink(card.link)) continue;
    const path = pageLinkPath(card.link);
    if (seen.has(path)) continue;
    seen.add(path);
    if (contentHasPageLink(content, card.link)) continue;
    missing.push({ label: sanitizeLinkLabel(card.display), link: pageLinkPath(card.link) });
  }
  if (missing.length === 0) return "";
  const lines = missing.map(({ label, link }) => `- [${label}](${link})`);
  return `\n\n---\n📄 本次更新的学习页面：\n${lines.join("\n")}\n`;
}
