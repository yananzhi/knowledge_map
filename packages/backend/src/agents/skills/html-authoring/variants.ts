/**
 * variants.ts — html-authoring 的 runN 条件系统段（T11 甲方案，D-M13-2）。
 *
 * 背景：run1 的 SIMPLE/SINGLE_INTRO_PROMPT（含 edit_html 三步）与激活协议（本轮禁建页）
 * 指令冲突（T9 实测 9 个 single-file mock 用例失败）。甲方案把条件段搬进 Skill 的
 * runNSystemVariants，run1 只剩激活协议，冲突消失；single-file 模式 run1 再省 2 266 字符。
 *
 * text 逐字引用 context-prompts.ts / context.ts 的原文常量（不手抄）：
 *  · simple/single-file 两段互斥（缺省 simple：`!== "single-file"` 即 simple）；
 *  · 介绍页要求段含 `{{PAGE_GEN_ITEM1/5}}` 占位符，求值时按 env.pageGenerationStyle 替换
 *    （animation→动图文案，auto→自选文案，其余缺省 diagram，与 buildSystemPrompt 旧逻辑同义）；
 *  · viz-style-* 三段互斥：显式意图钉死风格，auto 段教 LLM 按内容自选
 *    （动图：时序/运动/操作演示；示意图：结构/分类/静态关系）；
 *  · always 块仅 single-file + always 时注入。
 */
import type { SkillRunEnv, SkillSystemVariant } from "../types.js";
import {
  INTRO_ITEMS_ANIMATION,
  INTRO_ITEMS_DIAGRAM,
  type IntroPageGenItems,
  SIMPLE_INTRO_PROMPT,
  SINGLE_FILE_INTRO_PROMPT,
} from "../../context-prompts.js";
import { KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES } from "../../answer-analysis-spec.js";

/** 介绍页要求段（含占位符原文，T11 之前常驻 BASE；搬入后 BASE 不再含本段）。 */
export const INTRO_REQUIREMENTS_SECTION = `### 介绍页面（page:intro）内容要求
每个介绍页面**必须**包含以下所有部分，内容要充实详细，不要简短敷衍：

1. {{PAGE_GEN_ITEM1}}

2. **现实问题联系**：每个知识点都必须说明它解决现实中的什么问题，或者举出日常生活中人们常见的事物作为例子。把知识与用户能感知的现实场景联系起来——这是最好的学习方法。使用 <div class="real-world"> 包裹现实联系的段落。

3. **前置概念（必须放最前）**：纯理论概念一定有需要先掌握的前置知识，必须列出"学习本节前，你需要先了解："，然后用 <ul class="prerequisites"> 列出前置概念。每个前置概念用简短的一句话说明它和当前知识的关系。**页面从上到下的顺序必须是：<h1>标题 → 前置概念（<ul class="prerequisites">）→ 现实问题联系 → 核心概念讲解 → 反直觉之处。前置概念是全页第一块正文内容，绝不允许放在核心讲解之后或页面末尾。**

4. **反直觉之处**：如果知识点存在与日常直觉不符的地方，**必须**用 <div class="counter-intuitive"> 单独列出，并详细解释**为什么**反直觉。不能省略或一笔带过。

5. {{PAGE_GEN_ITEM5}}

6. **带答案的题目解析**：页面里如配有带答案的题目（例题/试一试/小测），必须按下面要求给出完整解析（自包含样式，不依赖共享 CSS 类，可用 <details> 折叠，展开后完整）：
${KNOWLEDGE_PAGE_ANSWER_ANALYSIS_RULES}`;

/** always 强制审核块（P2 改调 review_page；single-file 限定已删——新审核与生成模式无关）。 */
export const ALWAYS_REVIEW_BLOCK = `

⚠️ **自动审核模式已启用**：每次 create_node 生成介绍页后，你**必须**调用 review_page(node_id="xxx", problem="审核页面框架、文本内容和布局结构", focus="all") 审核。这是强制步骤，不能跳过。`;

/** 关闭档行为（P2 开关新语义：off 只禁主动派，显式要求仍可调；复习/判分不是审核）。 */
export const REVIEW_OFF_NOTE = `### 关闭档审核行为（审核功能已关闭自动触发）
审核开关当前为关闭档：**禁止**主动调用 review_page。你仍然可以用 search_html/read_html_range/edit_html 按用户要求直接改页面。
仅当用户本轮**明确要求**审核页面（"审核一下这页""检查动画为什么不动"）时才可调用 review_page。
注意区分："帮我复习分数"是学习请求（走 learning/quiz），"检查我的答案"是判分（走 quiz），都不是页面审核。`;

/** auto 档的 item1/item5：教 LLM 按章节内容自选动图或示意图（用户未指定时用）。 */
export const INTRO_ITEMS_AUTO: IntroPageGenItems = {
  item1: `**可视化（按需选择动图或示意图）**：每个需要可视化的章节只选一种——涉及时序变化、运动过程、操作演示的内容用动图（纯 CSS 动画 @keyframes / SVG / 简单内联 JS 交互）；讲结构、分类、静态关系的内容用静态示意图（SVG 或 CSS 绘制即可）。不要默认全做动图。使用 CSS 类名：animation-container 包裹可视化区域，interactive 标记可互动元素。`,
  item5: `**内容简洁易懂**：每个章节用 2-3 段文字把概念讲清楚，配一个 example 或可视化（动图/示意图按需选择）。`,
};

/** 用户消息中的可视化风格显式意图（both = 两边都点名，交给 auto 裁决）。 */
export type PageStyleIntent = "diagram" | "animation" | "both" | null;

/** 本 turn 生效风格：显式意图直达，both/未指定走 auto（LLM 按内容自选）。 */
export type EffectivePageStyle = "diagram" | "animation" | "auto";

const ANIMATION_KEYWORDS = ["动图", "动画", "动起来", "会动", "交互式", "可交互"] as const;
const DIAGRAM_KEYWORDS = ["示意图", "静态图", "静态", "结构图", "流程图"] as const;
const NEG_WORDS = /(不要|不用|别|停止|停掉|关闭|关掉|去掉|删除|取消|禁止)/;

/**
 * 从用户消息识别可视化风格的显式意图（纯字符串匹配，无副作用）。
 * 按标点分句投票：肯定提动图→ animation 票，肯定提示意图→ diagram 票；
 * "不要动画"类否定按"拒绝哪边"反投（拒动图→ diagram 票，拒示意图→ animation 票）。
 * 票数一边倒即显式意图；持平/两边都点名（如"动图和示意图都要"）→ both，交给 auto 裁决。
 */
export function detectPageStyleIntent(userMessage: string | undefined | null): PageStyleIntent {
  const msg = userMessage ?? "";
  if (!msg) return null;
  const clauses = msg.split(/[，。！？；、\n]/).map((c) => c.trim()).filter(Boolean);
  let animVotes = 0;
  let diagVotes = 0;
  for (const clause of clauses.length > 0 ? clauses : [msg]) {
    const hasAnim = ANIMATION_KEYWORDS.some((k) => clause.includes(k));
    const hasDiag = DIAGRAM_KEYWORDS.some((k) => clause.includes(k));
    if (!hasAnim && !hasDiag) continue;
    const neg = NEG_WORDS.test(clause);
    if (!neg) {
      if (hasAnim) animVotes += 1;
      if (hasDiag) diagVotes += 1;
    } else {
      // 否定句：拒绝哪边就给另一边投票（"不要动画"→示意图票）
      if (hasAnim) diagVotes += 1;
      if (hasDiag) animVotes += 1;
    }
  }
  if (animVotes === 0 && diagVotes === 0) return null;
  if (animVotes > 0 && diagVotes === 0) return "animation";
  if (diagVotes > 0 && animVotes === 0) return "diagram";
  return "both";
}

/**
 * 算出本 turn 生效风格：显式意图优先；both/未指定 → auto（fallback 为全局设置，缺省 diagram，
 * 供 auto 决策"难以判断时偏向哪边"用，显式模式下忽略）。
 */
export function resolveEffectivePageStyle(
  userMessage: string | undefined | null,
  configured: "diagram" | "animation" | undefined,
): { style: EffectivePageStyle; fallback: "diagram" | "animation" } {
  const fallback = configured ?? "diagram";
  const intent = detectPageStyleIntent(userMessage);
  if (intent === "animation") return { style: "animation", fallback };
  if (intent === "diagram") return { style: "diagram", fallback };
  return { style: "auto", fallback };
}

/** 占位符替换：animation/animation 文案，auto 用自选文案，其余（含缺省）走 diagram。 */
export function resolveIntroItems(
  text: string,
  pageGenerationStyle?: SkillRunEnv["pageGenerationStyle"],
  fallback?: SkillRunEnv["pageGenerationStyleFallback"],
): string {
  const items =
    pageGenerationStyle === "animation"
      ? INTRO_ITEMS_ANIMATION
      : pageGenerationStyle === "auto"
        ? INTRO_ITEMS_AUTO
        : INTRO_ITEMS_DIAGRAM;
  const fallbackWord = fallback === "animation" ? "动图" : "静态示意图";
  return text
    .replace("{{PAGE_GEN_ITEM1}}", items.item1)
    .replace("{{PAGE_GEN_ITEM5}}", items.item5)
    .split("{{PAGE_GEN_FALLBACK}}")
    .join(fallbackWord);
}

/** 显式示意图档的风格钉子：压住 SIMPLE/SINGLE 里无条件的"动画"措辞。 */
export const VIZ_STYLE_DIAGRAM_NOTE = `### 可视化风格（本轮：示意图为主）
用户没有要求动图（或明确要静态图），本轮所有可视化一律用静态示意图：SVG 或 CSS 绘制即可，不要写 CSS @keyframes 动画、不要写 JS 交互。plan_intro_page 的可视化描述只写静态效果。`;

/** 显式动图档的风格钉子（刻意不用"用 SVG 或 CSS 绘制示意图"一语，防与 diagram 档混淆）。 */
export const VIZ_STYLE_ANIMATION_NOTE = `### 可视化风格（本轮：动图为主）
用户明确要动图/动画，本轮可视化尽量做动图或可互动元素：纯 CSS 动画（@keyframes）、SVG 图形或简单内联 JS 交互，并按介绍页要求加反馈提示。plan_intro_page 的可视化描述写清交互方式与视觉效果。`;

/** auto 档的风格钉子：核心决策规则——什么内容用动图、什么用示意图。 */
export const VIZ_STYLE_AUTO_NOTE = `### 可视化风格（本轮：按内容自选）
用户没有指定要动图还是示意图，由你按每个章节的内容自行决定，每个可视化只选一种：
- 涉及时序变化、运动过程、操作演示（如光的传播、小球滑动、天平称量）→ 用动图（CSS @keyframes / SVG / 简单内联 JS）。
- 讲结构、分类、静态关系（如教室物品分布、图形种类、公式含义）→ 用静态示意图（SVG 或 CSS 绘制即可）。
- plan_intro_page 里每个章节注明选择了动图还是示意图及一句话理由。
- 难以判断时偏向{{PAGE_GEN_FALLBACK}}；不要默认全做动图（动图生成慢）。`;

/**
 * S6.2：视觉自检的**条件段**（与 `always-review` 互斥，措辞从属化）。
 *
 * ## 这里是意图声明要求的**唯一出处**
 * 它曾经无条件写在 `INTRO_ITEMS_*` 与 `VIZ_STYLE_*_NOTE` 里 —— 那样
 * `visual_review_mode = "off"` 时提示词仍会要求标属性，违背 S5 通过标准的
 * "`off` 档 = 提示词无痕"。现已**全部搬到这里**，由 `when` 决定出现与否。
 *
 * ## 为什么 kind 写成通用说法
 * 本段是**一段文本**，无法按 `pageGenerationStyle` 变出不同字面量
 * （`resolveRunNVariants` 只提供 `{{PAGE_GEN_FALLBACK}}` 一个占位符）。
 * 所以只说"`diagram` 或 `animation`，与所选风格一致"——风格本身由上面
 * 的 `VIZ_STYLE_*_NOTE` 决定，模型据此推得出该写哪个。
 *
 * ⚠️ 声明必须在 `HTML_AUTHORING_RUNN_VARIANTS` **之前**（后者在模块求值期就引用它，
 * 放到后面会 TDZ 崩）。
 */
export const VISUAL_SELF_CHECK_NOTE = `### 附加：生成后会自动做一次视觉检查
本页生成完成后，系统会自动截图并让视觉模型核对画面是否真的做到了你声明的意图。
因此每个可视化容器（\`animation-container\`）都必须标注：
- \`data-viz-intent="…"\` —— **一句话**说清这个可视化要让学生看懂什么。
  必须**可核对**：写"展示相关知识"这类空话等于没写，检查时无从对照。
- \`data-viz-kind="diagram"\` 或 \`"animation"\` —— 与上面选定的可视化风格一致。`;

/** html-authoring 的 runN 条件段（数组序 = 追加序）。 */
export const HTML_AUTHORING_RUNN_VARIANTS: readonly SkillSystemVariant[] = [
  {
    id: "simple-intro",
    when: (env) => env.introGenerationMode !== "single-file",
    text: SIMPLE_INTRO_PROMPT,
  },
  {
    id: "single-file-intro",
    when: (env) => env.introGenerationMode === "single-file",
    text: SINGLE_FILE_INTRO_PROMPT,
  },
  {
    id: "intro-requirements",
    when: () => true,
    text: INTRO_REQUIREMENTS_SECTION,
  },
  {
    id: "viz-style-diagram",
    when: (env) => env.pageGenerationStyle === undefined || env.pageGenerationStyle === "diagram",
    text: VIZ_STYLE_DIAGRAM_NOTE,
  },
  {
    id: "viz-style-animation",
    when: (env) => env.pageGenerationStyle === "animation",
    text: VIZ_STYLE_ANIMATION_NOTE,
  },
  {
    id: "viz-style-auto",
    when: (env) => env.pageGenerationStyle === "auto",
    text: VIZ_STYLE_AUTO_NOTE,
  },
  {
    id: "always-review",
    // P2：always 不再限定 single-file（新审核与生成模式无关，simple/simple-file 一律强制）。
    when: (env) => env.reviewAnimationMode === "always",
    text: ALWAYS_REVIEW_BLOCK,
  },
  {
    id: "review-off",
    when: (env) => env.reviewAnimationMode === "off",
    text: REVIEW_OFF_NOTE,
  },
  {
    // S6.2：视觉自检的条件段。
    //
    // 三条约束（§18.8 + §17.8.4）：
    //  1. **走变体，不改 Skill instructions** —— 后者有 4080 字符硬锁
    //  2. **与 `always-review` 互斥** —— K1 anchor 反重叠锁禁止两段争同一主语
    //  3. **措辞从属化** —— 写成从句，不另起一段
    id: "visual-self-check",
    when: (env) =>
      env.visualReviewMode !== undefined &&
      env.visualReviewMode !== "off" &&
      // 与 always-review 互斥（同一 turn 不同时出现；P2 起 always-review 不再限 single-file，
      // 互斥跟着走：任何 always 档本段都让位）
      env.reviewAnimationMode !== "always",
    text: VISUAL_SELF_CHECK_NOTE,
  },
];

/** 按 env 求值 variants（命中段按数组序拼 `\\n`，占位符已替换）。 */
export function resolveRunNVariants(
  variants: readonly SkillSystemVariant[] | undefined,
  env: SkillRunEnv,
): string {
  if (!variants || variants.length === 0) return "";
  const parts: string[] = [];
  for (const v of variants) {
    if (v.when(env)) parts.push(resolveIntroItems(v.text, env.pageGenerationStyle, env.pageGenerationStyleFallback));
  }
  return parts.join("\n");
}
