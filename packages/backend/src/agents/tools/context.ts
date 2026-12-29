/**
 * Shared context interface for all agent tool execute closures.
 *
 * Every `makeXxxTools(ctx)` function receives this object instead of
 * capturing individual parameters from `createAgentTools`'s scope.
 * This keeps tool definitions decoupled from the assembler's signature.
 */

import { randomUUID } from "node:crypto";
import type { MapService } from "../../services/map-service.js";
import type { ProfileService } from "../../services/profile-service.js";
import type { LearningPlanService } from "../../services/learning-plan-service.js";
import type { GitStateService } from "../../services/git-state-service.js";
import type { PrebuildRunner } from "../../services/learning-prebuild-service.js";
import type { SkillsService } from "../../services/skills-service.js";
import type { TraceSpanContext } from "../trace.js";
import type { NoteChatTarget, SkillSnapshot } from "@knowledge-world/shared";
import type { NoteService } from "../../services/notes/note-service.js";

/** Raw-log metadata forwarded from the chat route. */
export interface RawLogMeta {
  sessionId: string;
  sessionTitle: string | null | undefined;
  traceId?: string;
}

export interface NoteRange {
  readonly id: string;
  readonly from: number;
  readonly to: number;
  readonly role: "selection" | "document";
}

/** Per-turn read registry. Ranges only ever come from read_note, never from model-supplied offsets. */
export interface NoteTurnReadState {
  nodeId: string | null;
  noteUid: string | null;
  label: string | null;
  baseRevision: string | null;
  markdown: string | null;
  ranges: Map<string, NoteRange>;
  coverage: Array<{ from: number; to: number }>;
  fullRead: boolean;
  /** Latest revision produced by this turn's own direct edits (allows re-reading). */
  editedRevision: string | null;
  /** After an edit the original user selection offsets no longer point at the same text. */
  selectionStale: boolean;
  /** 本轮用户通过 AskUser 明确确认过“整篇重写并覆盖当前笔记”（服务端根据用户实际回答置位）。 */
  rewriteApprovedByUser: boolean;
}

export interface NoteToolWiring {
  readonly service: NoteService;
  /** 本轮绑定的笔记目标；普通聊天（没有打开笔记）时为 null，仍可由 agent 自选父节点新建笔记。 */
  readonly target: NoteChatTarget | null;
  /** 本轮请求号：用于新建笔记的 source 关联；无 noteTarget 时由服务端生成。 */
  readonly requestId: string;
  readonly sessionId?: string | null;
  /** User-provided chat images of the current turn; the only allowed attachment references. */
  readonly chatImages?: readonly import("@knowledge-world/shared").ChatImage[];
  readonly readState: NoteTurnReadState;
}

export function createNoteTurnReadState(): NoteTurnReadState {
  return {
    nodeId: null,
    noteUid: null,
    label: null,
    baseRevision: null,
    markdown: null,
    ranges: new Map(),
    coverage: [],
    fullRead: false,
    editedRevision: null,
    selectionStale: false,
    rewriteApprovedByUser: false,
  };
}

export function createNoteToolWiring(
  service: NoteService,
  target: NoteChatTarget | null,
  sessionId?: string | null,
  chatImages?: readonly import("@knowledge-world/shared").ChatImage[],
  requestId: string = target?.requestId ?? randomUUID(),
): NoteToolWiring {
  return {
    service,
    target,
    requestId,
    ...(sessionId ? { sessionId } : {}),
    ...(chatImages && chatImages.length > 0 ? { chatImages } : {}),
    readState: createNoteTurnReadState(),
  };
}

/** Aggregated context object consumed by every tool-group factory. */
export interface ToolContext {
  userId: string;
  dataDir: string;
  mapService: MapService;

  /** ProfileService（与 mapService 同实例共享）——触发点：#1 考试 / #3 状态 / #4 节点变更后 reconcile。 */
  profileService?: ProfileService;

  /** LearningPlanService（与 mapService 同实例共享）——learning-tools 计划读写。 */
  learningPlanService?: LearningPlanService;

  /**
   * GitStateService —— 自检修复工具的修前快照用（L3）。
   * 可选注入；缺席时修复工具走“无快照”降级并在回执中声明，由确认环节定夺。
   * 类型 import（擦除），不引入运行时层间依赖。
   */
  gitStateService?: GitStateService;

  /**
   * SkillsService —— skill-authoring 槽位（用户 Skill 的 list/read/save）用。
   *
   * 走 DI 而不是让工具模块自己 import：`skills-service.ts` 需要 `assembly-table.ts` 的
   * `BUILTIN_SKILL_ENTRIES`，而装配表 → tool-slots → 工具实现；工具实现若静态 import 服务层，
   * 就形成 `assembly-table → tool-slots → tools → skills-service → assembly-table` 的**模块求值环**
   * ——从 tool-slots 入口进时 `SKILL_TOOL_SLOTS` 尚在 TDZ，装配表读它会直接 ReferenceError
   * （同 assembly-table.ts:260-267 记录的那类 TDZ 事故）。类型 import 会被擦除，故本字段是安全的注入点。
   */
  skillsService?: SkillsService;

  /** 技能属于数据空间共享设置；V1 时与地图目录键不同（= "settings"）。 */
  skillsUserId?: string;

  /** Override model for learning tools（decompose/probe/assess，测试注入用）。 */
  learningModelOverride?: unknown;

  /** LLM connection config (may be undefined for tools that don't need LLM). */
  llmConfig?: Record<string, unknown>;

  /** Intro-page generation mode. */
  introGenerationMode?: "simple" | "single-file";

  /** Override model for intro-page planning / viz generation. */
  introModelOverride?: unknown;

  /** Override model for quiz evaluation. */
  quizEvalModelOverride?: unknown;

  /** Override model for review_page sub-agent. */
  reviewModelOverride?: unknown;

  /** 页面审核 mode: off / auto / always（P2：三档全注册，off 门禁在 description）。 */
  reviewAnimationMode?: "off" | "auto" | "always";

  /**
   * 本 turn 生效的可视化风格（agent-flow 由用户消息意图 + 全局设置算出，
   * 见 html-authoring/variants.ts 的 resolveEffectivePageStyle）。
   * plan_intro_page 据此条件化规划提示词；缺省 undefined 按 diagram 处理。
   */
  pageGenerationStyle?: "diagram" | "animation" | "auto";

  /** auto 模式下难以判断时的偏向（= 全局设置，缺省 diagram）。显式模式下忽略。 */
  pageGenerationStyleFallback?: "diagram" | "animation";

  /** Raw-log metadata (may be undefined). */
  rawLog?: RawLogMeta;

  /** AbortSignal for the current chat turn. */
  abortSignal?: AbortSignal;

  /** 用户当前选中的节点 id（可空）。probe 摸底卷等自动建页逻辑用它推断学科归属。 */
  selectedNodeId?: string | null;

  /** 预构建后台执行器（测试注入桩；生产空走默认 resumeFrom 后台跑）。 */
  prebuildRunner?: PrebuildRunner;

  /** M7-T1：本 turn 会话 id（agent-flow 透传 effectiveSessionId）。
   *  explore/review 工具用它填子 agent header 的 session_id/parent_agent_id。缺省未知。 */
  sessionId?: string | null;

  /**
   * M7-T0：本 turn 的根 span（agent-flow 构造）。explore/review 类工具用它
   * 给派发的子 agent 建 childSpan，子 agent 行落盘即带 parent_span_id（非孤儿）。
   * 缺省（旧调用/单测）即老行为：子 agent 自建 rootSpan。
   */
  parentTraceCtx?: TraceSpanContext;

  /**
   * S9 B1 快照 thunk（agent-flow 经 wiring 注入）。start_batch / confirm_plan_build /
   * advance(prebuild) 在 execute 时调用它冻结快照（读调用时刻的 live 激活集）。
   * 缺席 ⇒ 不带快照（老调用/单测/直接调 starter 的路径，下游 fail-open）。
   */
  getSkillSnapshot?: () => SkillSnapshot;

  /** S16：草稿审核用模型覆写（mock 注入；缺席 ⇒ save 工具按 ctx.llmConfig 自建）。 */
  skillReviewModelOverride?: unknown;

  /**
   * P0-1 observation 门：turn 级观察存储（run 间递归复用，与 skillTurnShared
   * 同模式；缺席 ⇒ 门只走进程兜底，单测/旧调用 fail-open 可测）。
   * 由 agent-flow 经 AgentFlowInput 透传，createAgentTools 原样搬入。
   */
  htmlObservationTurnStore?: import("../html-observation.js").HtmlObservationStore;

  /** Per-turn node observation store (domain mode strict; design §3.2). */
  nodeObservationTurnStore?: import("../../services/map/observation-tokens.js").NodeObservationStore;

  /** Note tools are only available when this chat turn carries a note target. */
  noteTools?: NoteToolWiring;
}
