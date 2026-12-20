import type { SelectionContext, SelectionSource } from "@knowledge-world/shared";

export type Translate = (key: string, options?: Record<string, unknown>) => string;

/** 菜单/消息气泡上展示的来源标题（不含位置）。 */
export function describeSelectionSource(source: SelectionSource, t: Translate): string {
  if (source.type === "page") {
    const title = source.pageTitle || source.nodeLabel || t("selection.untitledPage");
    return t("selection.source.page", { title });
  }
  if (source.type === "note") {
    return t("selection.source.note", { title: source.noteTitle });
  }
  const detail = source.questionTitle
    ?? (source.questionIndex !== undefined ? t("selection.questionIndex", { index: source.questionIndex + 1 }) : "");
  return detail
    ? t("selection.source.wrongbook", { title: detail })
    : t("selection.source.wrongbookFallback");
}

/** 菜单/消息气泡上展示的位置信息（章节 / 字段 / 偏移）。 */
export function describeSelectionLocation(context: SelectionContext, t: Translate): string {
  const parts: string[] = [];
  const { location } = context;
  if (location.headingPath.length > 0) {
    parts.push(location.headingPath.join(" › "));
  }
  if (location.field) {
    parts.push(t(`selection.field.${location.field}`));
  }
  if (location.startOffset !== undefined && location.endOffset !== undefined) {
    parts.push(t("selection.charRange", { start: location.startOffset, end: location.endOffset }));
  }
  if (location.viewportRatio !== undefined) {
    parts.push(t("selection.viewportRatio", { percent: Math.round(location.viewportRatio * 100) }));
  }
  return parts.join(" · ");
}

/** 预设按钮点击：预设提示词 + 用户补充要求（非空时换行追加）。 */
export function composePresetPrompt(presetPrompt: string, userInput: string): string {
  const extra = userInput.trim();
  return extra ? `${presetPrompt}\n${extra}` : presetPrompt;
}

/** 「发送到会话」：用户输入优先，空输入用兜底提示词。 */
export function resolveSendPrompt(userInput: string, t: Translate): string {
  const trimmed = userInput.trim();
  return trimmed || t("selection.defaultPrompt");
}
