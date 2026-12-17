/**
 * registry.ts — 通用 SubAgentRunner 注册表 + 运行入口（S1 空壳）。
 *
 * 注册表机制：每种子 agent 类型（explore/review/page-gen/animation-gen）注册
 * 一个 SubAgentSpec。runSubAgent 按 input.type 查 spec 并执行。
 *
 * S1 实现：
 * - registerSubAgent / getSubAgentSpec 可用
 * - runSubAgent：未注册抛错；已注册但循环未实现抛 "not implemented (S2)"
 *
 * S2 将在 runSubAgent 内实现真实循环（隔离上下文 streamText + 独立 toolQueue
 * + childSpan 嵌套 trace + raw-log + 计时归因）。
 * S3/S4 收编 explore/review 时，它们的 spec 会在这里注册。
 */

import type {
  SubAgentSpec,
  SubAgentType,
  SubAgentRunInput,
  SubAgentRunResult,
} from "./types.js";
import { runSubAgentLoop } from "./runner.js";

const REGISTRY = new Map<SubAgentType, SubAgentSpec>();

/** 注册一个子 agent 类型的规格（重复注册同 type 会覆盖） */
export function registerSubAgent(spec: SubAgentSpec): void {
  REGISTRY.set(spec.type, spec);
}

/** 查询某类型的 spec（未注册返回 undefined） */
export function getSubAgentSpec(type: SubAgentType): SubAgentSpec | undefined {
  return REGISTRY.get(type);
}

/** 列出所有已注册类型（调试/可观测性用） */
export function listRegisteredSubAgentTypes(): SubAgentType[] {
  return [...REGISTRY.keys()];
}

/**
 * 子 agent 运行入口。
 * - 未注册类型 → 抛 "not registered"
 * - 已注册类型 → 调 runSubAgentLoop 跑通用循环（S2 实现）
 */
export async function runSubAgent(input: SubAgentRunInput): Promise<SubAgentRunResult> {
  const spec = REGISTRY.get(input.type);
  if (!spec) {
    throw new Error(`SubAgentRunner: type "${input.type}" not registered`);
  }
  return runSubAgentLoop(input, spec);
}
