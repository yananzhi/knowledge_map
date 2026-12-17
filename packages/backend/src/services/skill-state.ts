/**
 * skill-state.ts — Skill 启用开关存储（重构 S3，D5 反转）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §1.2。
 * 开关是元数据不是内容：只读写 `data/{userId}/skills-state.json`，不碰 SKILL.md；
 * 内置无文件可写，故一切来源（内置/项目/用户）的开关统一落这一份。
 *
 * 前置：调用方必须先过 `isValidUserId`（SkillsService 的 requireUserId），
 * 本模块做纯 IO，不重复校验（fail-open 只针对"文件坏"，不针对"路径坏"）。
 */
import fse from "fs-extra";
import path from "node:path";
import { logWarn } from "./logger.js";

export const SKILLS_STATE_FILE = "skills-state.json";
export const SKILLS_STATE_VERSION = 1;

export interface SkillsState {
  readonly version: number;
  /** 停用 Skill ID 表（ASCII 序、去重；未知 ID 原样保留，裁决时自然落空）。 */
  readonly disabledSkillIds: readonly string[];
}

export function skillsStateFilePath(dataDir: string, userId: string): string {
  return path.join(dataDir, userId, SKILLS_STATE_FILE);
}

function defaultState(): SkillsState {
  return { version: SKILLS_STATE_VERSION, disabledSkillIds: [] };
}

/** fail-open 读：缺席/非法一律回全启用，绝不抛（开关不得崩 turn、崩列表）。 */
export async function loadSkillsState(dataDir: string, userId: string): Promise<SkillsState> {
  const file = skillsStateFilePath(dataDir, userId);
  try {
    if (!(await fse.pathExists(file))) return defaultState();
    const raw = (await fse.readJson(file)) as { disabledSkillIds?: unknown };
    if (!Array.isArray(raw.disabledSkillIds)) throw new Error("disabledSkillIds 非数组");
    const clean = [...new Set(
      raw.disabledSkillIds.filter((x): x is string => typeof x === "string" && x.length > 0),
    )].sort();
    return { version: SKILLS_STATE_VERSION, disabledSkillIds: clean };
  } catch (err) {
    logWarn("skill-state: 状态文件不可读，按全启用处理", {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
    return defaultState();
  }
}

/** 全量覆盖写（调用方先读后改；本进程是唯一写入者，与 SKILL.md 落盘同取舍）。 */
export async function saveSkillsState(
  dataDir: string,
  userId: string,
  disabledSkillIds: readonly string[],
): Promise<void> {
  const file = skillsStateFilePath(dataDir, userId);
  await fse.ensureDir(path.dirname(file));
  const clean = [...new Set(disabledSkillIds)].sort();
  await fse.writeJson(file, { version: SKILLS_STATE_VERSION, disabledSkillIds: clean }, { spaces: 2 });
}
