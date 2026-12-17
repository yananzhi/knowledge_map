/**
 * P1-6：回放 divergence 契约（Codex 式 function_call_output 契约的轻量版）。
 *
 * 回放时工具调用（名 + 参数）来自 mock＝录制原文，恒等；唯一真分歧源是
 * **执行结果**（accepted/result/rejection）——工具真实执行，代码/数据变了就可能
 * 与录制时不同（如录制 success，回放被 guard 拒绝）。
 *
 * 语义：
 * - 非 strict（默认，老行为）：一切只 warn，不抛。
 * - strict（三试点先行）：执行结果不一致即抛 ReplayDivergenceError（不要求
 *   args 同时一致——被 guard 拒绝的工具在 SDK 侧没有 input，正是点名正案）。
 *   个数/名/参对不上 → 仍只 warn（见下）。
 *
 * 为什么个数/名/参不对 strict 抛（与设计文档的差异）：旧录制里 response 与
 * toolResults 在文件层面就是错位的（如 93 round0 call=activate_skill 而
 * results=get_node）——录制器把 outer/inner 模型调用混进同一个 rounds 序列、
 * 用 outer roundIndex 配对的老 bug（P2-10 要治的根因之一）。在回放里调用身份
 * 由 mock 固定，名/数/参分歧只可能是录制器伪影；若 strict 对它们也抛，
 * 20/93 会因伪影恒红，strict 将不可用。真 orphan（代码变更新增工具调用）在
 * 回放里不可能出现（调用序列由录制固定），P2-10 修好录制器（真 ID + 分序列）
 * 后可再把 strict 拓宽到身份比对。
 *
 * 纯函数：keyless 可测。
 */
import type { ToolResultRecording } from "./recording-model.js";

export interface DivergenceInput {
  stepIndex: number;
  roundIndex: number;
  actual: ToolResultRecording[];
  recorded: ToolResultRecording[] | undefined;
}

export class ReplayDivergenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayDivergenceError";
  }
}

function verdictOf(r: { accepted: boolean; result: string }): string {
  return `${r.accepted ? "accepted" : "rejected"}(${r.result})`;
}

/**
 * 比较一轮的实际执行结果与录制。返回警告行（非 strict 下由调用方 warn）；
 * strict 下仅"同位同名同参、执行结果不一致"抛；其余分歧（录制器伪影类）只 warn。
 */
export function checkReplayDivergence(input: DivergenceInput, strict: boolean): string[] {
  const { stepIndex, roundIndex, actual, recorded } = input;
  if (!recorded) return [];
  const warnings: string[] = [];
  const report = (msg: string, strictThrow: boolean): void => {
    if (strict && strictThrow) throw new ReplayDivergenceError(msg);
    warnings.push(msg);
  };

  // 结构性：个数对不上 = 录制器伪影（回放调用序列由 mock 固定，真 orphan 不可能出现）。
  // 只 warn（P2-10 修好录制器后再拓宽）。
  if (actual.length !== recorded.length) {
    report(
      `[replay divergence] step=${stepIndex} round=${roundIndex}: ` +
      `tool count mismatch (recorded ${recorded.length}, replay got ${actual.length}) — ` +
      `likely recorder misalignment (see P2-10), not asserted`,
      false,
    );
    // 个数都对不上就别逐项比了（下标无意义），直接返回。
    return warnings;
  }

  for (let ti = 0; ti < actual.length; ti++) {
    const a = actual[ti];
    const r = recorded[ti];
    const where = `step=${stepIndex} round=${roundIndex} tool[${ti}]`;
    // 执行结果不一致 = 唯一真分歧（代码/数据变了，工具命运改变）。strict 下抛。
    // 注意：不要求 args 同时一致——被 guard 拒绝的工具在 SDK 侧没有 input
    //（args={}），而录制里有完整参数；这正是 P1-6 点名的正案
    //（录制 success → 回放被 guard 拒绝），必须抛。
    if (a.accepted !== r.accepted || a.result !== r.result) {
      report(
        `[replay divergence] ${where} tool=${a.toolName}: ` +
        `recorded ${verdictOf(r)} but replay got ${verdictOf(a)}`,
        true,
      );
      continue;
    }
    // 同位工具名对不上 = 录制器伪影类，只 warn。
    if (a.toolName !== r.toolName) {
      report(
        `[replay divergence] ${where}: tool name mismatch ` +
        `(recorded "${r.toolName}", replay got "${a.toolName}") — likely recorder misalignment, not asserted`,
        false,
      );
      continue;
    }
    // 参数对不上（且结果一致）= 录制器伪影/SDK 映射缺失类，只 warn。
    if (JSON.stringify(a.args) !== JSON.stringify(r.args)) {
      report(`[replay divergence] ${where} tool=${a.toolName}: args mismatch with recording — not asserted`, false);
    }
  }
  return warnings;
}
