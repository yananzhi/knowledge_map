/**
 * skill-review.ts — Skill 草稿审核服务（重构 S15，R7）。
 *
 * 设计：2-§6.3（输出形状）+ §6.4（内部概念表共引）。非阻塞审核：
 * 任何失败（模型抛错/输出非法/超限）⇒ 返回空结论 + error 字段，调用方决定展示，
 * 永不抛错阻断保存。模型与 turn 同模型（调用方传入实例）。
 */
import { generateText } from "ai";
import { z } from "zod";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { logWarn } from "../../services/logger.js";
import { INTERNAL_CONCEPTS_VERSION, renderConceptsMarkdown } from "./internal-concepts.js";

/**
 * 审核输出上限。JSON 长文本 + 推理模型思考余量（S17 实证：muse-spark 光思考就吃掉
 * 4096 致输出为空 incomplete；提到与 turn 默认同级的 16384，思考 + 长 JSON 才够）。
 */
export const REVIEW_MAX_OUTPUT_TOKENS = 16384;
/** 输入截断：草稿正文上限（系统 Skill 本来就 ≤1000，按需放宽但封顶）。 */
export const REVIEW_MAX_DRAFT_CHARS = 4000;
/** 输入截断：每个既有 Skill 正文上限。 */
export const REVIEW_MAX_EXISTING_CHARS = 1500;
/** 输入截断：既有 Skill 最多带入条数（按输入序取前 N）。 */
export const REVIEW_MAX_EXISTING_COUNT = 20;

const TRUNCATED_MARK = "\n[已截断]";

export interface SkillReviewDraft {
  readonly kind: "system" | "on-demand";
  readonly title: string;
  readonly description?: string;
  readonly instructions: string;
}

export interface SkillReviewExisting {
  readonly name: string;
  readonly title: string;
  readonly kind?: string;
  readonly description?: string;
  readonly instructions?: string;
}

export const ReviewSurfaceSchema = z.enum(["chat", "page", "plan", "batch", "map", "profile"]);
export type ReviewSurface = z.infer<typeof ReviewSurfaceSchema>;

const ConflictSchema = z.object({
  a: z.string(),
  b: z.string(),
  topic: z.string(),
  why: z.string(),
  suggestion: z.string(),
});

const AmbiguitySchema = z.object({
  userTerm: z.string(),
  candidates: z.array(z.string()),
  clarifyingQuestion: z.string(),
});

const UnexecutableSchema = z.object({
  ref: z.string(),
  reason: z.string(),
  rewrite: z.string(),
});

const ReviewResultSchema = z.object({
  conflicts: z.array(ConflictSchema),
  ambiguities: z.array(AmbiguitySchema),
  unexecutable: z.array(UnexecutableSchema),
  surfaces: z.array(z.string()),
});

export interface SkillReviewConflict {
  readonly a: string;
  readonly b: string;
  readonly topic: string;
  readonly why: string;
  readonly suggestion: string;
}

export interface SkillReviewAmbiguity {
  readonly userTerm: string;
  readonly candidates: ReadonlyArray<string>;
  readonly clarifyingQuestion: string;
}

export interface SkillReviewUnexecutable {
  readonly ref: string;
  readonly reason: string;
  readonly rewrite: string;
}

export interface SkillReviewResult {
  readonly conflicts: ReadonlyArray<SkillReviewConflict>;
  readonly ambiguities: ReadonlyArray<SkillReviewAmbiguity>;
  readonly unexecutable: ReadonlyArray<SkillReviewUnexecutable>;
  readonly surfaces: ReadonlyArray<ReviewSurface>;
  /** 非阻塞信号：缺席=审核正常；有值=本次审核失败（空结论不可信，调用方应如实展示）。 */
  readonly error?: string;
  /** 审核所用的概念表版本（trace 用）。 */
  readonly conceptsVersion: number;
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return text.slice(0, maxChars) + TRUNCATED_MARK;
}

/** 审核 prompt（导出供单测锁形状；与 skill-author 共引起草，见 S16）。 */
export function buildReviewPrompt(
  draft: SkillReviewDraft,
  existing: ReadonlyArray<SkillReviewExisting>,
): string {
  const existingBlock = existing
    .slice(0, REVIEW_MAX_EXISTING_COUNT)
    .map((s, i) => {
      const head = `${i + 1}. 《${s.title}》（${s.name}${s.kind ? `，${s.kind}` : ""}）`;
      const desc = s.description ? `\n   何时使用：${s.description}` : "";
      const body = s.instructions ? `\n   正文：${truncate(s.instructions, REVIEW_MAX_EXISTING_CHARS)}` : "";
      return `${head}${desc}${body}`;
    })
    .join("\n");
  return `你是 Skill 草稿审核器：只审草稿，不改系统。依据下面内部概念表的事实（不要凭常识推测），
对照既有 Skill，输出 JSON 审核结论。

${renderConceptsMarkdown()}

既有启用的 Skill（${existing.length} 个${existing.length > REVIEW_MAX_EXISTING_COUNT ? `，仅列前 ${REVIEW_MAX_EXISTING_COUNT} 个` : ""}）：
${existingBlock.length > 0 ? existingBlock : "（无）"}

待审草稿（${draft.kind === "system" ? "系统：每轮常驻生效" : "按需：语义匹配触发"}）：
标题：《${draft.title}》
${draft.description ? `何时使用：${draft.description}\n` : ""}正文：
${truncate(draft.instructions, REVIEW_MAX_DRAFT_CHARS)}

只输出一个 JSON 对象（不要围栏、不要解释），形状如下：
{
  "conflicts": [{"a": "草稿标题", "b": "对方 Skill 名", "topic": "冲突主题", "why": "为什么冲突", "suggestion": "怎么改"}],
  "ambiguities": [{"userTerm": "含糊词", "candidates": ["候选含义"], "clarifyingQuestion": "追问"}],
  "unexecutable": [{"ref": "草稿原文片段", "reason": "为什么做不到", "rewrite": "改写建议"}],
  "surfaces": ["chat"]
}
规则：conflicts 必须成对（a/b 都是真实 Skill 名或草稿标题）；surfaces 只能从 chat/page/plan/batch/map/profile 里选；无问题则对应数组为空数组。`;
}

/** 从模型文本提取 JSON 对象（去围栏 → 直解析 → 花括号兜底；都不行 ⇒ null）。 */
export function parseReviewJson(text: string): Record<string, unknown> | null {
  const stripped = text.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  try {
    const direct = JSON.parse(stripped) as unknown;
    if (typeof direct === "object" && direct !== null && !Array.isArray(direct)) {
      return direct as Record<string, unknown>;
    }
  } catch {
    /* 落到花括号兜底 */
  }
  const brace = stripped.match(/\{[\s\S]*\}/);
  if (brace) {
    try {
      const fallback = JSON.parse(brace[0]) as unknown;
      if (typeof fallback === "object" && fallback !== null && !Array.isArray(fallback)) {
        return fallback as Record<string, unknown>;
      }
    } catch {
      /* fallthrough → null */
    }
  }
  return null;
}

function emptyResult(error: string): SkillReviewResult {
  return {
    conflicts: [],
    ambiguities: [],
    unexecutable: [],
    surfaces: [],
    error,
    conceptsVersion: INTERNAL_CONCEPTS_VERSION,
  };
}

export interface ReviewSkillDraftOptions {
  /** 与 turn 同模型的模型实例（S16 由保存链路/检查按钮传入）。 */
  readonly model: LanguageModelV3;
  readonly abortSignal?: AbortSignal;
}

/**
 * 审核一份 Skill 草稿。永不抛错：失败 ⇒ 空结论 + error 字段。
 */
export async function reviewSkillDraft(
  draft: SkillReviewDraft,
  existing: ReadonlyArray<SkillReviewExisting>,
  opts: ReviewSkillDraftOptions,
): Promise<SkillReviewResult> {
  try {
    const { text } = await generateText({
      model: opts.model,
      prompt: buildReviewPrompt(draft, existing),
      maxOutputTokens: REVIEW_MAX_OUTPUT_TOKENS,
      // 判定类调用：temperature 0 压抖动（与 B2 分类器同理，S17）。
      temperature: 0,
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    });
    const json = parseReviewJson(text);
    if (!json) {
      logWarn("skill-review: 模型输出非 JSON，返回空结论", { title: draft.title });
      return emptyResult("parse_failed");
    }
    const parsed = ReviewResultSchema.safeParse(json);
    if (!parsed.success) {
      logWarn("skill-review: 输出形状非法，返回空结论", {
        title: draft.title,
        issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
      return emptyResult("schema_invalid");
    }
    // 清洗：冲突对必须非空成对；影响面只收六面枚举。
    const conflicts = parsed.data.conflicts.filter(
      (c) => c.a.trim().length > 0 && c.b.trim().length > 0,
    );
    const surfaces = parsed.data.surfaces.filter(
      (s): s is ReviewSurface => (ReviewSurfaceSchema.options as ReadonlyArray<string>).includes(s),
    );
    return {
      conflicts,
      ambiguities: parsed.data.ambiguities,
      unexecutable: parsed.data.unexecutable,
      surfaces,
      conceptsVersion: INTERNAL_CONCEPTS_VERSION,
    };
  } catch (err) {
    logWarn("skill-review: 审核调用失败，返回空结论", {
      title: draft.title,
      err: err instanceof Error ? err.message : String(err),
    });
    return emptyResult("request_failed");
  }
}
