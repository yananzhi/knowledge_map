# S0：trace.ts 嵌套扩展（spanId / parentSpanId / depth / taskId）

> 所属：[plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md](../../../work_dir/knowledge_map/plan/tmp/2026-07-25-long-task-orchestration-step-breakdown.md) 的第 0 步
> 总设计：[plan/长程任务编排-设计文档.md](../../../work_dir/knowledge_map/plan/长程任务编排-设计文档.md) §9.1

## Context（为什么做这一步）

长程任务编排的核心要求之一是「子 agent 可观测」——当前子 agent（explore / review-animation）**不写 trace.jsonl**，只写 raw-log，且复用父 agent 的 traceId，是黑盒。父 LLM 规划-派活-收结果、子 agent 嵌套执行后，没有嵌套 trace 就无法诊断"哪个子 agent 在哪一步卡住、父子 agent 的层级关系"。

S0 是**基础设施层**：给 trace 系统加上 `spanId / parentSpanId / depth / taskId` 嵌套字段 + 基于 `AsyncLocalStorage` 的上下文传播，让后续 S2（SubAgentRunner）能在隔离上下文里自动写出带嵌套层级的 trace。

**S0 的边界**：只做基础设施（类型 + span 生成 + 写入合并 + ALS 传播 + 单测）。**不改现有 17 个 `appendTraceLog` 调用点**——它们不传 span，记录里就没有新字段，完全向后兼容。子 agent 实际写 trace 留给 S2。

## 现状（探查结论）

- `packages/backend/src/agents/trace.ts`：`appendTraceLog(dataDir, userId, traceId, record: Record<string, unknown>)` —— 无强类型 record，加字段天然兼容签名
- **写入点 17 处**：agent-flow.ts、wrapTool.ts、generate-chat-guidance.ts、chat-send-routes.ts（调 `appendTraceLog`）
- **读取点**：`readTraceLog` 返回 `Record<string, unknown>[]`；`GET /api/traces/:userId/:traceId`（trace-routes.ts）透传 records；DebugPage 只展示链接不解析内容 —— **新字段自动透传，无需改读取侧**
- **子 agent 现状**：不写 trace.jsonl，只写 raw-log，复用父 traceId（黑盒根因）
- **ALS 模式现成**：`packages/backend/src/services/llm/turn-timing-als.ts` 用模块级 `AsyncLocalStorage` + `run(store, fn)` 传播上下文 —— `withSpan` 照此模式

## 实现方案

### 1. 新增 TraceSpanContext 类型（trace.ts）

```ts
export interface TraceSpanContext {
  traceId: string;        // 批次/会话级 traceId（复用现有 generateTraceId）
  spanId: string;         // 本 span id
  parentSpanId?: string;  // 父 span（嵌套时由父传入）
  depth: number;          // 嵌套深度（根 span = 0）
  taskId?: string;        // 关联任务节点（Orchestrator 用，S0 暂留可选）
}
```

### 2. spanId 生成器（trace.ts）

```ts
export function generateSpanId(): string {
  const ts = Date.now();
  const rand = Math.random().toString(36).slice(2, 8);
  return `s_${ts}_${rand}`;
}
```
（格式对齐 `generateTraceId` 的 `t_` 前缀，span 用 `s_`）

### 3. ALS 上下文传播（新文件 trace-span-als.ts）

照 `turn-timing-als.ts` 模式：

```ts
import { AsyncLocalStorage } from "node:async_hooks";
import type { TraceSpanContext } from "./trace.js";

export const traceSpanAls = new AsyncLocalStorage<TraceSpanContext>();

/** 取当前 span 上下文（无则 undefined） */
export function currentSpan(): TraceSpanContext | undefined {
  return traceSpanAls.getStore();
}

/** 在 span 上下文里执行 fn；fn 内的 appendTraceLog 自动带 span 字段 */
export function runSpan<R>(span: TraceSpanContext, fn: () => R): R {
  return traceSpanAls.run(span, fn);
}
```

### 4. appendTraceLog 合并 span 字段（trace.ts）

```ts
export async function appendTraceLog(
  dataDir: string,
  userId: string,
  traceId: string,
  record: Record<string, unknown>
): Promise<void> {
  const span = currentSpan();   // 从 ALS 取
  const merged = span
    ? { ...record, span_id: span.spanId, parent_span_id: span.parentSpanId, depth: span.depth, task_id: span.taskId }
    : record;                    // 无 span → 原样，完全兼容
  // ... 其余不变，写 merged
}
```

字段名用 `span_id / parent_span_id / depth / task_id`（snake_case，对齐现有 `trace_id / event` 命名风格）。

### 5. 入口 span 构造 helper（trace.ts）

```ts
/** 构造根 span（主 agent / 父 LLM turn 用） */
export function rootSpan(traceId: string, taskId?: string): TraceSpanContext {
  return { traceId, spanId: generateSpanId(), depth: 0, taskId };
}

/** 构造子 span（子 agent 用，parent 为父 span） */
export function childSpan(parent: TraceSpanContext, taskId?: string): TraceSpanContext {
  return { traceId: parent.traceId, spanId: generateSpanId(), parentSpanId: parent.spanId, depth: parent.depth + 1, taskId };
}
```

> S0 不在任何调用点接入 rootSpan/childSpan——只提供 helper。S2 SubAgentRunner 用 `childSpan` + `runSpan` 包裹子 agent 循环，子 agent 内的 appendTraceLog 自动带字段。S6 Orchestrator 用 `rootSpan` 包裹 planner turn。

## 改动清单

| 文件 | 改动 |
|---|---|
| `packages/backend/src/agents/trace.ts` | 加 `TraceSpanContext` 类型、`generateSpanId()`、`rootSpan()`、`childSpan()`；`appendTraceLog` 合并 ALS span 字段 |
| `packages/backend/src/agents/trace-span-als.ts`（新） | `traceSpanAls` ALS 实例 + `currentSpan()` + `runSpan()` |

**不改**：agent-flow.ts、wrapTool.ts、generate-chat-guidance.ts、chat-send-routes.ts 的 17 个 appendTraceLog 调用点（零回归）。
**不改**：trace-routes.ts、DebugPage（读取侧透传，自动兼容）。

## 验证

### 单元测试（新增到 trace.test.ts）

1. **嵌套 span 写入**：`runSpan(rootSpan, () => appendTraceLog(...))` → 读回的 record 含 `span_id / depth=0`；嵌套 `runSpan(childSpan, () => appendTraceLog(...))` → record 含 `parent_span_id / depth=1`
2. **ALS 传播**：`runSpan` 外的 `appendTraceLog` 不含 span 字段（兼容性）；`runSpan` 内跨 await 仍能取到 span
3. **向后兼容**：不传 span（现有 17 调用点模式）的 record 不含新字段，`readTraceLog` 正常读
4. **spanId/traceId 格式**：`generateSpanId` 返回 `s_` 前缀，`generateTraceId` 返回 `t_` 前缀
5. **childSpan 深度**：`childSpan(rootSpan).depth === 1`，`childSpan(childSpan(rootSpan)).depth === 2`

### 回归

- 跑 `packages/backend` mock 测试（`npm test`），确认现有 trace 写入/读取测试全绿
- 跑 `node scripts/test.mjs smoke` 确认无跨包回归

### 命令

```bash
cd packages/backend && npm test -- trace   # trace 相关测试
node scripts/test.mjs smoke                # 全 smoke
```

## 完成定义

- trace.ts + trace-span-als.ts 改完
- 新增单测全绿，现有 trace 测试无回归
- smoke 全绿
- commit（`[测试:smoke:passed]`）→ 进 S1
