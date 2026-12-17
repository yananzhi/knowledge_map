import { REVIEW_V2_SKILL } from "../skills/review-v2/definition.js";

/** generic 子任务与派发入口共用的系统 Skill 注册表。 */
const SYSTEM_SKILLS = new Map<string, { readonly instructions: string }>([
  ["review-v2", REVIEW_V2_SKILL],
]);

export const GENERIC_TOOL_NAMES = ["search_bounded", "read_bounded", "read_visual_report", "edit_html"] as const;
export type GenericToolName = (typeof GENERIC_TOOL_NAMES)[number];

/** undefined 表示使用默认工具；显式清单必须全部属于 generic 的真实能力。 */
export function validateGenericTools(value: unknown): string | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.some((name) => typeof name !== "string" || !GENERIC_TOOL_NAMES.some((known) => known === name))) {
    return `generic 工具清单无效；可用：${GENERIC_TOOL_NAMES.join("、")}`;
  }
  return null;
}

export function getGenericSkill(name: string): { readonly instructions: string } | undefined {
  return SYSTEM_SKILLS.get(name);
}

export function listGenericSkills(): string[] {
  return [...SYSTEM_SKILLS.keys()];
}
