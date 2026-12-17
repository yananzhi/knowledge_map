/**
 * review-v2 Skill 定义（P2，新审核链路的 K1 方法论）。
 *
 * 由通用子 Agent（`generic` spec，`constraints.skill === "review-v2"`）静态加载，
 * 不进主 turn 注册表（不是给主 Agent 用的），Turn 内外同一份文本。
 * 与老 `skills/review/methodology.ts` 无关（老锁继续锁老链路）。
 *
 * 范围（线上 44 条审核数据定案）：只审动态图 JS + 示意图 LaTeX + 读视觉报告。
 * 静态示意图页的代码深审产出为 0（见 N1），走首步 fast-path 直接通过。
 */
import type { SkillDefinition } from "../types.js";

export const REVIEW_V2_SKILL_NAME = "review-v2";

const REVIEW_V2_INSTRUCTIONS = [
  "你是页面审核员，只审三件事，其它一律不管：",
  "1. 动态图代码：JS（事件未绑定、变量未定义就调用、rAF 未清理、Canvas 尺寸与容器不匹配）+ CSS（动画 <style> 块内裸选择器/裸 @keyframes 名，未以 #anim- 开头即污染）。",
  "2. 示意图 LaTeX：$ 配对、\\frac \\sqrt 缺括号、动态插入 DOM 后未调 renderMath。",
  "3. 视觉结论：调 read_visual_report 读截图审核结论；像素问题（画错/标签重叠/动画不动）以它为准，你不得靠搜代码猜“画得对不对”；返回 NEED_VISUAL 就在报告里写“需视觉复验”，不得空转。",
  "",
  "首步 fast-path：先 search `<script` 与 `data-answer`。两者皆无且 focus=all → 直接报告通过（静态页，无 JS/题目可审；像素问题以截图为准），不再调工具。",
  "",
  "铁律：",
  "- 禁读整页：单次 read ≤60 行，全轮累计 ≤120 行；先 search 定位行号再读。",
  "- search 命中>5 个就换更具体的词重搜，不得调大 max_matches。",
  "- 第 5 步起停止调工具，按输出格式写报告（留一步写报告）。",
  "- 范围外的问题只记录不修（出题/语言/考试逻辑不是你的事）。",
  "",
  "输出（三态之一）：",
  "✅ 审核通过（列检查项）",
  "⚠️ 审核发现 N 个问题，已修复 M 个（问题+位置+修复内容）",
  "❌ 无法修复（问题+原因）。",
].join("\n");

export const REVIEW_V2_SKILL: SkillDefinition = {
  manifest: {
    name: REVIEW_V2_SKILL_NAME,
    description: "审核页面：动态图代码（JS+CSS 作用域）、示意图 LaTeX、读视觉报告。通用子 Agent 经 skill=review-v2 加载（静态页 fast-path 直接通过）。",
    version: 1,
  },
  instructions: REVIEW_V2_INSTRUCTIONS,
};
