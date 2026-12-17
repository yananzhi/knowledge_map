/**
 * skill-authoring-tools.ts — `skill-authoring` 槽位三工具（内置 `skill-author` Skill 执行轮的"手"）。
 *
 * 分工（红线）：
 *   · 校验/落盘/内置保护/体积上限的**唯一权威**是 `SkillsService`（本文件不另起一套校验，
 *     也不自己拼路径、不自己写 fs）；
 *   · 本文件只做三件事：把模型的三字段整形为 SKILL.md 字节、把服务层错误翻译成模型能自纠的话、
 *     以及**结构性判重门**（T0/T1，见下）。
 *
 * 两层判重门（不靠模型自觉；对标 `wrapTool.ts:94-98` 的"prompt 协议只能降频，结构拦截才根治"）：
 *   T0 前置门：本 run（= 本工具实例）没调过 `list_skills` 就 `save` ⇒ 直接拒绝，且不落盘；
 *   T1 机械门：`title` / `description` 归一后与既有 Skill（含内置）完全相同 ⇒ `dry_run` 报 `overlaps`，
 *             真实保存必须带 `overlap_ack: true` 才放行（用户坚持要重复建时的显式确认）。
 * 语义重叠（"批量出题技能" vs 内置 batch）由 LLM 判断（T2，见 definition 的「判重与混淆」），
 * 本文件只在 description 完全相同这种确定性情形上兜底。
 *
 * 依赖注入：`SkillsService` 由 `ToolContext.skillsService` 传入（**不**在此静态 import 服务层）——
 * 服务层要 import 装配表，装配表 → tool-slots → 本模块，静态 import 会形成模块求值环（TDZ）。
 * 见 `tools/context.ts` 该字段注释。
 */
import { jsonSchema } from "ai";
import { z } from "zod";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { LLMConfig } from "../../services/llm/llm.js";
import type { SkillsService } from "../../services/skills-service.js";
import { appendTraceLog } from "../trace.js";
import { detectOverlaps, describeOverlaps, type SkillOverlap } from "../skills/overlap.js";
import {
  LIST_SKILLS_TOOL_NAME,
  READ_USER_SKILL_TOOL_NAME,
  SAVE_USER_SKILL_TOOL_NAME,
} from "../skills/skill-author/tool-names.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

export {
  LIST_SKILLS_TOOL_NAME,
  READ_USER_SKILL_TOOL_NAME,
  SAVE_USER_SKILL_TOOL_NAME,
  SKILL_AUTHORING_TOOL_NAMES,
} from "../skills/skill-author/tool-names.js";

/** 展示名上限（与前端 `SKILL_TITLE_MAX_CHARS` 同值；跨包不互引，改一处要同步）。 */
const SKILL_TITLE_MAX_CHARS = 60;

/**
 * frontmatter 值必须压成**单行**：
 *   ① 解析器只支持单行标量、且只解 `\\` 与 `\"` 两种转义（`file-source.ts:417-443`），
 *      正文里的真换行被 JSON.stringify 成 `\n` 会让整个文件解析失败；
 *   ② manifest 渲染本来就按单行（`loader.ts` 的 sanitizeLine）——换行只会破坏 `- name: description`。
 * 控制字符一并压成空格（`\u0000-\u001F` 同样会触发未支持转义）。
 */
function toSingleLine(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim();
}

/** 三字段 → SKILL.md 全文（与前端 `skills-helpers.ts` 的 buildSkillMarkdown 同款形状：id 空则不写 name 行）。 */
function buildRawMarkdown(args: {
  readonly title: string;
  readonly description?: string;
  readonly instructions: string;
  readonly skillId?: string;
  readonly kind?: "system" | "on-demand";
}): string {
  const kind = args.kind ?? "on-demand";
  const nameLine = args.skillId === undefined ? "" : `name: ${args.skillId}\n`;
  // 系统无 description 行（与前端同形）；kind 恒写显式 load 行
  const descLine = kind === "system" ? "" : `description: ${JSON.stringify(toSingleLine(args.description ?? ""))}\n`;
  return (
    `---\n${nameLine}title: ${JSON.stringify(toSingleLine(args.title))}\n` +
    `${descLine}load: ${kind}\nversion: 1\n---\n` +
    `${args.instructions.replace(/\r\n?/g, "\n").trim()}\n`
  );
}

function failure(prefix: string, err: unknown): ToolResult {
  const message = err instanceof Error ? err.message : String(err);
  return { success: false, result: "error", display: `${prefix}：${message}` };
}

function overlapData(overlaps: readonly SkillOverlap[]): Array<Record<string, unknown>> {
  return overlaps.map((o) => ({
    skill_id: o.skill_id,
    title: o.title,
    source: o.source,
    kinds: [...o.kinds],
  }));
}

const listInputSchema = jsonSchema({
  type: "object" as const,
  properties: {},
  additionalProperties: false,
});

const readInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    skill_id: { type: "string" as const, description: "要读的 Skill ID（= list_skills 返回的 skill_id）" },
  },
  required: ["skill_id"],
  additionalProperties: false,
});

const saveInputSchema = jsonSchema({
  type: "object" as const,
  properties: {
    title: { type: "string" as const, description: "展示名（给用户看的名字，可中文，≤60 字，会压成单行）" },
    description: {
      type: "string" as const,
      description:
        "什么时候该用这个 Skill（按需必填，≤500 字，单行；系统 Skill 不填）。这行会出现在以后每一轮的 Skill 清单里，是模型唯一的发现依据；要写具体触发说法 + 一条负样本。",
    },
    instructions: {
      type: "string" as const,
      description:
        "怎么做（正文，按需 ≤8000 字、系统 ≤1000 字，可多行）。被激活时全文交给模型；分节写步骤/判据/边界，只引用确实存在的工具名。",
    },
    kind: {
      type: "string" as const,
      enum: ["system", "on-demand"] as const,
      description: "system=常驻（每轮生效，正文≤1000字）；on-demand=按需触发（默认）。种类问过用户再定，答不上来就默认按需。",
    },
    skill_id: {
      type: "string" as const,
      description: "给出 = 覆盖这个已有 Skill（改它）；不给 = 新建。ID 不可改（改名就改 title）。",
    },
    dry_run: { type: "boolean" as const, description: "true = 只校验并返回将要使用的 ID 与判重结果，不落盘。" },
    overlap_ack: {
      type: "boolean" as const,
      description: "true = 用户已明确知道与既有 Skill 重复/混淆、仍要建。仅在 dry_run 报出 overlaps 后才可给。",
    },
    review_ack: {
      type: "boolean" as const,
      description: "true = 已看过审核警告仍坚持保存。仅在保存被审核警告拦下、且用户明确说坚持保存后才可给。",
    },
  },
  required: ["title", "instructions"],
  additionalProperties: false,
});

const readArgsSchema = z.object({ skill_id: z.string().min(1).max(64) });
/** 只做形状校验；长度上限由 SkillsService 权威给出（避免两处漂移）。 */
const saveArgsSchema = z.object({
  title: z.string().min(1).max(SKILL_TITLE_MAX_CHARS),
  description: z.string().optional(),
  instructions: z.string().min(1),
  kind: z.enum(["system", "on-demand"]).optional(),
  skill_id: z.string().min(1).max(64).optional(),
  dry_run: z.boolean().optional(),
  overlap_ack: z.boolean().optional(),
  review_ack: z.boolean().optional(),
});

/**
 * 建三个工具。**实例级状态** `listedThisRun` 承载 T0：工具实例是 per-run 的
 * （`createAgentTools` 每次 run 组装一套），故"本 run 有没有查过清单"不需要落任何全局状态。
 *
 * `SkillsService` 由 `ToolContext.skillsService` 注入（见 context.ts 该字段注释：避免模块求值环）。
 */
export function makeSkillAuthoringTools(ctx: ToolContext): Record<string, AgentToolDef> {
  const service = ctx.skillsService;
  if (!service) {
    throw new Error(
      'skill tool slot: 槽位 "skill-authoring" 需要 ctx.skillsService（接线缺失，拒绝静默少载工具）',
    );
  }
  let listedThisRun = false;
  /** 技能存储键：V1 = "settings"；旧布局 = 地图目录键（userId）。 */
  const skillUser = ctx.skillsUserId ?? ctx.userId;

  const asModelText = (output: ToolResult): { type: "text"; value: string } => ({
    type: "text",
    value: JSON.stringify({
      result: output.result ?? (output.success ? "success" : "error"),
      display: output.display,
      data: output.data,
    }),
  });

  /**
   * R7 落盘前审核（S16）：模型 = mock 注入优先，否则按 turn llmConfig 自建；
   * 无模型/构建失败/审核报错 ⇒ null（fail-open 跳过，display 与旧行为一致）。
   * 草稿取 preview 归一后字段（与落盘字节同源）。
   * Bug2 修复：透传 ctx.abortSignal —— 用户点停止/关页面时审核 LLM 调用必须可中断，
   * 否则 dry_run hung 住几分钟，turn 占着写锁导致新消息 60s lock_timeout。
   * abort 语义：用户叫停 ⇒ 直接抛错中断整个 turn（不停在"跳过审核继续落盘"——
   * 用户明明叫停了不能还把 Skill 建了）；无模型/普通失败 ⇒ 返回 null 照旧 fail-open。
   */
  async function runSaveReview(preview: {
    readonly title: string;
    readonly description: string;
    readonly instructions: string;
    readonly kind: "system" | "on-demand";
  }): Promise<Awaited<ReturnType<SkillsService["reviewDraft"]>> | null> {
    if (!service) return null;
    // 用户已叫停：不等 hung 住的审核，直接中断 turn（与 ask_user 的 onAbort 同语义）。
    if (ctx.abortSignal?.aborted) {
      throw new Error("save_user_skill aborted");
    }
    try {
      const override = ctx.skillReviewModelOverride as LanguageModelV3 | undefined;
      const llmConfig = ctx.llmConfig as LLMConfig | undefined;
      let model: LanguageModelV3 | undefined;
      if (override) {
        model = override;
      } else if (llmConfig?.api_key) {
        const { createModel } = await import("../../services/llm/llm.js");
        model = createModel(llmConfig);
      }
      if (!model) return null;
      const result = await service.reviewDraft(skillUser, {
        kind: preview.kind,
        title: preview.title,
        description: preview.description,
        instructions: preview.instructions,
      }, model, {
        ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
      });
      // reviewSkillDraft 永不抛：abort 的错误也被收敛为空结论 + error。
      // 用户叫停 ⇒ 在此处恢复为抛错中断 turn（不吞成 null 继续落盘）。
      if (result.error && ctx.abortSignal?.aborted) {
        throw new Error("save_user_skill aborted");
      }
      return result.error ? null : result;
    } catch (err) {
      // 审核中途被用户叫停 ⇒ 中断 turn（不吞成 null 继续落盘）。
      if (ctx.abortSignal?.aborted) {
        throw err instanceof Error ? err : new Error("save_user_skill aborted");
      }
      return null;
    }
  }

  return {
    [LIST_SKILLS_TOOL_NAME]: {
      description:
        "列出当前全部 Skill（内置 + 项目自带 + 我自己的），含 id / 展示名 / 何时该用 / 来源 / 种类（system 常驻 vs on-demand 按需）/ 是否启用 / 是否生效。"
        + "创建或修改任何 Skill 之前**必须先调用本工具判重**：同一件事已经有人做了就别重复建，触发条件撞车就要缩窄或合并。"
        + "看到 effective=false 的项要提醒用户：那份 Skill 因同名被内置/更高优先级占住，实际不生效。",
      inputSchema: listInputSchema,
      readOnly: true,
      silent: false,
      mapDirty: false,
      execute: async (): Promise<ToolResult> => {
        try {
          const result = await service.listSkills(skillUser);
          // 尝试过即放行 T0：拿不到清单是环境问题，不该把用户永久卡在 T0
          listedThisRun = true;
          const skills = result.skills.map((s) => ({
            skill_id: s.name,
            title: s.title,
            description: s.description,
            source: s.source,
            kind: s.kind,
            // enabled 口径：reason === "disabled" ⟺ 用户关掉了（与 UI 开关同源，见 SkillsSection）。
            enabled: s.reason !== "disabled",
            effective: s.effective,
            reason: s.reason,
            instructions_chars: s.instructionsChars,
          }));
          const mine = skills.filter((s) => s.source === "user-file").length;
          return {
            success: true,
            result: "success",
            display: `共 ${skills.length} 个 Skill（其中我自己的 ${mine} 个）`,
            data: { skills, user_root_missing: result.userRootMissing },
          };
        } catch (err) {
          return failure("读取 Skill 清单失败", err);
        }
      },
      toModelOutput: async ({ output }) => asModelText(output),
    },

    [READ_USER_SKILL_TOOL_NAME]: {
      description:
        "读一个**你自己的** Skill 的完整内容（改已有之前必须先读，否则会盲写覆盖）。"
        + "内置 Skill 的正文不提供：判重只需要 list_skills 里的触发描述。",
      inputSchema: readInputSchema,
      readOnly: true,
      silent: false,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = readArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `read_user_skill 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        const skillId = parsed.data.skill_id.trim();
        // D7：内置正文不提供（判重只需要 description）。用清单判定，避免本模块静态依赖 skills-service。
        try {
          const listed = await service.listSkills(skillUser);
          if (listed.skills.some((s) => s.name === skillId && s.source === "ts-builtin")) {
            return {
              success: false,
              result: "error",
              display: `内置 Skill「${skillId}」的正文不提供；判重看 list_skills 里的描述就够了。`,
            };
          }
        } catch (err) {
          return failure("读取 Skill 清单失败", err);
        }
        try {
          const detail = await service.readSkill(skillUser, skillId, "user-file");
          return {
            success: true,
            result: "success",
            display: `已读取 Skill「${detail.title}」（id：${skillId}，正文 ${detail.instructionsChars} 字）`,
            data: {
              skill_id: skillId,
              title: detail.title,
              description: detail.description,
              instructions: detail.instructions,
            },
          };
        } catch (err) {
          return failure("读取 Skill 失败", err);
        }
      },
      toModelOutput: async ({ output }) => asModelText(output),
    },

    [SAVE_USER_SKILL_TOOL_NAME]: {
      description:
        "新建或覆盖一个用户 Skill（落盘为 SKILL.md，下一轮对话生效；kind 不传默认按需）。"
        + "调用前必须先 list_skills 判重；有同名/同描述命中时会被拒绝，除非用户明确表示仍要建（overlap_ack=true）。"
        + "落盘前会自动跑一遍审核：有冲突/做不到会返回警告，先转述再问用户，坚持保存带 review_ack=true 重调。"
        + "不确定就先 dry_run=true 拿校验结果、将要使用的 ID 与判重报告，展示给用户确认后再真正保存。",
      inputSchema: saveInputSchema,
      // 会写文件 ⇒ 非 readOnly（因此受 skill-authoring 写白名单保护；readOnly 工具不受写保护）
      readOnly: false,
      silent: false,
      mapDirty: false,
      execute: async (rawArgs: Record<string, unknown>): Promise<ToolResult> => {
        const parsed = saveArgsSchema.safeParse(rawArgs);
        if (!parsed.success) {
          return {
            success: false,
            result: "error",
            display: `save_user_skill 参数校验失败: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`,
          };
        }
        const args = parsed.data;
        if (!listedThisRun) {
          return {
            success: false,
            result: "error",
            display:
              "请先调用 list_skills 查看现有 Skill（判断是否重复/易混淆、是否与内置撞），再保存。"
              + "这是硬要求：没查清单不会落盘。",
          };
        }
        const raw = buildRawMarkdown({
          title: args.title,
          ...(args.description === undefined ? {} : { description: args.description }),
          instructions: args.instructions,
          ...(args.skill_id === undefined ? {} : { skillId: args.skill_id }),
          ...(args.kind === undefined ? {} : { kind: args.kind }),
        });

        // ① 只校验不落盘（权威校验仍在服务层；预览 == 实际落盘的字节）
        let preview;
        try {
          preview = args.skill_id === undefined
            ? await service.previewCreate(skillUser, { title: args.title, raw })
            : await service.previewWrite(skillUser, { name: args.skill_id, raw });
        } catch (err) {
          return failure("保存被拒", err);
        }

        // ② 判重（拿"当前盘上"的清单算，含内置；改自己时排除自己）
        let overlaps: readonly SkillOverlap[];
        try {
          const listed = await service.listSkills(skillUser);
          overlaps = detectOverlaps(
            {
              title: preview.title,
              description: preview.description,
              ...(args.skill_id === undefined ? {} : { skill_id: args.skill_id }),
            },
            listed.skills.map((s) => ({
              skill_id: s.name,
              title: s.title,
              description: s.description,
              source: s.source,
            })),
          );
        } catch (err) {
          return failure("判重失败", err);
        }
        const overlapText = describeOverlaps(overlaps);

        // ③ dry_run：把"将使用的 ID + 判重报告 + 含糊澄清"交给模型去和用户确认。
        // 需求3：dry_run 也跑一遍审核，但只带回 ambiguities（非阻塞，不拦）——模型拿它
        // 用 ask_user 向用户澄清（如页面类型点选），再进真存。conflicts/unexecutable 仍是
        // 真存时第④b步落盘门的职责，dry_run 不提前拦。无模型时 runSaveReview 返回 null，
        // 行为与旧 dry_run 逐字一致（fail-open）。
        if (args.dry_run === true) {
          const draftReview = await runSaveReview({
            title: preview.title,
            description: preview.description,
            instructions: preview.instructions,
            kind: preview.kind,
          });
          const ambiguities = draftReview ? [...draftReview.ambiguities] : [];
          const ambiguityText = ambiguities.length > 0
            ? `有 ${ambiguities.length} 处含糊，先用 ask_user 向用户问清再落盘：`
              + ambiguities.map((a) => `「${a.userTerm}」——${a.clarifyingQuestion}（候选：${a.candidates.join(" / ")}）`).join("；")
            : "";
          return {
            success: true,
            result: "success",
            display:
              `校验通过：${preview.create ? "将新建" : "将覆盖"} Skill「${preview.title}」（ID：${preview.skillId}）`
              + (overlaps.length > 0 ? `。注意：${overlapText}` : "，未发现重复。")
              + (ambiguityText ? ` ${ambiguityText}` : ""),
            data: {
              dry_run: true,
              skill_id: preview.skillId,
              create: preview.create,
              title: preview.title,
              description: preview.description,
              overlaps: overlapData(overlaps),
              ambiguities,
            },
          };
        }

        // ④ T1 机械门：完全重复且用户未确认 ⇒ 拒绝（不落盘）
        if (overlaps.length > 0 && args.overlap_ack !== true) {
          return {
            success: false,
            result: "error",
            display:
              `检测到重复/易混淆：${overlapText}。先把这个情况告诉用户并给建议：改已有那个（带 skill_id 覆盖）、`
              + `或把触发条件缩窄到不与它重叠、或干脆不建。只有用户明确知道重复且仍要建，才带 overlap_ack=true 再调一次。`,
            data: { skill_id: preview.skillId, create: preview.create, overlaps: overlapData(overlaps) },
          };
        }

        // ④b R7 审核门（非阻塞）：有冲突/做不到且用户未确认 ⇒ 拒绝并附警告（不落盘）。
        // 无模型可用（单测/无配置）⇒ 跳过审核直接放行，display 与旧行为一致。
        const review = await runSaveReview({
          title: preview.title,
          description: preview.description,
          instructions: preview.instructions,
          kind: preview.kind,
        });
        const reviewFindings = review
          ? [...review.conflicts.map((c) => `冲突：草稿「${c.a}」vs「${c.b}」（${c.topic}）：${c.why}建议：${c.suggestion}`),
             ...review.unexecutable.map((u) => `做不到：「${u.ref}」——${u.reason}建议改写：${u.rewrite}`)]
          : [];
        // S17：审核落盘（跑过即记，空结论也记 = 可观测的"审过且干净"；无 span 即单测，不记）。
        // UI 路由的审核不经过此工具，故无事件（trace 只记 agent 行为，用户直调不记）。
        if (review && ctx.parentTraceCtx) {
          try {
            await appendTraceLog(ctx.dataDir, ctx.userId, ctx.parentTraceCtx.traceId, {
              event: "author_skill_review",
              draft_title: preview.title,
              kind: preview.kind,
              conflicts: review.conflicts.map((c) => `${c.a}⇄${c.b}`),
              unexecutable: review.unexecutable.length,
              ambiguities: review.ambiguities.length,
              surfaces: [...review.surfaces],
              gated: reviewFindings.length > 0 && args.review_ack !== true,
              concepts_version: review.conceptsVersion,
            }, ctx.sessionId ? { agentId: ctx.sessionId, kind: "main", sessionId: ctx.sessionId } : undefined);
          } catch {
            // trace 失败不阻断保存
          }
        }
        if (reviewFindings.length > 0 && args.review_ack !== true) {
          const ambiguityNote = review && review.ambiguities.length > 0
            ? `另有 ${review.ambiguities.length} 处含糊也一并问清：`
              + review.ambiguities.map((a) => `「${a.userTerm}」——${a.clarifyingQuestion}（候选：${a.candidates.join(" / ")}）`).join("；")
            : "";
          return {
            success: false,
            result: "error",
            display:
              `审核发现 ${reviewFindings.length} 个问题，先转述给用户：${reviewFindings.join("；")}。`
              + `问用户改还是坚持保存；坚持保存带 review_ack=true 再调一次。`
              + (ambiguityNote ? ` ${ambiguityNote}` : ""),
            data: {
              skill_id: preview.skillId,
              create: preview.create,
              overlaps: overlapData(overlaps),
              review: {
                conflicts: review!.conflicts,
                ambiguities: review!.ambiguities,
                unexecutable: review!.unexecutable,
                surfaces: [...review!.surfaces],
              },
            },
          };
        }

        // ⑤ 真正落盘
        try {
          const detail = args.skill_id === undefined
            ? await service.createSkill(skillUser, { title: args.title, raw })
            : await service.writeSkill(skillUser, { name: args.skill_id, raw });
          const head = preview.create ? "已创建" : "已更新";
          return {
            success: true,
            result: "success",
            display:
              `${head} Skill「${detail.title}」（id：${detail.name}）；下一轮对话生效`
              + `（改动会在下一轮进入 Skill 清单、被激活时全文生效，可在 Skill 管理里查看/编辑/删除）。`
              + (overlaps.length > 0 ? `（用户已知与既有 Skill 重复：${overlapText}）` : "")
              + (reviewFindings.length > 0 ? "（用户已知审核警告并坚持保存）" : ""),
            data: {
              skill_id: detail.name,
              title: detail.title,
              create: preview.create,
              overlaps: overlapData(overlaps),
            },
          };
        } catch (err) {
          return failure("保存失败", err);
        }
      },
      toModelOutput: async ({ output }) => asModelText(output),
    },
  };
}
