# S1：SubAgentSpec 类型 + 注册表空壳

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](../../../work_dir/knowledge_map/plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md) 的第 1 步
> 总设计：[plan/长程任务编排-设计文档.md](../../../work_dir/knowledge_map/plan/长程任务编排-设计文档.md) §4

## Context（为什么做这一步）

长程任务编排要收编现有两个硬编码子 agent（explore / review-animation）并新增 page-gen / animation-gen，需要一个**通用 SubAgentRunner 框架**。S1 是该框架的**类型层 + 注册表空壳**：定义 `SubAgentSpec` / `SubAgentRunInput` / `SubAgentRunResult` 三个核心类型 + `SubAgentRegistry` 空壳 + `runSubAgent()` 抛"未注册"。

S1 的边界：**只定义类型和空壳实现，不写 runner 核心循环**（那是 S2）。S1 完成后，类型可用、注册表能注册/查找、`runSubAgent` 调用会明确报错"未注册类型 X"——为 S2 实现循环、S3/S4 收编打好类型地基。S1 不改任何现有子 agent 代码（零回归）。

## 现状（探查结论）

### 现有两个子 agent 的 Input/Result 接口（通用类型的设计基准）

**explore**（`packages/backend/src/agents/explore-html-agent.ts:23-46`）：
- Input: `userId, dataDir, nodeId, task, filename?, thoroughness?, model: LanguageModelV3, maxOutputTokens?, abortSignal?`
- Result: `success, report, durationMs, tokenUsage?`

**review**（`packages/backend/src/agents/review-animation-agent.ts:35-76`）：
- Input: 上述共性 + `problem, reviewType?, onTiming?, rawLog?, llmConfigMeta?`
- Result: `success, passed, report, editsApplied, durationMs, tokenUsage?`

### 关键类型定位

| 类型 | 文件 | 用途 |
|---|---|---|
| `LanguageModelV3` | `@ai-sdk/provider`（llm.ts re-export） | 子 agent model 类型，**不是 ResolvedLLMConfig（不存在）** |
| `CoreTool`（`aiTool()` 返回） | `ai` 包 | 子 agent 工具类型，**不是 AgentToolDef**（那是主 agent 包装层） |
| `SubagentBreakdown` | `services/debug/turn-registry.ts:65-92` | 计时归因，`{toolName, subagentLlmMs, subagentToolMs, stepCount, perStepMs?}` |
| `RawLogMeta` | `agents/tools/context.ts:12-16` | `{sessionId, sessionTitle, traceId?}` |
| `TraceSpanContext` | `agents/trace.ts`（S0 新增） | 父 trace 上下文，`parentTraceCtx` 用 |
| `buildSubAgentHtmlTools` | `agents/sub-agent/shared-html-tools.ts` | 工厂模式：`getBodyContent` → `{search_html, read_html_range}`（CoreTool） |

### 子 agent 现状约束（影响 SubAgentSpec 字段）

- 子 agent **不走 GuardConfig**，各自硬编码 maxSteps（explore 3/6/10、review 10/10/18），仅靠 `stepCountIs(maxSteps)` 终止，无独立 maxToolCalls/loopBreaker
- model 直接用 `LanguageModelV3`（调用方先 `createModel()` 再传入），不是 `LLMConfig` 配置对象

## 实现方案

### 1. 新文件 `packages/backend/src/agents/sub-agent/types.ts`

```ts
import type { LanguageModelV3 } from "@ai-sdk/provider";
import type { TraceSpanContext } from "../trace.js";

/** 子 agent 类型枚举（注册表 key） */
export type SubAgentType = "page-gen" | "animation-gen" | "review" | "explore";

/** 子 agent 运行时上下文（环境 + 父 trace） */
export interface SubAgentCtx {
  readonly userId: string;
  readonly dataDir: string;
  readonly nodeId?: string;
  /** 父 span 上下文，子 agent 用 childSpan(parentTraceCtx) 建子 span 写嵌套 trace（S2 接入） */
  readonly parentTraceCtx?: TraceSpanContext;
}

/** 子 agent 规格定义（注册表里每类型的配置） */
export interface SubAgentSpec {
  readonly type: SubAgentType;
  /** 构建 system prompt（可读 input.spec 字段如 reviewType/thoroughness） */
  readonly buildSystemPrompt: (input: SubAgentRunInput) => string;
  /** 构建工具集（函数而非静态数组——shared-html-tools 需 getBodyContent 闭包） */
  readonly buildTools: (input: SubAgentRunInput) => Record<string, unknown>;
  /** 步数上限（数字或按 input 动态算） */
  readonly maxSteps: number | ((input: SubAgentRunInput) => number);
  /** 是否允许 dispatch_child（嵌套），默认 false */
  readonly allowNesting: boolean;
  /** thinking 控制：disabled 省 token / enabled 推理任务用 */
  readonly thinkingMode?: "disabled" | "enabled";
  /** 是否只读（explore=true，不写文件系统） */
  readonly readOnly?: boolean;
}

/** 子 agent 运行输入（Orchestrator / 父 agent 派活时构造） */
export interface SubAgentRunInput {
  readonly taskId: string;
  readonly type: SubAgentType;
  /** 任务描述（给子 agent 的核心指令，对应 explore.task / review.problem） */
  readonly description: string;
  /** 验收标准（可选，page-gen/review 用） */
  readonly acceptanceCriteria?: string[];
  /** 运行输入（目标节点、文件、约束） */
  readonly inputs: {
    readonly nodeId?: string;
    readonly parentId?: string;
    readonly filename?: string;
    readonly constraints?: Record<string, unknown>;
  };
  readonly ctx: SubAgentCtx;
  /** 已解析的模型实例（调用方先 createModel()），对齐现有子 agent 模式 */
  readonly model: LanguageModelV3;
  readonly maxOutputTokens?: number;
  readonly abortSignal?: AbortSignal;
  /** 计时归因回调（review 用，S2 接入；explore/page-gen 可不传） */
  readonly onTiming?: (breakdown: SubagentBreakdown) => void;
  /** raw-log 元数据（undefined 时子 agent 跳过写 raw-log） */
  readonly rawLog?: RawLogMeta;
  readonly llmConfigMeta?: { readonly protocol: string; readonly model: string; readonly baseUrl: string };
}

/** 子 agent 运行结果 */
export interface SubAgentRunResult {
  readonly status: "completed" | "failed" | "needs-decomposition";
  /** 给父 LLM 看的文本报告（非 HTML） */
  readonly report: string;
  readonly artifacts: {
    readonly updatedNodeIds: string[];
    readonly files: string[];
  };
  readonly metrics: {
    readonly tokens?: { readonly inputTokens?: number; readonly outputTokens?: number };
    readonly steps: number;
    readonly durationMs: number;
  };
  /** needs-decomposition 时附带（S9 嵌套用，S1 仅定义） */
  readonly decompositionRequest?: {
    readonly reason: string;
    readonly suggestedChildType: SubAgentType;
    readonly suggestedChildSpec: Partial<SubAgentRunInput>;
  };
}
```

> **关键决策**：SubTaskSpec（设计文档 §5.1）的字段在 S1 **内联进 SubAgentRunInput**，不单独定义 SubTaskSpec 类型——避免 S5 TaskBatch 前引入该类型导致重复。S5 定义 TaskBatch.SubTaskSpec 时，让它引用或转译自 SubAgentRunInput 的核心字段。

### 2. 新文件 `packages/backend/src/agents/sub-agent/registry.ts`（空壳）

```ts
import type { SubAgentSpec, SubAgentType, SubAgentRunInput, SubAgentRunResult } from "./types.js";

const REGISTRY = new Map<SubAgentType, SubAgentSpec>();

export function registerSubAgent(spec: SubAgentSpec): void {
  REGISTRY.set(spec.type, spec);
}

export function getSubAgentSpec(type: SubAgentType): SubAgentSpec | undefined {
  return REGISTRY.get(type);
}

/**
 * 子 agent 运行入口（S1 空壳：未注册时抛错；S2 实现真实循环）。
 * S3/S4 收编 explore/review 后，这里替换为真实 runner。
 */
export async function runSubAgent(input: SubAgentRunInput): Promise<SubAgentRunResult> {
  const spec = REGISTRY.get(input.type);
  if (!spec) {
    throw new Error(`SubAgentRunner: type "${input.type}" not registered`);
  }
  // S2 将在此实现：隔离上下文 streamText + 独立 toolQueue + childSpan + raw-log
  throw new Error(`SubAgentRunner: type "${input.type}" registered but run() not implemented (S2)`);
}
```

### 3. 测试 `packages/backend/src/agents/sub-agent/registry.test.ts`

验证：
- `registerSubAgent(stubSpec)` + `getSubAgentSpec("stub")` 返回该 spec
- 未注册类型 `getSubAgentSpec` 返回 undefined
- `runSubAgent({type:"unregistered"})` 抛 `"not registered"`
- 已注册但 S2 未实现时 `runSubAgent` 抛 `"not implemented (S2)"`
- TypeScript 编译通过（类型可被外部消费）

> S1 不注册任何真实 spec（explore/review 收编在 S3/S4）。测试用一个临时的 `"explore"` stub spec 只为验证注册表机制，**不进生产代码路径**。

## 改动清单

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/sub-agent/types.ts`（新） | `SubAgentType/Spec/Ctx/RunInput/RunResult` 类型 |
| `packages/backend/src/agents/sub-agent/registry.ts`（新） | `registerSubAgent`/`getSubAgentSpec`/`runSubAgent`（空壳） |
| `packages/backend/src/agents/sub-agent/registry.test.ts`（新） | 注册表单测 |

**不改**：explore-html-agent.ts、review-animation-agent.ts、shared-html-tools.ts、agent-flow.ts（零回归）。

## 验证

```bash
cd packages/backend
node --import tsx --test src/agents/sub-agent/registry.test.ts   # 注册表单测
npm run build -w @knowledge-world/backend 2>&1 | tail -5         # tsc 编译（类型可用）
```

### 回归
- `node scripts/test.mjs smoke`（确认无跨包回归——S1 纯新增文件，理论上零影响，但跑一次保险）

### 完成定义
- types.ts + registry.ts + registry.test.ts 写完
- 注册表单测全绿 + tsc 编译通过
- smoke 全绿
- commit（`[测试:smoke:passed]`）→ 进 S2

## 备注：与设计文档的偏差（已对齐现状）

- **`model: LanguageModelV3` 而非 `ResolvedLLMConfig`**：项目中无 ResolvedLLMConfig，现有子 agent 都用已解析的模型实例。设计文档 §4.3 写的 `model: ResolvedLLMConfig` 对齐到现状修正。
- **`buildTools` 是函数而非 `tools: AgentToolDef[]`**：子 agent 工具是 AI SDK 原生 `CoreTool`（aiTool 返回），且需 `getBodyContent` 闭包，必须函数构造。设计文档 §4.1 的 `tools: AgentToolDef[]` 修正为 `buildTools`。
- **SubTaskSpec 未单独定义**：字段内联进 SubAgentRunInput，S5 TaskBatch 再统一定义。
- **独立 maxToolCalls/loopBreaker 不在 S1 spec**：子 agent 现状只用 maxSteps，独立配额是 S2 runner 的事。
