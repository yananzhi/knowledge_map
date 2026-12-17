/**
 * selfcheck/runner.ts — L1 运行器：全量/按分类/按单个，fail-open，并发限 2。
 *
 * 单个探针抛错 ⇒ 转成一条 error finding（checkId 保持原探针 id），不阻断全量。
 */

import type {
  ProbeContext,
  SelfcheckFinding,
  SelfcheckProbe,
} from "./types.js";

export interface RunProbesOptions {
  /** 并发上限（默认 2，见第一层设计 §4）。 */
  readonly concurrency?: number;
}

export interface RunProbesResult {
  readonly findings: SelfcheckFinding[];
  /** 探针抛错转成的条数（fail-open 计数）。 */
  readonly probeErrors: number;
  readonly durationMs: number;
}

function toProbeErrorFinding(probe: SelfcheckProbe, err: unknown): SelfcheckFinding {
  const message = err instanceof Error ? err.message : String(err);
  return {
    checkId: probe.id,
    level: "error",
    title: `探针 ${probe.id} 执行失败（fail-open，不阻断全量）`,
    detail: `探针 ${probe.id}（${probe.title}）运行时抛错，已跳过不阻断其他探针。错误：${message}。下一步：看后端日志定位该探针实现，重跑单个探针验证。`,
    evidence: {},
  };
}

export async function runProbes(
  probeList: readonly SelfcheckProbe[],
  ctx: ProbeContext,
  opts: RunProbesOptions = {},
): Promise<RunProbesResult> {
  const started = Date.now();
  const concurrency = Math.max(1, opts.concurrency ?? 2);
  const findings: SelfcheckFinding[] = [];
  let probeErrors = 0;

  for (let i = 0; i < probeList.length; i += concurrency) {
    const batch = probeList.slice(i, i + concurrency);
    const settled = await Promise.all(
      batch.map(async (probe) => {
        try {
          return await probe.run(ctx);
        } catch (err) {
          probeErrors += 1;
          return [toProbeErrorFinding(probe, err)];
        }
      }),
    );
    for (const list of settled) findings.push(...list);
  }

  findings.sort((a, b) => {
    if (a.checkId !== b.checkId) return a.checkId < b.checkId ? -1 : 1;
    const aFile = a.evidence.diskFile ?? "";
    const bFile = b.evidence.diskFile ?? "";
    return aFile < bFile ? -1 : aFile > bFile ? 1 : 0;
  });

  return { findings, probeErrors, durationMs: Date.now() - started };
}
