# S9：dispatch_child 嵌套（计划已写入 plan/tmp/2026-07-28-s9-dispatch-child.md，直接执行）

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](../../../work_dir/knowledge_map/plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md) 第 S9 步
> 总设计：[plan/长程任务编排-设计文档.md](../../../work_dir/knowledge_map/plan/长程任务编排-设计文档.md) §7（行 383-425）、§4.5（行 248-259）、§8.2（行 436-439）
> 验收（breakdown L82）：real：page-gen 派 animation-gen 难动画，断言挂起/回填 + 缓存命中
> 依赖：S7（page-gen spec）+ S8（并发池）

## Context（为什么做这一步）

S6-S8 的 Orchestrator 派发是**平铺的**——父 LLM 在 Plan 阶段拆出顶层子任务，dispatchPendingTasks 一次性派发完。但 page-gen 生成页面时，遇到难动画（canvas/交互动画）自己搞不定，需要运行时**派一个 animation-gen 子任务**专门做动画，做完回填结果继续整合。这就是 dispatch_child 嵌套：任务树既自顶向下生长（父 LLM 规划），也自底向上生长（子 agent 运行时派生）。

**核心结构缺口**：当前 `runSubAgentLoop`（runner.ts）是"一次性 streamText 跑完"模型，子 agent 工具 execute 在 AI SDK 循环内部被调用。dispatch_child 的 execute 若同步 await child，父 agent 的 streamText 暂停在 tool execute（不调 LLM），child 跑完回填父继续。**这天然释放 LLM fetch 闸**（父不调 LLM），不需要重构 runner 循环模型，不需要 suspended 状态。

**前置依赖**：animation-gen spec 当前**完全不存在**（仅枚举值/callType 映射），S9 要让 page-gen 能 dispatch_child 派 animation-gen，必须先实现并注册 animation-gen spec。

## 核心设计决策（已验证）

1. **dispatch_child 的 execute 同步 await child**——不重构 runner 循环、不实现 suspended。父在 execute 阻塞期间不调 LLM，LLM fetch 闸天然释放给 child。语义等价设计文档 §7.2"释放 LLM 槽位"。
2. **child 不走 dispatchPendingTasks 派发池**（防死锁）——dispatch_child execute 内部直接调 runSubAgent，只受 LLM fetch 闸限。父占派发池槽位等 child，child 不需派发池槽位就能跑。
3. **红线：allowNesting 子 agent 的工具 execute 禁止发起任何 LLM 调用**——否则 fetch 闸串行（默认 max=1）死锁（父链每层 execute 在 await，fetch 闸被某 execute 内部 LLM 调用占住，外层永远拿不到）。当前工具集（get_node/create_node/edit_html/search_html/read_html_range/self_check）都不调 LLM，安全。必须写进 spec 注释。
4. **spec-hash 缓存**：`hash = sha256(stableStringify(childSpec)).slice(0,16)`，key = `${batchId}::${taskId}::${hash}`。SubTaskSpec 全字段进 hash（无字段需排除——attempt/timestamp 本就不在 SubTaskSpec 里）。命中同 parentId + 同 hash 的 completed child → 直接返回缓存 result 不重派。保证 S10 resume 幂等（父重跑时已完成 child 不重算）。
5. **最大深度**：默认 maxNestingDepth=3，配置化进 guard.config.ini `[agent_flow]`。深度沿 parentId 上溯到 root：root=0、顶层=1、animation-gen=2、孙=3。depth+1 > maxNestingDepth 时拒绝（返回错误 tool-result）。深度检查在 execute 入口，超限不调 runSubAgent。
6. **不实现 suspended 的 S10 影响**：父保持 running 状态在 dispatchSubAgent 槽位里阻塞。S10 resume 把 running→interrupted 重跑父——父重跑重新调 dispatch_child，spec-hash 缓存命中直接返回，幂等。known limitation：父重跑若 LLM 描述变化导致缓存 miss，child 重算；父重跑可能产生孤儿 child 节点（不阻塞 allTopLevelDone，S10 再清理）。

## 拆分（4 小步 + optional）

### S9a：animation-gen spec + 薄壳（前置）

**目标**：animation-gen 能独立跑（生成单个动画，编辑已存在节点的 animation-container）。S9 前置依赖。

**新增**：
- `sub-agent/animation-gen-spec.ts`：参照 page-gen-spec.ts 结构
  - `type: "animation-gen"`、`allowNesting: false`（S9 不改，注释"S9+ 若需派孙再改 true"）、`maxSteps: 15`、`thinkingMode: undefined`、`callType: "SUBAGENT_ANIMATION_GEN"`、`toolNameForTiming: "animation_gen"`
  - `buildSystemPrompt`：生成单个 canvas/交互动画，编辑已存在节点的 animation-container，IIFE 包裹，#anim-xxx 前缀
  - `buildTools`：`{ get_node, edit_html, read_html_range, self_check }`（4 个，不含 dispatch_child——allowNesting=false 不注册）。get_node/edit_html 复用 page-gen 精简版（aiTool 直接调 MapService），read_html_range 用 buildSubAgentHtmlTools，self_check 用 buildSelfCheckTool
  - htmlPath 来源：`runtime.htmlPath`（薄壳从 inputs.filename 拼），runtime.selfCheckMode 控制注册
  - 底部 `registerSubAgent(animationGenSpec)`
- `agents/animation-gen-agent.ts`：薄壳 runAnimationGenAgent，参照 page-gen-agent.ts。读 selfCheckMode、拼 htmlPath、构造 SubAgentRunInput、调 runSubAgent、适配返回
- `sub-agent/animation-gen-spec.test.ts`：验证 spec 字段 + buildTools 4 工具 + htmlPath 缺失抛错

### S9b-1：dispatch_child 工具 + types 改动

**目标**：dispatch_child 工具基础设施（深度检查 + spec-hash 缓存 + 直调 runSubAgent + 回填），独立单测可验证（不接 page-gen）。

**改动**：
- `guard.config.ini` + `agents/guard-config.ts`：`[agent_flow]` 加 `max_nesting_depth = 3`（DEFAULTS + KEY_MAP + snakeDefaultsToCamel + mergeWithDefaults 同步）
- `sub-agent/types.ts`：`SubAgentRunInput` 加 `readonly batchId?: string`（可选，dispatch_child 用它算缓存 key + 深度；非嵌套子 agent 不读）
- **新增 `sub-agent/dispatch-child-tool.ts`**：
  - `export function buildDispatchChildTool(input: SubAgentRunInput): { dispatch_child?: ... }`——仅当 `input.batchId` 存在时返回 `{ dispatch_child: aiTool(...) }`，否则 `{}`
  - 工具 schema：`{ childSpec: z.object({ type, description, acceptanceCriteria, inputs, dependsOn?, config? }) }`
  - execute 逻辑：
    1. 深度检查：readBatch（input.batchId）→ 沿 input.taskId 的 parentId 上溯到 root 数 depth。`depth + 1 > maxNestingDepth` → 返回错误 tool-result 字符串
    2. spec-hash 缓存查找：算 hash + key，在任务树找 parentId===input.taskId && hash 匹配 && status==="completed" 的 child。命中 → 返回 child.result.report
    3. 建 child 节点：`withBatchWrite` 临界区 read→add child TaskNode（id=`${input.taskId}-child-${shortId}`，parentId=input.taskId，status="pending"，attempt=0）→ write + 更新父 childIds
    4. 直调 runSubAgent：构造 SubAgentRunInput（type=childSpec.type，batchId=input.batchId，ctx.parentTraceCtx=currentSpan via ALS，inputs 从 childSpec 取，model/maxOutputTokens/abortSignal/rawLog/llmConfigMeta 复用 input）→ `await runSubAgent(childInput)`。**不进派发池 semaphore**
    5. 回填 result：`withBatchWrite` 临界区 read→标 child completed/failed + 写 result→write
    6. 返回 result.report 给父 LLM
  - **红线注释**：execute 内部不得发起任何 LLM 调用（fetch 闸串行死锁）
- `sub-agent/dispatch-child-tool.test.ts`：
  - T1 派 child→child 节点写入 + result 回填 + 父 tool-result 是 child.report
  - T2 spec-hash 缓存命中→runSubAgent 不调，返回缓存 report
  - T3 深度超限→返回错误，runSubAgent 不调
  - T4 child 失败→child 标 failed，父 tool-result 是失败报告（不阻塞父）
  - T5 batchId 缺失→不注册 dispatch_child（返回 {}）

### S9b-2：page-gen 接入 dispatch_child

**目标**：page-gen spec allowNesting=true + 注册 dispatch_child + system prompt 教何时派 animation-gen + Orchestrator 透传 batchId。

**改动**：
- `sub-agent/page-gen-spec.ts`：
  - `allowNesting: false` → `true`
  - buildTools 末尾 spread `...buildDispatchChildTool(input)`（input.batchId 存在时才返回 dispatch_child）
  - system prompt 加段落："何时派 animation-gen：若页面需复杂动画，用 dispatch_child 派一个 animation-gen 子任务，传 childSpec（type=animation-gen, description=动画需求, inputs.nodeId=当前节点, inputs.htmlFilename=节点 HTML 文件名）。子任务完成后结果回填，继续 edit_html 整合。"
- `agents/page-gen-agent.ts`（薄壳）：`PageGenAgentInput` 加 `batchId?: string`，透传进 SubAgentRunInput.batchId
- `orchestrator/orchestrator.ts`：dispatchSubAgent 的 page-gen 薄壳分支传 `batchId: toolCtx.batchId`
- page-gen-spec.test.ts 已有 8 单测，allowNesting 改 true 后确认仍绿（可能需补 batchId 到测试 input）

### S9c：端到端 mock 单测

**目标**：page-gen 派 animation-gen 端到端串通 + 不占 LLM 闸验证。

**新增 `sub-agent/dispatch-child-e2e.test.ts`**（或扩 page-gen-agent.test.ts）：
- T6 page-gen 派 animation-gen 端到端：mock 父 LLM 调 dispatch_child，mock 子 LLM（animation-gen）跑完，验证 child 节点 completed + 父继续整合 + 父最终 success
- T7 父等 child 时不占 LLM 闸：instrumented getLlmLimiter spy，验证父在 dispatch_child execute await 期间 activeCount=0
- T8 嵌套深度 3 边界：depth=2 派 child（→3）允许，depth=3 派 child（→4）拒绝

### S9d（optional）：real 用例

**目标**：breakdown 验收要求。real LLM 下 page-gen 派 animation-gen 难动画。标 optional，mock 已覆盖核心逻辑。

## 改动清单

| 文件 | 改动 | 步 |
|---|---|---|
| `packages/backend/src/agents/sub-agent/animation-gen-spec.ts`（新） | animation-gen spec + 注册 | S9a |
| `packages/backend/src/agents/animation-gen-agent.ts`（新） | 薄壳 runAnimationGenAgent | S9a |
| `packages/backend/src/agents/sub-agent/animation-gen-spec.test.ts`（新） | spec 单测 | S9a |
| `packages/backend/guard.config.ini` + `agents/guard-config.ts` | max_nesting_depth=3 | S9b-1 |
| `packages/backend/src/agents/sub-agent/types.ts` | SubAgentRunInput 加 batchId? | S9b-1 |
| `packages/backend/src/agents/sub-agent/dispatch-child-tool.ts`（新） | dispatch_child 工具 | S9b-1 |
| `packages/backend/src/agents/sub-agent/dispatch-child-tool.test.ts`（新） | T1-T5 单测 | S9b-1 |
| `packages/backend/src/agents/sub-agent/page-gen-spec.ts` | allowNesting=true + 接 dispatch_child + prompt | S9b-2 |
| `packages/backend/src/agents/page-gen-agent.ts` | PageGenAgentInput 加 batchId? 透传 | S9b-2 |
| `packages/backend/src/agents/orchestrator/orchestrator.ts` | page-gen 薄壳分支传 batchId | S9b-2 |
| `packages/backend/src/agents/sub-agent/dispatch-child-e2e.test.ts`（新） | T6-T8 端到端 | S9c |

**不改**：runner.ts（不重构循环）、write-lock.ts、llm-concurrency.ts、task-batch-service.ts（复用 withBatchWrite）。

## 关键决策

1. **execute 同步 await child、不实现 suspended**——最小改动，语义等价设计文档 §7.2。S10 resume 依赖 spec-hash 缓存命中保证幂等。
2. **child 不走派发池**——防死锁。dispatch_child execute 直调 runSubAgent，只受 LLM fetch 闸限。
3. **红线：allowNesting 工具 execute 禁止 LLM 调用**——fetch 闸串行死锁。
4. **spec-hash key = batchId::taskId::hash**——batchId 必须加进 SubAgentRunInput（否则跨 batch 撞缓存）。
5. **maxNestingDepth=3 配置化**——进 guard.config.ini。
6. **page-gen 仍走薄壳**（不切 runSubAgent 路径）——给 PageGenAgentInput 加 batchId 透传，路径不分叉，改动小。
7. **animation-gen allowNesting=false**——S9 不让 animation-gen 派孙，链止于 depth=2（page-gen→animation-gen）。maxNestingDepth=3 留余量。

## 验证

```bash
cd packages/backend
# S9a
node --import tsx --test src/agents/sub-agent/animation-gen-spec.test.ts
# S9b-1
node --import tsx --test src/agents/sub-agent/dispatch-child-tool.test.ts
# S9b-2
node --import tsx --test src/agents/sub-agent/page-gen-spec.test.ts
# S9c
node --import tsx --test src/agents/sub-agent/dispatch-child-e2e.test.ts
# 全量
npm run build -w @knowledge-world/backend 2>&1 | tail -5
node scripts/test.mjs smoke
```

### 完成定义
- S9a/b-1/b-2/c 单测全绿 + tsc 通过 + smoke 全绿
- 每步 commit（`[测试:smoke:passed]`）→ rebase origin/dev → push
- S9d real 标 optional

### 执行顺序
S9a → commit → S9b-1 → commit → S9b-2 → commit → S9c → commit →（S9d optional）。每步独立可验证。

### 已知限制（写进 S9 设计补充）
1. 不实现 suspended，S10 resume 重跑 running 父依赖 spec-hash 缓存命中
2. 父重跑若 LLM 描述变化导致缓存 miss，child 重算（接受）
3. 父重跑可能产生孤儿 child 节点（不阻塞，S10 再清理）
4. allowNesting 子 agent 工具 execute 禁止 LLM 调用（红线）
5. fetch 闸默认 1，深嵌套串行慢（可接受，调高 max_parallel_llm_calls 缓解）
