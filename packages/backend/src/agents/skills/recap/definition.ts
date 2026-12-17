/**
 * Recap Skill 定义（C 第三 Skill，平台化证明）。
 *
 * 只读总结能力：用户要总结/回顾已学内容时激活，用 base 只读工具
 * （search_nodes/get_node）+ content-search 槽位（search_content 跨节点正文定位）
 * 找页并汇总。run2 纯只读工具（零写工具），无下一阶段。
 *
 * 触发词与 batch/learning 零交集（防选路 flicker，F 专轮正在理选路）：
 * - batch：批量建页（3+/批量/全量建页）
 * - learning：系统学/规划/继续学/确认建页
 * - recap：总结已学（过去时、只读、非问答非建页非规划）
 */
import type { SkillDefinition } from "../types.js";

export const RECAP_SKILL_NAME = "recap";

export const RECAP_SKILL: SkillDefinition = {
  manifest: {
    name: RECAP_SKILL_NAME,
    description:
      "总结回顾已学内容（把已建好的页面/已学过的概念汇总成一份回顾）。用户说总结一下/回顾一下/汇总一下学了什么时用。" +
      "只读汇总，不建页、不规划、不问答：单个知识点问答走普通对话，批量建页走 batch Skill，系统学习走 learning Skill。",
    version: 1,
  },
  // search_content 槽位：总结回顾需按正文内容定位页面（search_nodes 只查元数据）。
  // manifest 冻结（改一字即全局录制失效）；toolGroups 只影响 recap run2 装配。
  toolGroups: ["content-search"],
  instructions: [
    "## Recap Skill 使用说明",
    "### 何时用",
    "用户要总结回顾已学内容（总结一下/回顾一下/汇总学了什么）时用。只读汇总，不产生新内容。",
    "### 怎么做（只读，复用 base 工具 + content-search 槽位，不载新写工具）",
    "按名找页用 search_nodes，按内容找页用 search_content（如哪页讲过通分），定位到节点后 get_node 读页" +
    "（只读结构/摘要，不实现实 HTML 全量拼接），按主题汇总成一份回顾：学了几个概念、各一句话要点、还剩什么没学。",
    "### 禁止",
    "禁任何写工具（create_node/update_node/edit_html 等一律不得调，run2 写拦截兜底）；禁建学习计划（那是 learning）；禁批量建页（那是 batch）；禁转交其他 Skill（recap 链无下一阶段，收尾即终 run）。",
    "你是执行轮（recap 链没有下一阶段）：run1 说的“转交执行轮/转交下一阶段”指的就是你，不要再转交。首轮必须先调只读工具再说话，只寒暄不调工具等于没干活。",
  ].join("\n"),
};
