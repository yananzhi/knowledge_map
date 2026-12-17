/**
 * selfcheck/report.ts — L2 结果模型：同一数据源，JSON 给 LLM，markdown 给人看。
 *
 * markdown 三节：
 *  1. 有修复工具（fix.toolHint 存在）—— LLM 可直接出方案调工具（仍需确认+快照）；
 *  2. 需 LLM 判断（有 fix 但无 toolHint）—— 出方案走手册；
 *  3. 手动处理/纯提示（无 fix 或 fixability=C）—— 人看 detail 动手。
 */

import type {
  ProbeContext,
  SelfcheckFinding,
  SelfcheckLevel,
  SelfcheckReport,
} from "./types.js";

export function buildReport(
  findings: readonly SelfcheckFinding[],
  ctx: Pick<ProbeContext, "dataDir" | "userId">,
): SelfcheckReport {
  const byLevel: Record<SelfcheckLevel, number> = { info: 0, warn: 0, error: 0 };
  let withToolHint = 0;
  let withoutFix = 0;
  for (const f of findings) {
    byLevel[f.level] += 1;
    if (f.fix?.toolHint) withToolHint += 1;
    if (!f.fix) withoutFix += 1;
  }
  return {
    version: 1,
    env: { dataDir: ctx.dataDir, userId: ctx.userId, ranAt: new Date().toISOString() },
    summary: { total: findings.length, byLevel, withToolHint, withoutFix },
    findings: [...findings],
  };
}

export function renderMarkdownReport(report: SelfcheckReport): string {
  const lines: string[] = [];
  lines.push(`# 自检报告（${report.env.userId}，${report.env.ranAt}）`);
  lines.push("");
  lines.push(
    `共 ${report.summary.total} 条：info ${report.summary.byLevel.info} / ` +
      `warn ${report.summary.byLevel.warn} / error ${report.summary.byLevel.error}；` +
      `有修复工具 ${report.summary.withToolHint} 条，无 fix ${report.summary.withoutFix} 条。`,
  );
  lines.push("");
  lines.push("所有修盘动作一律确认（含错位+方案+修复后效果）+ 修前 Git 快照，可回退。");
  lines.push("");

  const withTool = report.findings.filter((f) => f.fix?.toolHint);
  const needJudge = report.findings.filter((f) => f.fix && !f.fix.toolHint);
  const manual = report.findings.filter((f) => !f.fix);

  lines.push(`## 1. 有修复工具（${withTool.length}）`);
  lines.push("");
  if (withTool.length === 0) {
    lines.push("无。");
  } else {
    withTool.forEach((f, i) => {
      lines.push(`### 1.${i + 1} [${f.checkId}/${f.level}] ${f.title}`);
      lines.push("");
      lines.push(f.detail);
      lines.push("");
      lines.push(`- 工具：\`${f.fix?.toolHint?.tool ?? ""}\` 参数：\`${JSON.stringify(f.fix?.toolHint?.args ?? {})}\``);
      lines.push(`- 复检：重跑 ${f.fix?.recheck.probe ?? ""}，期望：${f.fix?.recheck.expect ?? ""}`);
    });
  }
  lines.push("");
  lines.push(`## 2. 需 LLM 判断（${needJudge.length}）`);
  lines.push("");
  if (needJudge.length === 0) {
    lines.push("无。");
  } else {
    needJudge.forEach((f, i) => {
      lines.push(`### 2.${i + 1} [${f.checkId}/${f.level}] ${f.title}`);
      lines.push("");
      lines.push(f.detail);
      lines.push("");
      lines.push(`手册：${f.fix?.manualGuide ?? ""}`);
      lines.push(`复检：重跑 ${f.fix?.recheck.probe ?? ""}，期望：${f.fix?.recheck.expect ?? ""}`);
    });
  }
  lines.push("");
  lines.push(`## 3. 手动处理/纯提示（${manual.length}）`);
  lines.push("");
  if (manual.length === 0) {
    lines.push("无。");
  } else {
    manual.forEach((f, i) => {
      lines.push(`### 3.${i + 1} [${f.checkId}/${f.level}] ${f.title}`);
      lines.push("");
      lines.push(f.detail);
    });
  }
  lines.push("");
  return lines.join("\n");
}
