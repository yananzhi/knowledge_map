/**
 * types.ts — 通用 SubAgentRunner 框架的核心类型定义（S1）。
 *
 * 长程任务编排要把现有硬编码子 agent（explore / review-animation）收编进通用
 * 框架，并新增 page-gen / animation-gen。本文件定义框架的类型契约：
 * - SubAgentType：注册表 key
 * - SubAgentSpec：每类型的规格（prompt 构造、工具集构造、步数上限、嵌套/thinking/只读开关）
 * - SubAgentCtx / SubAgentRunInput / SubAgentRunResult：运行输入输出
 *
 * S1 只定义类型，runSubAgent 在 registry.ts 是空壳（S2 实现真实循环）。
 * 现有 explore-html-agent / review-animation-agent 的 Input/Result 是这些通用
 * 类型的设计基准（共性字段 userId/dataDir/nodeId/model/... 对齐）。
 *
 * 与总设计文档的偏差（已对齐现状）：
 * - model: LanguageModelV3（非 ResolvedLLMConfig——项目中不存在该类型，现有子
 *   agent 都用已解析的模型实例，调用方先 createModel() 再传入）
 * - buildTools 是函数（非 tools: AgentToolDef[]）——子 agent 工具是 AI SDK 原生
 *   CoreTool（aiTool 返回），且 shared-html-tools 需 getBodyContent 闭包
 * - SubTaskSpec 字段内联进 SubAgentRunInput，S5 TaskBatch 再统一该类型
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { tool as aiTool, ToolSet } from "ai";
import type { TraceSpanContext } from "../trace.js";
import type { SubagentBreakdown } from "../../services/debug/turn-registry.js";
import type { RawLogMeta } from "../tools/context.js";
import type { CallType } from "../../services/llm/llm-raw-log-service.js";

/** AI SDK 原生 tool 类型（aiTool() 返回）。子 agent 工具集元素类型。
 *  注：buildTools 返回类型用更宽松的 ToolSet（Tool 联合），兼容任意泛型参数。 */
export type SubAgentTool = ReturnType<typeof aiTool>;

/** 子 agent 类型枚举（注册表 key）。P2 新增 "generic"：Skill 驱动的通用子 Agent
 *  （system/工具/步数全由 inputs.constraints 参数化，首个用户是 review-v2 审核）。 */
export type SubAgentType = "page-gen" | "animation-gen" | "review" | "explore" | "generic";

/** 子 agent 运行时上下文（环境 + 父 trace） */
export interface SubAgentCtx {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId?: string;
  /** 父 span 上下文，子 agent 用 childSpan(parentTraceCtx) 建子 span 写嵌套 trace（S2 接入） */
  readonly parentTraceCtx?: TraceSpanContext;
  /** M7-T1：祖先会话 id（agent 文件 header session_id 用；未知聚合期爬链补） */
  readonly sessionId?: string | null;
  /** M7-T1：派发者 agentId（agent 文件 header parent_agent_id 用；未知为 null） */
  readonly parentAgentId?: string | null;
}

/**
 * S10：system prompt 附加输入（runner 组装，spec 可选消费）。
 * skillSnapshot 按 input.batchId 读 batch 记录得到（无 batchId/老批次/读失败 ⇒ 缺席）。
 * S13：extraActivated 为 runner 跑 B2 分类后解析出的补激活全文（仅 wantsClassifier 的 spec 有）。
 */
export interface SubAgentSystemExtras {
  readonly skillSnapshot?: import("@knowledge-world/shared").SkillSnapshot;
  readonly extraActivated?: ReadonlyArray<import("../skills/skill-snapshot.js").DownstreamSkillExtra>;
}

/**
 * S13：父级激活集合（dispatch_child 透传）。子按它组装（常驻+继承），再跑自己的 B2。
 * 缺席 ⇒ 子回落读 batch 快照（顶层任务、老批次行为）。
 */
export interface SubAgentParentSkills {
  readonly always: string;
  readonly inherited: ReadonlyArray<{ readonly name: string; readonly instructions: string }>;
}

/** 子 agent 规格定义（注册表里每类型的配置） */
export interface SubAgentSpec {
  readonly type: SubAgentType;
  /** 构建 system prompt（可读 input 字段如 reviewType/thoroughness，经 inputs.constraints 传） */
  readonly buildSystemPrompt: (input: SubAgentRunInput, extras?: SubAgentSystemExtras) => string;
  /**
   * S13：runner 为本 spec 跑 B2 分类（page-gen / animation-gen 为 true）。
   * 分类输入=任务描述+验收标准+快照 manifest+已继承免判；输入 model 为 input.model。
   */
  readonly wantsClassifier?: boolean;
  /** 构建用户 prompt（可选）。不提供则 runner 用通用 buildUserPrompt（description +
   *  acceptanceCriteria + inputs.constraints）。explore/review 等有自定义 prompt 拼法
   *  （含 HTML总行数/探索深度等 spec 专属信息）的子 agent 用此字段保留原 prompt 文本。 */
  readonly buildUserPrompt?: (input: SubAgentRunInput) => string;
  /** 构建工具集（函数而非静态数组——shared-html-tools 需 getBodyContent 闭包）。
   *  返回 AI SDK 原生 ToolSet（aiTool 返回的 tool map），直接传给 streamText。
   *  用 ToolSet（而非 Record<string, SubAgentTool>）以兼容任意泛型参数的 tool。
   *  S13：runner 把同一份 extras 也传进来（page-gen 据此给 dispatch_child 闭包父集合）。 */
  readonly buildTools: (input: SubAgentRunInput, extras?: SubAgentSystemExtras) => ToolSet;
  /** 步数上限（数字或按 input 动态算，对齐 explore 3/6/10、review 10/10/18 模式） */
  readonly maxSteps: number | ((input: SubAgentRunInput) => number);
  /** 是否允许 dispatch_child（嵌套），默认 false。S9 嵌套用 */
  readonly allowNesting: boolean;
  /** thinking 控制：disabled 省 token / enabled 推理任务用 */
  readonly thinkingMode?: "disabled" | "enabled";
  /** 是否只读（explore=true，不写文件系统） */
  readonly readOnly?: boolean;
  /** 预留：S2 不实现逻辑，后续步套轻量 limiter 时用（不套 wrapTool） */
  readonly maxToolCalls?: number | ((input: SubAgentRunInput) => number);
  readonly loopBreakerConfig?: { readonly consecutive?: number; readonly identical?: number };
  /** 自定义结果解析（review 用来产 passed/editsApplied，塞进 report/artifacts）。
   *  不提供则用 defaultResultParser（finishReason 判 status） */
  readonly resultParser?: (r: {
    readonly text: string;
    readonly usage: unknown;
    readonly finishReason: string;
    readonly rawLogToolCalls: ReadonlyArray<{
      readonly toolName: string;
      readonly toolCallId: string;
      readonly input: unknown;
    }>;
    readonly input: SubAgentRunInput;
    readonly spec: SubAgentSpec;
    readonly stepCount: number;
    readonly durationMs: number;
  }) => SubAgentRunResult;
  /** raw-log callType，默认按 type 映射（review→SUBAGENT_REVIEW 等） */
  readonly callType?: CallType;
  /** onTiming 的 toolName，默认 `subagent_${type}` */
  readonly toolNameForTiming?: string;
  /**
   * 由 spec 自行装配 runtime（方向 A：dispatch_child 按 spec 类型装配）。
   *
   * 为什么需要：`dispatch_child` 直调 runSubAgent **跳过薄壳**，而薄壳才是填
   * runtime 的地方。多数 spec 能从 `inputs` 自举（page-gen 回落默认、
   * review/animation-gen 从 nodeId+filename 拼路径）；但像 explore 的
   * `bodyContent`（预读的大段正文）**推不出来**，必须真去读盘。
   *
   * 契约：返回 null 表示"本 spec 无需 runtime 装配"（走自举）；返回对象则被
   * 放进 `SubAgentRunInput.runtime`；抛错表示派发前置校验失败（dispatch_child
   * 会把它转成给父 LLM 的可读提示，**不建必死节点**）。
   *
   * 注意死锁红线：本函数只允许读盘/纯计算，**不得发起 LLM 调用**
   * （父 agent 在 dispatch_child await 期间不调 LLM，execute 内新增 LLM 调用会死锁）。
   */
  readonly buildRuntime?: (input: {
    readonly inputs: {
      readonly nodeId?: string;
      readonly parentId?: string;
      readonly filename?: string;
      readonly constraints?: Readonly<Record<string, unknown>>;
    };
    readonly ctx: SubAgentCtx;
  }) => Promise<Readonly<Record<string, unknown>> | null>;
}

/** 子 agent 运行输入（Orchestrator / 父 agent 派活时构造） */
export interface SubAgentRunInput {
  readonly taskId: string;
  readonly type: SubAgentType;
  /** 任务描述（给子 agent 的核心指令，对应 explore.task / review.problem） */
  readonly description: string;
  /** 验收标准（可选，page-gen/review 用） */
  readonly acceptanceCriteria?: readonly string[];
  /** 运行输入（目标节点、文件、约束如 reviewType/thoroughness） */
  readonly inputs: {
    readonly nodeId?: string;
    readonly parentId?: string;
    readonly filename?: string;
    readonly constraints?: Readonly<Record<string, unknown>>;
  };
  readonly ctx: SubAgentCtx;
  /**
   * 所属批次 ID（S9 dispatch_child 嵌套用）。allowNesting 子 agent 的
   * dispatch_child 工具用它算 spec-hash 缓存 key（防跨 batch 撞缓存）+ 深度上溯
   * 读任务树。非嵌套子 agent（explore/review/animation-gen）不读此字段，可不传。
   * 薄壳在 Orchestrator 派发路径上透传 toolCtx.batchId。
   */
  readonly batchId?: string;
  /**
   * S13：父级激活集合（dispatch_child 透传，子组装用；见 SubAgentParentSkills）。
   * 缺席 ⇒ 子回落读 batch 快照。
   */
  readonly parentSkills?: SubAgentParentSkills;
  /** spec 私有运行时数据（runner 不消费、不进 prompt、不进 raw-log.request）。
   *  用于注入 spec.buildTools 需要但无法同步获取的大体量数据（如 explore 的预读
   *  bodyContent——不能塞 inputs.constraints，会被 buildUserPrompt 序列化进 prompt
   *  污染且爆 token）。spec 自行从 input.runtime 取，调用方（薄壳）负责填充。 */
  readonly runtime?: Readonly<Record<string, unknown>>;
  /** 已解析的模型实例（调用方先 createModel()），对齐现有子 agent 模式 */
  readonly model: LanguageModelV3;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  /** 计时归因回调（review 用，S2 接入；explore/page-gen 可不传） */
  readonly onTiming?: (breakdown: SubagentBreakdown) => void;
  /** raw-log 元数据（undefined 时子 agent 跳过写 raw-log） */
  readonly rawLog?: RawLogMeta;
  readonly llmConfigMeta?: {
    readonly protocol: string;
    readonly model: string;
    readonly baseUrl: string;
  };
}

/** 子 agent 运行结果 */
export interface SubAgentRunResult {
  readonly status: "completed" | "failed" | "needs-decomposition";
  readonly failureCode?: "capability_missing";
  /** 给父 LLM 看的文本报告（非 HTML，对齐 explore/review 的 report） */
  readonly report: string;
  readonly artifacts: {
    readonly updatedNodeIds: readonly string[];
    readonly files: readonly string[];
  };
  readonly metrics: {
    readonly tokens?: {
      readonly inputTokens?: number;
      readonly outputTokens?: number;
    };
    readonly steps: number;
    readonly durationMs: number;
  };
  /** needs-decomposition 时附带（S9 嵌套用，S1 仅定义类型） */
  readonly decompositionRequest?: {
    readonly reason: string;
    readonly suggestedChildType: SubAgentType;
    readonly suggestedChildSpec: Partial<SubAgentRunInput>;
  };
}
