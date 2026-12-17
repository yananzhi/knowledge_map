/**
 * 两级循环 run 间拼装（B0 地基，纯函数，无 AI SDK 依赖）。
 *
 * 约定：调用方每次都传原始 base system + 已激活 Skill 列表；
 * 已注入过的 skill 按 `### <name>` 行判重（幂等，防 run3/run4 重复膨胀），
 * 本次新增的 skill 仍追加（增量激活不丢失）；
 * 空 instructions/非法条目跳过；输入列表内同名去重。
 * 注意：本模块不被现有代码 import（未接线），删目录即回滚。
 */

import type { SkillDefinition } from "../skills/types.js";

export const SKILL_SECTION_HEADER = "## 已激活 Skill";

export function buildNextRunSystem(
  baseSystem: string,
  activeSkills: ReadonlyArray<SkillDefinition>,
): string {
  const base = baseSystem ?? "";
  const seen = new Set<string>();
  const usable = (activeSkills ?? []).filter((s) => {
    if (typeof s?.instructions !== "string" || s.instructions.trim().length === 0) return false;
    if (typeof s?.manifest?.name !== "string") return false;
    if (seen.has(s.manifest.name)) return false;
    seen.add(s.manifest.name);
    return true;
  });
  if (usable.length === 0) return base;
  // 按 skill 粒度判重：已注入的不重复，未注入的追加（旧逻辑整段判重会丢增量 skill）。
  const missing = usable.filter((s) => !base.includes(`### ${s.manifest.name}\n`));
  if (missing.length === 0) return base;
  const blocks = missing.map((s) => `### ${s.manifest.name}\n${s.instructions}`);
  if (base.includes(SKILL_SECTION_HEADER)) return `${base}\n\n${blocks.join("\n\n")}`;
  const section = `${SKILL_SECTION_HEADER}\n${blocks.join("\n\n")}`;
  return base.length === 0 ? section : `${base}\n\n${section}`;
}
