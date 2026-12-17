# S11：前端进度 SSE + BatchProgressPanel + Chat 触发入口

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](./2026-07-25-long-task-orchestration-step-breakdown.md) 第 S11 步
> 总设计：[plan/长程任务编排-设计文档.md](../长程任务编排-设计文档.md) §9.3（6 个 SSE 事件 + BatchProgressPanel 双布局）
> 验收（breakdown L84）：批次跑时主界面看到任务树实时更新
> 依赖：S6（Orchestrator 状态机）、S8（并发池）、S9（dispatch_child）、S10（resume）
> 范围：**完整版**（用户已确认）= chat 触发入口 + SSE 通道 + 前端组件

## Context（为什么做这一步）

S6-S10 把 Orchestrator 的后端跑通了：planning→running→reviewing→completed，并发派发，dispatch_child 嵌套，进程崩了能 resume。但 `runOrchestrator` 至今**只在两处被调**：(1) 测试；(2) `resume.ts` 的 fire-and-forget 后台恢复。**没有「用户在 chat 发长程请求触发批次」的入口**——设计文档 §9.3 设想的「Orchestrator 发进度 SSE 进用户所在 chat 的 SSE 流」根本无法发生，因为 chat 路径走的是 `executeAgentFlow`（streamText 循环），不经过 orchestrator。

S11 要补完整链路：**用户在 chat 发长程请求 → 触发 orchestrator → orchestrator 通过 onProgress 回调把批次进度事件桥接到 chat 的 SSE 流 → 前端消费 6 种 batch_* 事件渲染任务树 → 用户看到任务实时更新**。

核心架构约束（Phase 1 已确认）：AI SDK `streamText` 的 `fullStream` 在工具 execute 期间是**阻塞**的——tool-result part 只在 execute 完成后出现，且 `AgentToolDef.execute` 签名是 `() => Promise<ToolResult>`，**没有 yield/onProgress/emit 机制**。所以 orchestrator 不能作为一个工具在 streamText 循环里跑（前端会几分钟收不到 SSE）。解决方案是 **agent-flow 入口分支**：`batchMode` 请求不进 streamText 循环，直接调 `runOrchestrator`（带 `onProgress` 回调），用「事件队列 + Promise 通知 + generator drain」把回调事件实时 yield 到 SSE 流。

## 核心设计决策

1. **chat 触发入口——`AgentFlowInput.batchMode` 字段**（手动开关，非 LLM 分类）
   - `chat-send-routes.ts` 加 `resolveBatchMode(userId)`（与 `resolveIntroGenerationMode` 同模式，行 363-388），读 `userConfig.content_gen?.batch_mode`，默认 `false`
   - 传给 `AgentFlowInput.batchMode`
   - 不选 LLM 分类的理由：长程判断是开放问题（「生成 3 个数学页面」是长程但「修改这个页面」不是），分类准确率不可控；误判为长程走 orchestrator（多 LLM 调用、多分钟）代价不对称。手动开关零延迟零误判，后续可叠加 `batch_mode: "auto"` 走 LLM 分类作增强

2. **Orchestrator onProgress 回调**（`OrchestratorInput` 级，非工具级）
   - `OrchestratorInput` 加 `onProgress?: (event: BatchProgressEvent) => void`（与现有 `onDispatchPending`/`onFinalize` 同模式，types.ts:90-92）
   - `BatchProgressEvent` 是 discriminated union（6 种，对齐设计文档 §9.3）
   - 在 `orchestrator.ts` 5 个挂点调 `input.onProgress?.(event)`
   - 不在 `OrchestrationToolContext` 加 onProgress——主循环在 runOrchestrator 里，工具层不该管进度

3. **agent-flow 桥接——「回调推队列 + generator drain」实时方案**
   - `executeAgentFlow` 入口判断 `input.batchMode`，是则走专用分支（~40 行），不复用主路径的 streamText 循环
   - 分支内：创建 `eventQueue: SSEEvent[]` + `queueResolve` Promise 通知；调 `runOrchestrator`（**不 await**，存为 `orchestratorPromise`），`onProgress` 回调 push 事件后 resolve 唤醒 generator
   - generator 循环：`while (true) { drain 队列; if (orchestratorDone) break; await waitForQueue(); }` —— `Promise.race` 竞争「新事件到达」与「orchestrator 完成」
   - 实时性：回调触发后 generator 立即可 yield，无轮询延迟。eventQueue 是数组，JS 单线程保证 push/shift 不冲突
   - `runOrchestrator` 只加 `onProgress` 参数，**不改返回类型**（仍 `Promise<OrchestratorResult>`），改动最小

4. **`subtask_status` 事件——推迟到 S11b**
   - 该事件需 `SubAgentRunInput` 加 `onStep` 回调 + runner.ts 在 finish-step 调用 + 所有薄壳透传，改动面大
   - S11 只在 union 里**定义** `subtask_status` 类型，orchestrator 不发此事件；前端 dispatchSSEEvent 加 case 但不渲染（静默），S11b 补步骤级进度时直接用
   - subtask_start/subtask_end 已提供任务级粒度，足够验收「任务树实时更新」

5. **前端 BatchProgressPanel state——Layout 层级，非 ChatPanel 内部**
   - `batchProgress` 存在 `useLayoutState`（Layout 层），不在 ChatPanel 内部——防 Layout 切换 desktop/mobile 时 ChatPanel unmount 丢状态
   - ChatPanel 只负责接收 SSE 事件，通过 `onBatchProgressChange` prop 上传到 Layout（与 `onStreamingChange` 同模式，ChatPanel.tsx:35）
   - reducer 在前端独立纯函数 `batchProgressReducer`，处理 6 种事件

6. **拆分（4 小步，每步独立可验证 + commit）**：S11a 后端 SSE 通道 / S11b 前端 SSE 消费 / S11c 前端组件 / S11d e2e 验收

7. **resume 路径的 SSE 不覆盖**——resume.ts 是 fire-and-forget，无关联 chat SSE 连接（进程重启时前端可能还没连）。设计文档 §9.3 只覆盖「用户在 chat 触发」路径。resume 完成后往 session 发系统消息推 S12

## 改动清单

### S11a：后端 SSE 通道

| 文件 | 改动 |
|---|---|
| `packages/shared/src/schemas/config.ts` | `ContentGenConfigSchema` 加 `batch_mode: z.boolean().default(false)`（行 50 后） |
| `packages/shared/src/schemas/config.test.ts` | 加 batch_mode 默认值 + 解析测试 |
| `packages/backend/src/agents/orchestrator/progress-types.ts`（新） | `BatchProgressEvent` discriminated union（6 种）+ `wrapProgressAsSSEEvent(e): SSEEvent` |
| `packages/backend/src/agents/orchestrator/types.ts` | `OrchestratorInput` 加 `onProgress?: (event: BatchProgressEvent) => void`（行 49 resumeFrom 后） |
| `packages/backend/src/agents/orchestrator/orchestrator.ts` | 5 个挂点调 `input.onProgress?.(...)`：batch_start（行 360 dispatchPendingTasks 前，读 root.childIds.length）/ subtask_start（行 221-225 临界区 mark running 后）/ subtask_end（行 262 写回后，reportSummary=report.slice(0,200)）/ batch_review（行 367 后）/ batch_done（行 427 前，summary=report.slice(0,500)） |
| `packages/backend/src/agents/orchestrator/orchestrator.test.ts` | 新增 onProgress 事件序列单测：断言 batch_start→subtask_start×N→subtask_end×N→batch_review→batch_done + payload 字段 |
| `packages/backend/src/agents/agent-flow.ts` | `AgentFlowInput` 加 `batchMode?: boolean`（行 73 后）；`executeAgentFlow` 入口（行 169 后）加 batchMode 分支：保存 user 消息（复用行 191-197）→ 解析 LLM config（提取 `resolveAndValidateLlmConfig` 内部函数，主路径行 211-226 与分支共用）→ eventQueue+Promise.race 桥接 runOrchestrator → 保存 assistant 消息（result.report）→ yield done |
| `packages/backend/src/routes/chat-send-routes.ts` | 加 `resolveBatchMode(userId)`（行 381 后，同 resolveIntroGenerationMode 模式）；`agentInput` 加 `batchMode: await resolveBatchMode(userId)`（行 87 后） |
| `packages/backend/src/agents/orchestrator/resume.ts` | 提取 `toBackendLLMConfig(effective): LLMConfig`（行 89-96 那段）为导出函数，agent-flow batchMode 分支复用，避免重复 |

**LLMConfig 类型转换关键点**：`AgentFlowInput.llmConfig` 是 `Record<string, unknown>`（agent-flow.ts:36），但 `runOrchestrator` 需要 backend `LLMConfig`（api_key 必填）。batchMode 分支调 `configService.getEffectiveLLMConfig`（返回 shared `LLMConfig`，api_key 可选）→ 用 `toBackendLLMConfig` 转 backend `LLMConfig`（resume.ts:89-96 已是此模式，提取复用）

### S11b：前端 SSE 消费

| 文件 | 改动 |
|---|---|
| `packages/frontend/src/services/transport.ts` | `StreamCallbacks` 加 `onBatchProgress?: (event: BatchProgressEvent) => void`（行 18-31）；`dispatchSSEEvent` switch 加 6 个 batch_* case 分发到 `callbacks.onBatchProgress?.(event)`（行 86-137） |
| `packages/frontend/src/services/transport.test.ts` | 新增 batch 事件分发测试（参照行 533-539 "silently ignore unknown" 模式） |
| `packages/frontend/src/components/ChatPanel/ChatPanel.tsx` | `ChatPanelProps` 加 `onBatchProgressChange?: (state: BatchProgressState \| null) => void`（行 32-42）；apiSendMessage callbacks 加 `onBatchProgress`（行 685-872）调 reducer 上传；reducer 逻辑提取到 `batchProgressReducer` 纯函数 |
| `packages/frontend/src/components/ChatPanel/batch-progress-reducer.ts`（新） | `BatchProgressState` 接口 + `batchProgressReducer(state, event)` 纯函数（处理 6 种事件） |

### S11c：前端组件

| 文件 | 改动 |
|---|---|
| `packages/frontend/src/components/BatchProgressPanel/BatchProgressPanel.tsx`（新） | 任务树递归组件 + 状态着色（pending 灰/running 蓝+pulse/completed 绿/failed 红/interrupted 黄）+ 折叠/展开 + `progress: BatchProgressState \| null` prop，null 返回 null |
| `packages/frontend/src/components/BatchProgressPanel/BatchProgressPanel.test.tsx`（新） | vitest + testing-library：渲染任务树 + 状态着色 + 折叠 |
| `packages/frontend/src/components/Layout/types.ts` | `LayoutState` 加 `batchProgress` + `setBatchProgress` |
| `packages/frontend/src/components/Layout/useLayoutState.ts` | 新增 `batchProgress` state（~行 76 isStreaming 旁）；ChatPanel 的 `onBatchProgressChange` 回调调 `setBatchProgress` |
| `packages/frontend/src/components/Layout/DesktopLayout.tsx` | TabBar（行 84-93）下方、relative container（行 94）前插 `<BatchProgressPanel progress={batchProgress} />` |
| `packages/frontend/src/components/Layout/MobileLayout.tsx` | chat 视图 div（行 145-162）加 `flexDirection: "column"` + 插 `<BatchProgressPanel />` + ChatPanel 包 `flex:1` div |

### S11d：e2e 验收

| 文件 | 改动 |
|---|---|
| `packages/frontend/e2e/batch-progress.spec.ts`（新） | Playwright：设置用户 config `batch_mode=true` + mock LLM 短响应（不跑真实长程批次），fetch 发 chat 请求，断言 SSE 事件到前端 + BatchProgressPanel 出现在 DOM + 任务节点状态着色 |

## 验证

```bash
# S11a 后端
cd packages/backend
node --import tsx --test src/agents/orchestrator/orchestrator.test.ts
npm run build -w @knowledge-world/shared && npm run build -w @knowledge-world/backend

# S11b 前端 SSE
node --import tsx --test packages/frontend/src/services/transport.test.ts  # 或对应 vitest

# S11c 前端组件
npm run build -w @knowledge-world/frontend
# BatchProgressPanel.test.tsx via frontend test runner

# S11d e2e
node scripts/test.mjs e2e

# 提交前全量
node scripts/test.mjs smoke
```

### 完成定义
- 每步单测全绿 + tsc 通过 + smoke 全绿
- 每步 commit（`[测试:smoke:passed]`）→ rebase origin/dev → 比较 before/after → 有变动 amend → push
- S11d e2e 用 mock LLM（真实长程批次几分钟等不起）

### 执行顺序
S11a → commit → S11b → commit → S11c → commit → S11d → commit。每步独立可验证。

## 已知限制（推后续）

1. `subtask_status`（步骤级进度）推 S11b——需 SubAgentRunInput 加 onStep + 薄壳透传
2. resume 路径无 SSE——resume 完成后往 session 发系统消息推 S12
3. batch_mode 是手动开关，无 LLM 自动分类——后续可加 `batch_mode: "auto"` 走分类
4. abort 处理：用户取消 chat 时 abortSignal 传到 runOrchestrator，generator 循环检查 `input.abortSignal?.aborted`，abort 后 drain 剩余事件并 yield error+done
5. BatchProgressPanel 仅展示，不可交互（点任务跳转节点等推后续）

## 风险与缓解

1. **Promise.race 竞争**：onProgress 可能在 generator 设 queueResolve 前触发。缓解：eventQueue 是数组，回调先 push 再 resolve；`orchestratorDone` flag 保证不遗漏
2. **LLM config 解析重复**：主路径（行 211-226）与 batchMode 分支都要解析校验。缓解：提取 `resolveAndValidateLlmConfig` 内部函数共用
3. **ChatPanel 重挂载丢 state**：desktop/mobile 切换 unmount ChatPanel。缓解：batchProgress 在 useLayoutState（Layout 层），ChatPanel 只上传不持有
4. **并发安全**：onProgress 在 orchestrator 内同步调用，generator drain 在另一微任务。JS 单线程保证 push/shift 不冲突
