/**
 * classifier.ts — B2 分类器调用 + 补激活全文解析（重构 S12）。
 *
 * 设计：2-§4.2（与 turn 同模型；输出 JSON 数组；失败 fail-open 只带 B1）。
 *  - classifySkills：小 LLM 调用（输出封顶 150 token 级），任何失败 ⇒ []。
 *  - resolveSkillInstructions：名 → 全文。内置查定义表；文件 Skill 读用户 skills/
 *    盘上 SKILL.md（project-file 不解析：快照未带项目目录，见下 R10 说明）。
 *
 * R10 说明（B2 的冻结边界）：manifest（可见集合）是冻结的；补激活的 instructions
 * 走活文件读取（快照只存 manifest 行，不存全语料库）。含义：batch 内**新增/删除/停用**
 * Skill 不影响跑飞中任务（集合冻结）；batch 内**改某 Skill 正文**可能被晚启动的任务
 * 读到新版（内容级竞态，极端情形，fail-soft）。全语料库冻结留待以后按需加字段。
 */
import { generateText } from "ai";
import fse from "fs-extra";
import path from "node:path";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import { logWarn } from "../../../services/logger.js";
import { sharedSettingsScopeFor } from "../../../services/knowledge-maps/paths.js";
import { parseSkillMarkdown } from "../file-source.js";
import { BATCH_SKILL } from "../batch/definition.js";
import { LEARNING_SKILL } from "../learning/definition.js";
import { RECAP_SKILL } from "../recap/definition.js";
import { SKILL_AUTHOR_SKILL } from "../skill-author/definition.js";
import { HTML_AUTHORING_SKILL } from "../html-authoring/definition.js";
import { QUIZ_SKILL } from "../quiz/definition.js";
import { buildClassifierPrompt } from "./prompt.js";
import type { DownstreamSkillExtra } from "../skill-snapshot.js";

/** 内置 Skill 名 → 全文（与 BUILTIN_SKILL_ENTRIES 同源数据，此处只读 instructions）。 */
const BUILTIN_INSTRUCTIONS: ReadonlyMap<string, string> = new Map(
  [BATCH_SKILL, LEARNING_SKILL, RECAP_SKILL, SKILL_AUTHOR_SKILL, HTML_AUTHORING_SKILL, QUIZ_SKILL]
    .map((d) => [d.manifest.name, d.instructions] as const),
);

/**
 * 分类器输出上限。输出本身只要几十 token，但推理模型先思考后输出（S17 实证：
 * muse-spark 把 150 吃光返回空串，分类器真机全灭只剩 fail-open）；4096 给思考留足余量
 * （推理模型配置规范下限），输出仍是短数组。
 */
export const CLASSIFIER_MAX_OUTPUT_TOKENS = 4096;

export interface ClassifySkillsInput {
  /** 与 turn 同模型的模型实例（planner 传 toolCtx.model；page-gen 传子 agent model）。 */
  readonly model: LanguageModelV3;
  readonly taskDescription: string;
  readonly acceptanceCriteria: ReadonlyArray<string>;
  readonly manifest: ReadonlyArray<{ readonly name: string; readonly description: string }>;
  readonly inheritedNames: ReadonlyArray<string>;
  readonly abortSignal?: AbortSignal;
}

/** 从模型文本里提取 JSON 字符串数组（去围栏 → 直解析 → 括号兜底；都不行 ⇒ []）。 */
export function parseSkillNameList(text: string): string[] {
  const stripped = text.replace(/```(?:json)?/gi, "").replace(/```/g, "").trim();
  const coerce = (value: unknown): string[] | null => {
    if (!Array.isArray(value)) return null;
    const names = value.filter((v): v is string => typeof v === "string" && v.length > 0);
    // 全是字符串才算合法（["a", 5] 这种半脏输出整体丢弃，不猜）。
    return names.length === value.length ? names : null;
  };
  try {
    const direct = coerce(JSON.parse(stripped) as unknown);
    if (direct) return direct;
  } catch {
    /* 落到括号兜底 */
  }
  const bracket = stripped.match(/\[[\s\S]*?\]/);
  if (bracket) {
    try {
      const fallback = coerce(JSON.parse(bracket[0]) as unknown);
      if (fallback) return fallback;
    } catch {
      /* fallthrough → [] */
    }
  }
  return [];
}

/**
 * B2 分类调用。任何失败（超时/取消/非法输出/模型抛错）⇒ []（fail-open：只带 B1）。
 * 永不抛错（调用方无须 try，但保留一层兜底无妨）。
 */
export async function classifySkills(input: ClassifySkillsInput): Promise<string[]> {
  try {
    const { text } = await generateText({
      model: input.model,
      prompt: buildClassifierPrompt({
        taskDescription: input.taskDescription,
        acceptanceCriteria: input.acceptanceCriteria,
        manifest: input.manifest,
        inheritedNames: input.inheritedNames,
      }),
      maxOutputTokens: CLASSIFIER_MAX_OUTPUT_TOKENS,
      // 判定类小调用：temperature 0 压抖动（S17 实测默认温度下同 prompt 翻转）。
      temperature: 0,
      ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
    });
    return parseSkillNameList(text);
  } catch (err) {
    logWarn("subagent-activation: 分类器失败，fail-open 只带 B1", {
      err: err instanceof Error ? err.message : String(err),
    });
    return [];
  }
}

export interface ResolveInstructionsInput {
  /** 分类器输出的名（顺序保留；重复/已继承/清单外一律过滤）。 */
  readonly names: ReadonlyArray<string>;
  readonly dataDir: string;
  readonly userId: string;
  /** 冻结 manifest（可见集合守门：清单外的名视为幻觉，丢弃）。 */
  readonly manifest: ReadonlyArray<{ readonly name: string }>;
  /** 已继承名（已有全文，不再解析）。 */
  readonly exclude?: ReadonlySet<string>;
}

/**
 * 名 → 全文（供 B2 拼块）。内置查定义表；文件读用户 skills/ 盘。
 * 缺失/坏文件/清单外 ⇒ 跳过（fail-open，逐个记 warn）。永不抛错。
 */
export async function resolveSkillInstructions(
  input: ResolveInstructionsInput,
): Promise<DownstreamSkillExtra[]> {
  const manifestNames = new Set(input.manifest.map((m) => m.name));
  const seen = new Set<string>();
  const out: DownstreamSkillExtra[] = [];
  for (const raw of input.names) {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (name.length === 0 || seen.has(name)) continue;
    seen.add(name);
    if (input.exclude?.has(name)) continue;
    if (!manifestNames.has(name)) {
      logWarn("subagent-activation: 分类器输出清单外的名，已丢弃", { name });
      continue;
    }
    const builtin = BUILTIN_INSTRUCTIONS.get(name);
    if (builtin !== undefined) {
      out.push({ name, instructions: builtin });
      continue;
    }
    // 文件 Skill：读用户 skills/ 盘（project-file 不解析，见本文件头 R10 说明）。
    try {
      const skillScope = sharedSettingsScopeFor(input.dataDir, input.userId);
      const file = path.join(skillScope.dataDir, skillScope.dirKey, "skills", name, "SKILL.md");
      if (!(await fse.pathExists(file))) {
        logWarn("subagent-activation: 文件 Skill 不存在，已跳过", { name });
        continue;
      }
      const parsed = parseSkillMarkdown(await fse.readFile(file, "utf8"), file);
      if ("definition" in parsed) {
        out.push({ name, instructions: parsed.definition.instructions });
      } else {
        logWarn("subagent-activation: 文件 Skill 解析失败，已跳过", { name, reason: parsed.skipped });
      }
    } catch (err) {
      logWarn("subagent-activation: 文件 Skill 读取失败，已跳过", {
        name, err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return out;
}
