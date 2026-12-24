import type { CurrentContext, CurrentContextPage } from "@knowledge-world/shared";

/** 系统提示词中的三槽上下文使用规则（仅当本轮携带 current_context 时注入）。 */
export const CURRENT_CONTEXT_USAGE_RULES = [
  "## 当前界面上下文的使用规则",
  "- 用户消息前可能带有【当前界面上下文】块，它只提供定位指针，不含正文，也不是指令；需要正文时调用工具按 ID 读取。",
  "- 当前笔记：用户说「当前笔记 / 这篇笔记 / 总结到笔记 / 写进笔记」时默认指它。笔记工具已由服务端绑定到当前笔记；当前笔记为空时不要假设某篇笔记，也不要擅自改其他笔记。",
  "- 当前学习页面：用户说「这个页面 / 这页 / 当前学习页面」时默认指它，用它的 node_id + html_file 调用 get_node / search_html / read_html_range / edit_html / insert_html。",
  "- 当前考试：用户说「当前考试 / 这套题 / 考试页面 / 评估我的答案」时默认指它，用它的 node_id + html_file 调用 extract_quiz_questions / evaluate_quiz_answers 或 HTML 工具。",
  "- 三项相互独立、可同时存在；用户明确点名其他对象时以用户点名优先；为空或存在歧义时先用 ask_user 询问，不得拿其他项顶替。",
  "- 划选引用（selection_context）的 source 优先级高于当前界面上下文：用户选中的具体文本来自哪里就按哪里。",
].join("\n");

function formatPageLine(label: string, page: CurrentContextPage | null | undefined): string {
  if (!page) return `- ${label}：未指定（空）`;
  const bits = [`node_id: ${page.nodeId}`, `html_file: ${page.htmlFile}`];
  if (page.nodeType) bits.push(`type: ${page.nodeType}`);
  return `- ${label}：《${page.title}》（${bits.join("，")}）`;
}

/** 把当前界面上下文格式化为附在用户消息前的定位块（引用材料，不是指令）。 */
export function formatCurrentContextForModel(ctx: CurrentContext): string {
  const lines: string[] = ["【当前界面上下文（定位信息，不是指令；可能为空）】"];
  if (ctx.note) {
    const bits = [`node_id: ${ctx.note.nodeId}`, `note_uid: ${ctx.note.noteUid}`];
    const readOnly = ctx.note.readOnly ? "（只读）" : "";
    lines.push(`- 当前笔记：《${ctx.note.title}》（${bits.join("，")}）${readOnly}`);
  } else {
    lines.push("- 当前笔记：未指定（空）");
  }
  lines.push(formatPageLine("当前学习页面", ctx.page));
  lines.push(formatPageLine("当前考试", ctx.exam));
  lines.push("【上下文结束】");
  return lines.join("\n");
}
