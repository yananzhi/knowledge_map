/**
 * quiz Skill 定义（B3，大动作阶段第二刀）。
 *
 * 它接管原 BASE 里"测验评估"的那一摊：
 *  · 题页内容规范（题号/答案键/解析/表单/收集流程/状态持久化 + 四档难度阶梯）自 BASE 逐字搬入，
 *    现由 `./content-spec.ts` 单源持有，page-gen 子 agent（批量建题页那条路）读同一份；
 *  · 其余小节（何时用/不要用、难度确认、判分协作、执行轮）是**选路与协作**说明。
 *
 * 边界（见 plan/tmp/2026-09-22-b2-b3-b7-plan.md B3 节）：
 *  · 出练习/测验页**建页**走本 Skill（规范与建页能力同 Skill；writable 含 create/update_node）。
 *    改样式改文字类通用编辑走 html-authoring（两 Skill 以"是否测验页"分工，
 *    html-authoring manifest 已让出"出练习/选项重复"一路）。
 *  · S6 probe（出题/判定）留 learning（程序化 buildProbeQuizHtml，不读本规范），
 *    跨 Skill 经二次激活，不直调。
 *  · quiz-guard（运行时执行语义）不动，仍在 review-spec 调用点。
 *
 * 刻意**不写**（反重叠）：
 *  · review 的 K1 检查清单——`skills/review/methodology.ts` 的职责；
 *  · `evaluate_quiz_answers` 的参数表——`tools/quiz-tools.ts` description 的职责；
 *  · 批量任务的难度确认流程（何时 ask_user）——batch Skill 的职责，本 Skill 只声明档位口径。
 */
import type { SkillDefinition } from "../types.js";
import { QUIZ_CONTENT_SPEC_LINES } from "./content-spec.js";
import { DIFFICULTY_ASK_USER_OPTIONS, DIFFICULTY_ASK_USER_QUESTION } from "./difficulty.js";

export const QUIZ_SKILL_NAME = "quiz";

export const QUIZ_SKILL: SkillDefinition = {
  manifest: {
    name: QUIZ_SKILL_NAME,
    description:
      "出练习/测验页、判分评估（交卷、看对错、录错题本）。" +
      "用户说出一份练习/测验、交卷、评估答案、看错题时用。" +
      "单个知识点问答走普通对话；系统学一个主题（要计划、要摸底、要分步）走 learning；" +
      "改样式改文字走 html-authoring；一次建很多页走 batch。",
    version: 1,
  },
  instructions: [
    '## quiz 使用说明',
    '### 何时用',
    '用户要出练习/测验页、交卷判分、看错题时用：出一份练习、测验一下、这张卷子打多少分、评估我的答案、错题本。',
    '### 不要用（负样本，命中任一律不得激活）',
    '只问单个知识点（"什么是分数"）——走普通对话；用户要系统学一个主题（要计划、要摸底、要分步）——走 learning；只改页面样式文字不碰题目——走 html-authoring；一次要建很多页——走 batch。闲聊打招呼也不要激活。',
    // ===== MIGRATED-BEGIN：题页内容规范单源于 ./content-spec.ts，下面 spread 注入 =====
    // 逐字搬入（含原文行首缩进与重复编号的两个 "4."）；其中「6. 题型与难度」已升级为
    // difficulty.ts 的四档阶梯（原口径只有 "5-8 题 / 3-5 题"，无难度维度 = 默认偏简单的根因）。
    ...QUIZ_CONTENT_SPEC_LINES,
    // ===== MIGRATED-END =====
    '### 出题前先确认难度（缺难度信号时）',
    '用户没说要什么难度的题时——尤其是长程/批量任务里要批量出题——**先调 ask_user 问难度**，不要默认按"简单"出题：',
    `question="${DIFFICULTY_ASK_USER_QUESTION}"，options=${JSON.stringify(DIFFICULTY_ASK_USER_OPTIONS)}。`,
    '已有难度信号（用户说了简单/中等/难、要考推理、要应用题、给了年级或学段）就直接出，不要多问一轮。',
    '用户选「四级都要」→ 拆四页难度逐级递增，页面挂在同一概念节点下，'
      + 'node_id 用 {概念slug}-exercise-basic / {概念slug}-exercise-intermediate / {概念slug}-exercise-advanced / {概念slug}-exercise-challenge（数字段首非法，勿用 -2 风格后缀）。',
    '用户选了单档（如"中等"）→ 只出那一档的题，不要顺手把难题也塞进来；题量按该档要求给足。',
    '### 判分协作（工具分工）',
    '只了解题目结构不判分——用 extract_quiz_questions（只读），不要调 evaluate。',
    '用户交卷或说"评估我的答案"——用 evaluate_quiz_answers（node_id/html_file/user_answers），它返回评分、逐题解析、薄弱点并更新掌握度与错题本。',
    '**返回后怎么转述**：报总分与对错、逐题一句话解析、薄弱知识点下一步学什么；不要重复贴引擎已给的长解析。',
    '**失败怎么重试**：参数缺失（node_id/html_file/user_answers）先补齐再调；同一份答案不要反复重评。',
    '### 与 learning 探针的边界',
    'S6 系统学习中的摸底出题/判定（probe）归 learning，不归本 Skill：probe 是程序化建卷，不读本规范。用户在系统学习中交卷仍走本 Skill 判分（经二次激活，不直调 probe）。',
    '### 执行轮（防转交空转）',
    '你是执行轮：run1 说的"转交执行轮/转交下一阶段"指的就是你，不要再转交，也不要再调 activate_skill。首步就要动工具（先建页/先判分），禁止零工具收尾。',
  ].join('\n'),
  // 单槽位：quiz 2 件（evaluate_quiz_answers / extract_quiz_questions 整组搬）。
  toolGroups: ['quiz'],
};