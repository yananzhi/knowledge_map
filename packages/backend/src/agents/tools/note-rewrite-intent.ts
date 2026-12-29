import type { NoteChatTarget } from "@knowledge-world/shared";

/**
 * 整篇重写授权判定（纯函数，供发送路由与 ask_user 工具共用）。
 *
 * 权限边界：只认“用户自己说过/点过的明确整篇覆盖意图”，不认模型在工具参数里
 * 自称要重写。正则偏保守：命中明确的“整篇/全文/覆盖原文”等措辞才返回 true，
 * 带否定前缀或局部范围（第 N 段/某段/其中…）时一律不授权。
 */

type NoteIntent = NoteChatTarget["intent"];

const REWRITE_VERBS = "(?:重写|重排|重组|重新组织|重新整理|重新改写|再组织|改写|覆盖|重做|rewrite|overwrite|reorganize)";
const WHOLE_SCOPES = "(?:整篇|整份|全文|通篇|整稿|整篇笔记|整篇文档|整份笔记|整个笔记|整篇内容|全部内容|当前笔记|这篇笔记|本笔记|原文|原稿|原笔记|原文档|原来的?(?:文档|笔记|文件|稿子?|内容)|entire\\s+(?:note|document|page)|whole\\s+(?:note|document|page)|full\\s+(?:note|document)|this\\s+(?:note|document)|the\\s+(?:note|document)|original\\s+(?:note|document|file|text))";

const POSITIVE_PATTERNS: readonly RegExp[] = [
  // 范围在前、动作在后：整篇笔记…重写 / 全文…覆盖 / 原文…重排
  new RegExp(`${WHOLE_SCOPES}[\\s\\S]{0,16}?${REWRITE_VERBS}`, "i"),
  // 动作在前、范围在后：重写整篇 / 覆盖原文 / overwrite the note / rewrite entire note
  new RegExp(`${REWRITE_VERBS}[\\s\\S]{0,16}?${WHOLE_SCOPES}`, "i"),
  // “直接覆盖”“全部覆盖”等强信号
  /(?:直接|全部|整体|完全)[\s\S]{0,4}?覆盖/i,
  // “整篇替换”等范围替换信号（普通“局部替换/替换第二段”不算）
  /(?:整篇|整份|全文|通篇)[\s\S]{0,4}?替换/i,
];

const NEGATION_TAIL =
  /(?:不要|别|不用|不需要|不必|无需|勿|禁止|避免|暂不|先不|不再|切勿|不建议|不想|不|\bdon'?t\b|\bdo\s+not\b|\bnever\b|\bnot\b|\bwithout\b|\bcancel\b)(?:[^，。；,.;!?！？\n]{0,6})$/i;

const LOCAL_SCOPE_IN_MATCH =
  /(?:第\s*[0-9一二三四五六七八九十百千]+\s*(?:段|节|章|部分|块|行|条)|某(?:一)?(?:段|节|章|部分)|部分段落|其中|里的|中间的|(?:里|中)?(?:提到|说到|讨论|讲过)的|开头|结尾|末尾)/;

function hasUnnegatedRewriteRequest(text: string): boolean {
  for (const pattern of POSITIVE_PATTERNS) {
    const globalPattern = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    let match: RegExpExecArray | null;
    while ((match = globalPattern.exec(text)) !== null) {
      if (match[0].length === 0) {
        globalPattern.lastIndex += 1;
        continue;
      }
      const before = text.slice(Math.max(0, match.index - 14), match.index);
      if (NEGATION_TAIL.test(before)) continue;
      if (LOCAL_SCOPE_IN_MATCH.test(match[0])) continue;
      return true;
    }
  }
  return false;
}

/** 用户原文是否明确提出“整篇重写/覆盖原文”（带否定、限定局部的不算）。 */
export function isExplicitWholeNoteRewriteRequest(message: string): boolean {
  const text = message.normalize("NFKC").trim();
  if (!text) return false;
  return hasUnnegatedRewriteRequest(text);
}

/**
 * 结合本次发送的用户原文解析有效 intent。
 * 仅把页面级 append 升级为 rewrite；已有选区（replace-selection）等意图保持不变。
 */
export function resolveMessageNoteIntent(baseIntent: NoteIntent, message: string): NoteIntent {
  if (baseIntent !== "append") return baseIntent;
  return isExplicitWholeNoteRewriteRequest(message) ? "rewrite" : baseIntent;
}

export interface AskUserAnswerLike {
  readonly selected_options?: readonly string[];
  readonly free_text?: string;
  readonly timed_out?: boolean;
  readonly skipped?: boolean;
}

const AFFIRMATIVE_ANSWER =
  /^(?:确认|确定|是|对|好|好的|可以|行|同意|允许|继续|覆盖|重写|按|没问题|授权|yes|ok|okay|confirm|approve|go\s+ahead|rewrite|overwrite)/i;

const NEGATIVE_ANSWER =
  /(?:暂不|先不|不要|别|不用|不需要|不必|无需|不|否|取消|拒绝|算了|保留原文|保留原稿|先保留|keep\s+the\s+original|cancel|\bno\b|\bdon'?t\b|\bdo\s+not\b)/i;

/**
 * AskUser 回答是否构成“用户确认整篇重写并覆盖当前笔记”。
 * - 选项/自由文本本身是正向的整篇重写指令（例：“确认，按上述方式重写并覆盖全文”）；或
 * - 问题本身在明确询问整篇重写，且用户给了肯定答复（非否定/取消/跳过/超时）。
 */
export function isWholeNoteRewriteConfirmedByAskUser(question: string, answer: AskUserAnswerLike): boolean {
  if (answer.timed_out || answer.skipped) return false;
  const selected = (answer.selected_options ?? []).map((item) => item.trim()).filter(Boolean);
  const free = (answer.free_text ?? "").trim();
  const answerText = [...selected, ...(free ? [free] : [])].join("\n").normalize("NFKC").trim();
  if (!answerText) return false;
  if (hasUnnegatedRewriteRequest(answerText)) return true;
  const normalizedQuestion = question.normalize("NFKC").trim();
  if (!hasUnnegatedRewriteRequest(normalizedQuestion)) return false;
  if (NEGATIVE_ANSWER.test(answerText)) return false;
  return AFFIRMATIVE_ANSWER.test(answerText);
}
