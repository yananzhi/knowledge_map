/**
 * skills-helpers.ts — Skill 编辑器纯函数（字段校验 / 组装 raw / 松解析）。
 *
 * 分层：前端预校验只为"少一次往返"；**后端是唯一权威**（M10 §3.3）。
 *
 * 字段语义（2026-09-18 拆分，见 plan/tmp/2026-09-18-skill-id-name-split.md）：
 *   - `title` = **展示名**：用户随便写（中文 / 空格 / emoji），**不校验格式**；
 *   - `id`    = **Skill ID**：新建时由服务端从 title 推导并盖章进 frontmatter `name`
 *               （后端 `skill-id.ts`）；编辑时是磁盘上既有 ID，不可改。
 * ⇒ 前端不再持有 kebab 规则，也**不再实时改写用户输入**（旧 `toKebabCase` 会把「分数练习」
 *   整个吞成空串——那正是"限制被搞到用户操作的地方"的根源）。
 */

import type { SkillLoadKind } from "../../services/api/skills.js";
export type { SkillLoadKind };

/** 展示名长度上限（宽松；只防手滑粘贴整篇文章）。 */
export const SKILL_TITLE_MAX_CHARS = 60;
/** description / instructions 上限：与后端 skills-service.ts 同值，后端是唯一权威（M10 §3.3）。 */
export const SKILL_DESCRIPTION_MAX_CHARS = 500;
export const SKILL_INSTRUCTIONS_MAX_CHARS = 8_000;
/** 系统正文上限：与后端 SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS 同值，后端是唯一权威。 */
export const SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS = 1_000;

export interface SkillDraft {
  /** Skill ID：编辑态为既有 ID；**新建态为空串**（服务端生成，前端不假装知道）。 */
  id: string;
  /** 展示名（用户输入，任意字符）。 */
  title: string;
  description: string;
  instructions: string;
  /** 加载方式；缺席按 on-demand（老调用方零改，与后端解析缺省同口径）。 */
  kind?: SkillLoadKind;
}

/** 草稿 kind 归一（缺席=on-demand；全文件唯一归一口）。 */
export function draftKind(draft: SkillDraft): SkillLoadKind {
  return draft.kind ?? "on-demand";
}

export type SkillFieldError = "title" | "description" | "instructions" | null;

/** 字段级预校验（返回首个错误字段；null = 可提交）。系统不管 description，只卡正文 ≤1000。 */
export function validateDraft(draft: SkillDraft): SkillFieldError {
  if (draft.title.trim().length === 0) return "title";
  if (draft.title.length > SKILL_TITLE_MAX_CHARS) return "title";
  if (draftKind(draft) === "system") {
    if (draft.instructions.trim().length === 0) return "instructions";
    if (draft.instructions.length > SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS) return "instructions";
    return null;
  }
  if (draft.description.trim().length === 0) return "description";
  if (draft.description.length > SKILL_DESCRIPTION_MAX_CHARS) return "description";
  if (draft.instructions.trim().length === 0) return "instructions";
  if (draft.instructions.length > SKILL_INSTRUCTIONS_MAX_CHARS) return "instructions";
  return null;
}

/**
 * draft → 完整 SKILL.md 文本（含 frontmatter）。
 *
 * `id` 为空（新建）⇒ **不写 `name:` 行** —— ID 由服务端生成并盖章；前端编不出合法 ID，
 * 也不该编一个假的再让服务端改写。
 * `id` 非空（编辑）⇒ 写上既有 ID，满足后端「URL 名 == frontmatter 名」守卫。
 * kind 恒写显式 `load:` 行（kind 是落盘字节的唯一真源，缺席=on-demand 只存在于内存草稿）。
 * 系统不写 `description:` 行（无备注字段；草稿里的 description 文本仅保留在内存，切回按需可恢复）。
 * title / description 都用 JSON.stringify 转义（与后端内置导出同款）：
 * 中文标题、引号、冒号、`[` 开头等都不会破坏 frontmatter。
 */
export function buildSkillMarkdown(draft: SkillDraft): string {
  const kind = draftKind(draft);
  const nameLine = draft.id.trim().length > 0 ? `name: ${draft.id}\n` : "";
  const descLine = kind === "system" ? "" : `description: ${JSON.stringify(draft.description)}\n`;
  return (
    `---\n${nameLine}title: ${JSON.stringify(draft.title)}\n` +
    `${descLine}load: ${kind}\nversion: 1\n---\n` +
    `${draft.instructions.replace(/\r\n?/g, "\n").trim()}\n`
  );
}

/**
 * 解析 SKILL.md 文本为 draft（编辑预填）。
 * 老文件没有 `title` ⇒ 展示名回落 ID（与后端 `skillDisplayName` 同口径）；解析失败返回空 draft。
 */
export function parseSkillMarkdownLoose(raw: string): SkillDraft {
  const empty: SkillDraft = { id: "", title: "", description: "", instructions: "", kind: "on-demand" };
  const match = /^(?:\uFEFF)?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(raw);
  if (!match) return empty;
  const fields: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const sep = line.indexOf(":");
    if (sep <= 0) continue;
    const key = line.slice(0, sep).trim();
    let value = line.slice(sep + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        value = value.slice(1, -1);
      }
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    fields[key] = value;
  }
  const id = fields.name ?? "";
  const title = (fields.title ?? "").trim();
  return {
    id,
    title: title.length > 0 ? title : id,
    description: fields.description ?? "",
    instructions: raw.slice(match[0].length).trim(),
    kind: fields.load === "system" ? "system" : "on-demand",
  };
}
