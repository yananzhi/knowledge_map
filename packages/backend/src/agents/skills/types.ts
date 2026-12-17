/**
 * Skill 类型定义（B0 地基）。
 *
 * Skill = 某一类复杂能力的使用说明 + 可用工具 + 状态约束 + 协作协议。
 * B0 只定义 manifest/definition/activation 三个纯类型；工具懒加载与
 * manifest 文件化是后续切片的事。
 */

export interface SkillManifest {
  /** Skill ID：同时是磁盘目录名与 frontmatter `name`，必须满足 KEBAB_CASE_NAME（兼作路径穿越白名单）。 */
  readonly name: string;
  /**
   * 展示名（`title` frontmatter，可选）：给**人**看的名，任意字符（中文/空格/emoji 都行）。
   * 缺席 ⇒ 展示名回落 `name`（老文件零迁移）。由 `skill-id.ts` 的 `skillDisplayName` 解析。
   *
   * **不进 manifest 渲染、不进 system prompt** —— 模型侧字节与拆分前完全一致，
   * 因此不影响选路基线与 `recorded-responses.json`。只用于 UI 展示。
   */
  readonly title?: string;
  readonly description: string;
  readonly version: number;
}

/**
 * Skill 注册来源（M4 provenance 标记）。
 * 不进三字段比对、不进 manifest 渲染；用于 warn 文案与基线/report 按来源过滤。
 * 缺席（旧 TS 常量）读时按 "ts-builtin"（见 file-source.ts 的 sourceOf，不写回不迁移）。
 */
export type SkillSource = "ts-builtin" | "project-file" | "user-file";

/**
 * Skill 加载方式（Skill 系统重构 R1）。
 * 缺席（旧 TS 常量/老 SKILL.md）读时按 "on-demand"（见 file-source 的 parseSkillMarkdown 与
 * sameDefinition 的 `?? "on-demand"`，不写回不迁移）。
 */
export type SkillLoadKind = "system" | "on-demand";

export interface SkillDefinition {
  readonly manifest: SkillManifest;
  /** 激活后追加到 run system prompt 的全文指令。 */
  readonly instructions: string;
  /** 注册来源；顶层（非 manifest 内）：source 是注册 provenance，不是 manifest 身份。 */
  readonly source?: SkillSource;
  /**
   * 声明式工具装配（M11-D1，决策 D17"槽位数组 + 表绑定"）——把"激活后载哪些工具组"
   * 从主循环搬到 Skill 自己的声明里。三种形态用同一字段表达：
   *   缺席 / []                 → 零工具 Skill（文件源 Skill 缺省同形）
   *   ["batch-job"]             → 单组
   *   ["learning", "bridge"]    → 多组，**数组序 = 装配序**（保 wire 字节序）
   *
   * 槽位名是开放字符串（新增引擎不必改本文件）；拼错由装配表在装配期大声拒绝
   * （`tool-slots.ts` 未知槽位 throw，对齐 skillDefsOf 的"拒绝静默跑半截"）。
   * 不进 manifest 渲染、不进 system 文本；进 `ensureRegisteredSkill` 同源比对（四字段）。
   */
  readonly toolGroups?: readonly SkillToolSlot[];
  /**
   * 加载方式（顶层，非 manifest 内）：system = 每次注入不判断（常驻要求块）；
   * on-demand = 进 manifest 清单、激活后才注入全文。缺席按 on-demand。
   * 进 `sameDefinition` / `ensureRegisteredSkill` 同源比对（行为不同 = 不同定义）。
   */
  readonly load?: SkillLoadKind;
}

/**
 * T11（甲方案，D-M13-2）：runN 条件段求值环境。
 *
 * 与 `buildSystemPrompt` 的三个条件入参同源（缺省 simple/auto/diagram，见 chat-send-routes resolve*）。
 * 纯数据，无副作用。
 */
export interface SkillRunEnv {
  readonly introGenerationMode?: "simple" | "single-file";
  readonly reviewAnimationMode?: "off" | "auto" | "always";
  /**
   * 视觉审核开关（S6.2）。**不要沿用 `introGenerationMode`**（§17.8.3：
   * 那个字段默认 `simple`，用它当门会让功能静默失效）。
   *
   * `off` / 缺席 ⇒ 提示词里**不出现**任何视觉自检相关措辞（S5 通过标准：
   * "`off` 档 = 提示词无痕"）。这是**唯一**会因该开关而改变提示词的地方。
   */
  readonly visualReviewMode?: "off" | "auto" | "always";
  /**
   * 本 turn 生效的可视化风格（agent-flow 由用户消息意图 + 全局设置算出，见
   * html-authoring/variants.ts 的 resolveEffectivePageStyle）：
   *  - diagram：用户明确要示意图/静态图（或显式拒绝动图）
   *  - animation：用户明确要动图/动画
   *  - auto：用户没指定，由 LLM 按每章节内容自选（动图还是示意图）
   * 缺省（undefined）按 diagram 处理，与旧 buildSystemPrompt 逻辑同义。
   */
  readonly pageGenerationStyle?: "diagram" | "animation" | "auto";
  /**
   * auto 模式下难以判断时的偏向（= 用户在设置里的全局选择，缺省 diagram）。
   * 显式 diagram/animation 模式下忽略本字段。
   */
  readonly pageGenerationStyleFallback?: "diagram" | "animation";
}

/**
 * T11（甲方案）：表项级条件系统段。
 *
 * `when` 纯谓词（无副作用）；`text` 逐字搬运的原文（可含 `{{PAGE_GEN_ITEM1/5}}` 占位符，
 * 求值时按 env.pageGenerationStyle 替换，与 buildSystemPrompt 旧逻辑同义）。
 * builtin-only：文件源 Skill 的缺省表项永不带此字段。
 */
export interface SkillSystemVariant {
  readonly id: string;
  readonly when: (env: SkillRunEnv) => boolean;
  readonly text: string;
}

/**
 * 工具槽位名（M11-D1）。
 *
 * 开放字符串而非闭集 union：新增一个引擎（如 html-authoring 的 html 链）不应被迫改
 * types.ts（否则"零改动加 Skill"被中央枚举破功）。**代价用运行期大声拒绝收回**：
 * 装配表查不到绑定即 throw。
 */
export type SkillToolSlot = string;

/**
 * 槽位工厂的入参（只在装配表内部使用；`import type` 全部擦除，本文件保持零运行期依赖）。
 */
export interface SkillToolLoadCtx {
  readonly toolCtx: import("../tools/context.js").ToolContext;
  readonly batchJobDeps?: import("../orchestrator/batch-job-tools.js").BatchJobToolDeps;
}

/** 槽位 → 工厂 的绑定类型（唯一收口处是 `tool-slots.ts`）。 */
export type SkillToolFactory = (
  ctx: SkillToolLoadCtx,
) => Record<string, import("../tools/types.js").AgentToolDef>;

export interface SkillActivation {
  readonly skill: string;
  readonly reason: string;
}
