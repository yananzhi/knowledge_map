/**
 * Agent tools — assembler & public API.
 *
 * This module re-exports the public types (`ToolResult`, `AgentToolDef`) and
 * the `createAgentTools` factory that combines all tool-group factories.
 *
 * The original `tools.ts` re-exports everything from here so that existing
 * imports (`from "../agents/tools.js"`) continue to work without changes.
 */

import { MapService } from "../../services/map-service.js";
import { ProfileService } from "../../services/profile-service.js";
import { LearningPlanService } from "../../services/learning-plan-service.js";
import { GitStateService } from "../../services/git-state-service.js";
import { SkillsService } from "../../services/skills-service.js";
import { sharedSettingsScopeFor } from "../../services/knowledge-maps/paths.js";
import { isValidTransition } from "@knowledge-world/shared";
import { buildVizHtmlDocument, buildHtmlDocument } from "../html-templates.js";

import type { ToolContext, RawLogMeta } from "./context.js";
import type { AgentToolDef } from "./types.js";
import { makeMapTools } from "./map-tools.js";
import { makeCoreHtmlTools } from "./html-tools.js";
import { makeMetaTools } from "./meta-tools.js";
import { makePlanTools } from "./plan-tools.js";
import { makeProfileTools } from "./profile-tools.js";
import { makeAskUserTools } from "./ask-user-tool.js";
import { makeKnowledgeTools } from "./knowledge-tools.js";
import { makeSelfcheckRepairTools, makeSelfcheckRunTool } from "./selfcheck-repair-tools.js";
import { createSkillRegistry, type SkillRegistry } from "../skills/loader.js";
import { makeActivateSkillTool, ACTIVATE_SKILL_TOOL_NAME } from "../skills/activate-skill-tool.js";
import {
  SKILL_ASSEMBLY,
  type SkillAssemblyTable,
  type SkillToolLoadContext,
} from "../skills/assembly-table.js";
import type { SkillToolSlot } from "../skills/types.js";
import type { SkillActivation, SkillDefinition } from "../skills/types.js";
import type { BatchJobToolDeps } from "../orchestrator/batch-job-tools.js";
import { cleanupOrphanVizFiles } from "./utils.js";
import { makeNoteTools } from "./note-tools.js";

// Re-export types so that `import { ToolResult, AgentToolDef } from "./tools.js"` still works
export type { ToolResult, AgentToolDef } from "./types.js";

// Re-export shared utilities that were previously exported from tools.ts
export { buildVizHtmlDocument, buildHtmlDocument } from "../html-templates.js";
export { isValidTransition } from "@knowledge-world/shared";
export { cleanupOrphanVizFiles } from "./utils.js";

/**
 * B3a Skill 接线（opt-in）：缺省关闭，录制 hash 零影响。
 * 开启时注册 batch Skill + 混入 activate_skill（run1 仅多这一个工具；
 * start/query/cancel 在 run2 才加载，见 B3b）。
 */
export interface SkillBatchWiring {
  /**
   * 外注注册表（测试隔离用）；缺省新建并注册 BATCH_SKILL。
   * 同一 registry 可跨多次 createAgentTools 调用复用（定义幂等注册）；
   * 但激活态（already_active）按每次调用返回的工具集实例隔离，
   * 返回的工具集不得跨会话/跨用户复用。
   */
  registry?: SkillRegistry;
  /** 透传 makeBatchJobTools 的 deps；B3a 不读取，仅作 B3b 接线占位（必填以锁定调用形状）。 */
  batchJobDeps: BatchJobToolDeps;
  onSkillActivated?: (activation: SkillActivation) => void;
  /**
   * C2 turn 级单例复用（agent-flow 递归委托时传入，外部勿传）：
   * 复用 run1 已建的 activate_skill 实例（`activated` 幂等集合跨 run 延续，
   * C-S1 约束①）。传入时直接采用并忽略 onSkillActivated（回调已绑在实例上）。
   */
  reuseActivateTool?: Record<string, AgentToolDef>;
  /**
   * C2 run2-learning 载 8 学习工具（agent-flow 传入，外部勿传）：
   * 经 makeLearningTools 装配（旧 guidedLearning 整组装配已删，同一工厂仅影响工具集），
   * 不触 system 装配（system 由 skill-loop 拼装）。
   * @deprecated M9 起为装配表项 "learning-tools" 的兼容别名（≡ loadSkills:["learning"] 的第一件）；
   *   保留是为 tool-order-snapshot.test.ts:90-102 的字节锁形状（删字段即改红线文件）。M11-D1 摘除。
   */
  loadLearningTools?: boolean;
  /**
   * C5 run2-learning 载 3 bridge 工具（freeze/list/confirm，agent-flow 传入，外部勿传）：
   * 独立工厂 makeBridgeTools，不进 makeLearningTools（hash 零影响，58 录制冻结到 C6）。
   * @deprecated M9 起为装配表项 "bridge-tools" 的兼容别名；同上保留理由与摘除时机。
   */
  loadBridgeTools?: boolean;
  /**
   * prebuild 后台 runner 覆写（agent-flow 经 SkillBatchFlowOverrides 透传，测试隔离用；
   * 缺省 confirm/advance 用生产默认后台跑）。makeLearningTools/makeBridgeTools
   * 在 execute 时读 ctx.prebuildRunner（`?? 默认后台跑`）。
   * 注意：不进装配表——它是"同一工具在本 turn 的执行器替换"，不是"哪个 Skill 载哪些工具"。
   */
  prebuildRunner?: import("../../services/learning-prebuild-service.js").PrebuildRunner;
  /**
   * M9：按装配表载入 Skill 的 loader（顺序即 key 追加序）。run2-learning 传 ["learning"]、
   * run2-batch/run3 传 ["batch"]、run1 不传（空集）。
   * @deprecated M11-D1 起首选 `toolGroups`（Skill 自己声明的槽位名）；本字段按 Skill 名展开，
   *   保留为兼容入口（旧测试直用），M11-D1 之后不再由 agent-flow 传入。
   */
  loadSkills?: readonly string[];
  /**
   * M11-D1：直接指定工具槽位名（来自 `SkillDefinition.toolGroups`），数组序 = 装配序。
   * 与 `loadSkills`/旧布尔 flag 按 loader id 去重合并；未知槽位抛错（不静默少载）。
   */
  toolGroups?: readonly SkillToolSlot[];
  /**
   * M9：是否追加 activate_skill 单例；缺省 true（= 现状 run1/run2-learning）。
   * run2-batch/run3/run2-recap 传 false（现状这三条路径本就不混入 activate_skill）。
   */
  withActivateSkillTool?: boolean;
  /**
   * M9：装配表（缺省生产表 `SKILL_ASSEMBLY`）。agent-flow 透传其已解析的表
   * （含测试注入的假表）⇒ 注册序与 loader 展开与主循环读同一张表，不会分叉。
   */
  assembly?: SkillAssemblyTable;
  /**
   * S9 B1 快照 thunk（agent-flow 传入，外部勿传）：读调用时刻的 live registry/激活集
   * 冻结快照。createAgentTools 只负责搬进 ToolContext（与 prebuildRunner 同模式），
   * 由 confirm/advance 在 execute 时调用；缺席即不带快照。
   */
  getSkillSnapshot?: () => import("@knowledge-world/shared").SkillSnapshot;
  /** S16：草稿审核用模型覆写（agent-flow 经 SkillBatchFlowOverrides 透传，mock 注入）。 */
  skillReviewModelOverride?: unknown;
}

/**
 * L3 自检接线（opt-in，缺省关闭，录制 hash 零影响）。
 * 开启时追加 selfcheck_run（只读）+ archive_page / backfill_binding（修盘，
 * 修前快照+复检由工具内 runRepairWithSnapshot 保证）。第二层修复会话与
 * Debug 自检入口走此门；BASE 默认工具集不动。
 */
export interface SelfcheckWiring {
  /** 外注 GitStateService（测试隔离用）；缺省按 dataDir 新建。 */
  gitStateService?: GitStateService;
}

// ---------------------------------------------------------------------------
// createAgentTools — the public factory
// ---------------------------------------------------------------------------

/**
 * 同源注册守卫（B3a/C1 共用）：缺席则注册；在席但与正典定义不一致则大声拒绝，
 * 禁止静默沿用异义 Skill（选路评估依赖 manifest 措辞一字不差）。
 */
function ensureRegisteredSkill(registry: SkillRegistry, definition: SkillDefinition): void {
  const existing = registry.get(definition.manifest.name);
  if (!existing) {
    registry.register(definition);
  } else if (
    existing.manifest.version !== definition.manifest.version ||
    existing.manifest.description !== definition.manifest.description ||
    existing.instructions !== definition.instructions ||
    // M11-D1（四字段）：toolGroups 不同 = 不同定义（同一名字不能既是零工具又是带引擎）。
    // 文件源（.md）永远解析不出该字段 ⇒ 与内置同名恒被判异义 ⇒ 由 file-source 的内置保护
    // 先一步跳过，行为不变（见 M11 §2.1.4 陷阱 2）。
    !sameToolGroups(existing.toolGroups, definition.toolGroups) ||
    // Skill 重构（五字段）：load 不同 = 不同定义（同一名字不能既是常驻又是按需）。
    // 缺席按 on-demand（旧 TS 常量零迁移）；与 file-source 的 sameDefinition 同源。
    (existing.load ?? "on-demand") !== (definition.load ?? "on-demand")
  ) {
    throw new Error(
      `skill wiring: registry 中已存在异义 Skill "${definition.manifest.name}"（定义不一致），拒绝静默沿用`,
    );
  }
}

/** 槽位数组等价（都按声明序比较；缺席与空数组等价 = 零工具）。 */
function sameToolGroups(
  a: readonly SkillToolSlot[] | undefined,
  b: readonly SkillToolSlot[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  return left.length === right.length && left.every((slot, i) => slot === right[i]);
}

export function createAgentTools(
  userId: string,
  dataDir: string,
  introGenerationMode?: "simple" | "single-file",
  llmConfig?: Record<string, unknown>,
  introModelOverride?: unknown,
  quizEvalModelOverride?: unknown,
  rawLog?: {
    sessionId: string;
    sessionTitle: string | null | undefined;
    traceId?: string;
  },
  abortSignal?: AbortSignal,
  reviewModelOverride?: unknown,
  reviewAnimationMode?: "off" | "auto" | "always",
  learningModelOverride?: unknown,
  /** 用户当前选中的节点 id（可空）。仅透传进 ToolContext 供 probe 学科推断，不参与 prompt hash。 */
  selectedNodeId?: string | null,
  /** B3a Skill 接线（opt-in，缺省关闭）。第 13 参，旧 12 参调用形状不变（Phase6：旧 guidedLearning 位已删）。 */
  skillBatch?: SkillBatchWiring,
  /** C1 学习 Skill 注册（opt-in，缺省关闭）。第 14 参。
   *  true 时把 LEARNING_SKILL 注册到 skillBatch 同源 registry（M9 起由装配表
   *  `requiresSkillLearning` 表项声明该 gate），让 run1 的 activate_skill 能解析 learning；
   *  不混入新工具（8 学习工具经表 loader 在 run2 懒加载）。须与 skillBatch 同开，否则抛错。 */
  skillLearning?: boolean,
  /** M7-T0：本 turn 根 span（agent-flow 透传）。第 15 参，旧调用形状不变。 */
  parentTraceCtx?: import("../trace.js").TraceSpanContext,
  /** M7-T1：本 turn 会话 id（agent-flow 透传 effectiveSessionId）。第 16 参（末位）。 */
  sessionId?: string | null,
  /** 本 turn 生效的可视化风格（第 17 参，末位；缺省 undefined 按 diagram）。plan_intro_page 条件化用。 */
  pageGenerationStyle?: "diagram" | "animation" | "auto",
  /** auto 模式难以判断时的偏向（第 18 参，末位；缺省 diagram）。显式模式下忽略。 */
  pageGenerationStyleFallback?: "diagram" | "animation",
  /** L3 自检接线（opt-in，缺省关闭）。第 19 参，旧调用形状不变。 */
  selfcheck?: SelfcheckWiring,
  /**
   * P0-1 observation 门 turn 级存储（第 20 参，末位；缺省 undefined ⇒ 门只走进程兜底）。
   * agent-flow run1 新建、经 skillTurnShared 透传给 runN；旧调用形状不变。
   */
  htmlObservationTurnStore?: import("../html-observation.js").HtmlObservationStore,
  /** Note tools for a turn bound to a Markdown note target (opt-in). */
  noteTools?: import("./context.js").NoteToolWiring,
  /** Per-turn node observation store (domain mode strict; design §3.2). */
  nodeObservationTurnStore?: import("../../services/map/observation-tokens.js").NodeObservationStore,
): Record<string, AgentToolDef> {
  const mapService = new MapService(dataDir);
  // Share the same MapService so the ProfileService inflight single-flight lock works
  // across tool calls within a single turn.
  const profileService = new ProfileService(mapService);
  const learningPlanService = new LearningPlanService(mapService);
  const sharedScope = sharedSettingsScopeFor(dataDir, userId);

  const ctx: ToolContext = {
    userId,
    dataDir,
    mapService,
    profileService,
    learningPlanService,
    // skill-authoring 槽位用（DI：工具模块不 import 服务层，避免 assembly-table ⇄ tools 求值环）
    skillsService: new SkillsService(sharedScope.dataDir),
    skillsUserId: sharedScope.dirKey,
    learningModelOverride,
    llmConfig,
    introGenerationMode,
    introModelOverride,
    quizEvalModelOverride,
    reviewModelOverride,
    reviewAnimationMode,
    rawLog,
    abortSignal,
    selectedNodeId,
    parentTraceCtx,
    sessionId,
    pageGenerationStyle,
    pageGenerationStyleFallback,
    // P0-1 observation 门 turn 级存储进 ctx（html-tools 的 search/read 观察写入、
    // edit/insert 门判定用；缺席 ⇒ 门只走进程兜底，单测/旧调用 fail-open 可测）。
    ...(htmlObservationTurnStore ? { htmlObservationTurnStore } : {}),
    ...(noteTools ? { noteTools } : {}),
    ...(nodeObservationTurnStore ? { nodeObservationTurnStore } : {}),
  };
  // prebuild runner 覆写进 ctx（confirm/advance 在 execute 时读；缺省生产默认后台跑）。
  if (skillBatch?.prebuildRunner) ctx.prebuildRunner = skillBatch.prebuildRunner;
  // S9 B1 快照 thunk 进 ctx（同模式；缺席即不带快照，下游 fail-open）。
  if (skillBatch?.getSkillSnapshot) ctx.getSkillSnapshot = skillBatch.getSkillSnapshot;
  // S16 审核模型覆写进 ctx（mock 注入；缺席则 save 工具按 llmConfig 自建）。
  if (skillBatch?.skillReviewModelOverride) ctx.skillReviewModelOverride = skillBatch.skillReviewModelOverride;

  // Merge all tool groups.
  // 画像读工具常驻（与引导式开关正交）：默认上下文仅 L1 摘要，需 L2/L3 细节时按需调 get_profile。
  // 学习工具仅 Skill run2-learning 经 loadLearningTools 懒加载（Phase6：旧 guidedLearning 整组装配已删）；
  // run1 工具列表中不存在 decompose/probe/assess/create_plan/advance/get/list（全量控制）。
  const tools: Record<string, AgentToolDef> = {
    ...makeMapTools(ctx),
    // M13：BASE 常驻的 html 部分只剩 get_node；html 链 5 件改由 `html-authoring` 槽位在 runN 懒加载
    //      （见 html-tools.ts 的 makeCoreHtmlTools / makeHtmlChainTools 与 tool-slots.ts 的绑定）。
    ...makeCoreHtmlTools(ctx),
    // B3：quiz 2 件（evaluate_quiz_answers / extract_quiz_questions）改由 `quiz` 槽位在 runN 懒加载
    //      （见 quiz-tools.ts 的 makeQuizTools 与 tool-slots.ts 的绑定）。
    ...makeMetaTools(ctx),
    ...makePlanTools(ctx),
    ...makeProfileTools(ctx),
    ...makeAskUserTools(ctx),
    // 内置依赖树查询常驻（任何涉及"学 X 要先会什么"的场景都要走工具，不许 LLM 推测）：
    // get_learning_prerequisites / search_knowledge。只读 + silent，无副作用。
    ...makeKnowledgeTools(ctx),
    ...makeNoteTools(ctx),
  };

  // L3 自检接线（opt-in）：缺省关闭，BASE 工具集与录制 hash 零影响。
  // 开启时追加 selfcheck_run + adopt_page / archive_page / backfill_binding。
  // 挂载点与 Skill 槽位同规则（BASE 七组之后、activate_skill 赋值之前）⇒ `activate_skill`
  // 在任何形状下都保持末位（order 锁与金丝雀都按这个约定核对）。
  if (selfcheck) {
    const toolsCtx: ToolContext = {
      ...ctx,
      gitStateService: selfcheck.gitStateService ?? new GitStateService(dataDir),
    };
    Object.assign(tools, makeSelfcheckRunTool(toolsCtx), makeSelfcheckRepairTools(toolsCtx));
  }

  // B3a：opt-in 混入 activate_skill（registry 缺省新建并注册 BATCH_SKILL）。
  // 现无其他工具组定义 activate_skill（见回归用例），此处是唯一定义者，不存在覆盖。
  // C1：在同源 registry 上追加 LEARNING_SKILL（异义 guard 与 BATCH 同构）。
  // C 第三 Skill：同源追加 RECAP_SKILL（一等生产 Skill，非 phased rollout，
  // 故无独立 flag——BATCH 同款无条件注册；run2 零新工具，无装配分支）。
  let wiringRegistry: SkillRegistry | undefined;
  if (skillBatch) {
    const registry = skillBatch.registry ?? createSkillRegistry();
    const assembly = skillBatch.assembly ?? SKILL_ASSEMBLY;
    // M9 #3：注册序由装配表 entries 序决定（batch → learning → recap → skill-author → html-authoring → quiz），
    // 不再手工枚举。`requiresSkillLearning` 表项（现状仅 learning）保持 C1 的 opt-in gate：
    // 第 14 参缺省时不注册（该门只管工具注册表，run1 manifest 一直含 learning 一行）。
    // 2026-09-20 摘门：skill-author 原先的 `skillAuthoring` 注册门已删 ⇒ 与 batch/recap 同形，
    // 无条件注册（含 run1 manifest 一行）。
    for (const def of assembly.definitions()) {
      const entry = assembly.get(def.manifest.name);
      if (entry?.requiresSkillLearning && !skillLearning) continue;
      ensureRegisteredSkill(registry, def);
    }
    // M9 #4/#5：按表载 loader（`loadSkills` 按 Skill 名展开；旧布尔 flag 为兼容别名）。
    // 挂载点：BASE 七组 spread 之后、activate_skill 赋值之前 —— 顺序即 key 序（§2.5 陷阱 3）。
    const loadCtx: SkillToolLoadContext = { toolCtx: ctx, batchJobDeps: skillBatch.batchJobDeps };
    for (const loader of assembly.resolveLoaders(skillBatch)) {
      Object.assign(tools, loader.load(loadCtx));
    }
    // M9：`withActivateSkillTool === false` = 执行轮不保留 activate_skill（现状 run2-batch/run2-recap/
    // run3 语义：这三条路径本就不传 wiring）。缺省 true = 现状 run1/run2-learning。
    if (skillBatch.withActivateSkillTool !== false) {
      const activationTools = skillBatch.reuseActivateTool ?? makeActivateSkillTool(registry, {
        onActivated: skillBatch.onSkillActivated,
      });
      tools[ACTIVATE_SKILL_TOOL_NAME] = activationTools[ACTIVATE_SKILL_TOOL_NAME];
    }
    wiringRegistry = registry;
  }
  if (skillLearning && !skillBatch) {
    throw new Error(
      "skillLearning wiring: 须与 skillBatch 同开（LEARNING_SKILL 注册到 run1 同源 registry，无 skillBatch 时 activate_skill 不存在）",
    );
  }

  // L3 自检接线已在上方（BASE 之后、activate_skill 之前）挂载，此处不再重复。

  // P2 开关新语义：三档全注册 review_page（门禁在工具 description 里），此处无删门。
  // （M13 D-M13-4 的 `off` 删门已随 review_animation 下线而删除。）

  return tools;
}
