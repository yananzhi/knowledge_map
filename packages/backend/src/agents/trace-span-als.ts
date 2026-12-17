import { AsyncLocalStorage } from "node:async_hooks";
import type { TraceSpanContext } from "./trace.js";

/**
 * 模块级 AsyncLocalStorage：让子 agent（SubAgentRunner）在隔离上下文里执行时，
 * 其内部所有 appendTraceLog 调用自动带上 span_id / parent_span_id / depth / task_id
 * 嵌套字段——不需要给每个 trace 写入点显式传 span。
 *
 * 用法（S2 SubAgentRunner 接入）：
 *   const span = childSpan(parentSpan, taskId);
 *   await runSpan(span, async () => {
 *     await appendTraceLog(...);  // 自动带 span 字段
 *     await streamText(...);      // 内部任何 await 链上的 appendTraceLog 也带
 *   });
 *
 * 向后兼容：未在 runSpan 内调用的 appendTraceLog（现有 17 个调用点）取不到 span，
 * 记录里不含新字段，行为与扩展前完全一致。
 *
 * 降级：若 AI SDK streamText 跨 await 丢失 async context（store 为 undefined），
 * appendTraceLog 拿不到 span，记录退化为无 span 字段——不影响主 agent 流的 trace。
 */
export const traceSpanAls = new AsyncLocalStorage<TraceSpanContext>();

/** 取当前 span 上下文（无则 undefined） */
export function currentSpan(): TraceSpanContext | undefined {
  return traceSpanAls.getStore();
}

/** 在 span 上下文里执行 fn；fn 内的 appendTraceLog 自动带 span 字段 */
export function runSpan<R>(span: TraceSpanContext, fn: () => R): R {
  return traceSpanAls.run(span, fn);
}
