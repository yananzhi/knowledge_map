/**
 * rebuild-math.mjs —— 从原始文件重建数学依赖图（一次性、权威修复）。
 *
 * 根因（已用金标准对验证）：原始文件（提交 72d9c4b）用的是**相反约定**：
 *   from = 前置（先学），to = 依赖方（后学）
 * 而项目 schema / 校验器 / Agent 工具用的是：
 *   from = 依赖方，to = 前置
 * 原文件 15 个金标准对里 13 个反向、0 个正确 ⇒ 整体反向。
 *
 * 因此此前几轮的"逐条修"把文件改成了**新旧约定混杂**。本脚本做权威重建：
 *   1. 取原始 middle-school + high-school 全部节点/边
 *   2. **整体翻向**（from↔to，保留 type）
 *   3. 叠加本轮合法新增：14 个配对 skill + 1 个节点（二元一次不等式组）
 *   4. 输出单文件 mathematics.yaml
 *
 * 用法：node --import tsx packages/backend/scripts/rebuild-math.mjs [--apply]
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const ORIG_COMMIT = "72d9c4b";
const file = "knowledge/mathematics/mathematics.yaml";
const apply = process.argv.includes("--apply");

const nodes = [];
const edges = [];
const seen = new Set();
for (const src of ["middle-school.yaml", "high-school.yaml"]) {
  const raw = execSync(`git show ${ORIG_COMMIT}:knowledge/mathematics/${src}`, { encoding: "utf8" });
  const doc = parseYaml(raw);
  for (const n of doc.nodes ?? []) {
    if (seen.has(n.id)) { console.error(`重复节点 id: ${n.id}`); process.exit(1); }
    seen.add(n.id);
    nodes.push(n);
  }
  for (const e of doc.edges ?? []) edges.push({ from: e.from, to: e.to, type: e.type ?? "required", ...(e.required_level ? { required_level: e.required_level } : {}) });
}

console.log(`原始：节点 ${nodes.length}，边 ${edges.length}`);

// --- 整体翻向：from = 依赖方 ⟵ 原文件 from 是前置 ---
let flipped = edges.map((e) => ({ ...e, from: e.to, to: e.from }));
// 去重（翻向后可能出现重复）
const key = new Set();
flipped = flipped.filter((e) => {
  const k = `${e.from}->${e.to}`;
  if (key.has(k)) return false;
  key.add(k);
  return true;
});
console.log(`翻向后：边 ${flipped.length}`);

// --- 叠加合法新增 ---
const LEVEL = { elementary: 0, "middle-school": 1, "high-school": 2 };
const byName = new Map(nodes.map((n) => [n.name, n]));

// 新增 14 个配对 skill（前置 = 同概念的 concept）
const NEW_SKILLS = [
  ["math.hs.conic.ellipse-equation", "求椭圆的标准方程", "high-school", "椭圆", "会根据焦点位置与已知条件求椭圆的标准方程，并求其离心率。"],
  ["math.hs.conic.hyperbola-asymptote", "求双曲线的渐近线", "high-school", "双曲线", "会由双曲线方程写出渐近线方程，并利用渐近线解决基本问题。"],
  ["math.hs.conic.parabola-focus", "抛物线焦半径的应用", "high-school", "抛物线", "会用抛物线的定义与焦半径公式解决距离与最值问题。"],
  ["math.hs.curve.trajectory", "求轨迹方程", "high-school", "曲线与方程", "会用直接法与定义法求动点的轨迹方程。"],
  ["math.hs.exp.compare", "比较指数式的大小", "high-school", "指数函数", "会利用指数函数的单调性比较幂的大小。"],
  ["math.hs.exp.power-op", "指数幂的运算与化简", "high-school", "根式与分数指数幂", "会进行根式与分数指数幂的互化，并熟练化简指数幂表达式。"],
  ["math.hs.log.op", "对数运算与换底公式", "high-school", "对数的概念与运算", "会运用积商幂的对数运算法则与换底公式进行对数运算。"],
  ["math.hs.log.solve-inequality", "解简单对数不等式", "high-school", "对数函数", "会利用对数函数的单调性解简单对数不等式。"],
  ["math.hs.logic.negate", "写命题的否定与逆否命题", "high-school", "命题与真假", "会写出命题的否定、逆命题、否命题与逆否命题，并判断真假关系。"],
  ["math.hs.logic.quantifier-negate", "含量词命题的否定", "high-school", "全称量词与存在量词", "会正确写出全称命题与特称命题的否定。"],
  ["math.hs.logic.judge-sufficiency", "判断充分必要条件", "high-school", "充分条件与必要条件", "会用集合包含关系判断两个条件之间的充分性、必要性与充要性。"],
  ["math.hs.power.compare", "利用幂函数单调性比较大小", "high-school", "幂函数", "会根据幂函数的单调性比较同指数幂的大小。"],
  ["math.ms.geometry.line-angle-apply", "平行线的判定与性质应用", "middle-school", "相交线与平行线", "会运用平行线的判定定理与性质定理进行推理与计算。"],
  ["math.ms.geometry.rotation-draw", "作旋转与对称图形", "middle-school", "旋转与对称", "会按给定条件作出旋转、轴对称与中心对称图形。"],
];
// 新增 1 个节点
const NEW_NODES = [
  { id: "math.hs.inequality.system-linear", name: "二元一次不等式组", type: "concept", level: "high-school", domain: "mathematics", description: "理解二元一次不等式（组）表示的平面区域，会在坐标系中画出其解集区域。", prereq: "不等式的基本性质" },
];

let addedSkill = 0, addedNode = 0;
for (const [id, name, level, prereqName, desc] of NEW_SKILLS) {
  if (seen.has(id)) continue;
  const pre = byName.get(prereqName);
  if (!pre) { console.log(`跳过 skill（前置缺失 ${prereqName}）: ${name}`); continue; }
  nodes.push({ id, name, type: "skill", level, domain: "mathematics", description: desc });
  seen.add(id);
  flipped.push({ from: id, to: pre.id, type: "required" });
  addedSkill++;
}
for (const n of NEW_NODES) {
  if (seen.has(n.id)) continue;
  const pre = byName.get(n.prereq);
  if (!pre) { console.log(`跳过节点（前置缺失 ${n.prereq}）: ${n.name}`); continue; }
  nodes.push({ id: n.id, name: n.name, type: n.type, level: n.level, domain: n.domain, description: n.description });
  seen.add(n.id);
  flipped.push({ from: n.id, to: pre.id, type: "required" });
  addedNode++;
}
console.log(`新增：skill ${addedSkill}，节点 ${addedNode}`);

// --- 自检：level 倒挂 / 环 ---
const byId = new Map(nodes.map((n) => [n.id, n]));
let inversions = [];
for (const e of flipped) {
  const a = byId.get(e.from), b = byId.get(e.to);
  if (!a || !b) continue;
  if ((LEVEL[b.level] ?? 9) > (LEVEL[a.level] ?? 9)) inversions.push(`${a.name}(${a.level}) → ${b.name}(${b.level})`);
}
console.log(`\n翻向后学段倒挂：${inversions.length}`);
for (const x of inversions.slice(0, 12)) console.log(`  ${x}`);

if (apply) {
  nodes.sort((a, b) => {
    const la = LEVEL[a.level] ?? 9, lb = LEVEL[b.level] ?? 9;
    return la !== lb ? la - lb : String(a.id).localeCompare(String(b.id));
  });
  fs.writeFileSync(file, stringifyYaml({ version: 1, nodes, edges: flipped }), "utf8");
  console.log(`\n已写回 ${file}：节点 ${nodes.length}，边 ${flipped.length}`);
} else {
  console.log("\n（未写盘；加 --apply 生效）");
}
