/**
 * overlap.ts — 用户 Skill 判重（T1 机械判重，纯函数、零 IO、零依赖）。
 *
 * 定位：只判**完全相同**的 `title` / `description`（归一后）。语义重叠（"批量出题技能" vs 内置 batch）
 * 交 LLM 判断（T2，见 `skills/skill-author/definition.ts` 的「判重与混淆」章节）——
 * 中文没有可靠词面度量，字符串相似度误伤（「口算训练」vs「口算练习」该合并，
 * 「口算训练」vs「错题复盘」不该）比漏判贵，且会引入分词依赖。
 *
 * **判重键是 title + description，不是 Skill ID**：`slugifySkillId` 对纯中文标题落
 * `SKILL_ID_FALLBACK = "skill"`（`skill-id.ts:18,33`），每个中文标题都会撞 ID 并被
 * `uniqueSkillId` 改成 `skill-2`；拿 ID 判重会把两个毫不相干的中文技能判成重复。
 *
 * 比较面**必须含内置**（`ts-builtin`）：内置 skill 不可被用户覆盖（`BUILTIN_PROTECTED`），
 * 但新用户 Skill 会在 run1 manifest 里与它抢同一个触发场景 —— 那正是最该提示"别重复建"的情形。
 */
import type { SkillSource } from "./types.js";

export type OverlapKind = "same_title" | "same_description";

/** 参与比较的既有 Skill（`listSkills` 的投影；不含路径等无关字段）。 */
export interface OverlapCandidate {
  readonly skill_id: string;
  readonly title: string;
  readonly description: string;
  readonly source: SkillSource;
}

/** 一条命中记录（`kinds` 可能两项都中）。 */
export interface SkillOverlap {
  readonly skill_id: string;
  readonly title: string;
  readonly description: string;
  readonly source: SkillSource;
  readonly kinds: readonly OverlapKind[];
}

/**
 * 比较用归一：NFKC（全角→半角、兼容字符折叠）+ 折叠空白 + 小写 + 去首尾。
 * 目的只是"同一份内容的不同写法算同一个"，不做任何模糊匹配。
 */
export function normalizeForCompare(value: string): string {
  return value.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * 检出与既有 Skill 的完全重复项。
 *
 * - `draft.skill_id` 给出时**排除它自己**（改已有 Skill 不得报自己重复）；
 * - 空 title 不参与同名比较（留空不得与留空互相撞名）；description 由校验链保证非空；
 * - 多根/多来源一视同仁（内置、项目级、用户自己的都算候选人）。
 */
export function detectOverlaps(
  draft: {
    readonly title: string;
    readonly description: string;
    readonly skill_id?: string;
  },
  existing: readonly OverlapCandidate[],
): readonly SkillOverlap[] {
  const title = normalizeForCompare(draft.title);
  const description = normalizeForCompare(draft.description);
  const out: SkillOverlap[] = [];
  for (const item of existing) {
    if (draft.skill_id !== undefined && item.skill_id === draft.skill_id) continue;
    const kinds: OverlapKind[] = [];
    if (title.length > 0 && normalizeForCompare(item.title) === title) kinds.push("same_title");
    if (description.length > 0 && normalizeForCompare(item.description) === description) {
      kinds.push("same_description");
    }
    if (kinds.length > 0) out.push({ ...item, kinds });
  }
  return out;
}

/** 命中项 → 给模型/用户看的一句话（含 skill_id 与来源，便于点名"跟谁撞了"）。 */
export function describeOverlaps(overlaps: readonly SkillOverlap[]): string {
  return overlaps
    .map((o) => {
      const why = o.kinds.map((k) => (k === "same_title" ? "同名" : "描述完全相同")).join("、");
      const from = o.source === "ts-builtin" ? "内置" : o.source === "user-file" ? "你自己的" : "项目自带";
      return `「${o.title}」（${from} Skill，id=${o.skill_id}，${why}）`;
    })
    .join("；");
}
