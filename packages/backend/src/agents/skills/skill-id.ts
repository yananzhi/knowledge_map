/**
 * skill-id.ts — Skill ID 的推导规则（纯函数，零依赖）。
 *
 * 为什么需要它：Skill 的 `name` 同时是**磁盘目录名**与 frontmatter 标识，必须满足
 * `KEBAB_CASE_NAME`（它同时兼作路径穿越白名单）。但用户不该被迫起英文名。
 * 于是把两件事拆开：
 *   - `title`  = 展示名，用户随便写（中文/空格/emoji），可缺席；
 *   - `name`   = Skill ID，由本模块从展示名推导，**保证合法且不撞**。
 * 缺席 title 时展示名回落 ID ⇒ 老文件零迁移，行为与拆分前逐字节一致。
 *
 * 不进 manifest、不进 system prompt —— 模型侧字节零变化（不碰选路基线与录制）。
 */

/** ID 长度上限：ID 会当目录名用（Windows 路径上限）。 */
export const SKILL_ID_MAX_CHARS = 40;

/** ID 兜底段：展示名里一个 `[a-z0-9]` 都没有时用（纯中文/emoji）。 */
export const SKILL_ID_FALLBACK = "skill";

/**
 * 展示名 → ID 候选：小写 + 非 `[a-z0-9]` 折叠为 `-` + 去首尾/连续 `-`。
 * 中英混排保留英文部分（比一律落 `skill` 可读）；一个可用字符都没有则落 `SKILL_ID_FALLBACK`。
 */
export function slugifySkillId(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, SKILL_ID_MAX_CHARS)
    // 截断点可能正好落在 `-` 上
    .replace(/-+$/g, "");
  return slug.length > 0 ? slug : SKILL_ID_FALLBACK;
}

/**
 * 取第一个不撞的 ID：`base` → `base-2` → `base-3`…（与「复制为我的」的 `-copy-2` 同族思路）。
 * `taken` 应含**内置名 ∪ 现有用户目录名** —— 内置名也算占用，否则会掉进 BUILTIN_PROTECTED。
 */
export function uniqueSkillId(base: string, taken: readonly string[]): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/** 展示名：`title` 非空用它，否则回落 ID（向后兼容：老文件没有 title）。 */
export function skillDisplayName(manifest: { readonly name: string; readonly title?: string }): string {
  const title = manifest.title?.trim();
  return title !== undefined && title.length > 0 ? title : manifest.name;
}
