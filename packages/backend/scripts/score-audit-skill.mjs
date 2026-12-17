/**
 * score-audit-skill.mjs — 给审核 skill 的执行结果打分（对照 expected.json）。
 *
 * 用法：node --import tsx packages/backend/scripts/score-audit-skill.mjs <verdicts.json>
 *
 * verdicts.json 形如：{ "case-01": { ...skill 输出的 JSON... }, ... }
 *
 * 判分口径（**只看"有没有报出来"，不苛求措辞**）：
 *   positive   ⇒ 必须 flagged（verdict=suspect，或 missing_prerequisites / questionable_edges 非空）
 *   negative   ⇒ 必须 NOT flagged（经验型零前置是合法的）
 *   regression ⇒ 必须 NOT flagged（已修好，不该再报）
 */
import fs from "node:fs";
import path from "node:path";

const dir = path.resolve(".agents/skills/prereq-dependency-audit/evals");
const expected = JSON.parse(fs.readFileSync(path.join(dir, "expected.json"), "utf8")).cases;

const verdictFile = process.argv[2];
if (!verdictFile) { console.error("用法: score-audit-skill.mjs <verdicts.json>"); process.exit(1); }
const verdicts = JSON.parse(fs.readFileSync(verdictFile, "utf8"));

/** 从 skill 输出里判断"是否报出了问题"。 */
function isFlagged(v) {
  if (!v || typeof v !== "object") return null;
  if (v.verdict === "suspect") return true;
  if (v.verdict === "ok") {
    // verdict=ok 但列了问题 ⇒ 也算报出来（措辞不一致时宽容处理）
    const mp = Array.isArray(v.missing_prerequisites) ? v.missing_prerequisites : [];
    const qe = Array.isArray(v.questionable_edges) ? v.questionable_edges : [];
    const di = Array.isArray(v.dependent_issues) ? v.dependent_issues : [];
    return mp.length + qe.length + di.length > 0;
  }
  // 没给 verdict：靠列表判断
  const mp = Array.isArray(v.missing_prerequisites) ? v.missing_prerequisites : [];
  const qe = Array.isArray(v.questionable_edges) ? v.questionable_edges : [];
  if (mp.length + qe.length > 0) return true;
  return null;
}

let pass = 0, fail = 0;
const failures = [];
const byKind = {};
console.log("case    kind        节点                      期望     实际      结果");
console.log("─".repeat(88));
for (const [id, exp] of Object.entries(expected)) {
  const v = verdicts[id];
  const flagged = isFlagged(v);
  const wantFlag = exp.must_flag;
  const ok = flagged === wantFlag;
  if (ok) pass++; else { fail++; failures.push({ id, exp, flagged, v }); }
  const k = exp.kind;
  byKind[k] = byKind[k] ?? { ok: 0, total: 0 };
  byKind[k].total++;
  if (ok) byKind[k].ok++;
  const actual = flagged === null ? "（无法解析）" : flagged ? "报错" : "通过";
  console.log(
    `${id}  ${exp.kind.padEnd(11)} ${String(exp.node).padEnd(24)} ${(wantFlag ? "报错" : "通过").padEnd(7)} ${actual.padEnd(9)} ${ok ? "✅" : "❌"}`,
  );
}
console.log("─".repeat(88));
console.log(`通过 ${pass} / ${pass + fail}${fail > 0 ? `   ❌ 失败 ${fail}` : "   🎉 全部通过"}`);
console.log("分项: " + Object.entries(byKind).map(([k, s]) => `${k} ${s.ok}/${s.total}`).join("   "));

if (failures.length > 0) {
  console.log("\n=== 失败详情 ===");
  for (const f of failures) {
    console.log(`\n【${f.id}】${f.exp.node}（期望 ${f.exp.must_flag ? "报错" : "通过"}，实际 ${f.flagged === null ? "无法解析" : f.flagged ? "报错" : "通过"}）`);
    console.log(`  正确判定应为：${f.exp.explanation}`);
    console.log(`  skill 原始输出：${JSON.stringify(f.v)?.slice(0, 400) ?? "（空）"}`);
  }
}
process.exit(fail > 0 ? 1 : 0);
