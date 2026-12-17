/**
 * tool-names.ts — quiz 涉及的**工具名常量**（叶子模块，零运行时 import）。
 *
 * 沿用 `skills/html-authoring/tool-names.ts` 的先例：装配表只依赖名字，
 * 不 import 工具实现（quiz-tools → quiz-evaluate → services，避免模块求值环）。
 *
 * ⚠️ 与工具实现的一致性由测试锁：`quiz-slot` 断言（见 definition.test.ts B3 用例）
 * 校验槽位解析出的 key 序列；写白名单数据面由 skill-assembly-write-guard 覆盖。
 */

/** quiz 2 件（`quiz` 槽位的装配结果，**序即装配序** = makeQuizTools 返回序）。 */
export const QUIZ_TOOL_NAMES = [
  "evaluate_quiz_answers",
  "extract_quiz_questions",
] as const;

/**
 * quiz 执行轮的写白名单（runN 只放行这些写工具）。
 *
 * 推导依据（逐件核过 `readOnly`/`mapDirty`）：
 *  · `evaluate_quiz_answers` —— 判分 + 错题本 + 画像回写（`mapDirty: true`，唯一写工具）；
 *    `extract_quiz_questions` 是 `readOnly: true`，`wrapTool` 先行放行，**不需要**进白名单；
 *  · `create_node` / `update_node` —— 出练习/测验页（page:quiz/page:exercise）建页与重写。
 *    出练习建页走本 Skill（规范与建页能力同 Skill，见 definition.ts 头注），故必须放行；
 *    改样式改文字类通用编辑走 html-authoring（两 Skill 以"是否测验页"分工）。
 *
 * **刻意不放行**（最小权限）：`delete_node` / `move_node` / `merge_nodes` /
 * `add_intermediate_node` / `add_relation` / `update_status` / `update_mastery` /
 * `record_progress` 等。若真机发现某项是 quiz 流程的必要能力，**回到本表加项并补 TC**。
 */
export const QUIZ_WRITABLE_TOOL_NAMES = [
  "evaluate_quiz_answers",
  "create_node",
  "update_node",
] as const;
