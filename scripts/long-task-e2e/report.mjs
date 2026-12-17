/**
 * report.mjs — 报告生成（单用例 JSON + 汇总 INDEX.md）。
 */

import fse from "fs-extra";
import path from "node:path";

/**
 * 写单用例报告 JSON。
 */
export async function writeCaseReport(resultsRoot, evalResult) {
  const caseDir = path.join(resultsRoot, evalResult.caseId);
  await fse.ensureDir(caseDir);
  await fse.writeJson(path.join(caseDir, "report.json"), evalResult, { spaces: 2 });
}

/**
 * 更新汇总 INDEX.md。
 * @param {Array<object>} allResults - 所有用例的 evalResult（含已跑 + 历史跳过的）
 * @param {string} resultsRoot
 */
export async function writeSummaryIndex(allResults, resultsRoot) {
  const lines = [];
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  lines.push(`# 长程任务测试结果 (${now})\n`);

  const passCount = allResults.filter((r) => r.status === "pass").length;
  const failCount = allResults.filter((r) => r.status === "fail").length;
  const timeoutCount = allResults.filter((r) => r.status === "timeout").length;
  lines.push(`**总计 ${allResults.length} 用例：✅pass ${passCount}  ❌fail ${failCount}  ⏱timeout ${timeoutCount}**\n`);

  lines.push("| 用例 | 类别 | 状态 | 耗时 | 数据目录 | trace_id | 失败项 |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const r of allResults) {
    const icon = r.status === "pass" ? "✅" : r.status === "timeout" ? "⏱" : "❌";
    const dataDir = `results/${r.caseId}/${r.userId}/`;
    const trace = r.traceId ?? "-";
    const fail = r.failReasons?.length ? r.failReasons.join("; ") : "-";
    lines.push(`| ${r.caseId} ${r.title ?? ""} | ${r.category} | ${icon}${r.status} | ${r.durationSec ?? "?"}s | ${dataDir} | ${trace} | ${fail} |`);
  }
  lines.push("");

  // 人工评审启动说明
  lines.push("## 人工评审\n");
  lines.push("指向某用例保留的数据目录启动服务，浏览器打开看实际生成的页面：\n");
  lines.push("```bash");
  lines.push('DATA_DIR=scripts/long-task-e2e/results/<caseId> PORT=3101 npx tsx packages/backend/src/index.ts');
  lines.push("# 浏览器开 http://localhost:3101 ，userId 填对应 lt-NN");
  lines.push("```\n");

  await fse.writeFile(path.join(resultsRoot, "INDEX.md"), lines.join("\n"), "utf-8");
}

/**
 * 打印单用例结果到控制台。
 */
export function printCaseResult(r) {
  const icon = r.status === "pass" ? "✅" : r.status === "timeout" ? "⏱" : "❌";
  console.log(`\n${icon} ${r.caseId} [${r.category}] ${r.title}`);
  console.log(`   状态: ${r.status}${r.failReasons?.length ? " — " + r.failReasons.join("; ") : ""}`);
  console.log(`   耗时: ${r.durationSec ?? "?"}s`);
  console.log(`   batch: ${r.batchId ?? "(无)"}  trace: ${r.traceId ?? "(无)"}  子任务: ${r.subtaskSummary?.length ?? 0} 个`);
  if (r.layers?.hardErrors?.sseErrorCount > 0) {
    console.log(`   SSE 错误: ${r.layers.hardErrors.sseErrorCount} 条`);
    for (const e of r.layers.hardErrors.sseErrors) {
      console.log(`     - ${e.errorType}: ${e.content.slice(0, 120)}`);
    }
  }
  console.log(`   数据目录: results/${r.caseId}/${r.userId}/`);
}
