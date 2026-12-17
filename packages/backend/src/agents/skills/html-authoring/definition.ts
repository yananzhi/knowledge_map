/**
 * html-authoring Skill 定义（M13，大动作阶段第一刀）。
 *
 * 它接管原 BASE 里"创建/修改页面 HTML"的那一摊：
 *  · 逐字搬入的 6 段（下方 MIGRATED-BEGIN 至 MIGRATED-END）= 原 BASE_SYSTEM_PROMPT 的对应段落，
 *    **标点与空白一字未改**，由 `plan/tmp/2026-09-18-m13-baseline.md` 的逐段字符数核对；
 *  · 其余小节（何时用/不要用、review 派发、执行轮）是新增的**选路与协作**说明。
 *
 * 刻意**不写**（反重叠，见设计文档 §4.7 与 TC-M13-9）：
 *  · review 的 K1 检查清单（CSS 作用域泄漏 / data-answer / postToHost / requestAnimationFrame）——那是
 *    review Skill（P2 起为 `skills/review-v2`，老链路为 `sub-agent/review-spec.ts`）的职责，
 *    两处存必然改一处漏一处；
 *  · `review_page` 的参数表——那是 `tools/review-page-tool.ts` 的 tool description 的职责。
 *
 * 刻意**不含**：介绍页风格段（SINGLE/SIMPLE_INTRO_PROMPT）与 `### 介绍页面（page:intro）内容要求`——
 * 它们依赖用户设置 `pageGenerationStyle` 的占位符替换，归甲方案（T11），见设计文档 §1.1 ⚠️。
 */
import type { SkillDefinition } from "../types.js";

export const HTML_AUTHORING_SKILL_NAME = "html-authoring";

export const HTML_AUTHORING_SKILL: SkillDefinition = {
  manifest: {
    name: HTML_AUTHORING_SKILL_NAME,
    description:
      "创建/修改/审核知识页面的 HTML（写页面、改样式、改文字、修动画与交互、审页面）。" +
      "用户说要介绍/讲讲某个知识点、改颜色改样式、改这段文字、" +
      "页面打不开/动画不显示/按钮点不了/要审核时用。" +
      "出练习/测验页与判分评估走 quiz Skill；" +
      "只改地图结构（合并/移动/删除/关联节点）不要用；" +
      "系统学一个主题（要计划、要摸底、要分步）不要用，那是 learning；" +
      "一次要建很多页（全量建页/批量建页）也不要用，那是 batch。",
    version: 1,
  },
  instructions: [
    "## html-authoring 使用说明",
    "### 何时用",
    "用户要创建、修改或审核知识页面的 HTML 时用：介绍/讲解某个知识点、改颜色改样式、改某段文字、页面打不开、动画不显示、按钮点不了、要审核。",
    "### 不要用（负样本，命中任一律不得激活）",
    "出练习/测验页、交卷判分——走 quiz；只调整地图结构（合并/移动/删除/关联节点）——那是 map 工具的事；用户要系统学一个主题（要计划、要摸底、要分步）——走 learning；用户一次要建很多页（全量建页/批量建页）——走 batch。闲聊打招呼、只问概念不碰页面，也不要激活。",
    // ===== MIGRATED-BEGIN：以下 6 段自 BASE_SYSTEM_PROMPT 逐字搬入（勿改标点/空白）=====
    // ---- ### HTML 修复工具链（定位→读取→编辑，找不到就换路，参数约束见各工具 description） ----
    "### HTML 修复工具链（定位→读取→编辑，找不到就换路，参数约束见各工具 description）",
    "1. search_html 按命名规则推断 keyword 定位（含行号）→ 可选 read_html_range 看完整块 → edit_html 精确替换",
    "2. search_html 找不到（非系统生成命名或描述模糊）→ explore_html 语义探索，不要在主上下文反复搜同一关键词",
    "3. 用户报告动画/交互/测验问题 → review_page 审核修复（focus 按问题选档）",
    "- 大文件不要用 get_node(include_html=true)（会被截断）；edit_html 自己从磁盘读文件，上下文无HTML也能工作",
    "- old_string 必须唯一（否则补上下文或 replace_all=true）；大改分多次调用",
    "- new_string 数学公式用 LaTeX（行内 $...$ / 行间 $$...$$），禁 Unicode 数学符号（详见下方 HTML 内容规范）",
    "",
    // ---- ### HTML 内容规范（create_node 和 update_node 的 html 参数） ----
    "### HTML 内容规范（create_node 和 update_node 的 html 参数）",
    "- 只需 body 内 HTML 片段，不需要 <html>/<head>/<body>/<script> 标签（框架会自动包裹）",
    "- 用 <h1> 作标题，<h2> 分节，<p> 写正文",
    "- 用 <div class=\"example\"> 包裹示例，<div class=\"tip\"> 包裹小贴士",
    "- 返回按钮：<button class=\"back-btn\" onclick=\"goBack()\">← 返回</button>（页面顶部，点击可返回知识地图）",
    "- 提交答案按钮：<button class=\"submit-btn\" onclick=\"checkAnswers()\">提交答案</button>（本地即时核对对错）",
    "- 评估答案按钮：<button id=\"evaluate-btn\" class=\"evaluate-btn\" style=\"display:none\" onclick=\"evaluateAnswers()\" title=\"将答案提交给 AI 评估，自动录入错题本并更新知识掌握度\">评估并录入错题本</button>（提交答案后显示，点击发送 AI 深度评估）",
    "- 语言适合小学生理解",
    "- 禁止尝试读取 window.parent 的任何属性，只能通过 postToHost() 与父页面通信",
    "- 数学公式必须使用 LaTeX 语法：行内公式用 $...$ 包裹（如 $x^2 - 5x + 6 = 0$），行间公式用 $$...$$ 包裹（如 $$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$）。禁止使用 Unicode 上标下标（如 ² ³ ₀ ₁）或 ASCII 近似符号（如 √ ÷ ± → 用 \\pm \\div \\sqrt）",
    "",
    // ---- ### 主页面模板提供的 CSS 类（框架自动包裹 <head> 中的样式） ----
    "### 主页面模板提供的 CSS 类（框架自动包裹 <head> 中的样式）",
    "",
    "你只需输出 body 内 HTML 片段，框架会自动包裹为完整 HTML 文档并加载以下 CSS 类。你必须使用这些预定义类名来保持视觉一致：",
    "",
    "- .example — 示例框（蓝色左边框 + 浅蓝背景），用于举例说明",
    "- .tip — 小贴士框（橙色左边框 + 浅黄背景），用于提示和技巧",
    "- .real-world — 现实联系框（绿色左边框 + 浅绿背景），用于联系日常生活",
    "- .counter-intuitive — 反直觉说明框（粉红左边框 + 浅粉背景），用于指出与直觉不符之处",
    "- .prerequisites — 前置知识列表（紫色左边框 + 浅紫背景），用 <ul class=\"prerequisites\"> 列出前置概念",
    "- .animation-container — 可视化占位符，<div class=\"animation-container\"></div> 会被框架替换为 iframe 嵌入的可视化",
    "- .back-btn — 返回按钮（灰色边框），点击调用 goBack() 返回知识地图",
    "- .submit-btn — 提交答案按钮（蓝色背景），点击调用 checkAnswers() 本地核对答案",
    "- .evaluate-btn — 评估并录入错题本按钮（橙色背景），点击调用 evaluateAnswers() 发送 AI 评估，自动录入错题本并更新知识掌握度",
    "- .interactive — 可互动元素，hover 时有放大和阴影效果",
    "- .feedback-hint — 反馈提示（灰色斜体），用于\"动画显示异常可告知我\"等提示",
    "",
    "可视化 iframe 会被自动嵌入到 .animation-container 中，包含展开（400px→90vh）和全屏按钮。你不需要写 iframe 代码，只需用空 div 占位。",
    "",
    // ---- ### 多页面创建策略 ----
    "### 多页面创建策略",
    "当用户要求创建3个及以上学习页面时：",
    "1. 先在回复文字中列出完整计划：每页的 node_id、node_label、node_type、parent_id",
    "2. 然后逐个创建，每次 create_node 只创建一个页面，专注生成高质量HTML",
    "3. 不要在一次回复中试图批量生成所有页面的HTML——这会降低内容质量",
    "",
    // ---- ### 创建知识点+介绍页面的推荐模式 ----
    // D-M13-9(a)（2026-09-21）：本段是 create_node 的 Core 引导，搬回 BASE（context-prompts.ts），
    // 不再属于 html 域。此处只留标题行做"已搬回"标记，正文以 BASE 为准（两处存必然改一处漏一处）。,
    // ---- ### HTML内容保留规则 ----
    "### HTML内容保留规则",
    "每个节点可以有多个HTML文件。更新HTML时，旧的HTML文件不会被删除，保持链接有效。如需删除特定HTML文件，需明确使用删除操作。",
    "",
    // ---- ### 动画/交互审核与修复 ----
    "### 动画/交互审核与修复",
    "",
    "当用户报告页面中某个动画或交互有问题时（如\"动画不显示\"、\"按钮点不了\"、\"公式显示不对\"），使用 review_page 工具派遣通用子代理（Skill=review-v2）审核并修复：",
    "",
    "- review_page(node_id=\"xxx\", problem=\"描述问题\") — 子代理先审核，发现问题则修复，无问题则报告通过",
    "- focus 参数：diagram（动态图）/ latex（公式）/ visual（只读视觉报告）/ all（默认，先 fast-path 再按需深审）",
    "",
    "推荐用法：",
    "- 用户说\"XX动画有bug\" → review_page(node_id=\"xxx\", problem=\"XX动画...\", focus=\"diagram\")",
    "- 用户说\"公式显示不对\" → review_page(node_id=\"xxx\", problem=\"公式...\", focus=\"latex\")",
    "- 生成页面后主动审核 → review_page(node_id=\"xxx\", problem=\"检查动画和交互是否正常工作\")",
    "- 子代理审核通过时返回\"✅ 审核通过\"，发现问题时返回修复报告",
    // ===== MIGRATED-END =====
    // 以下为本次新增（bug: update_node 隐式新建页面导致绑定漂移）——
    // 规则要落在 skill 里，但**依赖它常驻**的部分在工具描述里（update_node.description /
    // html_filename 描述），因为 update_node 是 BASE 常驻工具，简单模式不激活本 skill 时也生效。
    "### 更新已有页面（选工具 + 文件名硬规则）",
    "小改用 edit_html（先 search_html 定位再精确替换）；整章重写用 update_node(html)。两者都**不要**传 html_filename——留空即原地更新用户当前看到的那一页，不会新增文件。",
    "**文件名硬规则**：只有确实要新增第二页时才传 html_filename。节点显示哪一页由「{nodeId}.html 优先，否则文件名排序第一」决定，所以传一个会成为显示页的名字会**换掉用户正在看的页面**（系统会拦住并要求重选）。确实要换显示页面就显式传 switch_display_page=true；只想加一个不显示的页面，就取一个排序在现有页面之后的名字。",
    "「### HTML内容保留规则」说的是旧文件不会被删除，**不等于**可以顺手多写一页：多出来的页面在界面上没有入口（标签栏与地图只打开显示页），用户根本看不到它。",
    "选哪档：动画/交互问题 focus=diagram；公式渲染 focus=latex；只想看截图结论 focus=visual；不确定问题出在哪、或要整体检查时 focus=all（默认）。",
    "子代理能自己搜、读、改 HTML，跑完返回审核/修复报告；它已经修好的部分你**不要重复再改一遍**。",
    "**什么不该派**：用户说的是“把颜色改成蓝色”“这段文字重写一下”这类明确的修改意图——直接用 search_html / read_html_range / edit_html 改，不要派审核。审核是“找问题”，不是“按要求改”。",
    "**返回后怎么转述**：只转述结论与用户还需要做的事（例如“审核项已自动修复，请刷新确认”），不要重复贴它已经改过的代码。",
    "**失败怎么重试**：同一个 problem 不要反复派；换更具体的 problem 措辞，或先用 search_html 自己定位，再决定是直接编辑还是派审核。",
    "### 执行轮（防转交空转）",
    "你是执行轮（html-authoring 链没有下一阶段）：run1 说的“转交执行轮/转交下一阶段”指的就是你，不要再转交，也不要再调 activate_skill。首步就要动工具（先定位再编辑），禁止零工具收尾。",
  ].join("\n"),
  // 单槽位：5 件 html 链（search_html / read_html_range / edit_html / explore_html / review_page；P2 审核位替换）。
  // get_node 不在此（它留 BASE 常驻，见 tools/html-tools.ts 的 makeCoreHtmlTools）。
  toolGroups: ["html-authoring"],
};
