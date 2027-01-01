import { ChatService, DEFAULT_MAX_OUTPUT_TOKENS } from "../services/chat-service.js";
import { ChatContextBudgetError } from "../services/chat-auto-compaction.js";
import { LlmProxyError } from "../services/llm/proxy-fetch.js";
import type { SessionTurnLease } from "../services/concurrency/session-turn-registry.js";
import { ConfigService } from "../services/config-service.js";
import { resolveSessionEffectiveLlm, llmRouteKey, toMinimalAuxLlmConfig } from "../services/session-llm-resolver.js";
import { SkillsService } from "../services/skills-service.js";
import { LLMConfigSchema, FALLBACK_GUIDANCE, normalizeThinkingModelKey, type ChatGuidanceWord, type ChatToolResult, generateMessageId, ChatNoteProposalRefSchema } from "@knowledge-world/shared";
import { generateTraceId, rootSpan, agentLog, appendTraceLog } from "../agents/trace.js";
import { buildAgentContext, buildSystemPrompt, refreshAgentContext } from "../agents/context.js";
import { createAgentTools, type AgentToolDef } from "../agents/tools.js";
import { NOTE_TOOL_PROMPT_RULES } from "./tools/note-tools.js";
import type { NoteToolWiring } from "./tools/context.js";
import { instrumentHandoffTools, type HandoffToolEvidence } from "./orchestrator/handoff-tools.js";
import { isConfirmedAnswer, isManualResolutionAnswer } from "./orchestrator/handoff-confirmation.js";
import { wrapTools, type WrapToolDeps } from "../agents/wrapTool.js";
import { ToolExecutionQueue } from "../agents/tool-queue.js";
import { type SessionToolCall } from "../agents/guard.js";
import { LoopBreaker } from "../agents/loop-breaker.js";
import { ToolCallLimiter } from "../agents/tool-call-limiter.js";
import { guardConfig } from "../agents/guard-config.js";
import { logError, logInfo, logWarn } from "../services/logger.js";
import { sharedSettingsScopeFor } from "../services/knowledge-maps/paths.js";
import { LlmRawLogService } from "../services/llm/llm-raw-log-service.js";
import { createHtmlValidationSession, type HtmlValidationSession } from "./html-validation-session.js";
import { createModel } from "../services/llm/llm.js";
import { generateChatGuidance } from "../agents/generate-chat-guidance.js";
import { buildPageLinkAppendix } from "../agents/page-link-appendix.js";
import { extractCacheUsage } from "../agents/usage-cache.js";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { ToolResultRecording } from "../test-cases/_runner/recording-model.js";
import type { GitStateService } from "../services/git-state-service.js";
import type { ReplayLogService } from "../services/replay-log-service.js";
import { MapService } from "../services/map-service.js";
import type { StepTimingBreakdown } from "./turn-timing-types.js";
import { turnTimingAls } from "../services/llm/turn-timing-als.js";
import { getMapIncarnation } from "../services/concurrency/runtime-state.js";
import { toBackendLLMConfig } from "./orchestrator/resume.js";
import { buildNextRunSystem } from "./runtime/skill-loop.js";
import { createSkillRegistry, renderAlwaysSection, type SkillRegistry } from "./skills/loader.js";
import {
  createMissingRootWarnFilter,
  registerFromDirectories,
  PROJECT_FILE_RANK,
  USER_FILE_RANK,
} from "./skills/file-source.js";
import { tryPollSkillWatchers } from "./skills/watcher.js";
import { ACTIVATE_SKILL_TOOL_NAME, formatSkillActivation, makeActivateSkillTool } from "./skills/activate-skill-tool.js";
import { skillDisplayName } from "./skills/skill-id.js";
// M9：装配表取代三条"按 Skill 名硬编码"的装配分支（注册/loader/协议/写白名单/run 判定）。
// 主循环不再 import 任何 Skill 定义或工具工厂名；只读表。
import { SKILL_ASSEMBLY, runNVariantsFor, type SkillAssemblyEntry, type SkillAssemblyTable } from "./skills/assembly-table.js";
import { buildSkillSnapshot } from "./skills/skill-snapshot.js";
import { resolveEffectivePageStyle } from "./skills/html-authoring/variants.js";
// 收尾提醒三分支仍需两个名字常量（§8.1 风险 4 的已知 wart 留给 M11-D1，M9 不动文案）。
import { BATCH_SKILL_NAME } from "./skills/batch/definition.js";
import { RECAP_SKILL_NAME } from "./skills/recap/definition.js";
import { SKILL_AUTHOR_SKILL_NAME } from "./skills/skill-author/definition.js";
import { backgroundDelegatedSkills, nextPendingSkillBatch } from "./skills/delegation.js";
import { explicitlyRequestsSystemLearning } from "./skills/physics-station/intent.js";
import type { BatchJobToolDeps } from "./orchestrator/batch-job-tools.js";
import type { SkillActivation, SkillDefinition } from "./skills/types.js";

/**
 * B3b Skill 长程测试注入（生产传 skillBatch: true）。
 * planner/sub mock 只给后台 Job 引擎用，主循环 mock 走顶层 modelOverride。
 */
export interface SkillBatchFlowOverrides {
  plannerModelOverride?: LanguageModelV3;
  subAgentModelOverride?: LanguageModelV3;
  mainAgentModelOverride?: LanguageModelV3;
  subAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  mainAgentModelOverrideForTask?: (taskId: string) => LanguageModelV3;
  /** 交接恢复的后台执行边界，测试可注入。 */
  resumeHandoff?: BatchJobToolDeps["resumeHandoff"];
  /**
   * prebuild 后台 runner 覆写（测试隔离用；缺省生产默认后台跑）。
   * mock 经 agent-flow 走 confirm_plan_build/advance(prebuild) 时不传即真跑后台
   * （mock llmConfig 下撞网络重试卡死，见终轮 Step0 smoke 挂死），测试必传 noop。
   */
  prebuildRunner?: import("../services/learning-prebuild-service.js").PrebuildRunner;
  /**
   * M8 测试隔离：透传 startBatchJob 的同名开关（终态回推/里程碑缺省 reporter 关闭）。
   * turn 级用例（断言会话消息条数）必传，避免后台通知写入造成交叉断言污染；
   * 生产恒缺席（chat-send-routes 传 skillBatch: true）。
   */
  skipTerminalFollowup?: boolean;
  skipMilestones?: boolean;
  /** S16：草稿审核用模型覆写（mock 注入；缺席则 save 工具按 turn llmConfig 自建）。 */
  skillReviewModelOverride?: LanguageModelV3;
  /**
   * P0-1 observation 门 turn 级存储。run1 新建、经 skillTurnShared 透传给 runN
   * （与 registry/activations 同模式）；turn 结束由 onTurnLifecycle end 释放。
   * 缺席（旧调用/单测直调）⇒ 门只走进程兜底。由 agent-flow 搬进 ToolContext。
   */
  htmlObservationTurnStore?: import("./html-observation.js").HtmlObservationStore;
  /** Per-turn node observation store (design §3.2); same lifecycle as HTML store. */
  nodeObservationTurnStore?: import("../services/map/observation-tokens.js").NodeObservationStore;
  /** Concurrency-test fixture hook invoked after every tool execution (incl. silent tools). */
  onToolExecuted?: (info: import("./wrapTool.js").ToolExecutedInfo) => Promise<void> | void;
}

export interface SSEEvent {
  type: "text" | "tool_call_start" | "tool_call_end" | "error" | "done" | "session_title" | "context_warning" | "step_progress" | "step_timing" | "html_validation_warning" | "chat_guidance";
  [key: string]: unknown;
}

/** Max persisted chars of a tool card's `detail` — session files stay small.
 *  The zod schema stays lenient (no max) so an overlong hand-edited value
 *  can never fail a whole-session parse; truncation happens here at collection. */
export const TOOL_RESULT_DETAIL_CAP = 2000;

/**
 * run1 Skill 激活协议（V1 Loop 实证：对冲直建修复）。
 * run1 只见 manifest 描述 + activate_skill 时，模型激活完会继续自己调 create_node
 * 建页（13 连调实锤），run2 的 start_batch 再建一批 → 翻倍 + 影子节点污染。
 * manifest 措辞不动（选路集 19/20 依赖），协议拼在 run1 系统尾（不进选路评估）。
 */
// M9：协议文本搬进 skills/skill-protocol.ts（叶子模块，破 agent-flow ⇄ assembly-table
// 求值期循环）；文本一字不动，本地 import 保内部引用，re-export 保外部 import 路径不变。
import { SKILL_ACTIVATE_PROTOCOL, SKILL_ACTIVATE_LEARNING_APPEND } from "./skills/skill-protocol.js";
export { SKILL_ACTIVATE_PROTOCOL, SKILL_ACTIVATE_LEARNING_APPEND };
// P0-1 observation 门 turn 级存储（run1 新建、runN 经 skillTurnShared 复用）。
import { HtmlObservationStore } from "./html-observation.js";
import { NodeObservationStore } from "../services/map/observation-tokens.js";
// S4：视觉审核后置钩子需要定位"用户实际看到的那一页"（V14 起 primary_html_file 是唯一事实来源）
import { findPrimaryHtmlFile } from "../services/map/html-files.js";

/**
 * 激活后收尾提醒（V4b-F1 加码：防 run1 对冲直建）。
 *
 * F-R1-1 教训：只许 run1 用。skillActivations 经 skillTurnShared 跨 run 共享，
 * 不限 run1 会导致 run2/run3 每步都被追加“只收尾，不要再调任何工具”→ 执行轮
 * 系统性空转（转交话术零工具）。runN 是执行轮，必须调工具。
 *
 * 文案按激活集条件式：batch → 批量口径；recap → 只读汇总口径；
 * **全为文件源（运行时）Skill → 通用口径**（新增分支，判定函数缺省恒 false ⇒ 内置路径字节不变）；
 * 其余（含内置 learning 在列）→ 学习口径。
 *
 * M13：新增第 4 个可选参数 `reminderFor`（表派生）。**优先级与既有分支一字不动**；
 * 它只在既有 4 条口径都不命中时兜底生效（下表循环），用于给**新增的内置 Skill**
 * （如 html-authoring）提供专属话术——这样加 Skill 不必在本函数里再加 `=== "xxx"` 分支。
 * 既有 4 个 Skill 的文案**仍留在本函数**（不搬表）：搬表会让同一段文案存两处，
 * 且缺省调用方（3 参，如 skill-run-reminder.test.ts）会退化成学习口径。
 */
export function buildActivatedRunReminder(
  isRun1: boolean,
  activations: Array<{ skill: string }>,
  isRuntimeSkill: (name: string) => boolean = () => false,
  reminderFor: (name: string) => string | undefined = () => undefined,
): string | null {
  if (!isRun1 || activations.length === 0) return null;
  const batchActivated = activations.some((a) => a.skill === BATCH_SKILL_NAME);
  if (batchActivated) {
    return "## Skill 已激活：本轮只收尾，不要再调任何工具。批量建页由下一阶段接管，多建一个页面就是一次重复事故。";
  }
  const recapActivated = activations.some((a) => a.skill === RECAP_SKILL_NAME);
  // C recap 口径（batch/learning 路径字节级不变；recap-only run1 才走新分支）。
  if (recapActivated) {
    return "## Skill 已激活：本轮只收尾，不要再调任何工具。内容总结由下一阶段接管，只读汇总不建页。";
  }
  // skill-author 口径（新增分支；条件只对本 Skill 为真 ⇒ 既有路径字节不变）。
  // 不说会掉进下面的 learning else，对用户冒出"系统学习规划由下一阶段接管"——张冠李戴。
  const authorActivated = activations.some((a) => a.skill === SKILL_AUTHOR_SKILL_NAME);
  if (authorActivated) {
    return "## Skill 已激活：本轮只收尾，不要再调任何工具。Skill 的创建/修改由下一阶段接管（先查重、再访谈、确认后落盘），不要在本轮写文件。";
  }
  // 文件源（用户/项目）Skill：无内置专属口径，用通用收尾话术。
  // 不能套用下面的学习口径——否则对着用户说「系统学习规划由下一阶段接管」，与实际 Skill 无关。
  if (activations.every((a) => isRuntimeSkill(a.skill))) {
    return "## Skill 已激活：本轮只收尾，不要再调任何工具。该 Skill 的执行由下一阶段接管，不要在本轮推进。";
  }
  // M13：表派生口径——任何在装配表里声明了 `run1Reminder` 的被激活 Skill 在此命中
  // （现状：html-authoring）。位置刻意放在 learning 兜底**之前**，使新 Skill 能用专属话术
  // 而不是被 learning 口径吞掉（那会让用户看到"系统学习规划由下一阶段接管"）。
  for (const a of activations) {
    const fromTable = reminderFor(a.skill);
    if (fromTable) return fromTable;
  }
  return "## Skill 已激活：本轮只收尾，不要再调任何工具。系统学习规划由下一阶段接管，不要在本轮建计划/发卷/推进。";
}

/**
 * 写保护判定上下文（checkWriteBlock 入参；调用方从 turn 状态组装）。
 */
export interface WriteBlockContext {
  readonly isRun1: boolean;
  readonly activations: ReadonlyArray<SkillActivation>;
  readonly activeSkill: string | undefined;
  readonly activeEntry: SkillAssemblyEntry | undefined;
  readonly assembly: SkillAssemblyTable;
}

/**
 * Skill 写保护判定 + 拒绝文案（纯函数；线上 s_20261010_133918_780_0005 修复核心）。
 *
 * 返回 false = 放行；返回字符串 = 拒绝且该串就是展示文案（wrapTool 原样透传）。
 *
 * 规则：
 *  · run1：任一激活即拦（V1/R3/C2 沿用，防对冲直建）。batch 在场 ⇒ V1 原文一字不动；
 *    否则点名实际激活的 Skill，且**绝不提后台/批量任务**（此前硬编码 batch 文案是谎报根源）。
 *  · runN worker 轮（文件 Skill 缺省）：base 写放行；同 turn 有后台型（spawnsBackground）
 *    激活时回退 batch 白名单（防对冲）。
 *  · runN 其余：白名单判定沿用（batch 回退）；batch 执行轮的拒绝文案逐字不变。
 */
export function checkWriteBlock(ctx: WriteBlockContext, toolName: string): false | string {
  const bgActive = ctx.activations.some(
    (a) => ctx.assembly.get(a.skill)?.spawnsBackground === true,
  );
  if (ctx.isRun1) {
    if (ctx.activations.length === 0) return false;
    if (bgActive) {
      return "batch Skill 已激活：本轮只收尾，写操作由后台批量任务执行（重复建页已拦截）。";
    }
    const names = ctx.activations.map((a) => a.skill).join("、");
    return `Skill「${names}」已激活：本轮只收尾，不要再调写工具，写操作由下一执行轮接管。`;
  }
  if (ctx.activeEntry?.workerRun === true) {
    if (!bgActive) return false;
    const fallback = ctx.assembly.get(BATCH_SKILL_NAME)?.writableToolNames ?? [];
    if (fallback.includes(toolName)) return false;
  } else {
    const writable = ctx.activeEntry?.writableToolNames
      ?? ctx.assembly.get(BATCH_SKILL_NAME)?.writableToolNames ?? [];
    if (writable.includes(toolName)) return false;
    if (ctx.activeSkill === BATCH_SKILL_NAME) {
      return "batch Skill 已激活：本轮只收尾，写操作由后台批量任务执行（重复建页已拦截）。";
    }
  }
  const who = ctx.activeSkill ?? "未知";
  return `执行轮「${who}」写保护：${toolName} 不在可写白名单内，本次调用被拒。`;
}

export interface ToolCallEndResult {
  tool_name: string;
  args?: unknown;
  result: "success" | "error" | "rejected";
  display?: string;
  detail?: string;
  rejection_reason?: string;
  link?: string;
  duration_ms?: number;
  /** SSE-only passthrough (usage diagnostics) — never persisted. */
  token_usage?: unknown;
  /**
   * SSE-only 结构化透传（A 项）：仅 start_batch 成功时带
   * `{batch_id, trace_id}`，供前端面板启动轮询。never persisted
   * （toPersistedToolResult 不拷贝此字段，会话文件不膨胀）。
   */
  data?: Record<string, unknown>;
}

/**
 * 从工具输出里提取 tool_call_end SSE 透传的 data（A 项）。
 *
 * 只认 start_batch 成功且 data.batch_id 为字符串的形状，原样透传
 * batch_id（+ 有则 trace_id）；其余一律 undefined，不污染别家工具的
 * SSE 载荷（有工具 data 很大如下游 HTML，不能全量透传）。
 */
export function extractBatchIdForSSE(
  toolName: string,
  toolOutput: { data?: unknown } | undefined | null,
): Record<string, unknown> | undefined {
  if (toolName !== "start_batch") return undefined;
  const data = toolOutput?.data as Record<string, unknown> | undefined;
  if (!data || typeof data.batch_id !== "string") return undefined;
  const out: Record<string, unknown> = { batch_id: data.batch_id };
  if (typeof data.trace_id === "string") out.trace_id = data.trace_id;
  return out;
}

export function extractNoteProposalForSSE(
  toolName: string,
  toolOutput: { data?: unknown } | undefined | null,
): Record<string, unknown> | undefined {
  if (toolName !== "propose_note_change" && toolName !== "propose_note_create") return undefined;
  const data = toolOutput?.data as Record<string, unknown> | undefined;
  const parsed = ChatNoteProposalRefSchema.safeParse(data?.noteProposal);
  if (!parsed.success) return undefined;
  return { noteProposal: parsed.data };
}

/**
 * Freeze one tool_call_end SSE payload into a persisted card record.
 * Single source of truth shared by both collection sites (tool-result and
 * finish-step tool-error) so persisted cards match what SSE emitted.
 * Only terminal statuses persist — "loading" never reaches this function.
 */
export function toPersistedToolResult(callId: string, r: ToolCallEndResult): ChatToolResult {
  // Only exact terminal values map through — an unexpected string (untyped
  // tool output flowing through `any`) must surface as error, never as a
  // false success card.
  const status = r.result === "rejected" ? "rejected" : r.result === "error" ? "error" : r.result === "success" ? "success" : "error";
  const record: ChatToolResult = {
    call_id: callId,
    tool_name: r.tool_name,
    display: r.display ?? "完成",
    status,
  };
  if (typeof r.detail === "string" && r.detail.length > 0) {
    // TOOL_RESULT_DETAIL_CAP is a TOTAL cap (ellipsis included) so session
    // files stay bounded.
    record.detail = r.detail.length > TOOL_RESULT_DETAIL_CAP
      ? r.detail.slice(0, TOOL_RESULT_DETAIL_CAP - 1) + "…"
      : r.detail;
  }
  if (typeof r.link === "string" && r.link.length > 0) record.link = r.link;
  if (typeof r.rejection_reason === "string" && r.rejection_reason.length > 0) {
    record.rejection_reason = r.rejection_reason;
  }
  // Guarded: NaN/Infinity serialize to null/ garbage in JSON — a null
  // duration_ms fails ChatSessionSchema.parse on re-read and makes the whole
  // session unreadable. Negative durations are equally nonsensical.
  if (typeof r.duration_ms === "number" && Number.isFinite(r.duration_ms) && r.duration_ms >= 0) {
    record.duration_ms = r.duration_ms;
  }
  // B方案：start_batch 成功时把 batch_id 随卡片落盘（消息↔后台任务关联）。
  // 只认 success + 字符串 batch_id；失败/别家工具的 data 再大也不进会话文件。
  if (r.tool_name === "start_batch" && r.result === "success") {
    const batchId = (r.data as Record<string, unknown> | undefined)?.batch_id;
    if (typeof batchId === "string" && batchId.length > 0) {
      record.batch_id = batchId;
    }
  }
  const parsedNoteProposal = ChatNoteProposalRefSchema.safeParse(
    (r.data as Record<string, unknown> | undefined)?.noteProposal,
  );
  if (parsedNoteProposal.success) record.noteProposal = parsedNoteProposal.data;
  return record;
}

export interface AgentFlowInput {
  /** The normal chat route's already-acquired session turn. Continuations never initiate compaction. */
  sessionTurnLease?: SessionTurnLease;
  /** 后台交接 turn 专用：回执必须由调用方验证并绑定当前任务尝试。 */
  handoffOperationId?: string;
  handoffAcknowledge?: (report: string, evidence: readonly HandoffToolEvidence[]) => Promise<boolean>;
  handoffAuthorize?: (name: string, args: Readonly<Record<string, unknown>>, definition: AgentToolDef) => boolean;
  handoffOnEvidence?: (evidence: HandoffToolEvidence, definition: AgentToolDef) => void;
  userId: string;
  userMessage: string;
  selectedNodeId?: string | null;
  /** 单例活跃页面（前端 activeTab 快照），未指定时为 null */
  activePage?: import("./context.js").ActivePage | null;
  /** 当前界面上下文三槽（当前笔记 / 当前学习页面 / 当前考试）；缺省 = 旧客户端，走 active_page 兼容 */
  currentContext?: import("@knowledge-world/shared").CurrentUiContext | null;
  /** 本 turn 新附图片（落盘元信息 + 原始字节；路由层准入后传入）。 */
  imageInputs?: Array<{
    meta: import("@knowledge-world/shared").ChatImage;
    data: Uint8Array;
  }>;
  /** 本轮用户划选引用（一张或多张卡片：选中文本 + 来源/位置）。落盘到 user 消息，不参与权限判断。 */
  selectionContexts?: import("@knowledge-world/shared").SelectionContext[];
  /** Temporary note target wiring for this turn only (never persisted). */
  noteTools?: NoteToolWiring;
  dataDir: string;
  llmConfig: Record<string, unknown>;
  modelOverride?: LanguageModelV3;
  sessionId?: string;
  onStepResult?: (info: { roundIndex: number; toolResults: ToolResultRecording[] }) => void;
  gitStateService?: GitStateService;
  replayLogService?: ReplayLogService;
  enableDebugCommits?: boolean;
  userStepId?: string;
  introGenerationMode?: "simple" | "single-file";
  reviewAnimationMode?: "off" | "auto" | "always";
  /**
   * 视觉审核开关（S6.3）。**仅用于决定后置 HTML 校验是否要求 `data-viz-intent`**。
   *
   * 缺失按 `"auto"`（= 要求）处理，与 config 默认值一致。
   * ⚠️ 与 `input.visualReview`（钩子）是两件事：那个决定"要不要跑审核"，
   * 这个决定"校验要不要挑意图声明的刺"。两者都源自同一个 config 字段。
   */
  visualReviewMode?: "off" | "auto" | "always";
  /** 页面生成风格：diagram（示意图为主，默认）或 animation（动图为主）。
   *  控制介绍页提示词 item 1 / item 5 的条件化文本。 */
  pageGenerationStyle?: "diagram" | "animation";
  /**
   * 重写样式：视觉审核钩子（S4）。
   *
   * **由组合根注入**（`chat-send-routes.ts`），agent-flow 自己不认识浏览器/pipeline。
   * 缺席 = 本路径不跑视觉审核（单测与未接线的调用方天然保持零开销）。
   *
   * ⚠️ 门禁在钩子内部：调用方只需决定"要不要注入"，**不要**在这里再写
   * `introGenerationMode === "single-file"` 之类的门——那个门在默认 `simple` 下
   * 会让功能静默失效（§17.8.3）。
   *
   * @returns 给用户/Agent 看的报告文本；空串表示无需打扰
   */
  visualReview?: (opts: {
    readonly nodeId: string;
    readonly htmlPath: string;
    readonly nodeType?: string;
    readonly generationPath: "main-agent-simple" | "main-agent-single-file" | "page-gen-subagent";
    readonly signal?: AbortSignal;
  }) => Promise<string>;
  /**
   * B3b Skill 长程接线（opt-in，默认关闭，录制 hash 零影响）。
   * true = 生产接线；对象 = 测试注入 planner/sub mock（沿用 *ModelOverride 惯例）。
   * run1 混入 activate_skill；run1 末激活 batch 则委托 run2（yield* 递归，见 skillBatchActive）。
   */
  skillBatch?: boolean | SkillBatchFlowOverrides;
  /**
   * C2 内部 run 标记（递归委托时设置，外部勿传）："batch" = 载 batch 工具 + 拼 skill 系统，
   * "learning" = 载 8 学习工具 + activate 单例 + 拼 learning 系统；
   * 均跳过用户消息重复持久化。链严格增长（learning→batch），run3 无 activate_skill，
   * 故无无限递归。
   * C-大：类型拓宽为 string（查表驱动；合法名以 KNOWN_SKILL_NAMES 为准，
   * 未知名 truthy 一律 run1，b3b S1/S3 语义不变）。
   */
  skillBatchActive?: string;
  /** Internal: cache final HTML versions only for this turn's delegated runs. */
  htmlValidationSession?: HtmlValidationSession;
  /**
   * C2 内部：截至本 run 已载入的 Skill 序列（递归委托时设置，外部勿传）。
   * 缺省按 skillBatchActive 单点回落（兼容直接构造 run2 形状的旧测试）。
   * C-大：类型拓宽为 string（查表驱动）。
   */
  skillChainLoaded?: Array<string>;
  /**
   * C2 内部：turn 级共享 registry + activate_skill 单例 + 激活记录
   * （递归委托时设置，外部勿传；C-S1 约束①：单例跨 run 复用保 already_active）。
   * 缺省本 run 内新建（直接构造 runN 形状的旧测试不受影响）。
   */
  skillTurnShared?: {
    registry: SkillRegistry;
    activateTools: Record<string, AgentToolDef>;
    activations: SkillActivation[];
    handoffConfirmations?: Set<string>;
    /**
     * P0-1 observation 门 turn 级存储。run1 新建、runN 递归复用
     * （与 registry/activations 同模式）；直构 runN 的老测试缺席 ⇒ 只走进程兜底。
     */
    htmlObservationTurnStore?: import("./html-observation.js").HtmlObservationStore;
    /** Per-turn node observation store (design §3.2). */
    nodeObservationTurnStore?: import("../services/map/observation-tokens.js").NodeObservationStore;
    /**
     * C5-handoff 剪枝：run1 收尾消息 id（协议恒为纯 handoff prose）。
     * runN 发模型时剔除（防鹦鹉学舌零工具）；落盘不受影响。
     * 仅 run1 委托时记入（run2 文本可能含实质内容，不断章）。
     */
    handoffMessageIds: string[];
    /**
     * S4 turn 快照：常驻定义 + 停用名。run1 新建 registry 的分支填入，runN 递归复用
     * （turn 内改 Skill/开关不影响本 turn，与 registry 同快照语义）。缺席按空处理
     * （老测试直构 runN 形状不受影响）。
     */
    alwaysSkills?: readonly SkillDefinition[];
    disabledIds?: readonly string[];
    /** 本轮已实际启动携带 Skill 快照的后台建页。 */
    backgroundPageBuildStarted?: boolean;
  };
  /**
   * B3b 内部 run2 复用 run1 的 traceId（递归委托时设置，外部勿传）：单 turn 单 trace 文件，
   * run1 的 skill_continue、run2 的 done、后台 batch（经 batch 工具 deps 透传）全落同一文件。
   * 缺省（直接调 run2 形状的测试）则 run2 自生成，不影响既有用例。
   */
  skillParentTraceId?: string;
  introModelOverride?: LanguageModelV3;
  /** Separate model override for quiz evaluation. In test mode this is a mock
   *  that returns structured JSON; in production pass undefined to use llmConfig. */
  quizEvalModelOverride?: LanguageModelV3;
  /** Model override for review_page sub-agent. In test mode this is a
   *  recording model; in production pass undefined to use llmConfig. */
  reviewModelOverride?: LanguageModelV3;
  abortSignal?: AbortSignal;
  timeoutSeconds?: number;
  /** Fired the first time a non-read-only tool completes in this flow.
   *  Lets callers (e.g. chat route) learn "writes happened" the moment they
   *  occur — independent of whether the final `done` event is ever received
   *  (cancel / provider error / client disconnect may abort before done).
   *  Used to bump the map content revision at turn end on ALL termination paths. */
  onWriteTool?: () => void;
  /** Debug-dashboard lifecycle hook. The agent flow calls this at coarse
   *  boundaries so a process-level TurnRegistry can expose a live "which turn
   *  is on which step" snapshot. Purely observational — the callback must not
   *  throw or alter flow control; if undefined, nothing happens.
   *    "start" → turn began (traceId just generated); lockAcquiredAt = epoch ms
   *              or null if not yet acquired (caller fills this in)
   *    "phase" → phase transition (e.g. executing_tool / waiting_llm)
   *    "round" → round index bumped (finish-step)
   *    "end"   → terminal (done/error/abort), turn should leave the registry */
  onTurnLifecycle?: (event: "start" | "phase" | "round" | "step_timing" | "end", payload: TurnLifecyclePayload) => void;
  /**
   * M8 S-N2：共享 MapService 单例（`app.mapService` 那一把，唯一真串行点）。
   * 显式 DI 进 batch 工具 deps → startBatchJob → 终态唤醒分支抢锁用。
   * 纯可选：缺席即禁用唤醒（只回推），既有调用方零改动。禁止传 `new MapService()`
   * （实例锁互不竞争，见 M8 §1.6）。
   */
  mapService?: MapService;
  /**
   * M9：装配表注入（缺省生产表 `SKILL_ASSEMBLY`）。只被"注册序 / loadSkillsFor /
   * knownNames / run1ProtocolAppendFor / writableToolNames"五处读取；纯数据、不过传输层，
   * 缺席即零行为变化。测试用假 Skill 表验证"加 Skill 不碰主循环"（TC-M9-9）。
   */
  skillAssembly?: SkillAssemblyTable;
  /** Concurrency-test fixture hook invoked after every tool execution (incl. silent tools). */
  onToolExecuted?: (info: import("./wrapTool.js").ToolExecutedInfo) => Promise<void> | void;
}

/** Payload shape for {@link AgentFlowInput.onTurnLifecycle}. Fields are
 *  optional except traceId; callers forward only what changed. */
export interface TurnLifecyclePayload {
  traceId: string;
  phase?: import("../services/debug/turn-registry.js").TurnPhase;
  currentToolName?: string | null;
  lastToolDurationMs?: number | null;
  roundIndex?: number;
  lockAcquiredAt?: number | null;
  userId?: string;
  sessionId?: string | null;
  userMessage?: string;
  /** Fine-grained per-step timing (present on "step_timing" events). */
  stepTiming?: StepTimingBreakdown;
}

// SILENT_TOOLS and MAP_DIRTY_TOOLS are now derived from tool metadata
// inside executeAgentFlow (after createAgentTools returns), not hardcoded here.

const CONTEXT_WARNING_THRESHOLD = guardConfig.context.warningThreshold;
const CONTEXT_TRUNCATE_THRESHOLD = guardConfig.context.truncateThreshold;
const CONTEXT_KEEP_COUNT = guardConfig.context.keepCount;

function classifyError(errMsg: string): string {
  const lower = errMsg.toLowerCase();
  if (lower.includes("429") || lower.includes("rate limit") || lower.includes("too many requests")) return "rate_limit";
  if (lower.includes("401") || lower.includes("403") || lower.includes("unauthorized") || lower.includes("authentication")) return "auth_error";
  if (lower.includes("invalid api key") || lower.includes("incorrect api key")) return "auth_error";
  if (lower.includes("daily usage limit")) return "rate_limit";
  if (lower.includes("timeout") || lower.includes("timed out") || lower.includes("abort")) return "timeout";
  return "provider_error";
}

/** fullStream part types that emit real LLM content (text / reasoning / tool
 *  args). Used to mark the start of llm_stream_receive_ms - excludes control
 *  parts (start / start-step / finish-step / finish) which carry no token
 *  emission. This is the big time sink in long turns (server token-by-token). */
const CONTENT_STREAM_PART_TYPES = new Set([
  "text-delta",
  "reasoning-delta",
  "tool-input-delta",
  "tool-call",
]);
function isContentStreamPart(partType: string): boolean {
  return CONTENT_STREAM_PART_TYPES.has(partType);
}

/** Shared title-generation post-processing used by both the main path and the
 *  retry path.  The only behavioural differences are in the trace-log event
 *  names (suffixed with `_retry` on the retry path) and minor payload fields.
 *  `traceSuffix` is `""` for the main path and `"_retry"` for the retry path. */
async function generateSessionTitleIfNeeded(opts: {
  chatService: ChatService;
  userId: string;
  effectiveSessionId: string | undefined;
  userMessage: string;
  fullContent: string;
  llmConfig: Record<string, unknown>;
  modelOverride: LanguageModelV3 | undefined;
  traceId: string;
  traceSuffix: string;
}): Promise<void> {
  const {
    chatService, userId, effectiveSessionId, userMessage, fullContent,
    llmConfig, modelOverride, traceId, traceSuffix,
  } = opts;

  if (effectiveSessionId) {
    const session = await chatService.readSession(userId, effectiveSessionId);
    const assistantCount = session?.messages.filter((m) => m.role === "assistant").length ?? 0;
    const hasTitle = !!session?.title;
    const isUserTitle = session?.title_source === "user";
    agentLog(traceId, `title_gen_check${traceSuffix}`, { sid: effectiveSessionId, assistantCount, hasTitle, isUserTitle, fullContent_length: fullContent.length });
    if (!hasTitle && assistantCount >= 1 && !isUserTitle) {
      agentLog(traceId, `title_gen_triggered${traceSuffix}`, { sid: effectiveSessionId, userMessage_preview: userMessage.slice(0, 50), assistantCount });
      chatService.generateSessionTitle(userId, effectiveSessionId, userMessage, fullContent, llmConfig as any, modelOverride, traceId).then((title) => {
        if (title) {
          agentLog(traceId, "session_title_generated", { title });
        } else {
          agentLog(traceId, "session_title_empty", { sid: effectiveSessionId });
        }
      }).catch((err) => {
        // title generation failure is non-critical
        agentLog(traceId, "session_title_failed", { error: err instanceof Error ? err.message : String(err) });
      });
    } else {
      agentLog(traceId, `title_gen_skipped${traceSuffix}`, { reason: isUserTitle ? "user_set_title" : (hasTitle ? "already_has_title" : "no_assistant_message_yet") });
    }
  } else {
    agentLog(traceId, `title_gen_no_session${traceSuffix}`, { sessionId: effectiveSessionId });
  }
}

/**
 * 项目 Skill 根（M4 §3，随代码、src 外）：dev(tsx) 与 tsc 编译态都解析到 packages/backend/skills，
 * 打包态 bundle 同目录兜底。候选顺序与 guard-config 的 resolveConfigPath 同构；都不存在时返回首选，
 * 读取侧 fail-open（warn "root missing or unreadable"，绝不因目录缺席崩 turn）。
 */
function resolveProjectSkillsDir(): string {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.resolve(dir, "../../skills"), path.resolve(dir, "skills")];
  return candidates.find((candidate) => fse.pathExistsSync(candidate)) ?? candidates[0];
}

/**
 * O3：用户 Skill 根缺席是常态（M4 §0：用户不建 `skills/` 就没有），每 turn 直通会刷纯噪音。
 * 过滤器按根路径缓存 ⇒ 「每进程每根只报首次」；项目根缺席不进这个表（那要每次报，见 file-source 注释）。
 * 跨 turn 存活是本意：每 turn 新建过滤器等于没降噪。
 */
const missingUserSkillRootWarnFilters = new Map<string, (message: string) => boolean>();

export async function* executeAgentFlow(input: AgentFlowInput): AsyncGenerator<SSEEvent> {
  const { userId, userMessage, selectedNodeId, dataDir, modelOverride, sessionId } = input;
  const htmlValidation = input.htmlValidationSession ?? createHtmlValidationSession();
  const chatService = new ChatService(dataDir);
  // 技能 / 依赖树 / LLM 配置属于数据空间共享设置（V1 = <space>/settings）。
  const sharedScope = sharedSettingsScopeFor(dataDir, userId);
  const configService = new ConfigService(sharedScope.dataDir);

  /** Forward a lifecycle event to the debug registry, swallowing any error so
   *  a buggy/throwing debug callback can never derail the agent flow. */
  const emitLifecycle: NonNullable<AgentFlowInput["onTurnLifecycle"]> = (event, payload) => {
    try { input.onTurnLifecycle?.(event, payload); } catch { /* debug hook must be best-effort */ }
  };

  // Resolve sessionId ONCE at flow start to prevent race condition:
  // if user switches sessions while agent is streaming, active_session_id
  // changes but we must still save messages to the original session.
  const effectiveSessionId = sessionId ?? (await chatService.readIndex(userId)).active_session_id;

  // C2 run 判定（显式值 + opt-in 双 gate，沿 B3b）：仅当递归委托标记与 opt-in
  // 同时成立才视为 runN。外部直传 skillBatchActive（无 skillBatch）或非法 truthy 值
  // 均视为 run1，不得跳过用户持久化、不得加载 Skill 工具/拼 skill 系统
  // （防 opt-in 绕过与 user 消息丢失；b3b S1/S3 锁定）。
  // M9：装配表成为唯一事实来源（注册序/loader/协议/写白名单/合法名全由表派生）；
  // `skillAssembly` 可注入（测试用假 Skill 表，缺省生产表）。
  // 文件源 Skill（用户 / 项目 `SKILL.md`）是运行时数据、无代码表项：runN 的 registry 由 run1 建好
  // 并经 `skillTurnShared` 透传，故入口就地并入它们的缺省表项 —— 否则下面的 run 判定
  // （`knownNames()`）与表项查询（`get()`）都认不出用户 Skill（表现为 run2 被当 run1、用户消息重复）。
  // S4：turn 起点停用快照。递归委托复用 run1 的快照（turn 内开关变更不影响本 turn）；
  // 新建 registry 的路径（run1 / 直构 runN 的老测试）读盘；不开 skillBatch 不读（零行为变化）。
  // fail-open：读失败 ⇒ 全启用 + 一条 warn，开关绝不能崩 turn。
  let turnDisabledIds: ReadonlySet<string> = new Set();
  if (input.skillTurnShared?.disabledIds !== undefined) {
    turnDisabledIds = new Set(input.skillTurnShared.disabledIds);
  } else if (input.skillBatch) {
    try {
      turnDisabledIds = await new SkillsService(sharedScope.dataDir).readDisabledIds(sharedScope.dirKey);
    } catch (err) {
      logWarn("agent-flow: skills disabled set unreadable — proceeding with all enabled", {
        userId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  let assembly: SkillAssemblyTable = input.skillAssembly ?? SKILL_ASSEMBLY;
  /** 代码侧表（内置 + 测试注入）：用于判定"哪些 Skill 是运行时文件源"，不随并入/停用变化。 */
  const baseAssembly: SkillAssemblyTable = assembly;
  if (input.skillTurnShared) {
    assembly = assembly.withRuntimeSkills(input.skillTurnShared.registry.list());
  }
  // S4：停用过滤。without() 无命中回原对象 ⇒ 默认态装配表对象身份不变，零漂移。
  assembly = assembly.without(turnDisabledIds);
  const activeSkill: string | undefined =
    (typeof input.skillBatchActive === "string" && assembly.knownNames().has(input.skillBatchActive)) && input.skillBatch
      ? input.skillBatchActive
      : undefined;
  const isRun1 = !activeSkill;
  // 截至本 run 已载入序列（系统拼装与委托决策用；直接构造 run2 形状时按单点回落）。
  // M9：类型 string（查表驱动）。
  const chainLoaded: Array<string> =
    input.skillChainLoaded ?? (activeSkill ? [activeSkill] : []);
  // M11-D1 装配入参全部来自 Skill 自己的声明（此处不再出现工具组名，也不再按 Skill 名展开）。
  // A方案：同批委托的执行轮可能一次载入多个 Skill（skillChainLoaded 长度 > 1 =
  // 批首有槽位者 + 若干零工具者，或全零工具批）。
  // activeSkill 仍是单名（= 本批批首：首个有工具槽位者，或全零工具批的首个），
  // 工具槽位/续链/写白名单等"单 Skill 语义"全部按它判定 —— 同批的其余成员恒为零工具
  // （无槽位、chainContinues 缺席/workerRun 由自身表项定），不影响本轮工具集；
  // 它们的全文经下面的 buildNextRunSystem(chainLoaded 全集) 注入。
  const activeEntry = assembly.get(activeSkill);
  // 执行轮的工具槽位 = activeSkill 的 definition.toolGroups（**只按单个名字查**，不按 chainLoaded：
  // 否则 run3 会载 running 链上全部工具，见 M9 §2.5 陷阱 1）。
  const activeToolGroups: readonly string[] = isRun1 ? [] : (activeEntry?.definition.toolGroups ?? []);
  const chainContinues = activeEntry?.chainContinues === true;
  // 是否需要给工厂传 wiring：run1 / 保留 activate_skill 的执行轮（learning）/ 有工具槽位的执行轮（batch）。
  // run2-recap（零槽位且不保留 activate）⇒ false，与现状"三条件全 false"等价。
  const needWiring = isRun1 || chainContinues || activeToolGroups.length > 0;
  // 现状 prebuildRunner 只在 run1/run2-learning 路径透传给 ctx（run2-batch 不经过），
  // 与 withActivateSkillTool 同一条件，显式命名以锁住该差异。
  const prebuildRunnerEligible = isRun1 || chainContinues;

  // Save user message to session IMMEDIATELY so that if the frontend
  // reconnects (e.g., browser tab dragged to a new window causing a
  // page reload), the user message is already visible in the session
  // data returned by apiGetSession. Previously, both user and assistant
  // messages were only saved after the entire agent loop completed,
  // meaning a reconnection during streaming would show an empty chat.
  // B3b：runN（skillBatchActive 已置）跳过用户消息持久化——run1 已存，runN 经 session 历史读到 run1，
  // 即 P0 历史携带。重复 append 会让同一 turn 出现两条 user 消息。
  const currentUserMessageId = isRun1 ? generateMessageId() : undefined;
  if (effectiveSessionId && isRun1) {
    await chatService.appendMessage(userId, effectiveSessionId, {
      id: currentUserMessageId,
      role: "user",
      content: userMessage,
      ts: new Date().toISOString(),
      // 带图消息落盘只存元信息（字节已在附件目录，见 attachment-service）。
      ...(input.imageInputs && input.imageInputs.length > 0
        ? { images: input.imageInputs.map((i) => i.meta) }
        : {}),
      ...(input.selectionContexts && input.selectionContexts.length === 1
        ? { selection_context: input.selectionContexts[0] }
        : input.selectionContexts && input.selectionContexts.length > 1
          ? { selection_contexts: input.selectionContexts }
          : {}),
      ...(input.currentContext ? { current_context: input.currentContext } : {}),
    });
  }
  // Stable assistant-message id for this turn: the streaming snapshot,
  // terminal write (complete/interrupted/error) all use the same id so
  // appendOrUpdateMessage replaces in place — other pages never see the
  // same turn as both a placeholder and a final message (multi-page
  // consistency, D2).

  const traceId = (!isRun1 ? input.skillParentTraceId : undefined) ?? generateTraceId();

  // M7-T0：本 turn 根 span（DAG 根，depth=0）。显式透传给工具上下文（batch deps、
  // explore/review 工具），子 agent 用 childSpan 挂下，落盘即带 parent_span_id。
  // 不走 ALS：executeAgentFlow 是 generator，yield 边界两侧的 ALS 上下文语义不可靠，
  // 显式传参是确定性更高的选择。runN 递归复用同一 traceId，flowSpan 同根。
  const flowSpan = rootSpan(traceId);

  // M7-T1：本 turn 主 agent 文件路由（一个 agent 一个文件）。
  // 主 agentId = effectiveSessionId（跨 turn 稳定；无会话回落 ag_{traceId}）。
  // turn 序号 = 本会话已有 user 消息数 +1（run1 已先 append 用户消息，runN 同数 → 同 turn）。
  const mainAgentId = effectiveSessionId ?? `ag_${traceId}`;
  let turnSeq = 1;
  try {
    if (effectiveSessionId) {
      const history = await chatService.readHistory(userId);
      turnSeq = history.filter((m) => m.role === "user").length || 1;
    }
  } catch {
    turnSeq = 1; // 读失败不阻断 turn（fail-open）
  }
  const tlog = (record: Record<string, unknown>): Promise<void> =>
    appendTraceLog(dataDir, userId, traceId, record, {
      agentId: mainAgentId,
      kind: "main",
      sessionId: effectiveSessionId ?? null,
      turn: turnSeq,
    });

  // Notify the debug registry that a turn has begun. executeAgentFlow only
  // runs inside the per-user write lock (chat.ts calls it within
  // withWriteLockTimed), so Date.now() here is a valid lock-acquired timestamp.
  emitLifecycle("start", {
    traceId, userId, sessionId: effectiveSessionId ?? null,
    userMessage, lockAcquiredAt: Date.now(),
    phase: "waiting_llm",
  });

  // Resolve effective LLM config（P0-2 会话覆盖优先；无会话/无覆盖 = 纯全局，与旧行为一致）。
  // 标题/引导词走全局 + 强制最低档（toMinimalAuxLlmConfig）：后台活不跟随会话切模型，
  // 也不烧全局 max（2026-12-10 真机：max 下一次引导词烧 45s/156KB）。
  const llmConfig = (
    await resolveSessionEffectiveLlm(configService, chatService, {
      configUserId: sharedScope.dirKey,
      chatUserId: userId,
      sessionId: effectiveSessionId,
    })
  ).config;
  const autoCompactionEnabled = (await configService.readConnections(sharedScope.dirKey)).auto_compaction_enabled;
  const globalLlmConfig = await configService.getEffectiveLLMConfig(sharedScope.dirKey);
  const auxLlmConfig = toMinimalAuxLlmConfig(globalLlmConfig);

  const parsed = LLMConfigSchema.safeParse(llmConfig);
  if (!parsed.success) {
    yield { type: "error", content: "Invalid LLM config", errorType: "provider_error" } as SSEEvent;
    yield { type: "done", error: true, trace_id: traceId } as SSEEvent;
    emitLifecycle("end", { traceId, phase: "error" });
    return;
  }

  if (!llmConfig.api_key) {
    yield { type: "error", content: "LLM API key not configured", errorType: "auth_error" } as SSEEvent;
    yield { type: "done", error: true, trace_id: traceId } as SSEEvent;
    emitLifecycle("end", { traceId, phase: "error" });
    return;
  }

  // P0-3 切模型 notice（方案 A，抄 Harness）：模型变了则在用户消息后插一条
  // kind=model-switch 的 user 消息（进 LLM 上下文，前端渲染为灰色分隔带）。
  // 只切档位/只换协议（模型不变）不插——同权重续写无需告知，且避免
  // "[...generated by X; continues with X]" 的自指噪音（2026-12-10 真机复现）。
  // 老会话（last_llm_route 缺席）首轮不插只记录；runN 不插（run1 已处理）；
  // 失败 fail-open（notice 是信息性的，不能炸 turn）。
  // last_llm_route 仍存完整 routeKey（protocol://model，诊断用），只比对时取模型段。
  if (effectiveSessionId && isRun1) {
    try {
      const routeKey = llmRouteKey(llmConfig.protocol, llmConfig.model);
      const lastRoute = (await chatService.readSession(userId, effectiveSessionId))?.last_llm_route;
      const prevModel = lastRoute
        ? (lastRoute.includes("://") ? lastRoute.slice(lastRoute.indexOf("://") + 3) : lastRoute)
        : null;
      const curModel = normalizeThinkingModelKey(llmConfig.model);
      if (prevModel && prevModel !== curModel) {
        await chatService.appendMessage(userId, effectiveSessionId, {
          role: "user",
          content: `[model changed: assistant turns above this point were generated by ${prevModel}; the session continues with ${curModel}]`,
          ts: new Date().toISOString(),
          kind: "model-switch",
        });
      }
      await chatService.updateLastLlmRoute(userId, effectiveSessionId, routeKey);
    } catch (err) {
      agentLog(traceId, "model_switch_notice_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  // Write trace: request
  await tlog( {
    trace_id: traceId,
    event: "request",
    user_message: userMessage,
    selected_node_id: selectedNodeId ?? null,
    active_page: input.activePage ?? null,
    current_context: input.currentContext ?? null,
  });
  agentLog(traceId, "request", { user_message: userMessage, selected_node_id: selectedNodeId, active_page: input.activePage ?? null, current_context: input.currentContext ?? null });

  // 可视化风格（显式意图优先）：用户消息点名动图/示意图则直达对应档；
  // both/未指定则走 auto，由 LLM 按每章节内容自选，fallback 为全局设置。
  const { style: effectivePageStyle, fallback: pageStyleFallback } = resolveEffectivePageStyle(
    userMessage,
    input.pageGenerationStyle,
  );
  agentLog(traceId, "page_style", { effective: effectivePageStyle, fallback: pageStyleFallback, configured: input.pageGenerationStyle ?? "diagram" });

  // Build AgentContext (active_page is ephemeral UI state, not a dirty-map field)
  let agentContext = await buildAgentContext(userId, dataDir, selectedNodeId, input.activePage ?? null, input.currentContext ?? null);
  // S5：systemPrompt 的初始拼装移到 turn Skill 快照就绪之后（下方 merge 块后），
  // 以便把常驻块（skillShared.alwaysSkills）拼进 base；中间代码不读 systemPrompt。
  // C2 turn 级共享：run1 新建（registry + activate 单例 + 激活记录），递归透传；
  // 直接构造 runN 时本 run 内新建（旧测试不受影响）。
  // 清单与工具同源：registry 含双 Skill 定义（C1 接线语义）。
  let skillShared: NonNullable<AgentFlowInput["skillTurnShared"]> | undefined;
  if (input.skillBatch && (isRun1 || !input.skillTurnShared)) {
    if (input.skillTurnShared) {
      skillShared = input.skillTurnShared;
    } else {
      const registry = createSkillRegistry();
      const activations: SkillActivation[] = [];
      const activateTools = makeActivateSkillTool(registry, {
        onActivated: (a) => {
          activations.push(a);
          if (a.skill === "physics-station-teaching" && explicitlyRequestsSystemLearning(userMessage)
            && !turnDisabledIds.has("learning") && registry.get("learning")
            && !activations.some((item) => item.skill === "learning")) {
            activations.push({ skill: "learning", reason: "用户明确要求系统学习，物理精讲需对接学习计划" });
          }
        },
        // S4：读 turn 共享快照（文件源注册后填入；闭包在工具调用时求值，早建晚填安全；
        // runN 递归复用同一对象，提示同样有效）。
        unavailableHint: (name) => {
          const always = skillShared?.alwaysSkills ?? [];
          if (always.some((d) => d.manifest.name === name)) {
            return `Skill「${name}」是常驻 Skill，每轮自动生效，无需激活`;
          }
          if (turnDisabledIds.has(name)) return `Skill「${name}」已停用（去 Skill 面板重新启用后再用）`;
          return undefined;
        },
      });
      skillShared = {
        registry,
        activateTools,
        activations,
        handoffMessageIds: [],
        htmlObservationTurnStore: new HtmlObservationStore(),
        nodeObservationTurnStore: new NodeObservationStore(),
      };
    }
    // M9 #1/#2：注册序由装配表 entries 序决定（batch → learning → recap → skill-author → html-authoring，
    // = manifest 行序）。加第 N 个 Skill 只加表项，此处零 diff。
    // 2026-09-20 摘门：skill-author 原先的 `requiresSkillAuthoring` 门已删 ⇒ 恒注册（连 run1 manifest），
    // 与前四个内置同形；learning 的 `requiresSkillLearning` 门只作用于工具注册表（tools/index.ts），
    // **不**在此过滤——否则 learning 会从 run1 manifest 消失、字节漂移。
    for (const entry of assembly.entries) {
      const def = entry.definition;
      if (!skillShared.registry.get(def.manifest.name)) {
        skillShared.registry.register(def);
      }
    }
    // M4：Skill 文件源多根注入（项目根低 rank 200 → 用户根高 rank 100 ⇒ 同名用户赢）。
    // 只在「本 run 新建 registry」路径执行：runN 递归复用 skillShared ⇒ 同一 turn 内不重读文件
    // （M5 的「改文件下 turn 生效」就挂在这个 turn 起点快照语义上）。
    // 文件永不覆盖内置三 Skill（protected 跳过）；唯一抛错是「文件之间同 rank 异义」，
    // 外层 try 兜住后降级为仅内置 registry——用户文件坏不得崩 turn。
    if (!input.skillTurnShared) {
      const projectSkillsDir = resolveProjectSkillsDir();
      const userSkillsDir = path.join(sharedScope.dataDir, sharedScope.dirKey, "skills");
      // O3：用户根常态缺席 ⇒ 同一根的 root missing warn 每进程只报首次（项目根缺失照报）。
      const allowUserRootWarn =
        missingUserSkillRootWarnFilters.get(userSkillsDir) ?? createMissingRootWarnFilter(userSkillsDir);
      missingUserSkillRootWarnFilters.set(userSkillsDir, allowUserRootWarn);
      // M5：turn 起点观测——只把"变了哪些 SKILL.md"记进 trace；生效仍靠下面的每 turn 重读
      // （watcher 永不影响装配；观测失败只丢变化日志，不丢生效）。
      const skillsReload = await tryPollSkillWatchers([projectSkillsDir, userSkillsDir], {
        onWarn: (message) => logWarn("agent-flow: skill watcher", { userId, message }),
      });
      // S4：停用集进 turn 快照（放 try 外：即使文件源抛错降级，停用集依然有效）。
      if (skillShared) skillShared.disabledIds = [...turnDisabledIds];
      try {
        const fileResult = registerFromDirectories(
          [
            { dir: projectSkillsDir, source: "project-file", rank: PROJECT_FILE_RANK },
            { dir: userSkillsDir, source: "user-file", rank: USER_FILE_RANK },
          ],
          {
            registry: skillShared.registry,
            // S4：停用裁决前剔除（= 不存在）；常驻分流进 result.always（S5 拼装消费）。
            exclude: turnDisabledIds,
            onWarn: (message) => {
              if (!allowUserRootWarn(message)) return; // O3：用户根缺席每进程只报首次
              logWarn("agent-flow: skill file-source", { userId, message });
            },
          },
        );
        if (skillShared) skillShared.alwaysSkills = fileResult.always;
      } catch (err) {
        logWarn("agent-flow: skill file-source failed — degrading to builtin-only registry", {
          userId,
          err,
        });
      }
      if (skillsReload.changed.length > 0) {
        agentLog(traceId, "skills-reloaded", { changed: skillsReload.changed, seq: skillsReload.seq });
      }
    }
  } else if (input.skillBatch) {
    skillShared = input.skillTurnShared;
  }
  // run1 的文件源注册点（唯一）完成后，把文件源 Skill 并入装配表 —— 位置**必须在**
  // 上面 `assembly.definitions()` 的注册循环之后（内置注册序要保持"内置在前、文件在后"），
  // 也必须在文件源多根注册之后（否则表里有条目、registry 里没定义 ⇒ `skillDefsOf` 抛错）。
  // 此后本 run 的委托链（`delegationOrder()`）与 `createAgentTools` 用的都是并入后的表。
  if (skillShared && !input.skillTurnShared) {
    assembly = assembly.withRuntimeSkills(skillShared.registry.list());
  }
  // S5：turn 常驻块（turn 快照；缺席/空 ⇒ ""，buildSystemPrompt 内跳过，默认零字节）。
  // runN 递归复用 skillShared.alwaysSkills ⇒ 执行轮同样含常驻块（位置：BASE 后，见 §2-§3）。
  const turnAlwaysSection = renderAlwaysSection(skillShared?.alwaysSkills ?? []);
  let systemPrompt = buildSystemPrompt(
    agentContext,
    input.introGenerationMode,
    input.reviewAnimationMode,
    input.pageGenerationStyle,
    turnAlwaysSection,
  );
  if (input.noteTools) {
    systemPrompt += `\n\n${NOTE_TOOL_PROMPT_RULES}`;
  }
  const skillActivations: SkillActivation[] = skillShared?.activations ?? [];
  // C-大：registry 查表（加 Skill 不改此处；未注册名大声拒绝，禁静默跑半截）。
  const skillDefsOf = (names: ReadonlyArray<string>): SkillDefinition[] =>
    names.map((n) => {
      const def = skillShared?.registry.get(n);
      if (!def) {
        throw new Error(`skill routing: registry 缺定义 "${n}"（激活了未注册的 Skill，拒绝静默跑半截）`);
      }
      return def;
    });
  // runN：拼截至本 run 已载入 Skill 的指令进系统（直接构造 run2 形状时按单点回落，与 B3b 同字节）。
  // T11（甲方案）：之后按 SkillRunEnv 追加表项级条件段（现状仅 html-authoring 有；
  // 缺省 simple/auto/diagram，与 buildSystemPrompt 旧逻辑同义）。
  if (!isRun1) {
    systemPrompt = buildNextRunSystem(systemPrompt, skillDefsOf(chainLoaded));
    const runNEnv = {
      introGenerationMode: input.introGenerationMode,
      reviewAnimationMode: input.reviewAnimationMode,
      pageGenerationStyle: effectivePageStyle,
      pageGenerationStyleFallback: pageStyleFallback,
      // S6.2：**必须填**——`visual-self-check` 变体的 when 只看这个字段；
      // 漏填 ⇒ 变体在生产里永不触发（测试自己构造 env，抓不到这个缺口）
      visualReviewMode: input.visualReviewMode,
    };
    for (const name of chainLoaded) {
      const extra = assembly.get(name)?.runNSystemVariants
        ? runNVariantsFor(assembly, name, runNEnv)
        : "";
      if (extra) systemPrompt += `\n${extra}`;
    }
  }
  // run1：拼 Skill 清单（manifest descriptions）进系统——光给 activate_skill 工具
  // 不给清单等于不可发现（42 号真机根因：模型直调 create_node×3 而非走 Skill）。
  // runN 不拼清单（Skill 已激活，拼全文指令）。
  // M9 #9：协议追加串由表派生（现状仅 learning 声明）。条件语义不变——只有该 Skill
  // 的定义确实注册进了 registry 才拼（旧测试外注单 Skill ⇒ 原文一字不动）。
  if (isRun1 && skillShared) {
    const registeredNames = new Set(skillShared.registry.list().map((d) => d.manifest.name));
    const protocol = `${SKILL_ACTIVATE_PROTOCOL}${assembly.run1ProtocolAppendFor(registeredNames)}`;
    systemPrompt += `\n\n${skillShared.registry.buildManifestSection()}${protocol}`;
  }

  // Create tools with guard + loop breaker wrapping
  const sessionToolCalls: SessionToolCall[] = [];
  // S9 B1 快照 thunk：读调用时刻的 live registry/激活集 + turn 冻结常驻块。
  // wiring 与 batchJobDeps 共用同一闭包（start_batch/confirm/advance 在 execute 时调用冻结）。
  const getSkillSnapshot = skillShared
    ? () => buildSkillSnapshot({
        registry: skillShared.registry,
        activations: skillActivations,
        alwaysSection: turnAlwaysSection,
      })
    : undefined;
  // B3b：batch 工具 deps（run1 接线占位 + runN 真用；planner/sub mock 只测试注入）。
  const handoffConfirmations = skillShared?.handoffConfirmations ?? new Set<string>();
  if (skillShared) skillShared.handoffConfirmations = handoffConfirmations;
  const buildSkillBatchDeps = (): BatchJobToolDeps => {
    const overrides = typeof input.skillBatch === "object" ? input.skillBatch : undefined;
    return {
      userId, dataDir, llmConfig: toBackendLLMConfig(llmConfig),
      defaultParentSessionId: effectiveSessionId ?? "",
      originalUserMessage: input.userMessage,
      // V1：turn traceId 透传给 start_batch → batch 文件 traceId 与 done.trace_id 同一（O5 串联）
      traceId,
      // M7-T0：turn 根 span 透传 → batch 根挂 childSpan，子 agent 谱系不断链
      parentTraceCtx: flowSpan,
      // E-plumbing：turn selected 结构化透传（start_batch 未显式传 parent_node_id 时的挂载缺省）
      ...(selectedNodeId ? { selectedNodeId } : {}),
      // S9 B1：快照 thunk（start_batch 在 execute 时冻结；缺席即不带快照）
      ...(getSkillSnapshot ? { getSkillSnapshot } : {}),
      ...(overrides?.plannerModelOverride ? { plannerModelOverride: overrides.plannerModelOverride } : {}),
      ...(overrides?.subAgentModelOverride ? { subAgentModelOverride: overrides.subAgentModelOverride } : {}),
      ...(overrides?.mainAgentModelOverride ? { mainAgentModelOverride: overrides.mainAgentModelOverride } : {}),
      ...(overrides?.subAgentModelOverrideForTask ? { subAgentModelOverrideForTask: overrides.subAgentModelOverrideForTask } : {}),
      ...(overrides?.mainAgentModelOverrideForTask ? { mainAgentModelOverrideForTask: overrides.mainAgentModelOverrideForTask } : {}),
      ...(overrides?.resumeHandoff ? { resumeHandoff: overrides.resumeHandoff } : {}),
      // M8 测试隔离开关透传（turn 级用例关后台通知，见上）。
      ...(overrides?.skipTerminalFollowup ? { skipTerminalFollowup: true } : {}),
      ...(overrides?.skipMilestones ? { skipMilestones: true } : {}),
      // M8 S-N2：共享锁单例透传（batch 终态唤醒抢锁用；缺席即该链无唤醒）。
      ...(input.mapService ? { mapService: input.mapService } : {}),
      consumeHandoffConfirmation: (question, kind) => handoffConfirmations.delete(`${kind}\u0000${question}`),
    };
  };
  const loopBreaker = new LoopBreaker();
  const toolCallLimiter = new ToolCallLimiter();
  // Read session title so sub-agent raw-logs (e.g. SUBAGENT_REVIEW) land in the
  // same `sessionId-title.log` as MAIN_CHAT. Previously sessionTitle was
  // hardcoded null here, so sub-agent logs split into a separate sessionId.log.
  const sessionForRawLog = effectiveSessionId
    ? await chatService.readSession(userId, effectiveSessionId)
    : null;
  let rawTools = createAgentTools(userId, dataDir, input.introGenerationMode, llmConfig, input.introModelOverride, input.quizEvalModelOverride,
    effectiveSessionId
      ? { sessionId: effectiveSessionId, sessionTitle: sessionForRawLog?.title ?? null, traceId }
      : undefined,
    input.abortSignal,
    input.reviewModelOverride,
    input.reviewAnimationMode,
    undefined, // learningModelOverride（未启用）
    selectedNodeId,
    // M9/M11-D1 Skill 接线（opt-in）：入参全部来自 Skill 声明，此处不再出现任何 Skill 名或工厂名。
    // run1：共享 registry + activate_skill 单例（无工具槽位）；
    // run2-learning：toolGroups ["learning","bridge"] ⇒ 8 学习 + 3 bridge，保留 activate_skill；
    // run2-batch/run3：toolGroups ["batch-job"] ⇒ 4 batch 句柄，不保留 activate_skill；
    // run2-recap：needWiring=false（零槽位且不保留）⇒ 不传 wiring，工具集与 BASE 同形。
    input.skillBatch && skillShared && needWiring
      ? {
          registry: skillShared.registry,
          reuseActivateTool: skillShared.activateTools,
          batchJobDeps: buildSkillBatchDeps(),
          // S9 B1：快照 thunk（confirm/advance 在 execute 时经 ctx 冻结；与 batchJobDeps 同源）
          ...(getSkillSnapshot ? { getSkillSnapshot } : {}),
          ...(activeToolGroups.length > 0 ? { toolGroups: activeToolGroups } : {}),
          withActivateSkillTool: isRun1 || chainContinues,
          // M9：把已解析的表透传给工厂（含测试注入的假表）⇒ 注册序/loader 与主循环同源。
          assembly,
          // prebuild runner 覆写透传（mock 隔离用；生产恒缺省→默认后台跑）。
          // 仅 run1/run2-learning 透传（与现状同：run2-batch 从不经过该路径）。
          ...(prebuildRunnerEligible
            && typeof input.skillBatch === "object" && input.skillBatch.prebuildRunner
            ? { prebuildRunner: input.skillBatch.prebuildRunner }
            : {}),
          // S16 审核模型覆写透传（mock 隔离用；生产恒缺省→save 工具按 turn 配置自建）。
          ...(typeof input.skillBatch === "object" && input.skillBatch.skillReviewModelOverride
            ? { skillReviewModelOverride: input.skillBatch.skillReviewModelOverride }
            : {}),
        }
      : undefined,
    // C1：第 14 位 skillLearning（run1 清单与工具同源；runN 不传，registry 已完备）。
    isRun1 && skillShared ? true : undefined,
    // M7-T0：第 15 位 turn 根 span（explore/review 工具给子 agent 建 childSpan 用）。
    flowSpan,
    // M7-T1：第 16 位会话 id（子 agent header 归属用）。
    effectiveSessionId ?? null,
    // 可视化风格：第 17/18 位（plan_intro_page 条件化用；本 turn 生效值，非全局原值）。
    effectivePageStyle,
    pageStyleFallback,
    // L3 自检接线：第 19 位。**主聊天轮**（isRun1 = 本 turn 没激活任何 Skill）把
    // selfcheck_run + adopt_page/archive_page/backfill_binding 交给 LLM —— 否则「Debug 页跑自检
    // → 报告投进会话 → 用户说'帮我修一下'」这条链走不通，报告里的 toolHint 等于空头支票
    // （LLM 手里没有那把刀，只能如实告诉用户它做不了）。
    // Skill 驱动的轮次（run2-learning/run2-batch/run3/review）不接：它们是生成流水线，
    // 塞诊断/修盘工具只会干扰选路，且会污染这些路径的工具集快照。
    isRun1 ? {} : undefined,
    // P0-1 observation 门 turn 级存储：第 20 位。run1 新建、经 skillTurnShared 透传
    // 给 runN（与 registry/activations 同模式）；直构 runN 的老测试缺席 ⇒ 只走进程兜底。
    input.skillTurnShared?.htmlObservationTurnStore
      ?? (isRun1 ? new HtmlObservationStore() : undefined),
    input.noteTools,
    // Design §3.2 node observation store: run1 creates, skillTurnShared shares
    // to runN within the same turn; a fresh turn gets a fresh store.
    input.skillTurnShared?.nodeObservationTurnStore
      ?? (isRun1 ? new NodeObservationStore() : undefined),
  );
  const askUser = input.skillBatch ? rawTools.ask_user : undefined;
  if (askUser) {
    rawTools.ask_user = { ...askUser, execute: async (args) => {
      const result = await askUser.execute(args);
      if (typeof args.question === "string") {
        if (isConfirmedAnswer(args, result, args.question)) handoffConfirmations.add(`delete\u0000${args.question}`);
        if (isManualResolutionAnswer(args, result)) handoffConfirmations.add(`manual\u0000${args.question}`);
      }
      return result;
    } };
  }
  if (input.handoffAcknowledge) rawTools = instrumentHandoffTools(
    rawTools,
    input.handoffAcknowledge,
    input.handoffAuthorize,
    input.handoffOnEvidence,
    input.handoffOperationId,
  );
  // Derive SILENT_TOOLS and MAP_DIRTY_TOOLS from tool metadata (single source of truth)
  const SILENT_TOOLS = new Set(
    Object.entries(rawTools).filter(([, d]) => d.silent === true).map(([n]) => n)
  );
  const MAP_DIRTY_TOOLS = new Set(
    Object.entries(rawTools).filter(([, d]) => d.mapDirty === true).map(([n]) => n)
  );

  const toolQueue = new ToolExecutionQueue();
  const mapGeneration = {
    userId,
    expectedMapIncarnation: getMapIncarnation(path.join(dataDir, userId)),
    getCurrentIncarnation: () => getMapIncarnation(path.join(dataDir, userId)),
  };
  const deps: WrapToolDeps = { userId, traceId, dataDir, sessionToolCalls, loopBreaker, toolCallLimiter, toolQueue,
    mapGeneration,
    ...(input.onToolExecuted ? { onToolExecuted: input.onToolExecuted } : {}),
    gitStateService: input.gitStateService,
    replayLogService: input.replayLogService,
    enableDebugCommits: input.enableDebugCommits ?? false,
    parentUserStepId: input.userStepId ?? `us_${Date.now().toString(36)}`,
    selectedNodeId: selectedNodeId,
    llmConfig: llmConfig,
    modelOverride: modelOverride,
    // M7-T1：tool_call_* 行进主 agent 文件（与 tlog 同路由）
    traceRoute: {
      agentId: mainAgentId,
      kind: "main",
      sessionId: effectiveSessionId ?? null,
      turn: turnSeq,
    },
    // M9 #7 Skill 写保护（白名单由表派生；R3e/C2 分级语义不变）。
    // 判定与文案收口到 checkWriteBlock（纯函数，见上）：run1 任一激活即拦（batch 原文逐字保留，
    // 其余点名实际 Skill 且不提后台）；runN 文件 worker 轮放行 base 写（后台型在场则回退）；
    // 其余执行轮走白名单。未激活/常态无影响。readOnly 永不拦截（wrap 层先行放行）。
    shouldBlockWrites: (toolName: string) => {
      if (!input.skillBatch) return false;
      return checkWriteBlock(
        { isRun1, activations: skillActivations, activeSkill, activeEntry, assembly },
        toolName,
      );
    },
  };
  const guardedTools = wrapTools(rawTools, deps);

  // Track whether map was modified in a step (for prepareStep context refresh)
  let mapDirtyInStep = false;
  // Track whether any write tool was called in this agent flow (for post-prompt commit optimization)
  let hadWriteTool = false;
  let roundIndex = 0;

  // Step timing tracking
  let stepStartTime = Date.now();
  const stepTimings: Array<{
    step_number: number;
    duration_ms: number;
    usage?: { input_tokens?: number; output_tokens?: number; reasoning_tokens?: number; text_tokens?: number; total_tokens?: number };
    finish_reason?: string;
  }> = [];

  // --- Turn timing per-step meters (reset at each onStepFinish) ---
  // llm_stream_receive_ms = first content stream_part -> finish-step interval.
  // llm_connect_ms comes from the fetch interceptor via AsyncLocalStorage.
  let stepStreamFirstPartMs: number | null = null;
  let stepPartCount = 0;
  let stepPrepareMs: number | null = null;
  let stepLlmConnectMs: number | null = null;

  // L1: Check if context is getting long, yield warning to frontend
  const history = await chatService.readHistory(userId);
  if (history.length > CONTEXT_WARNING_THRESHOLD) {
    yield {
      type: "context_warning",
      message_count: history.length,
      suggestion: "当前对话较长，建议新建会话以获得更好的回复质量",
    } as SSEEvent;
  }

  // Declared at function scope (NOT inside the try below): the try block
  // contains `yield`, and TS scopes block-level `let`/`const` in a
  // yield-containing try block to that block only — catch clauses of the same
  // try cannot see them (TS generator limitation). The outer catch at the
  // bottom persists interrupted/error content, so it must see both.
  let fullContent = "";
  const assistantMessageId = generateMessageId();
  /**
   * Mid-stream provider errors surfaced to the user this turn (one entry per
   * `error` stream part, in arrival order). The matching `error` SSE event is
   * yielded live, but without persisting the wording the chat box loses it on
   * reload — the turn then looks like it "stopped for no reason". Collected
   * here so the terminal write can append them to the persisted message and
   * mark done(status) accordingly. Function scope (same generator limitation).
   */
  const streamErrorNotices: Array<{ content: string; errorType: string }> = [];
  /** Frozen terminal tool cards for session persistence (keeps tool cards
   *  visible after reload / session switch / multi-page align). Populated
   *  only from tool_call_end payloads of non-silent tools that had a
   *  matching tool-call start — mirroring exactly which cards the frontend
   *  renders during streaming. Function scope (same generator limitation). */
  const persistedToolResults: ChatToolResult[] = [];
  /** call_ids with a tool-call start seen (non-silent only). Guards the
   *  finish-step tool-error path: an error without a start has no frontend
   *  card, so it must not persist either. Function scope (same reason). */
  const seenToolCalls = new Set<string>();

  try {
    // Wrap chatStream in an AsyncLocalStorage so the [llm-fetch] interceptor
    // (createLoggingFetch, deep inside streamText) can read this store and call
    // onLlmConnect to report REQUEST->first-response-header duration back here as
    // llm_connect_ms - without changing any function signature. Declared outside
    // run() so onStepFinish can update currentStep per round. Degradation: if AI
    // SDK loses async context across awaits, getStore() is undefined and
    // llm_connect_ms stays null (core llm_stream_receive_ms is unaffected).
    const timingStore = {
      currentStep: 0,
      onLlmConnect: (_step: number, ms: number) => { stepLlmConnectMs = ms; },
    };
    const { result, updatedHistory, messages: chatMessages, assemblyHash: chatAssemblyHash } = await turnTimingAls.run(
      timingStore,
      () => chatService.chatStream(
      userId,
      userMessage,
      llmConfig as any,
      systemPrompt,
      guardedTools,
      modelOverride,
      guardConfig.agentFlow.maxSteps, // maxSteps from guard.config.ini
      // prepareStep: refresh system prompt if map was modified in previous step
      async () => {
        if (mapDirtyInStep) {
          const ps = Date.now();
          agentContext = await refreshAgentContext(agentContext, userId, dataDir, undefined, undefined, MAP_DIRTY_TOOLS);
          systemPrompt = buildSystemPrompt(agentContext, input.introGenerationMode, input.reviewAnimationMode, input.pageGenerationStyle, turnAlwaysSection);
          if (input.noteTools) {
            systemPrompt += `\n\n${NOTE_TOOL_PROMPT_RULES}`;
          }
          // M9 run1：刷新后补回 Skill 清单 + 表派生激活协议（buildSystemPrompt 返回干净 base）。
          if (isRun1 && skillShared) {
            const registeredNames = new Set(skillShared.registry.list().map((d) => d.manifest.name));
            const protocol = `${SKILL_ACTIVATE_PROTOCOL}${assembly.run1ProtocolAppendFor(registeredNames)}`;
            systemPrompt += `\n\n${skillShared.registry.buildManifestSection()}${protocol}`;
          }
          // C2 runN：刷新后按已载入全集补回 skill section（否则中途掉指令；幂等不膨胀）。
          // T11：同步补回 runN 条件段（与主路径同字节；buildNextRunSystem 判重只认 `### <name>` 行，
          // variant 无该行故每次重建都追加 —— 与主路径"重建即全量"的语义一致，不叠加膨胀是因为
          // systemPrompt 变量本身已被上面一行重建为干净 base + skill section）。
          if (!isRun1) {
            systemPrompt = buildNextRunSystem(systemPrompt, skillDefsOf(chainLoaded));
            const runNEnv = {
              introGenerationMode: input.introGenerationMode,
              reviewAnimationMode: input.reviewAnimationMode,
              pageGenerationStyle: effectivePageStyle,
              pageGenerationStyleFallback: pageStyleFallback,
              // S6.2：必须填（同上一处，漏填 ⇒ 变体永不触发）
              visualReviewMode: input.visualReviewMode,
            };
            for (const name of chainLoaded) {
              const extra = assembly.get(name)?.runNSystemVariants
                ? runNVariantsFor(assembly, name, runNEnv)
                : "";
              if (extra) systemPrompt += `\n${extra}`;
            }
          }
          mapDirtyInStep = false;
          stepPrepareMs = Date.now() - ps;
          return { system: systemPrompt };
        }
        // V4b Loop：run1 一旦激活，每步都追加收尾提醒（防对冲直建）。
        // 注意只改返回值不改 systemPrompt 变量（否则每步叠加膨胀）；mapDirty 重建后本分支照样生效。
        // 文案按激活集条件式：含 batch 用批量口径，否则用学习口径（生产 run1 双 Skill 恒走批量口径，字节级不变）。
        // F-R1-1：仅 run1（runN 是执行轮，必须调工具，不得收尾）。
        if (skillShared && skillActivations.length > 0) {
          // 判定"运行时文件源 Skill"用**代码侧表**（并入后 knownNames 含文件源名，不能当判据）。
          const reminder = buildActivatedRunReminder(
            isRun1,
            skillActivations,
            (name) => !baseAssembly.knownNames().has(name),
            // M13：表派生兜底口径——新增内置 Skill 只需在表项写一句 `run1Reminder`，
            // 无须在本文件再加 `=== "xxx"` 分支（现状：html-authoring）。
            (name) => assembly.get(name)?.run1Reminder,
          );
          if (reminder) return { system: `${systemPrompt}\n\n${reminder}` };
        }
        return {};
      },
      // onStepFinish: mark mapDirty if a map-modifying tool was executed
      async (stepResult: any) => {
        const toolCalls = stepResult.toolCalls ?? [];
        for (const call of toolCalls) {
          if (MAP_DIRTY_TOOLS.has(call.toolName)) {
            mapDirtyInStep = true;
          }
          // Track write tool usage for post-prompt commit optimization
          const toolDef = rawTools[call.toolName];
          if (!toolDef?.readOnly) {
            if (!hadWriteTool) {
              hadWriteTool = true;
              // Notify caller the moment the first write completes, so it can
              // bump revision on every termination path (cancel/error/disconnect).
              input.onWriteTool?.();
            }
          }

          // Log invalid tool calls (JSON parse failures from LLM output)
          if ((call as any).invalid) {
            const error = (call as any).error;
            const rawInput = (error as any)?.toolInput ?? String((call as any).input ?? "");
            agentLog(traceId, "invalid_tool_call", {
              tool_name: call.toolName,
              tool_call_id: call.toolCallId,
              error_type: error instanceof Error ? error.constructor.name : "unknown",
              error_message: error instanceof Error ? error.message : String(error),
              raw_input_length: rawInput.length,
              raw_input_preview: rawInput.slice(0, 500),
            });
            await tlog( {
              trace_id: traceId,
              event: "invalid_tool_call",
              tool_name: call.toolName,
              tool_call_id: call.toolCallId,
              error_type: error instanceof Error ? error.constructor.name : "unknown",
              error_message: error instanceof Error ? error.message : String(error),
              raw_input_length: rawInput.length,
              raw_input_preview: rawInput.slice(0, 500),
            });
          }
        }

        // Log step-level metadata (finish_reason, usage) for diagnosing truncation vs format error
        const stepFinishData: Record<string, unknown> = {
          trace_id: traceId,
          event: "step_finish",
          step_number: roundIndex,
          finish_reason: String(stepResult.finishReason ?? "unknown"),
        };
        if (stepResult.usage) {
          stepFinishData.usage_input = stepResult.usage.inputTokens?.total;
          stepFinishData.usage_output = stepResult.usage.outputTokens?.total;
          stepFinishData.usage_total = stepResult.usage.totalTokens;
          // Raw dump: log the actual shape of usage for this provider
          stepFinishData.usage_raw_keys = Object.keys(stepResult.usage);
          stepFinishData.usage_inputTokens = JSON.parse(JSON.stringify(stepResult.usage.inputTokens ?? null));
          stepFinishData.usage_outputTokens = JSON.parse(JSON.stringify(stepResult.usage.outputTokens ?? null));
          // M1: cache-read透传 + assembly快照（纯加字段，不改发送）。
          const cacheReading = extractCacheUsage(stepResult.usage);
          stepFinishData.usage_cache_read = cacheReading.cacheRead;
          stepFinishData.usage_input_total = cacheReading.inputTotal;
          stepFinishData.usage_cache_source = cacheReading.source;
          stepFinishData.assembly_system_hash = chatAssemblyHash?.systemHash ?? null;
          stepFinishData.assembly_tools_hash = chatAssemblyHash?.toolsHash ?? null;
          stepFinishData.assembly_prefix_hash = chatAssemblyHash?.prefixHash ?? null;
        } else {
          stepFinishData.usage_raw = "NO_USAGE_OBJECT";
        }
        // --- Token budget diagnostics ---
        // Track cumulative output tokens across all steps to detect
        // maxOutputTokens exhaustion in reasoning models (GLM-5.1, DeepSeek-R1).
        // When the reasoning phase consumes all output tokens, finish_reason
        // becomes "length" (or "other" via protocol adapter), and the LLM
        // outputs little/no text — the loop terminates with no tool calls.
        const cumulativeOutputTokens = stepTimings.reduce(
          (sum, t) => sum + (t.usage?.output_tokens ?? 0), 0
        ) + (stepResult.usage?.outputTokens?.total ?? 0);
        const cumulativeReasoningTokens = stepTimings.reduce(
          (sum, t) => sum + (t.usage?.reasoning_tokens ?? 0), 0
        ) + ((stepResult.usage as any)?.outputTokenDetails?.reasoningTokens ?? 0);
        const cumulativeTextTokens = stepTimings.reduce(
          (sum, t) => sum + (t.usage?.text_tokens ?? 0), 0
        ) + ((stepResult.usage as any)?.outputTokenDetails?.textTokens ?? 0);
        const configuredMaxTokens = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;
        const budgetRemaining = configuredMaxTokens > 0
          ? Math.max(0, configuredMaxTokens - cumulativeOutputTokens)
          : Infinity;
        const budgetPercent = configuredMaxTokens > 0
          ? Math.round((cumulativeOutputTokens / configuredMaxTokens) * 100)
          : 0;
        stepFinishData.cumulative_output_tokens = cumulativeOutputTokens;
        stepFinishData.cumulative_reasoning_tokens = cumulativeReasoningTokens;
        stepFinishData.cumulative_text_tokens = cumulativeTextTokens;
        stepFinishData.configured_max_tokens = configuredMaxTokens;
        stepFinishData.budget_remaining = budgetRemaining;
        stepFinishData.budget_percent = budgetPercent;

        // --- HTTP response/request metadata from AI SDK ---
        // stepResult.response contains provider HTTP response metadata
        // (id, modelId, timestamp, headers) — crucial for diagnosing proxy issues
        if ((stepResult as any).response) {
          const resp = (stepResult as any).response;
          stepFinishData.response_id = resp.id ?? null;
          stepFinishData.response_modelId = resp.modelId ?? null;
          stepFinishData.response_timestamp = resp.timestamp ?? null;
          if (resp.headers) {
            try {
              stepFinishData.response_headers = Object.fromEntries(resp.headers.entries());
            } catch (err) {
              logWarn("agent-flow: response headers not iterable", { traceId, err: err instanceof Error ? err.message : String(err) });
            }
          }
        }
        if ((stepResult as any).request) {
          const req = (stepResult as any).request;
          try {
            stepFinishData.request_body_chars = typeof req.body === "string"
              ? req.body.length
              : JSON.stringify(req.body ?? "").length;
          } catch (err) {
            logWarn("agent-flow: request body size measurement failed", { traceId, err: err instanceof Error ? err.message : String(err) });
          }
        }
        // rawFinishReason: the provider's original stop_reason before AI SDK mapping
        stepFinishData.raw_finish_reason_from_stepResult = (stepResult as any).rawFinishReason ?? null;

        agentLog(traceId, "step_finish", { ...stepFinishData });
        await tlog( stepFinishData);

        // Track step timing
        const durationMs = Date.now() - stepStartTime;
        stepStartTime = Date.now();
        const usage = stepResult.usage
          ? {
              input_tokens: stepResult.usage.inputTokens?.total,
              output_tokens: stepResult.usage.outputTokens?.total,
              reasoning_tokens: (stepResult.usage as any).outputTokenDetails?.reasoningTokens,
              text_tokens: (stepResult.usage as any).outputTokenDetails?.textTokens,
              total_tokens: stepResult.usage.totalTokens,
            }
          : undefined;
        stepTimings.push({
          step_number: roundIndex,
          duration_ms: durationMs,
          usage,
          finish_reason: String(stepResult.finishReason ?? "unknown"),
        });

        // Turn timing: assemble fine-grained breakdown and emit to the debug
        // registry via onTurnLifecycle. llm_stream_receive_ms = first content
        // stream_part -> now (the big time sink in long turns).
        const llmStreamReceiveMs = stepStreamFirstPartMs !== null
          ? Date.now() - stepStreamFirstPartMs
          : null;
        const accountedMs = (llmStreamReceiveMs ?? 0) + (stepPrepareMs ?? 0) + (stepLlmConnectMs ?? 0);
        const toolExecMs = durationMs > accountedMs ? durationMs - accountedMs : 0;
        emitLifecycle("step_timing", {
          traceId,
          stepTiming: {
            step_number: roundIndex,
            total_ms: durationMs,
            prepare_step_ms: stepPrepareMs,
            llm_connect_ms: stepLlmConnectMs,
            llm_stream_receive_ms: llmStreamReceiveMs,
            tool_exec_ms: toolExecMs,
            stream_part_count: stepPartCount,
            usage,
            finish_reason: String(stepResult.finishReason ?? "unknown"),
          },
        });
        // Reset per-step meters for the next round.
        stepStreamFirstPartMs = null;
        stepPartCount = 0;
        stepPrepareMs = null;
        stepLlmConnectMs = null;

        // Collect tool results and call onStepResult
        if (input.onStepResult) {
          const toolResults: ToolResultRecording[] = (stepResult.toolResults ?? []).map((tr: any) => ({
            toolName: tr.toolName ?? "unknown",
            args: tr.args ?? {},
            accepted: tr.output?.success === true,
            result: tr.output?.result ?? (tr.output?.success ? "success" : "error"),
            rejection_reason: tr.output?.rejection_reason,
          }));
          input.onStepResult({ roundIndex, toolResults });
        }
        roundIndex++;
        timingStore.currentStep = roundIndex; // next LLM call belongs to next step
        emitLifecycle("round", { traceId, roundIndex });
      },
      input.abortSignal,
      input.timeoutSeconds ? input.timeoutSeconds * 1000 : undefined,
      // C5-handoff 剪枝：runN 发模型时剔除 run1 收尾 id（落盘不受影响）。
      skillShared && skillShared.handoffMessageIds.length > 0 ? skillShared.handoffMessageIds : undefined,
      // 2026-09-28 chat images：本 turn 新附图片（缺席即纯文本）。
      input.imageInputs,
      effectiveSessionId,
      isRun1 && currentUserMessageId && input.sessionTurnLease && !input.handoffOperationId
        ? {
          enabled: autoCompactionEnabled === true,
          protectedMessageId: currentUserMessageId,
          lease: input.sessionTurnLease,
          onEvent: (event) => tlog({ trace_id: traceId, ...event }),
        } : undefined,
    ));

    const updatedNodes: string[] = [];
    let finishReason: string = "unknown";
    let currentStepFinishReason: string = "unknown";
    const pendingToolErrors: Array<{ toolName: string; toolCallId: string; error: unknown }> = [];
    // Streaming snapshot throttle (multi-page consistency): other pages poll the
    // revision and see accumulating content live without a write per token.
    let lastAssistantSnapshotMs = 0;
    const STREAM_SNAPSHOT_INTERVAL_MS = 2000;

    // Collect tool calls for raw log
    const rawLogToolCalls: Array<{ toolName: string; toolCallId: string; input: unknown }> = [];
    const streamStartTime = Date.now();

    /** Write the MAIN_CHAT raw-log record for this turn. Called on both
     *  normal completion and abort so the turn's LLM calls remain traceable
     *  even when the client disconnects mid-stream (the original bug: the
     *  abort branch returned early and skipped this write, making long
     *  aborted turns irretraceable).
     *
     *  `finalFinishReason` is "abort" on the abort path and the stream's
     *  finishReason otherwise. On abort the accumulated data (text, tool
     *  calls, usage) may be incomplete - that is inherent to an aborted
     *  turn and acceptable; the goal is to preserve what we have.
     *  Best-effort: failures are logged but never throw. */
    const writeMainChatRawLog = async (finalFinishReason: string): Promise<void> => {
      if (!effectiveSessionId) return;
      try {
        const rawLogService = new LlmRawLogService(dataDir);
        const sessionForTitle = await chatService.readSession(userId, effectiveSessionId);
        const sessionTitle = sessionForTitle?.title ?? null;
        await rawLogService.appendLog(userId, effectiveSessionId, sessionTitle, {
          traceId,
          sessionId: effectiveSessionId,
          callType: "MAIN_CHAT",
          request: {
            protocol: llmConfig.protocol ?? "unknown",
            model: llmConfig.model ?? "unknown",
            baseUrl: llmConfig.base_url ?? "unknown",
            systemPrompt,
            messages: chatMessages.map((m: any) => ({ role: m.role, content: m.content })),
            tools: Object.keys(guardedTools),
            maxOutputTokens: llmConfig.max_tokens,
            maxSteps: guardConfig.agentFlow.maxSteps,
          },
          response: {
            finishReason: finalFinishReason,
            text: fullContent,
            toolCalls: rawLogToolCalls,
            usage: stepTimings.length > 0
              ? {
                  inputTokens: stepTimings.reduce((s, t) => s + (t.usage?.input_tokens ?? 0), 0) || undefined,
                  outputTokens: stepTimings.reduce((s, t) => s + (t.usage?.output_tokens ?? 0), 0) || undefined,
                  reasoningTokens: stepTimings.reduce((s, t) => s + (t.usage?.reasoning_tokens ?? 0), 0) || undefined,
                  totalTokens: stepTimings.reduce((s, t) => s + (t.usage?.total_tokens ?? 0), 0) || undefined,
                }
              : undefined,
            durationMs: Date.now() - streamStartTime,
          },
        });
      } catch (err) {
        logInfo("[raw-log] MAIN_CHAT write failed (non-critical)", { traceId, err: err instanceof Error ? err.message : String(err) });
      }
    };

    try {
      // Stream all events (text + tool calls) in real-time via fullStream
      agentLog(traceId, "stream_start", {
        sessionId,
        maxOutputTokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
        hasTools: Object.keys(guardedTools).length > 0,
        maxSteps: guardConfig.agentFlow.maxSteps,
      });
      await tlog( {
        trace_id: traceId,
        event: "stream_start",
        session_id: sessionId,
        max_output_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
        has_tools: Object.keys(guardedTools).length > 0,
      });

      for await (const part of result.fullStream) {
        // Turn timing: count every part; mark the first *content* part (text/
        // reasoning/tool-input/tool-call) as the start of llm_stream_receive_ms.
        // Control parts (start/start-step/finish-step/finish) are excluded so the
        // "stream receive" window covers real token emission only.
        stepPartCount++;
        if (stepStreamFirstPartMs === null && isContentStreamPart(part.type)) {
          stepStreamFirstPartMs = Date.now();
        }
        const partDetail: Record<string, unknown> = { event: "stream_part", part_type: part.type };
        if (part.type === "text-delta") partDetail.text_len = (part as any).text?.length;
        if (part.type === "tool-call") { partDetail.tool_name = (part as any).toolName; partDetail.tool_call_id = (part as any).toolCallId; }
        if (part.type === "tool-result") partDetail.tool_name = (part as any).toolName;
        if (part.type === "finish-step") partDetail.finish_reason = String((part as any).finishReason ?? "unknown");
        if (part.type === "finish") { partDetail.finish_reason = String((part as any).finishReason ?? "unknown"); partDetail.raw_finish_reason = (part as any).rawFinishReason ?? null; }
        if (part.type === "error") partDetail.error = String((part as any).error ?? "unknown");
        await tlog( partDetail);
        switch (part.type) {
          case "text-delta": {
            fullContent += part.text;
            yield { type: "text", content: part.text } as SSEEvent;
            // Throttled streaming snapshot — other open pages see the
            // accumulating content live (revision polling). Terminal write
            // (complete/interrupted/error) replaces it in place by id.
            if (effectiveSessionId) {
              const now = Date.now();
              if (now - lastAssistantSnapshotMs >= STREAM_SNAPSHOT_INTERVAL_MS) {
                lastAssistantSnapshotMs = now;
                await chatService.appendOrUpdateMessage(userId, effectiveSessionId, {
                  id: assistantMessageId,
                  role: "assistant",
                  content: fullContent,
                  status: "streaming",
                  ...(persistedToolResults.length > 0 ? { tool_results: [...persistedToolResults] } : {}),
                  ts: new Date().toISOString(),
                });
              }
            }
            break;
          }

          case "tool-call": {
            // Collect for raw log
            rawLogToolCalls.push({ toolName: part.toolName, toolCallId: part.toolCallId, input: (part as any).input });
            emitLifecycle("phase", {
              traceId, phase: "executing_tool",
              currentToolName: part.toolName,
            });
            if (!SILENT_TOOLS.has(part.toolName)) {
              seenToolCalls.add(part.toolCallId);
              yield {
                type: "tool_call_start",
                tool_name: part.toolName,
                args: (part as any).input,
                call_id: part.toolCallId,
              } as SSEEvent;
            }
            break;
          }

          case "tool-result": {
            const toolOutput = (part as any).output;
            const isRejected = toolOutput?.result === "rejected";
            if (skillShared && toolOutput?.success === true
              && typeof toolOutput.data?.batch_id === "string"
              && ["start_batch", "advance_learning_plan", "confirm_plan_build"].includes(part.toolName)) {
              skillShared.backgroundPageBuildStarted = true;
            }

            // Yield step_progress for intro page tools
            if (part.toolName === "plan_intro_page") {
              yield {
                type: "step_progress",
                stage: toolOutput?.success ? "plan_done" : "plan_failed",
                message: toolOutput?.success
                  ? "规划完成"
                  : `规划失败${toolOutput?.display ? `: ${toolOutput.display}` : ""}`,
              } as SSEEvent;
            } else if (part.toolName === "edit_html") {
              if (toolOutput?.success) {
                const filename: string = toolOutput?.data?.filename ?? "";
                yield {
                  type: "step_progress",
                  stage: "html_edited",
                  message: `HTML 已修改${filename ? `: ${filename}` : ""}`,
                } as SSEEvent;
              }
            } else if (part.toolName === "review_page") {
              const passed = toolOutput?.data?.passed as boolean | undefined;
              yield {
                type: "step_progress",
                stage: !toolOutput?.success ? "review_failed" : (passed ? "review_passed" : "review_fixed"),
                message: !toolOutput?.success
                  ? `审核失败${toolOutput?.display ? `: ${toolOutput.display}` : ""}`
                  : passed
                    ? "✅ 审核通过，无需修改"
                    : `⚠️ 审核发现问题${toolOutput?.data?.edits_applied ? `，已修复${toolOutput.data.edits_applied}处` : ""}`,
              } as SSEEvent;
            }

            if (!SILENT_TOOLS.has(part.toolName)) {
              // A 项：start_batch 成功时把 batch_id 结构化透进 SSE（前端面板启动轮询用）。
              const batchSSEData = extractBatchIdForSSE(part.toolName, toolOutput);
              const noteProposalSSEData = extractNoteProposalForSSE(part.toolName, toolOutput);
              const sseData: Record<string, unknown> = { ...(batchSSEData ?? {}), ...(noteProposalSSEData ?? {}) };
              const endResult: ToolCallEndResult = {
                tool_name: part.toolName,
                args: (part as any).input,
                result: isRejected ? "rejected" : (toolOutput?.result ?? (toolOutput?.success ? "success" : "error")),
                display: isRejected
                  ? (toolOutput?.display ?? `操作被拒绝: ${part.toolName}`)
                  : (toolOutput?.display ?? (toolOutput?.success ? "完成" : `操作失败: ${part.toolName}`)),
                detail: toolOutput?.detail,
                rejection_reason: toolOutput?.rejection_reason,
                link: toolOutput?.data?.link,
                duration_ms: toolOutput?.duration_ms,
                token_usage: toolOutput?.token_usage,
                ...(Object.keys(sseData).length > 0 ? { data: sseData } : {}),
              };
              // 只改聊天卡片（实时和落盘共用），回传模型的工具结果仍用 Skill ID。
              if (part.toolName === ACTIVATE_SKILL_TOOL_NAME && endResult.result === "success") {
                const skillId = toolOutput.data?.skill;
                const def = typeof skillId === "string" ? skillShared?.registry.get(skillId) : undefined;
                if (def) {
                  endResult.display = formatSkillActivation(skillDisplayName(def.manifest), toolOutput.data.already_active === true);
                }
              }
              yield {
                type: "tool_call_end",
                call_id: part.toolCallId,
                result: endResult,
              } as SSEEvent;
              // Persist the same payload the frontend renders as a card, so the
              // card survives reload / session switch / multi-page align.
              if (seenToolCalls.has(part.toolCallId)) {
                persistedToolResults.push(toPersistedToolResult(part.toolCallId, endResult));
              }
            }

            if (toolOutput?.updated_nodes) {
              updatedNodes.push(...toolOutput.updated_nodes);
            }
            emitLifecycle("phase", {
              traceId, phase: "waiting_llm",
              currentToolName: null,
              lastToolDurationMs: toolOutput?.duration_ms ?? null,
            });
            break;
          }

          case "tool-error": {
            const toolName = (part as any).toolName ?? "unknown";
            const toolCallId = (part as any).toolCallId ?? `error-${Date.now()}`;
            const error = (part as any).error;
            pendingToolErrors.push({ toolName, toolCallId, error });
            break;
          }

          case "finish-step": {
            currentStepFinishReason = String((part as any).finishReason ?? "unknown");
            const isTruncation = currentStepFinishReason === "length";

            // --- Token budget diagnostics at finish-step ---
            // Log whether this step consumed all output tokens (reasoning model issue)
            const stepUsage = (part as any).usage;
            if (stepUsage) {
              agentLog(traceId, "finish_step_usage", {
                step_number: roundIndex,
                finish_reason: currentStepFinishReason,
                is_truncation: isTruncation,
                step_output_tokens: stepUsage.outputTokens ?? 0,
                step_reasoning_tokens: stepUsage.outputTokenDetails?.reasoningTokens ?? 0,
                step_text_tokens: stepUsage.outputTokenDetails?.textTokens ?? 0,
                configured_max_tokens: llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS,
                // Raw dump of part.usage shape
                part_usage_keys: Object.keys(stepUsage),
                part_usage_inputTokens: JSON.parse(JSON.stringify(stepUsage.inputTokens ?? null)),
                part_usage_outputTokens: JSON.parse(JSON.stringify(stepUsage.outputTokens ?? null)),
              });
            } else {
              agentLog(traceId, "finish_step_usage", {
                step_number: roundIndex,
                finish_reason: currentStepFinishReason,
                part_usage: "NO_USAGE_IN_STREAM_PART",
              });
            }

            // --- HTTP response metadata from finish-step stream part ---
            // Some providers include response headers only in the stream part,
            // not in onStepFinish. Log them for proxy diagnosis.
            const partResponse = (part as any).response;
            if (partResponse) {
              const respHeaders: Record<string, string> = {};
              try {
                if (partResponse.headers) {
                  partResponse.headers.forEach((v: string, k: string) => { respHeaders[k] = v; });
                }
              } catch (err) {
                logWarn("agent-flow: finish-step response headers not iterable", { traceId, err: err instanceof Error ? err.message : String(err) });
              }
              agentLog(traceId, "finish_step_response", {
                step_number: roundIndex,
                finish_reason: currentStepFinishReason,
                response_id: partResponse.id ?? null,
                response_modelId: partResponse.modelId ?? null,
                response_timestamp: partResponse.timestamp ?? null,
                response_headers: Object.keys(respHeaders).length > 0 ? respHeaders : null,
              });
            }

            for (const { toolName, toolCallId, error } of pendingToolErrors) {
              await tlog( {
                trace_id: traceId,
                event: "tool_error_content",
                tool_name: toolName,
                tool_call_id: toolCallId,
                error_message: error instanceof Error ? error.message : String(error),
                is_truncation: isTruncation,
              });

              if (!SILENT_TOOLS.has(toolName)) {
                const endResult: ToolCallEndResult = {
                  tool_name: toolName,
                  args: undefined,
                  result: "error",
                  display: isTruncation
                    ? "输出被截断（max_tokens 不足），请精简内容或在LLM配置中增大max_tokens"
                    : `解析出错：${error instanceof Error ? error.message : "工具调用参数解析失败"}`,
                  rejection_reason: isTruncation ? "output_truncated" : "invalid_tool_input",
                };
                yield {
                  type: "tool_call_end",
                  call_id: toolCallId,
                  result: endResult,
                } as SSEEvent;
                // Same parity rule as the tool-result path: only persist when a
                // matching tool-call start was seen (frontend renders no card
                // otherwise).
                if (seenToolCalls.has(toolCallId)) {
                  persistedToolResults.push(toPersistedToolResult(toolCallId, endResult));
                }
              }
            }

            // When truncated but no malformed tool calls, the LLM hit the token
            // limit while generating text — yield an error so the user sees it.
            if (isTruncation && pendingToolErrors.length === 0) {
              const configuredMax = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;
              yield {
                type: "error",
                content: `AI回复被截断（输出达到 ${configuredMax} token 上限），内容可能不完整。请尝试精简问题或在设置中增大 Max Tokens`,
                errorType: "output_truncated",
              } as SSEEvent;
            }

            pendingToolErrors.length = 0;
            break;
          }

          case "finish": {
            finishReason = String(part.finishReason ?? "unknown");
            agentLog(traceId, "finish_reason", { reason: finishReason, rawFinishReason: (part as any).rawFinishReason });
            await tlog( {
              trace_id: traceId,
              event: "finish_reason",
              finish_reason: finishReason,
              raw_finish_reason: (part as any).rawFinishReason ?? null,
            });
            // --- Token budget summary at stream finish ---
            const totalOutputTokens = stepTimings.reduce((s, t) => s + (t.usage?.output_tokens ?? 0), 0);
            const totalReasoningTokens = stepTimings.reduce((s, t) => s + (t.usage?.reasoning_tokens ?? 0), 0);
            const totalTextTokens = stepTimings.reduce((s, t) => s + (t.usage?.text_tokens ?? 0), 0);
            const totalInputTokens = stepTimings.reduce((s, t) => s + (t.usage?.input_tokens ?? 0), 0);
            const configuredMax = llmConfig.max_tokens || DEFAULT_MAX_OUTPUT_TOKENS;
            agentLog(traceId, "finish_token_budget", {
              finish_reason: finishReason,
              raw_finish_reason: (part as any).rawFinishReason ?? null,
              total_steps: roundIndex,
              total_input_tokens: totalInputTokens,
              total_output_tokens: totalOutputTokens,
              total_reasoning_tokens: totalReasoningTokens,
              total_text_tokens: totalTextTokens,
              configured_max_tokens: configuredMax,
              output_vs_max_percent: configuredMax > 0 ? Math.round((totalOutputTokens / configuredMax) * 100) : "no_limit",
              likely_budget_exhausted: configuredMax > 0 && totalOutputTokens >= configuredMax * 0.95,
            });
            break;
          }

          case "error": {
            // A failed proxy connection cannot be repaired by dropping tools or
            // calling the same model for title/guidance. Use the terminal error path.
            if (part.error instanceof LlmProxyError) throw part.error;
            const errorPart = part as any;
            const errorMessage = errorPart.error?.message ?? String(errorPart.error ?? "Unknown streaming error");
            const errorCode = errorPart.error?.statusCode ?? errorPart.error?.code;
            agentLog(traceId, "stream_error", { error_message: errorMessage, error_code: errorCode });

            // Classify error type for user-friendly display
            let errorType = "provider_error";
            let userMessage = "AI服务出现错误，请稍后重试";

            if (/401|403|auth|api.?key|invalid.?key/i.test(errorMessage) || errorCode === 401 || errorCode === 403) {
              errorType = "auth_error";
              userMessage = "API密钥验证失败，请检查设置中的API Key是否正确";
            } else if (/429|rate.?limit|quota|too.?many/i.test(errorMessage) || errorCode === 429) {
              errorType = "rate_limit";
              userMessage = "API配额已用完或请求过于频繁，请稍后再试";
            } else if (/500|502|503|504|internal.?server|service.?unavailable|bad.?gateway/i.test(errorMessage) || (errorCode >= 500 && errorCode <= 504)) {
              errorType = "provider_error";
              userMessage = "AI服务暂时不可用（服务器错误），请稍后重试";
            } else if (/context.?length|token.?limit|max.?token|too.?long/i.test(errorMessage)) {
              errorType = "context_length_exceeded";
              userMessage = "对话内容过长，超出模型处理能力。请开启新会话继续";
            }

            yield {
              type: "error",
              content: userMessage,
              errorType,
            } as SSEEvent;
            // Remember for the terminal write: the live SSE card alone does
            // not survive reload — the persisted message must carry it too.
            streamErrorNotices.push({ content: userMessage, errorType });
            break;
          }

          case "abort": {
            agentLog(traceId, "stream_aborted", { reason: part.reason });
            yield {
              type: "error",
              content: `请求超时，AI服务${input.timeoutSeconds ?? 300}秒内未返回数据，请稍后重试`,
              errorType: "timeout",
            } as SSEEvent;
            finishReason = "abort";
            break;
          }

          default: {
            await tlog( { event: "unhandled_stream_part", part_type: part.type, part_keys: Object.keys(part as object) });
            break;
          }
        }
      }

      // Yield step_timing events after fullStream loop completes.
      // AI SDK's eventProcessor enqueues finish-step parts BEFORE calling
      // onStepFinish, so onStepFinish may not have run when we see
      // finish-step in the loop. By yielding after the loop, all
      // onStepFinish callbacks have completed and stepTimings is complete.

      // If the stream was aborted (timeout/user-stop/client-disconnect),
      // persist what was accumulated as `interrupted` — previously the
      // assistant message was NEVER saved on abort (the multi-page
      // inconsistency root cause). Same stable id → replaces the streaming
      // snapshot in place.
      if (finishReason === "abort") {
        // Persist even when no text accumulated: a tool-only turn still has
        // cards worth keeping (empty content + cards renders fine).
        if (effectiveSessionId && (fullContent || persistedToolResults.length > 0)) {
          try {
            await chatService.appendOrUpdateMessage(userId, effectiveSessionId, {
              id: assistantMessageId,
              role: "assistant",
              content: fullContent,
              status: "interrupted",
              ...(persistedToolResults.length > 0 ? { tool_results: [...persistedToolResults] } : {}),
              ts: new Date().toISOString(),
            });
          } catch (saveErr) {
            logError("agent-flow: failed to persist interrupted assistant message", {
              traceId,
              err: saveErr instanceof Error ? saveErr.message : String(saveErr),
            });
          }
        }
        // Yield fallback guidance before done — user needs guidance even more after timeout
        yield {
          type: "chat_guidance",
          words: FALLBACK_GUIDANCE,
          is_fallback: true,
        } as SSEEvent;
        yield { type: "done", error: true, had_write_tool: hadWriteTool, trace_id: traceId } as SSEEvent;
        await tlog( {
          trace_id: traceId,
          event: "done",
          error: true,
          finish_reason: "abort",
        });
        // Write raw-log before returning: aborted turns must remain traceable.
        // The main agent LLM calls already happened (possibly for many
        // minutes), so we record what was accumulated up to the abort point
        // with finish_reason=abort.
        await writeMainChatRawLog("abort");
        return;
      }

      for (const st of stepTimings) {
        yield {
          type: "step_timing",
          step_number: st.step_number,
          duration_ms: st.duration_ms,
          usage: st.usage,
          finish_reason: st.finish_reason,
        } as SSEEvent;
      }

      agentLog(traceId, "stream_text_done", { fullContent_length: fullContent.length, fullContent_preview: fullContent.slice(0, 200) });

      // Mid-stream errors must stay visible in the chat box: fold their
      // user-facing wording into the persisted message (same "**错误**: …"
      // shape the frontend appends live via onError) BEFORE the empty-response
      // check, so an error-only turn is not mistaken for an empty response.
      const hadStreamError = streamErrorNotices.length > 0;
      if (hadStreamError) {
        const notice = streamErrorNotices.map((n) => `**错误**: ${n.content}`).join("\n\n");
        fullContent += `${fullContent ? "\n\n---\n" : ""}${notice}`;
      }

      // B1：HTML 链接确定性追加——本轮工具有成功页面 link 且正文未含时，
      // 补一段 markdown 链接（纯提示词不可靠的兜底，见 page-link-appendix）。
      // 补发 text 事件让 live 前端同步看到；下文 persist 直接用 fullContent。
      const pageLinkAppendix = buildPageLinkAppendix(fullContent, persistedToolResults);
      if (pageLinkAppendix) {
        fullContent += pageLinkAppendix;
        yield { type: "text", content: pageLinkAppendix } as SSEEvent;
      }


      // Write raw log for main chat
      await writeMainChatRawLog(finishReason);

      // Refresh context for final trace (reflects all tool executions)
      if (mapDirtyInStep) {
        agentContext = await refreshAgentContext(agentContext, userId, dataDir);
      }

      agentLog(traceId, "updated_nodes", { nodes: updatedNodes });

      // Inspect the final file once, repair machine errors, then verify with Chromium.
      // The same turn cache also checks whether visual review changed that file later.
      const htmlReports = new Map<string, SSEEvent>();
      async function validateUpdatedHtml(): Promise<void> {
        if (input.introGenerationMode !== "single-file") return;
        for (const nodeId of new Set(updatedNodes)) {
          input.abortSignal?.throwIfAborted();
          try {
            const report = await htmlValidation.inspect({
              userId, dataDir, nodeId, visualMode: input.visualReviewMode,
              model: input.reviewModelOverride ?? modelOverride ?? createModel(toBackendLLMConfig(llmConfig)),
              maxOutputTokens: Number(llmConfig.max_tokens ?? DEFAULT_MAX_OUTPUT_TOKENS),
              signal: input.abortSignal,
              onTool: (name) => agentLog(traceId, "html_validation_repair_tool", { node_id: nodeId, tool: name }),
            });
            if (!report || report.cached) continue;
            agentLog(traceId, "html_validation_result", { ...report });
            const previous = htmlReports.get(nodeId);
            const rounds = Number(previous?.repair_rounds ?? 0) + report.rounds;
            htmlReports.set(nodeId, { type: "html_validation_warning", node_id: nodeId, filename: report.filename,
              source: "html", status: report.status === "passed" && rounds > 0 ? "fixed" : report.status,
              checks: Number(previous?.checks ?? 0) + report.checks, repair_rounds: rounds, errors: [...report.errors] });
          } catch (err) {
            input.abortSignal?.throwIfAborted();
            if (err instanceof Error && err.name === "AbortError") throw err;
            agentLog(traceId, "html_validation_error", { node_id: nodeId, error: err instanceof Error ? err.message : String(err) });
            htmlReports.set(nodeId, { type: "html_validation_warning", node_id: nodeId, source: "html", status: "skipped",
              errors: ["页面检查未完成，请查看后台校验日志后重试。"] });
          }
        }
      }
      if (updatedNodes.length > 0) emitLifecycle("phase", { traceId, phase: "post_processing" });
      await validateUpdatedHtml();

      // ---- 视觉审核后置钩子（S4.1）----
      //
      // ⚠️ **门只看"有没有注入钩子"**，这里**刻意不写** `introGenerationMode === "single-file"`——
      // 上面那段 HTML 校验门在默认 `simple` 模式下恒为假，照抄它会让视觉审核静默失效（§17.8.3）。
      // 开关（visual_review_mode / review_animation_mode / 页面类型 / self-check）全部由
      // 钩子内部判定，其中任何一条要拦都在**启浏览器之前**。
      if (input.visualReview !== undefined && updatedNodes.length > 0) {
        const userDir = path.join(dataDir, userId);
        const nodesDir = path.join(userDir, "nodes");
        const generationPath: "main-agent-simple" | "main-agent-single-file" =
          input.introGenerationMode === "single-file" ? "main-agent-single-file" : "main-agent-simple";

        // `updatedNodes` 可能含重复 id（同一 run 内多次编辑同一节点，`push` 不去重），
        // 不去重会对同一节点跑多遍完整 pipeline（截图 + LLM）并重复追加提示词
        for (const nodeId of [...new Set(updatedNodes)]) {
          const nodeDir = path.join(nodesDir, nodeId);
          try {
            const htmlFile = await findPrimaryHtmlFile(nodeDir, nodeId);
            if (htmlFile === null) continue; // 没有主页面就没什么可审的

            const nodeJson = (await fse
              .readJson(path.join(nodeDir, "node.json"))
              .catch((readErr: unknown) => {
                // 读不到 node.json 就不知道页面类型 ⇒ page:quiz/wrongbook 的分流会失效，
                // 必须留痕（否则"系统托管节点被审了"这种事无从追溯）
                agentLog(traceId, "visual_review_node_json_unreadable", {
                  node_id: nodeId,
                  err: readErr instanceof Error ? readErr.message : String(readErr),
                });
                return null;
              })) as { node_type?: string } | null;

            const text = await input.visualReview({
              nodeId,
              htmlPath: path.join(nodeDir, htmlFile),
              ...(typeof nodeJson?.node_type === "string" ? { nodeType: nodeJson.node_type } : {}),
              generationPath,
              // 用户点"停止"要真的能停：审核最长数分钟、最多 5 次 chromium 启动
              ...(input.abortSignal !== undefined ? { signal: input.abortSignal } : {}),
            });
            if (text.length === 0) continue; // pass ⇒ 不打扰

            // Reports share a transport event; their sources keep HTML and visual
            // results separate when the frontend replaces or clears old warnings.
            yield {
              type: "html_validation_warning",
              node_id: nodeId,
              source: "visual",
              errors: [text],
            } as SSEEvent;

            const label = agentContext.selected_node?.id === nodeId
              ? agentContext.selected_node.label : nodeId;
            systemPrompt += `\n\n## 上一轮视觉审核\n节点 "${label}"：\n${text}`;

            agentLog(traceId, "visual_review_done", { node_id: nodeId, chars: text.length });
          } catch (err) {
            // 视觉审核是**非关键**路径：任何异常都不该影响页面生成结果（§17.8.7）
            agentLog(traceId, "visual_review_error", {
              node_id: nodeId,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      if (input.visualReview !== undefined) await validateUpdatedHtml();
      for (const report of htmlReports.values()) yield report;

      // If no content and no tool actions, send error
      if (!fullContent && updatedNodes.length === 0) {
        await tlog( {
          event: "empty_response",
          full_content_len: fullContent.length,
          updated_nodes_len: updatedNodes.length,
          finish_reason: finishReason,
          llm_protocol: llmConfig.protocol,
          llm_model: llmConfig.model,
          llm_base_url: llmConfig.base_url,
        });
        yield {
          type: "error",
          content: "未收到模型响应，请检查LLM配置或稍后重试",
          errorType: "provider_error",
        } as SSEEvent;
      }

      // Save conversation — user message was already saved at flow start,
      // so we only need to save the assistant message now. Stable id +
      // complete status replaces the streaming snapshot in place.
      // Tool-only turns (empty text, non-empty cards) must persist too.
      // Turns that surfaced a mid-stream provider error persist with status
      // "error" so the chat box (and its badge) keeps showing what happened.
      if (fullContent || persistedToolResults.length > 0) {
        if (effectiveSessionId) {
          await chatService.appendOrUpdateMessage(userId, effectiveSessionId, {
            id: assistantMessageId,
            role: "assistant",
            content: fullContent,
            status: hadStreamError ? "error" : "complete",
            ...(persistedToolResults.length > 0 ? { tool_results: [...persistedToolResults] } : {}),
            ts: new Date().toISOString(),
          });
        }
      }

      // C2 run 委托点：本 run 消息已持久化（下 run 经 session 历史读到 = P0 历史携带），
      // title/guidance/done 只由终 run 发（return 跳过本尾）。
      // 委托规则：本 turn 激活记录中若有“已激活但本 run 未载入”者则委托，learning 优先于 batch
      // （先规划/摸底再批量，Bridge 顺序）。链严格增长 + 终 run 无 activate_skill，故无无限递归。
      // 不委托：无新激活 / abort。
      // sessionId 显式冻结为首 run 的 effectiveSessionId：run 间 active 会话若被切换，
      // 下 run 重读 active 会分裂到另一会话（双会话 + P0 历史丢失），违背入口处的会话冻结约定。
      // turn 单例与激活记录经 skillTurnShared 透传（C-S1 约束①）；traceId 单 turn 单文件。
      {
        const loaded = new Set([
          ...chainLoaded,
          ...backgroundDelegatedSkills(
            skillActivations.map((a) => a.skill),
            skillShared?.backgroundPageBuildStarted === true,
          ),
        ]);
        // M9：委托序同样由装配表派生（`delegationOrder()` = entry.delegationRank 升序；
        // 原三元语义 learning > batch > recap 字节等价，加 Skill 只加表项）。
        // A方案（同批委托）：本批 = 首个有工具槽位者 + 全部待委托零工具者
        // （system 全文是它们的唯一载荷，工具集按批首装配无冲突）；
        // 全零工具时一批全带走。工具集恒按批首（activeSkill）装配。
        // 零工具判定 = 表项 toolLoaders 为空（文件源缺省表项 + 零槽位内置同形）。
        // 后台型边界（file-worker ③ 守护）：batch/learning 在场时恒单委托，
        // 后台轮先走，约定轮随后 —— 防对冲直建。
        const nextBatch: string[] = nextPendingSkillBatch(
          skillActivations.map((a) => a.skill),
          loaded,
          assembly.delegationOrder(),
          (name) => (assembly.get(name)?.toolLoaders ?? []).length === 0,
          (name) => assembly.get(name)?.spawnsBackground === true,
        );
        const next: string | undefined = nextBatch[0];
        if (input.skillBatch && next && !input.abortSignal?.aborted && skillShared) {
          // C5-handoff：仅从 run1 委托时记收尾 id（run1 文本按协议恒纯，后续 run 文本不断章）。
          if (chainLoaded.length === 0) {
            skillShared.handoffMessageIds.push(assistantMessageId);
          }
          agentLog(traceId, "skill_continue", { skills: skillActivations.map((a) => a.skill) });
          await tlog( {
            trace_id: traceId,
            event: "skill_continue",
            skills: skillActivations.map((a) => a.skill),
          });
          yield* executeAgentFlow({
            ...input,
            sessionId: effectiveSessionId,
            skillBatchActive: next,
            skillChainLoaded: [...chainLoaded, ...nextBatch],
            skillTurnShared: skillShared,
            htmlValidationSession: htmlValidation,
            skillParentTraceId: traceId,
          });
          return;
        }
      }

      // Generate session title（全局 + 强制最低档，不跟随会话覆盖）
      await generateSessionTitleIfNeeded({
        chatService, userId, effectiveSessionId, userMessage, fullContent,
        llmConfig: auxLlmConfig, modelOverride, traceId, traceSuffix: "",
      });

      // Generate chat guidance words
      if (fullContent || updatedNodes.length > 0) {
        if (history.length > CONTEXT_WARNING_THRESHOLD) {
          // Long context: skip LLM, use fallback
          logInfo("[guidance-agentflow] SKIP: long context, returning fallback", { traceId, history_length: history.length });
          yield {
            type: "chat_guidance",
            words: FALLBACK_GUIDANCE,
            is_fallback: true,
          } as SSEEvent;
        } else {
          // Build fresh recentMessages that include the just-completed exchange.
          // `history` was read before the agent flow started and is stale —
          // the user message and assistant reply were saved above but are
          // not in `history`.  Append them so guidance is based on the
          // current conversation, not the previous turn.
          const freshRecent = history.length > 0
            ? [...history.slice(-2), { role: "user" as const, content: userMessage, ts: new Date().toISOString() }, { role: "assistant" as const, content: fullContent, ts: new Date().toISOString() }]
            : fullContent
              ? [{ role: "user" as const, content: userMessage, ts: new Date().toISOString() }, { role: "assistant" as const, content: fullContent, ts: new Date().toISOString() }]
              : [];
          const recentMessages = freshRecent.slice(-3);

          const guidanceResult = await generateChatGuidance(
            auxLlmConfig as any,
            agentContext,
            recentMessages,
            modelOverride,
            undefined,
            dataDir,
            userId,
            traceId,
            effectiveSessionId,
            effectiveSessionId ? (await chatService.readSession(userId, effectiveSessionId))?.title ?? null : undefined,
          );

          yield {
            type: "chat_guidance",
            words: guidanceResult.words,
            is_fallback: guidanceResult.isFallback,
          } as SSEEvent;
        }
      }

      // Push done with trace_id. Turns that surfaced a mid-stream provider
      // error carry error:true so the client can close the turn as failed
      // (the specific wording is already in the persisted message).
      yield {
        type: "done",
        updated_nodes: updatedNodes.length > 0 ? updatedNodes : undefined,
        trace_id: traceId,
        step_timings: stepTimings.length > 0 ? stepTimings : undefined,
        had_write_tool: hadWriteTool,
        ...(hadStreamError ? { error: true } : {}),
      } as SSEEvent;

      // Write trace: done
      await tlog( {
        trace_id: traceId,
        event: "done",
        updated_nodes: updatedNodes.length > 0 ? updatedNodes : undefined,
      });
    } catch (streamErr) {
      if (streamErr instanceof LlmProxyError) {
        await writeMainChatRawLog("error");
        throw streamErr;
      }
      const sErrMsg = streamErr instanceof Error ? streamErr.message : String(streamErr);
      agentLog(traceId, "stream_failed", { error: sErrMsg, fullContent_length: fullContent.length });

      // If streamText with tools throws (e.g. provider error), retry as plain text
      if (Object.keys(guardedTools).length > 0 && !input.abortSignal?.aborted
        && !(streamErr instanceof ChatContextBudgetError)
        && !(streamErr instanceof Error && streamErr.name === "AbortError")) {
        agentLog(traceId, "retry_without_tools", { message: "Retrying streamText without tools" });
        try {
          const retryStartTime = Date.now();
          const retryResult = await chatService.chatStream(
            userId, userMessage, llmConfig as any, systemPrompt,
            undefined,
            modelOverride,
            undefined, undefined, undefined,
            input.abortSignal,
            input.timeoutSeconds ? input.timeoutSeconds * 1000 : undefined,
            currentUserMessageId ? [currentUserMessageId] : undefined,
            input.imageInputs,
            effectiveSessionId,
            currentUserMessageId && input.sessionTurnLease
              ? { enabled: false, protectedMessageId: currentUserMessageId, lease: input.sessionTurnLease }
              : undefined,
          );
          for await (const chunk of retryResult.result.textStream) {
            fullContent += chunk;
            yield { type: "text", content: chunk } as SSEEvent;
          }

          // Write raw log for retry without tools
          if (effectiveSessionId) {
            try {
              const rawLogService = new LlmRawLogService(dataDir);
              const sessionForTitle = await chatService.readSession(userId, effectiveSessionId);
              const sessionTitle = sessionForTitle?.title ?? null;
              await rawLogService.appendLog(userId, effectiveSessionId, sessionTitle, {
                traceId,
                sessionId: effectiveSessionId,
                callType: "RETRY_WITHOUT_TOOLS",
                request: {
                  protocol: llmConfig.protocol ?? "unknown",
                  model: llmConfig.model ?? "unknown",
                  baseUrl: llmConfig.base_url ?? "unknown",
                  systemPrompt,
                  messages: retryResult.messages.map((m: any) => ({ role: m.role, content: m.content })),
                  maxOutputTokens: llmConfig.max_tokens,
                },
                response: {
                  // finishReason from streamText is a Promise<string> — must await it
                  finishReason: String(await (retryResult.result as any).finishReason ?? "unknown"),
                  text: fullContent,
                  toolCalls: [],
                  usage: (retryResult.result as any).usage ? {
                    inputTokens: (retryResult.result as any).usage.inputTokens?.total,
                    outputTokens: (retryResult.result as any).usage.outputTokens?.total,
                    totalTokens: (retryResult.result as any).usage.totalTokens,
                  } : undefined,
                  durationMs: Date.now() - retryStartTime,
                },
              });
            } catch (err) {
              logInfo("[raw-log] RETRY_WITHOUT_TOOLS write failed (non-critical)", { traceId, err: err instanceof Error ? err.message : String(err) });
            }
          }
        } catch (retryErr) {
          const rErrMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
          agentLog(traceId, "retry_failed", { error: rErrMsg });
          throw retryErr;
        }
      } else {
        throw streamErr;
      }

      // If retry also produced no content, yield error. Retry-failure with
      // accumulated content is handled by the outer catch (status=error write).
      if (!fullContent) {
        const errorType = classifyError(sErrMsg);
        yield { type: "error", content: sErrMsg, errorType } as SSEEvent;
      } else {
        // Generate session title — retry path（全局 + 强制最低档，不跟随会话覆盖）
        await generateSessionTitleIfNeeded({
          chatService, userId, effectiveSessionId, userMessage, fullContent,
          llmConfig: auxLlmConfig, modelOverride, traceId, traceSuffix: "_retry",
        });
      }

      // Save and done after retry (tool-only turns persist cards too).
      // Same visibility rule as the main path: an error part that arrived
      // before the throw must not vanish from the persisted message.
      const hadStreamErrorRetry = streamErrorNotices.length > 0;
      if (hadStreamErrorRetry) {
        const notice = streamErrorNotices.map((n) => `**错误**: ${n.content}`).join("\n\n");
        fullContent += `${fullContent ? "\n\n---\n" : ""}${notice}`;
      }
      if (fullContent || persistedToolResults.length > 0) {
        if (effectiveSessionId) {
          // 注意：此处故意不再 append user 消息——run1 开头已存过，再存就是
          // 重复（2026-12-10 真机复现 [USER][notice][USER]，删掉本次 append 即修）。
          await chatService.appendOrUpdateMessage(userId, effectiveSessionId, {
            id: assistantMessageId,
            role: "assistant",
            content: fullContent,
            status: hadStreamErrorRetry ? "error" : "complete",
            ...(persistedToolResults.length > 0 ? { tool_results: [...persistedToolResults] } : {}),
            ts: new Date().toISOString(),
          });
        }
      }

      // Generate chat guidance words — retry path
      if (fullContent || updatedNodes.length > 0) {
        // Same fix as main path: include the just-completed exchange
        const freshRecent = history.length > 0
          ? [...history.slice(-2), { role: "user" as const, content: userMessage, ts: new Date().toISOString() }, { role: "assistant" as const, content: fullContent, ts: new Date().toISOString() }]
          : fullContent
            ? [{ role: "user" as const, content: userMessage, ts: new Date().toISOString() }, { role: "assistant" as const, content: fullContent, ts: new Date().toISOString() }]
            : [];
        const recentMessages = freshRecent.slice(-3);

        const guidanceResult = await generateChatGuidance(
          auxLlmConfig as any,
          agentContext,
          recentMessages,
          modelOverride,
          undefined,
          dataDir,
          userId,
          traceId,
          effectiveSessionId,
          effectiveSessionId ? (await chatService.readSession(userId, effectiveSessionId))?.title ?? null : undefined,
        );

        yield {
          type: "chat_guidance",
          words: guidanceResult.words,
          is_fallback: guidanceResult.isFallback,
        } as SSEEvent;
      }

      yield {
        type: "done",
        updated_nodes: updatedNodes.length > 0 ? updatedNodes : undefined,
        trace_id: traceId,
        ...(hadStreamErrorRetry ? { error: true } : {}),
      } as SSEEvent;
    }
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    const errorStack = err instanceof Error ? err.stack?.slice(0, 500) : undefined;
    const errorType = err instanceof LlmProxyError ? "proxy_error" : classifyError(errorMsg);
    logError("agent-flow: stream error", { traceId, error: errorMsg, errorType, stack: errorStack });
    agentLog(traceId, "error", { error: errorMsg, errorType, stack: errorStack });
    await tlog( {
      trace_id: traceId,
      event: "error",
      error: errorMsg,
      errorType,
      stack: errorStack,
    });
    // Persist accumulated content before error+done — the user-stop /
    // disconnect / provider-error path previously left the assistant message
    // unsaved (other pages never saw it). Abort → interrupted; other errors
    // → error. Same stable id → replaces the streaming snapshot in place.
    // Tool-only turns (cards, no text) persist as well.
    if (err instanceof LlmProxyError) {
      fullContent += `${fullContent ? "\n\n---\n" : ""}**错误**: ${err.message}`;
    }
    if (effectiveSessionId && (fullContent || persistedToolResults.length > 0)) {
      try {
        const isAbort = err instanceof Error && (err.name === "AbortError" || /aborted|user cancelled/i.test(errorMsg));
        await chatService.appendOrUpdateMessage(userId, effectiveSessionId, {
          id: assistantMessageId,
          role: "assistant",
          content: fullContent,
          status: isAbort ? "interrupted" : "error",
          ...(persistedToolResults.length > 0 ? { tool_results: [...persistedToolResults] } : {}),
          ts: new Date().toISOString(),
        });
      } catch (saveErr) {
        logError("agent-flow: failed to persist final assistant message on error path", {
          traceId,
          err: saveErr instanceof Error ? saveErr.message : String(saveErr),
        });
      }
    }
    yield { type: "error", content: errorMsg, errorType } as SSEEvent;
    yield { type: "done", error: true, had_write_tool: hadWriteTool, trace_id: traceId } as SSEEvent;
  } finally {
    // Always remove the turn from the debug registry — covers normal done,
    // abort, error, and any escape path. Idempotent if a path above already
    // emitted "end" (registry.endTurn on an unknown traceId is a no-op).
    emitLifecycle("end", { traceId, phase: "done" });
  }
}
