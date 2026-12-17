# S2：SubAgentRunner 核心循环

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](../../../work_dir/knowledge_map/plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md) 的第 2 步
> 总设计：[plan/长程任务编排-设计文档.md](../../../work_dir/knowledge_map/plan/长程任务编排-设计文档.md) §4.3-4.5

## Context（为什么做这一步）

S1 定义了类型 + 注册表空壳，`runSubAgent` 当前抛 "not implemented (S2)"。S2 把空壳替换成**真实循环**：隔离上下文 `streamText` + `stepCountIs(spec.maxSteps)` + 子 trace span + raw-log 关联 + 计时归因。S2 完成后，runner 能驱动任意注册的 spec 跑完一次子 agent 循环——为 S3/S4 收编 explore/review 提供可运行的引擎。

S2 边界：实现通用循环，**不收编任何真实子 agent**（S3/S4）、不套 wrapTool（对齐现状）、不实现并发/嵌套/resume（后续步）。S2 不改现有 explore/review 代码（零回归）。

## 现状（关键模板）

**review-animation-agent.ts 行 412-662 是循环模板**（已在生产验证）：
- `streamText({ model, system, prompt, tools, stopWhen: stepCountIs(maxSteps), maxOutputTokens, abortSignal })`
- 消费 `result.fullStream` 按 part.type 分桶计时（text/reasoning/tool-input-delta→LLM 桶；tool-call/tool-result→tool 桶；finish-step 收尾）
- 收集 rawLogToolCalls、`await result.text/usage/finishReason`、写 raw-log（LlmRawLogService）、回调 onTiming
- 异常 catch 也回调 partial timing

**关键发现**：现有子 agent **没走 wrapTool**（只有 stepCountIs），工具是 `aiTool()` 返回的 `CoreTool`（不是 AgentToolDef）。

**thinkingMode 映射**（已确认）：
- `chat-service.ts:348-355`：`providerOptions: { anthropic: { thinking: { type:"disabled"|"enabled", budgetTokens } } }`
- `generate-chat-guidance.ts:257` / `quiz-evaluate.ts:165`：`experimental_thinking: { type:"disabled" }`（anthropic 协议）

**S0 trace 设施**：`childSpan`/`rootSpan`/`generateTraceId`（trace.ts）+ `runSpan`/`currentSpan`（trace-span-als.ts）。

## 实现方案

### 1. types.ts 加可选扩展字段（不破坏 S1 spec）

```ts
// 预留：S2 不实现逻辑，后续步套轻量 limiter 时用
readonly maxToolCalls?: number | ((input: SubAgentRunInput) => number);
readonly loopBreakerConfig?: { readonly consecutive?: number; readonly identical?: number };
/** 自定义结果解析（review 用来产 passed/editsApplied，塞进 report/artifacts） */
readonly resultParser?: (r: {
  readonly text: string;
  readonly usage: unknown;
  readonly finishReason: string;
  readonly rawLogToolCalls: ReadonlyArray<{ readonly toolName: string; readonly toolCallId: string; readonly input: unknown }>;
  readonly input: SubAgentRunInput;
  readonly spec: SubAgentSpec;
  readonly stepCount: number;
  readonly durationMs: number;
}) => SubAgentRunResult;
/** raw-log callType + onTiming toolName，默认 "SUBAGENT_"+type / "subagent_"+type */
readonly callType?: string;
readonly toolNameForTiming?: string;
```

### 2. 新文件 runner.ts —— runSubAgentLoop(input, spec)

主循环**逐行照搬 review-animation-agent 412-662**，把 review 专属部分抽成 spec 回调：

```
runSubAgentLoop(input, spec):
  startTime = Date.now()
  // 子 span：有父则 childSpan，无则 rootSpan
  span = ctx.parentTraceCtx ? childSpan(ctx.parentTraceCtx, taskId) : rootSpan(generateTraceId(), taskId)
  return runSpan(span, async () => {
    maxSteps = typeof spec.maxSteps==="function" ? spec.maxSteps(input) : spec.maxSteps
    systemPrompt = spec.buildSystemPrompt(input)
    tools = spec.buildTools(input) as Record<string, CoreTool>
    promptText = buildUserPrompt(input)  // description + acceptanceCriteria + inputs.constraints
    appendTraceLog(... {event:"subagent_start", task_id, type, maxSteps})
    // 计时桶初始化（同 review 400-410）
    try:
      result = streamText({ model, system:systemPrompt, prompt:promptText, tools,
        stopWhen: stepCountIs(maxSteps), maxOutputTokens, abortSignal,
        ...buildThinkingOptions(spec.thinkingMode, input.llmConfigMeta?.protocol) })
      // fullStream 分桶（同 review 432-541）：
      //   text/reasoning/tool-input-delta → LLM 桶
      //   tool-call → 关 LLM 桶开 tool 桶 + rawLogToolCalls.push + appendTraceLog tool_call
      //   tool-result → 关 tool 桶开 LLM 桶
      //   finish-step → 关桶 + perStepMs.push + stepCount++
      // 收尾 final bucket（同 review 521-541）
      text = fullText || await result.text
      usage = await safeAwait(result.usage)
      finishReason = await safeAwait(result.finishReason)
      durationMs = Date.now() - startTime
      if input.rawLog: safeWriteRawLog(...)  // 同 review 588-625，callType/tools 用 spec
      input.onTiming?.({ toolName: spec.toolNameForTiming ?? `subagent_${type}`, subagentLlmMs, subagentToolMs, stepCount, perStepMs })
      parsed = spec.resultParser ? spec.resultParser({...}) : defaultResultParser({...})
      appendTraceLog(... {event:"subagent_end", task_id, status, steps, durationMs})
      return parsed
    catch err:
      input.onTiming?.(partial timing)  // 同 review 645-654
      appendTraceLog(... {event:"subagent_end", task_id, status:"failed", error})
      return { status:"failed", report:`子代理执行失败: ${msg}`, artifacts:{updatedNodeIds:[],files:[]}, metrics:{steps:stepCount, durationMs, tokens:undefined} }
  })
```

**defaultResultParser**：finishReason==="step-count" && spec.allowNesting → "needs-decomposition"；否则 "completed"（兜底 completed，避免误判 failed）。

**buildThinkingOptions(mode, protocol)**：
- disabled + anthropic → `{ experimental_thinking: { type:"disabled" } }`（对齐 generate-chat-guidance.ts:257）
- disabled + 其它 → `{ providerOptions: { anthropic: { thinking: { type:"disabled" } } } }`（对齐 quiz-evaluate.ts:165）
- enabled/undefined → `{}`（用模型默认，与现状 review/explore 一致）

### 3. registry.ts 改 runSubAgent

```ts
export async function runSubAgent(input) {
  const spec = REGISTRY.get(input.type);
  if (!spec) throw new Error(`SubAgentRunner: type "${input.type}" not registered`);
  return runSubAgentLoop(input, spec);  // 不再抛 "not implemented"
}
```

### 4. 测试 runner.test.ts（node:test + tsx，stub LLM）

stub LLM：自写 LanguageModelV3 实现，按脚本吐 part 序列（text-delta→finish-step 或 tool-call→tool-result→finish-step）。stub 工具用 `aiTool({execute})`。

| # | 用例 | 验证点 |
|---|---|---|
| T1 | 未注册类型 → 抛 "not registered" | registry 守卫（回归 S1） |
| T2 | stub LLM 直接返回文本，1 步完成 | status="completed", report 正确, steps=1, onTiming 被调 |
| T3 | stub LLM 调一次工具再结束 | rawLogToolCalls 含该 tool, toolMs>0, steps=2, trace 有 tool_call 事件 |
| T4 | stub LLM 连续调 maxSteps 次工具 | finishReason="step-count", steps=maxSteps, status=allowNesting?"needs-decomposition":"completed" |
| T5 | 隔离：runner 内 currentSpan() 是子 span，runner 外是父/undefined | runSpan ALS 生效 |
| T6 | parentTraceCtx 传入 → trace 记录含 parent_span_id=父 spanId, depth=父+1 | 嵌套 trace 正确 |
| T7 | rawLog 传入 → llm-raw-log 文件写入, callType=spec.callType, request.tools=Object.keys(tools) | raw-log 关联 |
| T8 | abortSignal 触发 → catch → onTiming 仍回调 partial, status="failed" | 异常不丢计时 |
| T9 | thinkingMode="disabled" + protocol="anthropic" → streamText 收到 experimental_thinking（spy 验入参） | thinking 接入 |
| T10 | onTiming.toolName = spec.toolNameForTiming | 计时归因 |

## 改动清单

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/sub-agent/runner.ts`（新） | `runSubAgentLoop` + `buildUserPrompt`/`defaultResultParser`/`buildThinkingOptions`/`safeWriteRawLog` helper |
| `packages/backend/src/agents/sub-agent/registry.ts` | `runSubAgent` 改调 `runSubAgentLoop` |
| `packages/backend/src/agents/sub-agent/types.ts` | 加 5 个可选字段（maxToolCalls/loopBreakerConfig/resultParser/callType/toolNameForTiming） |
| `packages/backend/src/agents/sub-agent/runner.test.ts`（新） | T1-T10 stub 单测 |

**不改**：explore-html-agent.ts、review-animation-agent.ts、shared-html-tools.ts、agent-flow.ts（零回归）。

## 关键决策

1. **不套 wrapTool**——对齐现状（explore/review 都没套）、类型不匹配（CoreTool vs AgentToolDef）、语义不清（git/replay 是主 agent 专属）。预留 maxToolCalls/loopBreakerConfig，后续步套轻量版 `wrapSubAgentTools`（只含 limiter+breaker，不含 git/replay/guard）。
2. **循环逐行照搬 review 412-662**——分桶计时/raw-log/onTiming 已生产验证，仅把 review 专属抽成 spec 回调。
3. **thinking 只实现 disabled**——按 protocol 二选一写法，enabled 留给 page-gen。
4. **span 用 childSpan+runSpan**，写 3 类 trace 事件（subagent_start/tool_call/subagent_end），ALS 自动带嵌套字段。
5. **resultParser 回调**让 review 产 passed/editsApplied，通用 SubAgentRunResult 保持 status/report/artifacts/metrics 四件套不变。

## 验证

```bash
cd packages/backend
node --import tsx --test src/agents/sub-agent/runner.test.ts   # T1-T10
npm run build -w @knowledge-world/backend 2>&1 | tail -5       # tsc
node scripts/test.mjs smoke                                    # 无回归
```

### 完成定义
- runner.ts + registry.ts + types.ts + runner.test.ts 写完
- T1-T10 全绿 + tsc 通过 + smoke 全绿
- commit（`[测试:smoke:passed]`）→ 进 S3
