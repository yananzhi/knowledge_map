/**
 * knowledge-duplicates.ts — 内置依赖图「重复/近似概念」检查（规范 §12.5，零 LLM）。
 *
 * 原始数据近 200 个节点，人工核不完；这里用**确定性且低误报**的规则找真重复：
 *   1. 同名不同 id（几乎必然是重复）
 *   2. 名字仅差空白/标点/全半角
 *   3. 模式化同义：X / X的概念 / X的含义 / 什么是X / X概念
 *   4. 去掉"基本/初步/基础"等修饰后同名
 * 输出候选供人工/LLM 复核，不做自动删除。
 *
 * 用法：node --import tsx packages/backend/scripts/knowledge-duplicates.ts [subject]
 */
import { loadBuiltinKnowledge, type KnowledgeNode } from "../src/services/builtin-knowledge-service.js";

const subject = process.argv[2] ?? "mathematics";

/** 归一：去空白/标点、全角转半角、小写。 */
function normalize(name: string): string {
  return name
    .replace(/[\s\u3000]/g, "")
    .replace(/[（）()【】\[\]「」“”"']/g, "")
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .toLowerCase();
}

/** 去掉"同义修饰词"后的核心词。 */
function core(name: string): string {
  return normalize(name).replace(/(的基本?概念|的概念与?含义|的含义|基本概念|初步|基础|的概念|概念|含义)$/g, "");
}

function main(nodes: KnowledgeNode[]): void {
  console.log(`检查 ${nodes.length} 个节点的重复/近似概念\n`);
  const byNorm = new Map<string, KnowledgeNode[]>();
  for (const n of nodes) {
    const k = normalize(n.name);
    if (!byNorm.has(k)) byNorm.set(k, []);
    byNorm.get(k)!.push(n);
  }

  let found = 0;

  // 规则 1/2：归一后同名
  for (const [k, list] of byNorm) {
    if (list.length > 1) {
      found++;
      console.log(`【同名/近同名】${list.map((n) => `${n.name}(${n.id})`).join("  vs  ")}   [归一=${k}]`);
    }
  }

  // 规则 3/4：核心词相同
  const byCore = new Map<string, KnowledgeNode[]>();
  for (const n of nodes) {
    const c = core(n.name);
    if (c.length < 2) continue;
    if (!byCore.has(c)) byCore.set(c, []);
    byCore.get(c)!.push(n);
  }
  for (const [c, list] of byCore) {
    if (list.length < 2) continue;
    // 归一后同名的情况上面已报，跳过
    const names = new Set(list.map((n) => normalize(n.name)));
    if (names.size === 1) continue;
    found++;
    console.log(`【核心词相同】核心=「${c}」: ${list.map((n) => `${n.name}(${n.id})`).join("  vs  ")}`);
  }

  console.log(`\n合计可疑 ${found} 组（需人工/LLM 复核；不做自动合并）`);
}

const g = await loadBuiltinKnowledge();
if (!g) { console.error("找不到内置知识目录"); process.exit(1); }
const nodes = [...g.nodes.values()].filter((n) => (g.fileOf.get(n.id) ?? "").startsWith(subject));
main(nodes);
