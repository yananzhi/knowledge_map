/**
 * tool-names.ts — skill-authoring 槽位三工具的名字（**叶子模块**，零运行时 import）。
 *
 * 为什么单独拆出来：装配表（`assembly-table.ts`）要用这三个名字做 `writableToolNames` 白名单，
 * 而工具实现（`tools/skill-authoring-tools.ts`）要 import `SkillsService` 的类型与 `overlap.ts`。
 * 若装配表直接从工具实现取名字，会多拉一层依赖；更关键的是**名字是数据**，不该被实现拖着走。
 * 放在叶子模块里，两个消费方都只依赖这一份常量。
 */

/** 判重清单（创建/修改 Skill 前必须先调）。 */
export const LIST_SKILLS_TOOL_NAME = "list_skills";
/** 读自己的 Skill 全文（改已有之前必须先读）。 */
export const READ_USER_SKILL_TOOL_NAME = "read_user_skill";
/** 新建 / 覆盖用户 Skill（唯一写工具）。 */
export const SAVE_USER_SKILL_TOOL_NAME = "save_user_skill";

/** 装配表写白名单用（顺序 = 声明序）。 */
export const SKILL_AUTHORING_TOOL_NAMES = [
  LIST_SKILLS_TOOL_NAME,
  READ_USER_SKILL_TOOL_NAME,
  SAVE_USER_SKILL_TOOL_NAME,
] as const;
