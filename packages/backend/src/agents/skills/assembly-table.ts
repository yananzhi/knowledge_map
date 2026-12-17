/**
 * assembly-table.ts — Skill 声明式装配表（M9，唯一事实来源）。
 * 加一类能力 = 1 个 definition.ts + 1 个表项，主循环零 diff。
 * 三条读数路径共用同一 entries 数组的不同投影，互不复制数据。
 * 红线：entries 数组序 = 注册序 = manifest 行序；与 delegationRank 是两套序。
 */
import type { SkillDefinition, SkillToolSlot } from "./types.js";
import type { SkillRunEnv, SkillSystemVariant } from "./types.js";
export type { SkillRunEnv, SkillSystemVariant };
import type { AgentToolDef } from "../tools/types.js";
import type { ToolContext } from "../tools/context.js";
import type { BatchJobToolDeps } from "../orchestrator/batch-job-tools.js";
import {
  START_BATCH_TOOL_NAME, QUERY_BATCH_TOOL_NAME,
  CANCEL_BATCH_TOOL_NAME, LIST_BATCHES_TOOL_NAME, RESUME_HANDOFF_TOOL_NAME,
} from "../orchestrator/batch-job-tools.js";
import { LEARNING_TOOL_NAMES } from "../tools/learning-tools.js";
import {
  FREEZE_PLAN_TOOL_NAME, LIST_DECISIONS_TOOL_NAME, CONFIRM_BUILD_TOOL_NAME,
} from "../tools/bridge-tools.js";
import { SKILL_ACTIVATE_LEARNING_APPEND } from "./skill-protocol.js";
import { SKILL_TOOL_SLOTS } from "./tool-slots.js";
import type { SkillToolFactory } from "./types.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import { RECAP_SKILL } from "./recap/definition.js";
import { SKILL_AUTHOR_SKILL } from "./skill-author/definition.js";
import { SKILL_AUTHORING_TOOL_NAMES } from "./skill-author/tool-names.js";
import { HTML_AUTHORING_SKILL } from "./html-authoring/definition.js";
import { HTML_AUTHORING_WRITABLE_TOOL_NAMES } from "./html-authoring/tool-names.js";
import { HTML_AUTHORING_RUNN_VARIANTS, resolveRunNVariants } from "./html-authoring/variants.js";
import { QUIZ_SKILL } from "./quiz/definition.js";
import { QUIZ_WRITABLE_TOOL_NAMES } from "./quiz/tool-names.js";
import { PHYSICS_STATION_SKILL } from "./physics-station/definition.js";

/** loader 显式入参（禁闭包捕获外部状态，M11-D1 搬进 SkillDefinition 时零改动）。 */
export interface SkillToolLoadContext {
  readonly toolCtx: ToolContext;
  readonly batchJobDeps?: BatchJobToolDeps;
}

export type SkillToolLoader = (ctx: SkillToolLoadContext) => Record<string, AgentToolDef>;
/** 旧布尔 flag ↔ loader 的可寻址 id（字节锁文件正用着，不能删；S13 决策：保留兼容别名，字节锁文件依赖，暂不摘除）。 */
export type LegacyToolFlag = "loadLearningTools" | "loadBridgeTools";

/**
 * 槽位 → 装配元数据（loader id 供去重与测试断言；legacyFlag 供 M9 兼容别名）。
 * M11-D1：loader 本身由 `tool-slots.ts` 的 `SKILL_TOOL_SLOTS` 提供，此处只补 M9 的 id/别名。
 */
const SLOT_LOADER_META: Readonly<Record<string, { readonly id: string; readonly legacyFlag?: LegacyToolFlag }>> = {
  "learning": { id: "learning-tools", legacyFlag: "loadLearningTools" },
  "bridge": { id: "bridge-tools", legacyFlag: "loadBridgeTools" },
  "batch-job": { id: "batch-tools" },
  // M13：html 链 5 件（search/read/edit/explore/review）。id 供去重与测试断言。
  "html-authoring": { id: "html-chain-tools" },
  // B3：quiz 2 件（evaluate/extract）。id 供去重与测试断言。
  "quiz": { id: "quiz-tools" },
};

/** 槽位清单 → loader 条目（M11-D1：唯一的槽位解析点，按 loader id 去重由调用方负责）。 */
export function loaderEntriesForSlots(
  slots: readonly SkillToolSlot[],
  slotTable: Readonly<Record<string, SkillToolFactory>> = SKILL_TOOL_SLOTS,
): readonly SkillToolLoaderEntry[] {
  return slots.map((slot) => {
    const factory = slotTable[slot];
    if (!factory) {
      throw new Error(
        `skill assembly: 未知工具槽位 "${slot}"（装配表无绑定，拒绝静默少载工具；` +
          `已知槽位：${Object.keys(slotTable).join("、")}）`,
      );
    }
    const meta = SLOT_LOADER_META[slot] ?? { id: slot };
    return {
      id: meta.id,
      slot,
      ...(meta.legacyFlag ? { legacyFlag: meta.legacyFlag } : {}),
      load: (ctx: SkillToolLoadContext) => factory({ toolCtx: ctx.toolCtx, batchJobDeps: ctx.batchJobDeps }),
    };
  });
}

/**
 * 把 `definition.toolGroups` 解析成 loader 条目（M11-D1 的唯一派生点）。
 * 未知槽位在**表构建期**大声拒绝（不等装配期），零工具声明 ⇒ 空数组。
 */
function deriveToolLoaders(
  definition: SkillDefinition,
  slotTable: Readonly<Record<string, SkillToolFactory>>,
): readonly SkillToolLoaderEntry[] {
  return loaderEntriesForSlots(definition.toolGroups ?? [], slotTable);
}

export interface SkillToolLoaderEntry {
  readonly id: string;
  readonly load: SkillToolLoader;
  /** 兼容别名（M11-D1 摘除）。 */
  readonly legacyFlag?: LegacyToolFlag;
  /** 该 loader 来自哪个工具槽位（M11-D1：由 `definition.toolGroups` 派生，不再手写）。 */
  readonly slot: string;
}

export interface SkillAssemblyEntry {
  readonly definition: SkillDefinition;
  /**
   * 执行轮追加的工具 loader；**M11-D1 起由 `definition.toolGroups` 派生**（不再手写），
   * 缺席 = 零工具 Skill（文件源 Skill 缺省同形）。数组序 = toolGroups 声明序 = key 追加序。
   */
  readonly toolLoaders?: readonly SkillToolLoaderEntry[];
  /** 委托优先级（数值小者先）。不是 manifest 行序。 */
  readonly delegationRank: number;
  /** 执行轮是否保留 activate_skill 单例（现状仅 learning）。 */
  readonly chainContinues?: boolean;
  /** 执行轮写白名单；缺席沿用现状 else 分支（batch 四件套）。 */
  readonly writableToolNames?: readonly string[];
  /**
   * worker 轮（文件 Skill 缺省 true）：执行轮是普通干活轮，base 写放行；
   * 同 turn 有后台型（spawnsBackground）激活时回退 batch 白名单（防对冲直建）。
   * 背景：线上 s_20261010_133918_780_0005 —— 文件 Skill 是"约定"不是"工序"，
   * 执行轮禁写 = 建页任务结构性死锁。内置保持缺席（各走自己的白名单；recap 沿用 batch 默认不变）。
   */
  readonly workerRun?: boolean;
  /**
   * 后台型（batch/learning）：本 turn 有它被激活时，文件执行轮回退 batch 白名单。
   * 判据是"后台任务真的会并行开工"（对冲风险真实存在），不是 Skill 名硬编码。
   */
  readonly spawnsBackground?: boolean;
  /** run1 系统尾协议追加文本（现状仅 learning 有）。 */
  readonly run1ProtocolAppend?: string;
  /**
   * T11（甲方案，D-M13-2）：runN 条件系统段（builtin-only；文件源缺省表项永不带）。
   *
   * 现状仅 html-authoring 有（SIMPLE/SINGLE_INTRO_PROMPT + 介绍页要求段 + always 块）。
   * 求值点见 agent-flow runN 拼装（buildNextRunSystem 之后按 SkillRunEnv 追加命中段）。
   */
  readonly runNSystemVariants?: readonly SkillSystemVariant[];
  /**
   * run1 收尾提醒文案（M13 表化，见 `agent-flow.ts` 的 `buildActivatedRunReminder`）。
   *
   * 语义：该 Skill 在 run1 被激活时，每步追加这句提醒（防"只激活不收尾、当场又去建页"）。
   * **只在既有 4 条口径（batch/recap/skill-author/运行时文件源）都不命中时生效**——
   * 那是刻意的：既有 4 个 Skill 的文案仍留在 `agent-flow.ts`，搬进表会让同一段文案存两处，
   * 且 3 参缺省调用方（`skill-run-reminder.test.ts`）会退化成学习口径。
   *
   * ⇒ **加新内置 Skill 时在这里写一句即可，`agent-flow.ts` 不需要再加 `=== "xxx"` 分支。**
   * 不写则回落 learning 口径——对 html 域会张冠李戴（说"系统学习规划由下一阶段接管"）。
   */
  readonly run1Reminder?: string;
  /**
   * 注册 gate：true = 仅当 `createAgentTools` 第 14 参 `skillLearning` 为真时才注册该定义。
   * 现状仅 learning 用（`skill-learning-wiring.test.ts:35` 断言缺省时 activate_skill(learning)
   * 报未知 Skill，是 C1 的 opt-in 语义）；生产 run1 恒传 true，故生产注册序不受影响。
   */
  readonly requiresSkillLearning?: boolean;
}

export interface SkillAssemblyTable {
  readonly entries: readonly SkillAssemblyEntry[];
  definitions(): readonly SkillDefinition[];
  get(name: string | undefined): SkillAssemblyEntry | undefined;
  /** entries 序（= 注册序 = manifest 行序）。 */
  names(): readonly string[];
  /** delegationRank 升序。 */
  delegationOrder(): readonly string[];
  knownNames(): ReadonlySet<string>;
  /** 执行轮载的工具集名（有 loader → [name]，否则 []）。 */
  loadSkillsFor(name: string | undefined): readonly string[];
  /**
   * 解析要装配的 loader，按 loader id 去重（保首次序）；未知 Skill 名/未知槽位抛错。
   * `toolGroups`（M11-D1 首选：按 Skill 自己声明的槽位名）优先，
   * `loadSkills`（M9：按 Skill 名全量展开）与旧布尔 flag 为兼容入口。
   */
  resolveLoaders(input: {
    readonly toolGroups?: readonly SkillToolSlot[];
    readonly loadSkills?: readonly string[];
    readonly loadLearningTools?: boolean;
    readonly loadBridgeTools?: boolean;
  }): readonly SkillToolLoaderEntry[];
  /** 仅 learning 在 registry 里时拼收尾句（保旧条件语义）。 */
  run1ProtocolAppendFor(registeredNames: ReadonlySet<string>): string;
  /**
   * 并入**运行时 Skill**（文件源：用户 / 项目 `SKILL.md`）的缺省表项，返回新表。
   *
   * 为什么需要：文件源 Skill 是**运行时数据**，没有代码侧表项。只注册进 registry 而不进装配表时，
   * 它能出现在 run1 manifest 清单、`activate_skill` 也能查到，但委托链（`delegationOrder()`）
   * 与 run 判定（`knownNames()`）都认不出它 ⇒ 激活后不起执行轮、`instructions` 正文永不注入
   * ⇒ 用户 Skill「半生效」（有清单、无行为）。
   *
   * 缺省表项语义（"零工具 worker"——**不再与 recap 同形**，见下）：
   *  · `toolGroups` 缺席 ⇒ 执行轮不新增任何工具；
   *  · `chainContinues: true` ⇒ 执行轮保留 `activate_skill`（可升级到 html-authoring/quiz
   *    等工序型 Skill；链被 chainLoaded 限界——registry 有限 ⇒ run 数 ≤ 1 + 注册数，必然终止）；
   *  · `workerRun: true` ⇒ 执行轮是普通干活轮，base 写放行（同 turn 有后台型激活时回退
   *    batch 白名单，见 agent-flow 的 checkWriteBlock；防 V1 对冲直建重演）；
   *  · `writableToolNames` 缺席 ⇒ 回退分支（batch 四件套）仍在，workerRun 判定走在它前面；
   *  · `delegationRank = FILE_SKILL_DELEGATION_RANK`（排在全部内置之后 ⇒ 内置优先）。
   *
   * 与 recap 解绑的原因（线上 s_20261010_133918_780_0005）：recap 是只读汇总，
   * 执行轮禁写无害；文件 Skill 多为建页/改页约定，禁写 = 任务结构性死锁 + 模型谎报后台进度。
   *
   * 已在表中的名字（内置 + 之前并入的）一律跳过：**文件永不覆盖内置**（file-source 已先行保护）。
   * 无新增时返回**同一个对象**（常态路径零开销，装配字节/身份零漂移）。
   */
  withRuntimeSkills(definitions: readonly SkillDefinition[]): SkillAssemblyTable;
  /**
   * 剔除停用表项（S4），返回新表。
   *
   * 按 Skill 名过滤 entries（内置/运行时一视同仁）；槽位表原样透传（测试注入的假引擎不丢）。
   * 快路径：空集或无命中 ⇒ 返回**同一个对象**（默认态零开销、零漂移）。
   */
  without(names: ReadonlySet<string>): SkillAssemblyTable;
}

/**
 * 运行时（文件源）Skill 的缺省委托档位：数值远大于内置（1/2/3），
 * 保证「内置优先、文件 Skill 最后」，并给未来内置 Skill 留出档位空间。
 */
export const FILE_SKILL_DELEGATION_RANK = 100;

export function createSkillAssemblyTable(
  entriesInput: readonly SkillAssemblyEntry[],
  options: {
    readonly extraSlots?: Readonly<Record<string, SkillToolFactory>>;
    /** 内部复用点（`withRuntimeSkills` 用）：已解析的槽位表原样透传，避免二次派生。 */
    readonly slotTable?: Readonly<Record<string, SkillToolFactory>>;
  } = {},
): SkillAssemblyTable {
  // 槽位表 = 内置引擎 + 注入的额外槽位（测试用假引擎；生产恒无）。
  const slotTable: Readonly<Record<string, SkillToolFactory>> =
    options.slotTable ?? {
      ...SKILL_TOOL_SLOTS,
      ...(options.extraSlots ?? {}),
    };
  // M11-D1：loader 统一由 definition.toolGroups 派生（表项不再手写 loader 列表）；
  // 未知槽位在**表构建期**大声拒绝（不等装配期）。
  const entries: readonly SkillAssemblyEntry[] = entriesInput.map((e) => ({
    ...e,
    toolLoaders: deriveToolLoaders(e.definition, slotTable),
  }));
  const byName = new Map(entries.map((e) => [e.definition.manifest.name, e] as const));
  const byFlag = new Map<LegacyToolFlag, SkillToolLoaderEntry>();
  for (const e of entries) for (const l of e.toolLoaders ?? []) {
    if (l.legacyFlag && !byFlag.has(l.legacyFlag)) byFlag.set(l.legacyFlag, l);
  }
  const pushDistinct = (out: SkillToolLoaderEntry[], seen: Set<string>, l: SkillToolLoaderEntry): void => {
    if (!seen.has(l.id)) { seen.add(l.id); out.push(l); }
  };
  const table: SkillAssemblyTable = {
    entries,
    definitions: () => entries.map((e) => e.definition),
    get: (name) => (name ? byName.get(name) : undefined),
    names: () => entries.map((e) => e.definition.manifest.name),
    delegationOrder: () => [...entries]
      .sort((a, b) => a.delegationRank - b.delegationRank)
      .map((e) => e.definition.manifest.name),
    knownNames: () => new Set(byName.keys()),
    loadSkillsFor: (name) => {
      const e = name ? byName.get(name) : undefined;
      return e?.toolLoaders?.length ? [e.definition.manifest.name] : [];
    },
    resolveLoaders: (input) => {
      const out: SkillToolLoaderEntry[] = [];
      const seen = new Set<string>();
      // M11-D1 首选：Skill 自己声明的槽位名（数组序 = 装配序）
      for (const l of loaderEntriesForSlots(input.toolGroups ?? [], slotTable)) pushDistinct(out, seen, l);
      // M9 兼容入口：按 Skill 名全量展开该条目的槽位
      for (const name of input.loadSkills ?? []) {
        const e = byName.get(name);
        if (!e) throw new Error(`skill assembly: 未知 Skill "${name}"（拒绝静默半截）`);
        for (const l of e.toolLoaders ?? []) pushDistinct(out, seen, l);
      }
      // 旧布尔 flag 别名（tool-order-snapshot 等直测文件仍在使用，M11-D1 不摘）
      if (input.loadLearningTools) { const l = byFlag.get("loadLearningTools"); if (l) pushDistinct(out, seen, l); }
      if (input.loadBridgeTools) { const l = byFlag.get("loadBridgeTools"); if (l) pushDistinct(out, seen, l); }
      return out;
    },
    run1ProtocolAppendFor: (registered) => {
      const learning = byName.get("learning");
      return learning?.run1ProtocolAppend && registered.has("learning") ? learning.run1ProtocolAppend : "";
    },
    withRuntimeSkills: (definitions) => {
      // 已在表中的名字（内置 / 之前并入的）跳过：文件永不覆盖内置（file-source 已先行保护）。
      const extra: SkillAssemblyEntry[] = definitions
        .filter((def) => !byName.has(def.manifest.name))
        .map((def) => ({
          definition: def,
          delegationRank: FILE_SKILL_DELEGATION_RANK,
          chainContinues: true,
          workerRun: true,
        }));
      // 快路径：无新增（常态——用户没建 `skills/`）⇒ 原对象返回，装配字节与对象身份都不变。
      if (extra.length === 0) return table;
      // 未指定槽位 ⇒ 零工具（同文件源 Skill 缺省）；委托档位排在全部内置之后。
      return createSkillAssemblyTable([...entries, ...extra], { slotTable });
    },
    without: (names) => {
      // 快路径：空集或无命中 ⇒ 原对象返回（默认态零开销、装配字节与对象身份都不变）。
      if (names.size === 0) return table;
      const kept = entries.filter((e) => !names.has(e.definition.manifest.name));
      if (kept.length === entries.length) return table;
      return createSkillAssemblyTable(kept, { slotTable });
    },
  };
  return table;
}

/** 生产三行（顺序 = 注册序 = manifest 行序，逐字节对齐现状）。 */
export const BUILTIN_SKILL_ENTRIES: readonly SkillAssemblyEntry[] = [
  {
    // 工具组由 BATCH_SKILL.toolGroups = ["batch-job"] 声明（M11-D1）
    definition: BATCH_SKILL,
    delegationRank: 2,
    writableToolNames: [START_BATCH_TOOL_NAME, QUERY_BATCH_TOOL_NAME, CANCEL_BATCH_TOOL_NAME, LIST_BATCHES_TOOL_NAME, RESUME_HANDOFF_TOOL_NAME],
    // 后台型：同 turn 有它被激活时，文件执行轮回退 batch 白名单（防对冲直建，见 workerRun 注释）
    spawnsBackground: true,
  },
  {
    // 工具组由 LEARNING_SKILL.toolGroups = ["learning","bridge"] 声明（数组序即装配序）
    definition: LEARNING_SKILL,
    delegationRank: 1,
    chainContinues: true,
    spawnsBackground: true,
    requiresSkillLearning: true,
    writableToolNames: [...LEARNING_TOOL_NAMES, FREEZE_PLAN_TOOL_NAME, LIST_DECISIONS_TOOL_NAME, CONFIRM_BUILD_TOOL_NAME],
    run1ProtocolAppend: SKILL_ACTIVATE_LEARNING_APPEND,
  },
  // 零工具活样本：toolGroups 缺席 ⇒ deriveToolLoaders 产出空数组
  { definition: RECAP_SKILL, delegationRank: 3 },
  {
    // 工具组由 SKILL_AUTHOR_SKILL.toolGroups = ["skill-authoring"] 声明（M11-D1）
    definition: SKILL_AUTHOR_SKILL,
    // 委托档位排在三个内置之后、文件源（100）之前
    delegationRank: 4,
    // 2026-09-20 摘门：原先的 `requiresSkillAuthoring` 注册门已删——skill-author 恒注册进
    // registry 与 run1 manifest（与 batch/learning/recap 同形）。摘门前提已满足：M13 起
    // `computeCurrentPromptHash` 与生产同参（同窗口已摘录制基线过滤），基线 hash
    // `e482871f…` 本就含 skill-author 一行，故真机录制不因摘门失效。
    // 执行轮写白名单：只有本 Skill 自己的三件可写（其中 save 是唯一非只读工具）
    writableToolNames: [...SKILL_AUTHORING_TOOL_NAMES],
  },
  {
    // M13：工具组由 HTML_AUTHORING_SKILL.toolGroups = ["html-authoring"] 声明
    // （单槽位 5 件：search_html/read_html_range/edit_html/explore_html/review_page；P2 审核位替换；
    //  get_node 不在内，它留 BASE 常驻，见 tools/html-tools.ts 的 makeCoreHtmlTools）。
    definition: HTML_AUTHORING_SKILL,
    // 委托档位排在 4 个既有内置之后、文件源（FILE_SKILL_DELEGATION_RANK=100）之前。
    // ⚠️ 必须 ≥ 5：skill-assembly-fake-skill.test.ts 的 FAKE_ENTRY 原用 rank 5，
    // 其用例断言"假 Skill 排在全部内置之后"⇒ 该测试的 FAKE 已同步提到 6。
    delegationRank: 5,
    // 执行轮不保留 activate_skill（chainContinues 缺席）：html-authoring 是叶子，
    // 不像 learning→batch 有链；少一个常驻工具且天然终止递归。
    // run1 收尾提醒：不加这句会掉进 learning 兜底口径，对用户说"系统学习规划由下一阶段接管"。
    run1Reminder:
      "## Skill 已激活：本轮只收尾，不要再调任何工具。页面的创建/修改由下一阶段接管（先定位再编辑），不要在本轮写文件。",
    // 执行轮写白名单：逐件核过 readOnly/mapDirty（推导见 skills/html-authoring/tool-names.ts）
    writableToolNames: [...HTML_AUTHORING_WRITABLE_TOOL_NAMES],
    // T11（甲方案）：runN 条件段（SIMPLE/SINGLE_INTRO_PROMPT + 介绍页要求段 + always 块）。
    runNSystemVariants: HTML_AUTHORING_RUNN_VARIANTS,
  },
  {
    // B3：工具组由 QUIZ_SKILL.toolGroups = ["quiz"] 声明
    // （2 件：evaluate_quiz_answers / extract_quiz_questions 整组搬；判分引擎随工具走）。
    definition: QUIZ_SKILL,
    // 委托档位排在 5 个既有内置之后、文件源（FILE_SKILL_DELEGATION_RANK=100）之前。
    // ⚠️ skill-assembly-fake-skill.test.ts 的 FAKE_ENTRY 已同步提到 7（仍排在全部内置之后）。
    delegationRank: 6,
    // 执行轮不保留 activate_skill（chainContinues 缺席）：quiz 是叶子（S6 probe 经二次激活，不直调）。
    // run1 收尾提醒：不加这句会掉进 learning 兜底口径，对用户说"系统学习规划由下一阶段接管"。
    run1Reminder:
      "## Skill 已激活：本轮只收尾，不要再调任何工具。测验出卷/判分由下一阶段接管，不要在本轮建页/判分。",
    // 执行轮写白名单：逐件核过 readOnly/mapDirty（推导见 skills/quiz/tool-names.ts）
    writableToolNames: [...QUIZ_WRITABLE_TOOL_NAMES],
  },
  {
    definition: PHYSICS_STATION_SKILL,
    delegationRank: 7,
    chainContinues: true,
    workerRun: true,
    run1Reminder: "## Skill 已激活：本轮只收尾，物理精讲由执行轮接管，不要在本轮写文件。",
  },
];

/**
 * T11（甲方案）：按 env 求值某 Skill 表项的 runN 条件段（命中段按表项数组序拼 `\n`）。
 * 纯函数；未知 Skill / 无 variants ⇒ ""。
 */
export function runNVariantsFor(
  table: SkillAssemblyTable,
  skillName: string | undefined,
  env: SkillRunEnv,
): string {
  const entry = skillName ? table.get(skillName) : undefined;
  const variants = entry?.runNSystemVariants;
  if (!variants || variants.length === 0) return "";
  return resolveRunNVariants(variants, env);
}

export const SKILL_ASSEMBLY: SkillAssemblyTable = createSkillAssemblyTable(BUILTIN_SKILL_ENTRIES);

/**
 * 表派生视图（M9）：委托优先级与已知名集合。
 * 放在本模块（数据拥有者）而非 delegation.ts：后者处于 agent-flow 的模块环内
 * （agent-flow → tools/index → assembly-table → batch-job-tools → background-batch →
 * batch-wake-parent → agent-flow），若在 delegation.ts 的模块**求值期**读取 SKILL_ASSEMBLY，
 * 某些入口顺序下会命中 ESM TDZ（`Cannot access 'SKILL_ASSEMBLY' before initialization`，
 * 全量并发跑必炸、单文件跑侥幸绿）。delegation.ts 改为 re-export（不求值）即根除。
 */
export const SKILL_DELEGATION_PRIORITY: ReadonlyArray<string> = SKILL_ASSEMBLY.delegationOrder();
export const KNOWN_SKILL_NAMES: ReadonlySet<string> = SKILL_ASSEMBLY.knownNames();
