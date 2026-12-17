/**
 * knowledge-integrity.ts — 内置依赖图的**字段完整性与取值合法性**审计（零 LLM）。
 *
 * 覆盖面/方向/环都查过了，这里查"数据本身写得规不规范"：
 *   1. 必填字段缺失（description / level / type / domain）
 *   2. level 取值越界（只允许 elementary/middle-school/high-school）
 *   3. type 取值越界（只允许 concept/skill）
 *   4. id 格式（服务层的 DEP_NODE_ID_RE）
 *   5. 描述过短/占位（"暂无"、单字、"TODO" 之类）
 *   6. 边 type 分布（required / helpful），以及悬空边
 *   7. concept 描述里出现"会/能"类操作动词（concept 讲理解、skill 讲会做，混了要复核）
 *
 * 用法：node --import tsx packages/backend/scripts/knowledge-integrity.ts [subject]
 */
import { loadBuiltinKnowledge } from "../src/services/builtin-knowledge-service.js";

const subject = process.argv[2] ?? "mathematics";
const NODE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LEVELS = new Set(["elementary", "middle-school", "high-school"]);
const TYPES = new Set(["concept", "skill"]);
/** concept 描述里不该出现的"操作型"开头（skill 才讲"会做"）。 */
const SKILLY_VERBS = ["会计算", "会求", "会解", "会用", "会画", "会作", "能进行", "熟练"];

const g = await loadBuiltinKnowledge();
if (!g) { console.error("找不到内置知识目录"); process.exit(1); }

const all = [...g.nodes.values()];
const nodes = all.filter((n) => (g.fileOf.get(n.id) ?? "").startsWith(subject));
const ids = new Set(nodes.map((n) => n.id));

const problems: string[] = [];
const warnings: string[] = [];

for (const n of nodes) {
  if (!NODE_ID_RE.test(n.id)) problems.push(`id 非法: ${n.id}`);
  if (!n.name || !n.name.trim()) problems.push(`缺 name: ${n.id}`);
  if (!n.description || !n.description.trim()) problems.push(`缺 description: ${n.name}(${n.id})`);
  else if (n.description.trim().length < 8) warnings.push(`描述过短: ${n.name} — "${n.description.trim()}"`);
  if (!n.level) problems.push(`缺 level: ${n.name}(${n.id})`);
  else if (!LEVELS.has(n.level)) problems.push(`level 非法「${n.level}」: ${n.name}`);
  if (!n.type) problems.push(`缺 type: ${n.name}(${n.id})`);
  else if (!TYPES.has(n.type)) problems.push(`type 非法「${n.type}」: ${n.name}`);
  if (!n.domain) warnings.push(`缺 domain: ${n.name}(${n.id})`);
  // concept 描述若以操作动词开头，疑似应为 skill
  if (n.type === "concept" && n.description) {
    const d = n.description.trim();
    if (SKILLY_VERBS.some((v) => d.startsWith(v))) {
      warnings.push(`concept 描述像 skill: ${n.name} — "${d.slice(0, 30)}…"`);
    }
  }
}

// 边：从文件直接读（服务的索引不含 type，审计要按 type 分类）
const { default: fs } = await import("node:fs");
const { parse } = await import("yaml");
const doc = parse(fs.readFileSync("knowledge/mathematics/mathematics.yaml", "utf8"));
let required = 0, helpful = 0, other = 0, dangling = 0;
const helpfulEdges: string[] = [];
for (const e of doc.edges ?? []) {
  if (e.type === "helpful") {
    helpful++;
    helpfulEdges.push(`${g.nodes.get(e.from)?.name ?? e.from} ⇢ ${g.nodes.get(e.to)?.name ?? e.to}`);
  } else if (e.type === "required" || e.type === undefined) required++;
  else other++;
  if (!ids.has(e.from) || !ids.has(e.to)) dangling++;
}

console.log(`审计 ${nodes.length} 个节点、${(doc.edges ?? []).length} 条边\n`);
console.log(`边类型：required ${required} / helpful ${helpful} / 其它 ${other}`);
console.log(`悬空边：${dangling}\n`);

if (helpfulEdges.length > 0) {
  console.log(`【helpful 边】${helpfulEdges.length} 条（"有帮助但非必需"，默认查询不含）：`);
  for (const h of helpfulEdges) console.log(`  ⇢ ${h}`);
  console.log();
}

console.log(`【错误】${problems.length} 项`);
for (const p of problems) console.log(`  ✗ ${p}`);
console.log(`\n【待复核】${warnings.length} 项`);
for (const w of warnings) console.log(`  ! ${w}`);
