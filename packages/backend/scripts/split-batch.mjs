/**
 * split-batch.mjs — 把一个批次切成更小的子批（供上下文受限的 agent 使用）。
 *
 * 教训：44 个节点一批会让 agent 上下文耗尽（batch-2/batch-5 都没产出）。
 * 实测 batch-3/batch-4（各 44）能完成，但 2/5 失败 ⇒ 改小更稳。
 *
 * 用法：node --import tsx packages/backend/scripts/split-batch.mjs <batch-N.json> [--size 12]
 */
import fs from "node:fs";
import path from "node:path";

const src = process.argv[2];
const sizeArg = process.argv.indexOf("--size");
const SIZE = sizeArg >= 0 ? Number(process.argv[sizeArg + 1]) : 12;
if (!src) { console.error("用法: split-batch.mjs <batch-N.json> [--size N]"); process.exit(1); }

const dir = path.dirname(src);
const items = JSON.parse(fs.readFileSync(src, "utf8"));
const base = path.basename(src, ".json");

let part = 0;
for (let i = 0; i < items.length; i += SIZE) {
  part++;
  const chunk = items.slice(i, i + SIZE);
  const out = path.join(dir, `${base}-part${part}.json`);
  fs.writeFileSync(out, JSON.stringify(chunk, null, 2) + "\n", "utf8");
  const roots = chunk.filter((c) => c.prerequisites.length === 0).length;
  console.log(`  ${base}-part${part}.json  ${chunk.length} 个（无前置 ${roots}）`);
}
console.log(`\n共 ${part} 个子批，每批 ${SIZE} 个`);
