/**
 * skills-service.ts — 用户 Skill 的读写服务（M10：CRUD + 校验 + 上限 + 内置保护）。
 *
 * 契约见 docs/全面skill化/5. 基础设施plan_2/M10-用户Skill管理详细设计.md §2.1/§2.4/§3。
 * 边界（红线）：只接 `dataDir`，不接 `req`/`reply`；路径全 `path.join`；
 * D5 已反转：启用开关存 skills-state.ts（见下）；用户 Skill 不进 ZIP（决策 D6，本文件不碰 share）。
 *
 * 生效语义：本服务只写文件，**不通知、不推送**。文件在下一轮 turn 的
 * `registerFromDirectories` 里被重读 ⇒"下一轮对话生效"（M5 语义）。
 *
 * D5 反转（Skill 重构 S3）：启用开关存 `skills-state.json`（见 skill-state.ts），
 * 详见 docs/全面skill化/7. Skill系统重构/3-影响面与落地.md 的 D1 行。
 */
import fse from "fs-extra";
import path from "node:path";
import { isValidUserId } from "../agents/path-guard.js";
import { logWarn } from "./logger.js";
import { loadSkillsState, saveSkillsState, skillsStateFilePath } from "./skill-state.js";
import {
  KEBAB_CASE_NAME,
  SKILL_MD_MAX_BYTES,
  parseSkillMarkdown,
  registerFromDirectories,
  sourceOf,
  USER_FILE_RANK,
  PROJECT_FILE_RANK,
  TS_BUILTIN_RANK,
  withSkillId,
  type SkillRoot,
} from "../agents/skills/file-source.js";
import { skillDisplayName, slugifySkillId, uniqueSkillId } from "../agents/skills/skill-id.js";
import { createSkillRegistry } from "../agents/skills/loader.js";
import { BUILTIN_SKILL_ENTRIES } from "../agents/skills/assembly-table.js";
import {
  REVIEW_MAX_EXISTING_COUNT,
  reviewSkillDraft,
  type SkillReviewDraft,
  type SkillReviewExisting,
  type SkillReviewResult,
} from "../agents/skills/skill-review.js";
import type { SkillDefinition, SkillLoadKind, SkillSource } from "../agents/skills/types.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";

/** 单文件体积上限（= file-source 读取侧同一常量，避免两处漂移）。 */
export { SKILL_MD_MAX_BYTES };
/**
 * instructions / description 上限（决策 D9）。
 * 与前端 skills-helpers.ts 同值双写，保持同步（S10，2026-09-21）。
 * ⚠️ instructions=8000 按批准值；description 取 500 而非批准稿的 200——
 * 实测内置 `learning` 的 description = 382 字符（`packages/backend/skills/learning/SKILL.md`），
 * 200 会让"复制为我的"（决策 D3 的主入口）对 learning 立即被 400 拒绝。
 * 见 plan/tmp/m10-implement.log「偏离 D9」。
 */
export const SKILL_INSTRUCTIONS_MAX_CHARS = 8_000;
export const SKILL_DESCRIPTION_MAX_CHARS = 500;
/**
 * 系统（常驻）Skill 上限（重构 R4，用户定案：单条 1000 字、全账户 50 条）。
 * 常驻按"用户自建"计数（`user-file` 来源），项目自带的不占用户额度。
 * WARN_CHARS 只做 UI 标红阈值，不拒绝写入。
 */
export const SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS = 1_000;
export const SKILL_SYSTEM_COUNT_CAP = 50;
export const SKILL_SYSTEM_WARN_CHARS = 20_000;

export type SkillsErrorCode =
  | "INVALID_USER_ID"
  | "INVALID_SKILL_NAME"
  | "INVALID_CONTENT"
  | "TOO_LARGE"
  | "BUILTIN_PROTECTED"
  | "NOT_FOUND"
  | "ALREADY_EXISTS";

export class SkillsServiceError extends Error {
  readonly code: SkillsErrorCode;
  constructor(code: SkillsErrorCode, message: string) {
    super(message);
    this.name = "SkillsServiceError";
    this.code = code;
  }
}

/** 列表项：一个可管理单元（不一定生效）。 */
export interface SkillListEntry {
  /** Skill ID（= 目录名 = frontmatter `name`）。 */
  readonly name: string;
  /**
   * 展示名：frontmatter `title` 解析后的值，缺席则回落 `name`（**恒非空**，UI 直接显示）。
   * 用户可编辑、可中文；与 `name` 的映射见 `skill-id.ts`。
   */
  readonly title: string;
  readonly description: string;
  readonly version: number;
  readonly source: SkillSource;
  /** 加载方式：system = 常驻（每次注入），on-demand = 按需（清单+激活）。恒有值（缺席读作 on-demand）。 */
  readonly kind: SkillLoadKind;
  readonly rank: number;
  /** 是否真的进了下一轮 turn 的 registry（用户项才可能 false）。 */
  readonly effective: boolean;
  /** effective=false 的原因；true 时为 null。与后端 warn 尾巴逐字同源。 */
  readonly reason: string | null;
  readonly effectiveSource: SkillSource | null;
  readonly instructionsChars: number;
  /** 用户根里的绝对路径；内置/项目级为 null（不向前端暴露项目根路径）。 */
  readonly filePath: string | null;
  readonly oversized: boolean;
}

/** 系统（常驻）用量：UI 用量条的唯一数据源。 */
export interface SkillSystemUsage {
  /** 用户自建系统 Skill 条数（`user-file` 来源）。 */
  readonly count: number;
  readonly countCap: number;
  /** 用户自建系统 Skill 正文总字数。 */
  readonly chars: number;
  /** 标红阈值（只警告不拒绝）。 */
  readonly warnChars: number;
}

export interface SkillListResult {
  readonly skills: readonly SkillListEntry[];
  readonly superseded: readonly {
    readonly name: string;
    readonly winnerSource: SkillSource;
    readonly loserSource: SkillSource;
  }[];
  /** 用户根缺席（常态；UI 显示空态而非报错）。 */
  readonly userRootMissing: boolean;
  readonly systemUsage: SkillSystemUsage;
  /** 系统 Skill 最后变更时间（ISO，用户根 SKILL.md 最大 mtime；无系统项为 null；S3 起并入开关文件 mtime）。 */
  readonly systemLastChanged: string | null;
}

export interface SkillDetail extends SkillListEntry {
  readonly raw: string;
  readonly instructions: string;
}

export interface WriteSkillInput {
  readonly name: string;
  readonly raw: string;
}

/**
 * 只校验不落盘的预览结果（`previewCreate` / `previewWrite` 共用）。
 * 用途：`save_user_skill(dry_run)` 要在**不写盘**的前提下拿到"将使用的 ID + 归一后的字节 + 解析结果"。
 * 内容与 `createSkill`/`writeSkill` 真正落盘的东西同源（同一套推导 + 校验链），故"预览 == 实际"。
 */
export interface SkillPreview {
  /** 将使用的 Skill ID（新建 = 由 title 推导；覆盖 = 既有 ID）。 */
  readonly skillId: string;
  /** true = 新建（ID 由 title 推导）；false = 覆盖既有用户 Skill。 */
  readonly create: boolean;
  /** 归一 + 盖章后的 SKILL.md 全文（落盘写的就是这些字节）。 */
  readonly raw: string;
  readonly title: string;
  readonly description: string;
  readonly instructions: string;
  /** 加载方式（由落盘字节的 frontmatter `load` 推导，缺席为 on-demand）。 */
  readonly kind: SkillLoadKind;
}

/**
 * 新建入参。两种口径：
 *   - **新口径**（UI 走的）：只给 `title`（用户输入的展示名，任意字符）⇒ 服务端推导合法 ID
 *     并盖章进 frontmatter `name`。用户不需要知道也不需要满足 kebab 规则。
 *   - **老口径**（既有调用/测试）：显式给 `name` = ID，行为与拆分前逐字节一致。
 */
export interface CreateSkillInput {
  /** 显式 Skill ID；与 `title` 同时给时以 `name` 为准。 */
  readonly name?: string;
  /** 展示名（任意字符）。仅在不给 `name` 时消费。 */
  readonly title?: string;
  readonly raw: string;
}

type BuiltinEntry = (typeof BUILTIN_SKILL_ENTRIES)[number];

export class SkillsService {
  private readonly dataDir: string;

  constructor(dataDir: string) {
    this.dataDir = dataDir;
  }

  // -------------------------------------------------------------------------
  // 读
  // -------------------------------------------------------------------------

  /** 内置 + 项目级 + 用户级三段并集；用户根缺席不抛。 */
  async listSkills(userId: string): Promise<SkillListResult> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const userRoot = this.userRoot(userId);
    const projectRoot = this.projectRoot();
    const userRootMissing = !(await fse.pathExists(userRoot));
    // 停用集：fail-open 全启用（loadSkillsState 内部兜底，此处不 try）。
    const disabledIds = new Set((await loadSkillsState(this.dataDir, userId)).disabledSkillIds);

    let registered: readonly string[] = [];
    let skipped: readonly { file: string; reason: string }[] = [];
    let superseded: readonly { name: string; winnerSource: SkillSource; loserSource: SkillSource }[] = [];
    try {
      // 与运行时**同一次裁决**（K3）：rank 比较器只有 file-source 一份，不在此复刻。
      const roots: SkillRoot[] = [];
      if (await fse.pathExists(projectRoot)) {
        roots.push({ dir: projectRoot, source: "project-file", rank: PROJECT_FILE_RANK });
      }
      if (!userRootMissing) {
        roots.push({ dir: userRoot, source: "user-file", rank: USER_FILE_RANK });
      }
      if (roots.length > 0) {
        const result = registerFromDirectories(roots, { registry: this.seedRegistry() });
        registered = result.registered;
        skipped = result.skipped;
        superseded = result.superseded;
      }
    } catch (err) {
      // 文件↔文件同 rank 异义会抛 ⇒ 整体降级为"按未生效显示"，绝不因诊断逻辑让列表接口 500（fail-open）。
      logWarn("skills-service: 多根裁决失败，用户项按未生效显示", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }

    const skills: SkillListEntry[] = [];
    for (const entry of this.builtinEntries()) {
      const name = entry.definition.manifest.name;
      const isDisabled = disabledIds.has(name);
      skills.push(this.entryOf(
        entry.definition,
        "ts-builtin",
        TS_BUILTIN_RANK,
        !isDisabled,
        isDisabled ? "disabled" : null,
        isDisabled ? null : "ts-builtin",
        null,
      ));
    }
    for (const root of [
      { dir: projectRoot, source: "project-file" as const, rank: PROJECT_FILE_RANK },
      { dir: userRoot, source: "user-file" as const, rank: USER_FILE_RANK },
    ]) {
      const items = await this.scanRoot(root.dir, root.source, root.rank);
      for (const item of items) {
        const reason = skipped.find((s) => s.file === item.filePath)?.reason ?? null;
        // 停用优先级最高：与其它 reason 互斥展示（UI 只认 "disabled" 一种停用原因）。
        const isDisabled = disabledIds.has(item.name);
        skills.push({
          ...item,
          effective: !isDisabled && reason === null,
          reason: isDisabled ? "disabled" : reason,
          effectiveSource: isDisabled
            ? null
            : (reason === null ? root.source : this.effectiveSourceOf(item.name, registered, root.source)),
          oversized: this.isOversized(item.filePath),
        });
      }
    }
    const userSystems = skills.filter((s) => s.source === "user-file" && s.kind === "system");
    return {
      skills,
      superseded,
      userRootMissing,
      systemUsage: {
        count: userSystems.length,
        countCap: SKILL_SYSTEM_COUNT_CAP,
        chars: userSystems.reduce((n, s) => n + s.instructionsChars, 0),
        warnChars: SKILL_SYSTEM_WARN_CHARS,
      },
      systemLastChanged: this.systemLastChangedTs(
        userSystems,
        // 开关文件 mtime 并入：停用/启用任一 Skill 都算"系统侧变更"。
        // UI 只在 count>0 时展示（S6），故无系统项时附带的时间戳不会误导。
        [skillsStateFilePath(this.dataDir, userId)],
      ),
    };
  }

  /** 读某个来源的 SKILL.md；不存在 → NOT_FOUND。 */
  async readSkill(userId: string, name: string, source?: SkillSource): Promise<SkillDetail> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const nameGuard = this.requireSkillName(name);
    if (nameGuard) throw nameGuard;

    if (source === undefined || source === "ts-builtin") {
      const builtin = this.builtinEntries().find((e) => e.definition.manifest.name === name);
      if (builtin) {
        return {
          ...this.entryOf(builtin.definition, "ts-builtin", TS_BUILTIN_RANK, true, null, null, null),
          raw: builtinRawMarkdown(builtin.definition),
          instructions: builtin.definition.instructions,
        };
      }
      if (source === "ts-builtin") {
        throw new SkillsServiceError("NOT_FOUND", `Skill "${name}" 不存在`);
      }
    }
    const wanted = source ?? "user-file";
    const dir = wanted === "project-file" ? this.projectRoot() : this.userRoot(userId);
    const filePath = path.join(dir, name, "SKILL.md");
    if (!(await fse.pathExists(filePath))) {
      throw new SkillsServiceError("NOT_FOUND", `Skill "${name}" 不存在（${wanted}）`);
    }
    const raw = await fse.readFile(filePath, "utf8");
    const parsed = parseSkillMarkdown(raw, filePath);
    if ("skipped" in parsed) {
      throw new SkillsServiceError("INVALID_CONTENT", `磁盘上的 SKILL.md 无法解析：${parsed.skipped}`);
    }
    const rank = wanted === "project-file" ? PROJECT_FILE_RANK : USER_FILE_RANK;
    return {
      ...this.entryOf(
        { ...parsed.definition, source: wanted },
        wanted,
        rank,
        true,
        null,
        null,
        filePath,
      ),
      raw,
      instructions: parsed.definition.instructions,
    };
  }

  // -------------------------------------------------------------------------
  // 写
  // -------------------------------------------------------------------------

  /**
   * 新建。两种口径见 `CreateSkillInput`：
   *   - 给 `title`（不给 `name`）⇒ 由展示名推导 ID（`slugifySkillId` + 去重），
   *     并用 `withSkillId` 把 ID 盖章进 frontmatter 的 `name` → 用户写中文也一定落出合法 ID；
   *   - 给 `name` ⇒ 老口径，行为不变。
   * 同名（用户级）已存在 → ALREADY_EXISTS；内置名 → BUILTIN_PROTECTED。
   */
  async createSkill(userId: string, input: CreateSkillInput): Promise<SkillDetail> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;

    const plan = await this.planCreate(userId, input);
    const filePath = this.skillFilePath(userId, plan.id);
    if (await fse.pathExists(filePath)) {
      throw new SkillsServiceError("ALREADY_EXISTS", `Skill "${plan.id}" 已存在（用 PUT 覆盖）`);
    }
    await this.assertSystemCap(userId, plan.id, plan.load);
    await this.persist(userId, plan.id, plan.normalized);
    return this.readBack(userId, plan.id);
  }

  /**
   * 只校验不落盘（`save_user_skill(dry_run)` 用）：与 `createSkill` 共用同一条推导 + 校验链。
   * 不在服务层做判重（判重是"与现有清单比对"，由调用方持 `listSkills` 结果算，见 `skills/overlap.ts`）。
   */
  async previewCreate(userId: string, input: CreateSkillInput): Promise<SkillPreview> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const plan = await this.planCreate(userId, input);
    return this.toPreview(plan.id, true, plan.normalized);
  }

  /**
   * 覆盖写的预览。用户根没有该文件时：内置名 → BUILTIN_PROTECTED，否则 NOT_FOUND。
   * 用户根已有同名文件（内置同名文件被忽略的场景）时照常校验——内置保护只针对内置定义本身。
   */
  async previewWrite(userId: string, input: WriteSkillInput): Promise<SkillPreview> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const nameGuard = this.requireSkillName(input.name);
    if (nameGuard) throw nameGuard;
    if (!(await fse.pathExists(this.skillFilePath(userId, input.name)))) {
      const builtinGuard = this.requireNotBuiltin(input.name);
      if (builtinGuard) throw builtinGuard;
      throw new SkillsServiceError(
        "NOT_FOUND",
        `用户 Skill "${input.name}" 不存在（改已有要先用 list_skills 拿到正确 ID）`,
      );
    }
    const { normalized } = this.validateContent(input.raw, input.name);
    return this.toPreview(input.name, false, normalized);
  }

  /**
   * 覆盖写用户同名 Skill。用户根已有同名文件时照常写（内置名冲突的文件只是运行时被忽略）；
   * 用户根没有该文件且名字命中内置 → BUILTIN_PROTECTED（不创建内置同名的影子文件）。
   */
  async writeSkill(userId: string, input: WriteSkillInput): Promise<SkillDetail> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const nameGuard = this.requireSkillName(input.name);
    if (nameGuard) throw nameGuard;
    if (!(await fse.pathExists(this.skillFilePath(userId, input.name)))) {
      const builtinGuard = this.requireNotBuiltin(input.name);
      if (builtinGuard) throw builtinGuard;
    }

    const { normalized, load } = this.validateContent(input.raw, input.name);
    await this.assertSystemCap(userId, input.name, load);
    await this.persist(userId, input.name, normalized);
    return this.readBack(userId, input.name);
  }

  /**
   * 删用户 Skill。用户根没有该文件时：内置名 → BUILTIN_PROTECTED，否则 NOT_FOUND。
   * 用户根存在同名文件时直接删除该文件——内置保护只针对内置定义本身，不阻止清理被忽略的用户文件。
   */
  async deleteSkill(userId: string, name: string): Promise<{ readonly name: string }> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const nameGuard = this.requireSkillName(name);
    if (nameGuard) throw nameGuard;

    const dir = path.join(this.skillsRoot(userId), name);
    if (!(await fse.pathExists(path.join(dir, "SKILL.md")))) {
      const builtinGuard = this.requireNotBuiltin(name);
      if (builtinGuard) throw builtinGuard;
      throw new SkillsServiceError("NOT_FOUND", `Skill "${name}" 不存在`);
    }
    await fse.remove(dir);
    // S8 E2E 发现：删 Skill 必须清掉它的停用标记，否则同名重建会被残留标记静默停用。
    // 内置同名文件的停用标记属于内置定义本身，不得随用户文件删除被清掉。
    if (!isBuiltinSkillName(name)) {
      const state = await loadSkillsState(this.dataDir, userId);
      if (state.disabledSkillIds.includes(name)) {
        await saveSkillsState(
          this.dataDir,
          userId,
          state.disabledSkillIds.filter((id) => id !== name),
        );
      }
    }
    return { name };
  }

  /**
   * 读停用集（供 listSkills 与 S4 turn 起点分区；fail-open 全启用）。
   * 返回 Set 拷贝，调用方修改不影响存储。
   */
  async readDisabledIds(userId: string): Promise<ReadonlySet<string>> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    return new Set((await loadSkillsState(this.dataDir, userId)).disabledSkillIds);
  }

  /**
   * 启用/停用 Skill（只写状态文件，不碰 SKILL.md；下一句话生效）。
   * 名字不存在（内置 ∪ 项目 ∪ 用户三处皆无）→ NOT_FOUND（防手滑写错名还以为关掉了）。
   * 幂等：重复置同一状态直接成功。
   */
  async setSkillEnabled(
    userId: string,
    name: string,
    enabled: boolean,
  ): Promise<{ readonly name: string; readonly enabled: boolean }> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const nameGuard = this.requireSkillName(name);
    if (nameGuard) throw nameGuard;
    if (!(await this.skillExists(userId, name))) {
      throw new SkillsServiceError("NOT_FOUND", `Skill "${name}" 不存在`);
    }
    const current = new Set((await loadSkillsState(this.dataDir, userId)).disabledSkillIds);
    if (enabled) {
      current.delete(name);
    } else {
      current.add(name);
    }
    await saveSkillsState(this.dataDir, userId, [...current]);
    return { name, enabled };
  }

  /**
   * 审核一份 Skill 草稿（S16 R7，非阻塞）：比较面=启用全集（`reason !== "disabled"`，
   * 与 UI 开关/判重口径同源）；用户文件读正文（best-effort，坏文件降级为纯元信息），
   * 内置/项目只给元信息（内置正文不向模型展开是 D7 红线）。
   * 模型由调用方注入（路由用用户活跃配置建，工具用 turn 配置建）。只抛 userId 非法；
   * 模型/解析失败由 reviewSkillDraft 收敛为空结论 + error（永不抛）。
   */
  async reviewDraft(
    userId: string,
    draft: SkillReviewDraft,
    model: LanguageModelV3,
    opts?: { readonly abortSignal?: AbortSignal },
  ): Promise<SkillReviewResult> {
    const guard = this.requireUserId(userId);
    if (guard) throw guard;
    const listed = await this.listSkills(userId);
    const enabled = listed.skills.filter((s) => s.reason !== "disabled");
    const existing: SkillReviewExisting[] = [];
    for (const s of enabled.slice(0, REVIEW_MAX_EXISTING_COUNT)) {
      if (s.source === "user-file") {
        try {
          const detail = await this.readSkill(userId, s.name, "user-file");
          existing.push({
            name: s.name,
            title: s.title,
            kind: s.kind,
            description: s.description,
            instructions: detail.instructions,
          });
        } catch {
          existing.push({ name: s.name, title: s.title, kind: s.kind, description: s.description });
        }
      } else {
        existing.push({ name: s.name, title: s.title, kind: s.kind, description: s.description });
      }
    }
    return reviewSkillDraft(draft, existing, {
      model,
      ...(opts?.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    });
  }

  /** 存在性：内置 ∪ 项目级 ∪ 用户级三处任一有 SKILL.md/定义即算（坏文件也算存在，开关是元数据）。 */
  private async skillExists(userId: string, name: string): Promise<boolean> {
    if (this.builtinEntries().some((e) => e.definition.manifest.name === name)) return true;
    if (await fse.pathExists(path.join(this.userRoot(userId), name, "SKILL.md"))) return true;
    if (await fse.pathExists(path.join(this.projectRoot(), name, "SKILL.md"))) return true;
    return false;
  }

  // -------------------------------------------------------------------------
  // 校验链（M10 §2.4 七道闸）
  // -------------------------------------------------------------------------

  /**
   * raw → 归一后的落盘字节 + kind；任何一闸不过抛 SkillsServiceError。
   * 顺序不可换：先便宜后昂贵、先语法后语义（类型 → 体积 → 行尾 → 名 → 解析 → 上限）。
   * kind 唯一来源是落盘字节的 frontmatter `load`（缺席为 on-demand），调用方不得另传。
   */
  private validateContent(raw: unknown, urlName: string): { readonly normalized: string; readonly load: SkillLoadKind } {
    // ① 类型与非空
    if (typeof raw !== "string" || raw.length === 0) {
      throw new SkillsServiceError("INVALID_CONTENT", "raw 必须是非空字符串（SKILL.md 全文）");
    }
    // ② 体积（按落盘字节算；归一前先粗算，归一后还会再核一次）
    if (Buffer.byteLength(raw, "utf8") > SKILL_MD_MAX_BYTES) {
      throw new SkillsServiceError("TOO_LARGE", `SKILL.md 超过 ${SKILL_MD_MAX_BYTES} 字节上限`);
    }
    // ③ 行尾归一（落盘写的必须是归一后的字节：SKILL.md 是提示词字节，行尾必须确定）
    const normalized = raw.replace(/\r\n?/g, "\n");
    if (Buffer.byteLength(normalized, "utf8") > SKILL_MD_MAX_BYTES) {
      throw new SkillsServiceError("TOO_LARGE", `SKILL.md 超过 ${SKILL_MD_MAX_BYTES} 字节上限`);
    }
    // ④ URL 名合法性（此处 name 只用于比对，路径拼装在 requireSkillName 已过闸）
    if (!KEBAB_CASE_NAME.test(urlName)) {
      throw new SkillsServiceError(
        "INVALID_SKILL_NAME",
        `非法 Skill 名 "${urlName}"：只允许小写 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$）`,
      );
    }
    // ⑤ 解析（唯一权威解析器；reason 分类映射为可读文案）
    const parsed = parseSkillMarkdown(normalized, urlName);
    if ("skipped" in parsed) {
      throw new SkillsServiceError("INVALID_CONTENT", describeParseSkip(parsed.skipped));
    }
    const { name, description } = parsed.definition.manifest;
    // ⑥ URL 名 vs frontmatter 名一致（改名请删除后新建）
    if (name !== urlName) {
      throw new SkillsServiceError(
        "INVALID_SKILL_NAME",
        `skill name mismatch: url="${urlName}" frontmatter="${name}"（改名请删除后新建）`,
      );
    }
    const instructions = parsed.definition.instructions;
    const load = parsed.definition.load ?? "on-demand";
    // ⑦ 上限（按 kind 分岔：系统不管 description，只卡正文 ≤1000）
    if (load === "on-demand") {
      if (description.length > SKILL_DESCRIPTION_MAX_CHARS) {
        throw new SkillsServiceError(
          "TOO_LARGE",
          `description 超过 ${SKILL_DESCRIPTION_MAX_CHARS} 字上限（当前 ${description.length}）`,
        );
      }
      if (instructions.length > SKILL_INSTRUCTIONS_MAX_CHARS) {
        throw new SkillsServiceError(
          "TOO_LARGE",
          `instructions 超过 ${SKILL_INSTRUCTIONS_MAX_CHARS} 字上限（当前 ${instructions.length}）`,
        );
      }
    } else {
      if (instructions.length > SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS) {
        throw new SkillsServiceError(
          "TOO_LARGE",
          `系统 Skill 正文超过 ${SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS} 字上限（当前 ${instructions.length}）`,
        );
      }
    }
    return { normalized, load };
  }

  /**
   * 新建的推导 + 校验（`createSkill` 与 `previewCreate` 共用，保证"预览 == 落盘"）。
   * 顺序与拆分前逐字一致：title/ID 判定 → ID 推导 → 名字闸 → 内置保护 → 盖章 → 七道校验闸。
   */
  private async planCreate(
    userId: string,
    input: CreateSkillInput,
  ): Promise<{ readonly id: string; readonly normalized: string; readonly load: SkillLoadKind }> {
    const title = input.title?.trim();
    const generated = input.name === undefined;
    if (generated && (title === undefined || title.length === 0)) {
      throw new SkillsServiceError("INVALID_CONTENT", "body 需要 title（展示名）或 name（Skill ID）");
    }
    const id = input.name ?? uniqueSkillId(slugifySkillId(title ?? ""), await this.takenSkillIds(userId));

    const nameGuard = this.requireSkillName(id);
    if (nameGuard) throw nameGuard;
    const builtinGuard = this.requireNotBuiltin(id);
    if (builtinGuard) throw builtinGuard;

    const raw = generated ? withSkillId(input.raw, id) : input.raw;
    const { normalized, load } = this.validateContent(raw, id);
    return { id, normalized, load };
  }

  /** 归一后的字节 → 预览结构（解析失败属"校验链漏网"，按 INVALID_CONTENT 大声失败）。 */
  private toPreview(skillId: string, create: boolean, normalized: string): SkillPreview {
    const parsed = parseSkillMarkdown(normalized, skillId);
    if ("skipped" in parsed) {
      throw new SkillsServiceError("INVALID_CONTENT", `预览校验失败：${parsed.skipped}`);
    }
    return {
      skillId,
      create,
      raw: normalized,
      title: skillDisplayName(parsed.definition.manifest),
      description: parsed.definition.manifest.description,
      instructions: parsed.definition.instructions,
      kind: parsed.definition.load ?? "on-demand",
    };
  }

  /**
   * 系统 50 条帽：只计用户自建（`user-file`，`excludeName` 自身除外——覆盖/切换 kind 不重复占位）。
   * 非系统写入直接放行；超帽抛 TOO_LARGE（400 口径）。
   */
  private async assertSystemCap(userId: string, excludeName: string, load: SkillLoadKind): Promise<void> {
    if (load !== "system") return;
    const items = await this.scanRoot(this.userRoot(userId), "user-file", USER_FILE_RANK);
    const count = items.filter((i) => i.kind === "system" && i.name !== excludeName).length;
    if (count >= SKILL_SYSTEM_COUNT_CAP) {
      throw new SkillsServiceError(
        "TOO_LARGE",
        `系统 Skill 已达 ${SKILL_SYSTEM_COUNT_CAP} 条上限（当前 ${count} 条），请删除或合并后再建`,
      );
    }
  }

  /**
   * 系统侧最大 mtime（ISO；全缺席为 null）：系统项 SKILL.md + 开关文件。
   * 缺席是常态（未建/未 toggle）→ 静默跳过；只对真实 IO 错误 warn。
   */
  private systemLastChangedTs(
    entries: readonly SkillListEntry[],
    extraFiles: ReadonlyArray<string | null> = [],
  ): string | null {
    let latest = 0;
    const files: ReadonlyArray<string | null> = [...entries.map((e) => e.filePath), ...extraFiles];
    for (const file of files) {
      if (!file) continue;
      if (!fse.pathExistsSync(file)) continue;
      try {
        latest = Math.max(latest, fse.statSync(file).mtimeMs);
      } catch (err) {
        logWarn("skills-service: 系统变更时间读取失败，跳过", {
          filePath: file,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return latest > 0 ? new Date(latest).toISOString() : null;
  }

  private requireUserId(userId: string): SkillsServiceError | null {
    if (!isValidUserId(userId)) {
      return new SkillsServiceError("INVALID_USER_ID", `非法 userId "${userId}"`);
    }
    return null;
  }

  /** 闸 2：kebab-case（复用 file-source 的同一份正则）。 */
  private requireSkillName(name: unknown): SkillsServiceError | null {
    if (typeof name !== "string" || !KEBAB_CASE_NAME.test(name)) {
      return new SkillsServiceError(
        "INVALID_SKILL_NAME",
        `非法 Skill 名 "${String(name)}"：只允许小写 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$）`,
      );
    }
    return null;
  }

  /** 内置保护（决策 D1：维持保护，用户只能新建不同名的私有 Skill）。 */
  private requireNotBuiltin(name: string): SkillsServiceError | null {
    if (this.builtinEntries().some((e) => e.definition.manifest.name === name)) {
      return new SkillsServiceError("BUILTIN_PROTECTED", `内置 Skill "${name}" 不可修改或删除`);
    }
    return null;
  }

  // -------------------------------------------------------------------------
  // 路径（闸 3：只用常量形状拼装 + 前缀断言）
  // -------------------------------------------------------------------------

  private skillsRoot(userId: string): string {
    return path.join(this.dataDir, userId, "skills");
  }

  private userRoot(userId: string): string {
    return this.skillsRoot(userId);
  }

  private projectRoot(): string {
    // 项目根 skills fixture：backend 包根下 skills/（= src 外，随代码入库）
    return path.resolve(process.cwd(), "skills");
  }

  private async projectRootExists(): Promise<boolean> {
    return fse.pathExists(this.projectRoot());
  }

  /**
   * 已被占用的 Skill 名（用于自动生成 ID 的去重）：**内置名 ∪ 用户根下现有条目**。
   * 内置名也算占用 —— 否则会生成一个必然被 `requireNotBuiltin` 拒掉的 ID。
   */
  private async takenSkillIds(userId: string): Promise<string[]> {
    const builtins = this.builtinEntries().map((e) => e.definition.manifest.name);
    const userRoot = this.userRoot(userId);
    // 用户根缺席是常态（M4 §0），不是错误 → 无需 catch/warn
    const existing = (await fse.pathExists(userRoot)) ? await fse.readdir(userRoot) : [];
    return [...builtins, ...existing];
  }

  private skillFilePath(userId: string, name: string): string {
    const root = this.skillsRoot(userId);
    const resolved = path.resolve(path.join(root, name, "SKILL.md"));
    // 防御性边界断言（闸 3）：正常不可达——name 已过 kebab 白名单。
    if (!resolved.startsWith(path.resolve(root) + path.sep)) {
      throw new SkillsServiceError("INVALID_SKILL_NAME", `Skill 路径越界：${name}`);
    }
    return resolved;
  }

  // -------------------------------------------------------------------------
  // 落盘 / 回读
  // -------------------------------------------------------------------------

  private async persist(userId: string, name: string, normalized: string): Promise<void> {
    const filePath = this.skillFilePath(userId, name);
    await fse.ensureDir(path.dirname(filePath));
    // 覆盖写直接截断重写（§3.2 取舍）：本进程是唯一写入者，无并发窗口；< 64KB，最坏后果是少一行 manifest。
    await fse.writeFile(filePath, normalized, "utf8");
  }

  /** 回读校验：写进去的东西必须解析得出来，否则大声失败（不静默返回成功）。 */
  private async readBack(userId: string, name: string): Promise<SkillDetail> {
    const filePath = this.skillFilePath(userId, name);
    const raw = await fse.readFile(filePath, "utf8");
    const parsed = parseSkillMarkdown(raw, filePath);
    if ("skipped" in parsed) {
      throw new SkillsServiceError("INVALID_CONTENT", `回读校验失败：${parsed.skipped}`);
    }
    const detail = await this.readSkill(userId, name, "user-file");
    if (detail.instructions !== parsed.definition.instructions) {
      throw new SkillsServiceError("INVALID_CONTENT", "回读校验失败：instructions 与落盘内容不一致");
    }
    return detail;
  }

  // -------------------------------------------------------------------------
  // 辅助
  // -------------------------------------------------------------------------

  private builtinEntries(): readonly BuiltinEntry[] {
    return BUILTIN_SKILL_ENTRIES;
  }

  private seedRegistry() {
    const registry = createSkillRegistry();
    for (const entry of this.builtinEntries()) registry.register(entry.definition);
    return registry;
  }

  private entryOf(
    def: SkillDefinition,
    source: SkillSource,
    rank: number,
    effective: boolean,
    reason: string | null,
    effectiveSource: SkillSource | null,
    filePath: string | null,
  ): SkillListEntry {
    return {
      name: def.manifest.name,
      title: skillDisplayName(def.manifest),
      description: def.manifest.description,
      version: def.manifest.version,
      source,
      kind: def.load ?? "on-demand",
      rank,
      effective,
      reason,
      effectiveSource,
      instructionsChars: [...def.instructions].length,
      filePath,
      oversized: false,
    };
  }

  /** 扫一个根的 SKILL.md 清单（不裁决；裁决由 registerFromDirectories 负责）。 */
  private async scanRoot(
    dir: string,
    source: SkillSource,
    rank: number,
  ): Promise<Array<SkillListEntry & { filePath: string }>> {
    if (!(await fse.pathExists(dir))) return [];
    let names: string[];
    try {
      names = (await fse.readdir(dir)).filter((n) => !n.startsWith(".")).sort();
    } catch (err) {
      logWarn("skills-service: 目录不可读", {
        dir,
        err: err instanceof Error ? err.message : String(err),
      });
      return [];
    }
    const out: Array<SkillListEntry & { filePath: string }> = [];
    for (const name of names) {
      const filePath = path.join(dir, name, "SKILL.md");
      if (!(await fse.pathExists(filePath))) continue;
      let raw: string;
      try {
        raw = await fse.readFile(filePath, "utf8");
      } catch (err) {
        logWarn("skills-service: SKILL.md 不可读，跳过", {
          filePath,
          err: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
      const parsed = parseSkillMarkdown(raw, filePath);
      if ("skipped" in parsed) {
        // 坏文件：仍列出来（name 用目录名），effective=false + reason 可断言
        out.push({
          ...this.entryOf(
            { manifest: { name, description: "", version: 0 }, instructions: "" },
            source,
            rank,
            false,
            parsed.skipped,
            null,
            filePath,
          ),
          filePath,
        });
        continue;
      }
      out.push({
        ...this.entryOf(parsed.definition, source, rank, true, null, source, filePath),
        filePath,
      });
    }
    return out;
  }

  /** 该名字被哪个来源实际占住（诊断：内置 > 项目 > 用户 的 rank 序）。 */
  private effectiveSourceOf(name: string, registered: readonly string[], fallback: SkillSource): SkillSource | null {
    if (!registered.includes(name)) return null;
    if (this.builtinEntries().some((e) => e.definition.manifest.name === name)) return "ts-builtin";
    return fallback;
  }

  private isOversized(filePath: string): boolean {
    try {
      return fse.statSync(filePath).size > SKILL_MD_MAX_BYTES;
    } catch {
      return false;
    }
  }
}

/** 解析失败 reason → 用户可见文案（M10 §2.4 表）。 */
function describeParseSkip(reason: string): string {
  if (reason.startsWith("missing YAML frontmatter")) {
    return "SKILL.md 缺少 YAML frontmatter（首行必须是 ---）";
  }
  if (reason.startsWith("invalid YAML frontmatter")) {
    return "frontmatter 只支持单行标量，不支持块标量/嵌套结构";
  }
  if (reason.startsWith("frontmatter requires name and description")) {
    return "SKILL.md 的 frontmatter 必须同时包含 name 和 description";
  }
  if (reason.startsWith("empty instructions")) {
    return "SKILL.md 正文不能为空（正文就是注入模型的指令）";
  }
  if (reason.startsWith("invalid version")) {
    return "version 必须是正整数";
  }
  if (reason.startsWith("invalid load")) {
    return "load 只能是 system（常驻）或 on-demand（按需）";
  }
  if (reason.startsWith("invalid skill name")) {
    return `非法 Skill 名：只允许小写 kebab-case（^[a-z0-9]+(?:-[a-z0-9]+)*$）`;
  }
  return `SKILL.md 非法：${reason}`;
}

/** 内置 Skill 的等价 SKILL.md 文本（供"复制为我的"预填与只读详情）。 */
export function builtinRawMarkdown(def: SkillDefinition): string {
  const { name, description, version } = def.manifest;
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: ${version}\n---\n${def.instructions}\n`;
}

/** 供 UI/路由判断：某名字是否是内置（只读展示用）。 */
export function isBuiltinSkillName(name: string): boolean {
  return BUILTIN_SKILL_ENTRIES.some((e) => e.definition.manifest.name === name);
}

/** 供测试与诊断：来源判定的单点（避免第二份 rank 比较器）。 */
export function skillSourceOf(def: SkillDefinition): SkillSource {
  return sourceOf(def);
}
