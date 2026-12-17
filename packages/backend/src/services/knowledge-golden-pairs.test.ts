/**
 * knowledge-golden-pairs.test.ts — 内置依赖图的学科内必需前置回归。
 *
 * 背景：原始数据（提交 72d9c4b）的边方向与项目契约**整体相反**
 * 第六轮已修正为 from 是前置。本测试把复核过的前置对固化成回归基线：
 *   · 方向弄反 → 变红（这类错误曾在数据里大面积存在）
 *   · 边被删掉 → 变红
 * 同时守护结构健康：无环、无学段倒挂。
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  loadBuiltinKnowledge,
  clearBuiltinKnowledgeCache,
  collectPrerequisites,
  type BuiltinKnowledgeGraph,
} from "./builtin-knowledge-service.js";
import { GOLDEN_PAIRS, SCIENCE_GOLDEN_PAIRS, type GoldenPair } from "./knowledge-golden-pairs.js";

const LEVEL_RANK: Record<string, number> = { elementary: 0, "middle-school": 1, "high-school": 2 };

/** 只取数学学科的子图（本目标覆盖数学；其它学科是后续任务）。 */
function mathOnly(g: BuiltinKnowledgeGraph): BuiltinKnowledgeGraph {
  const isMath = (id: string): boolean => (g.fileOf.get(id) ?? "").startsWith("mathematics");
  const nodes = new Map([...g.nodes].filter(([id]) => isMath(id)));
  const prereq = new Map<string, readonly string[]>();
  const dependents = new Map<string, readonly string[]>();
  for (const [id, list] of g.prerequisites) if (isMath(id)) prereq.set(id, list.filter(isMath));
  for (const [id, list] of g.dependents) if (isMath(id)) dependents.set(id, list.filter(isMath));
  return { files: g.files, nodes, prerequisites: prereq, dependents, fileOf: g.fileOf };
}

describe("内置依赖图：金标准前置对（方向回归基线）", () => {
  let full: BuiltinKnowledgeGraph;
  let g: BuiltinKnowledgeGraph;

  beforeEach(async () => {
    clearBuiltinKnowledgeCache();
    const loaded = await loadBuiltinKnowledge();
    assert.ok(loaded, "应能加载内置知识图");
    full = loaded;
    g = mathOnly(full);
  });

  function assertRequiredPairs(graph: BuiltinKnowledgeGraph, pairs: readonly GoldenPair[]): void {
    const reversed: string[] = [];
    const missing: string[] = [];
    const helpfulOnly: string[] = [];
    const nodes = [...graph.nodes.values()];
    for (const [depName, preName] of pairs) {
      const D = nodes.find((n) => n.name === depName);
      const P = nodes.find((n) => n.name === preName);
      if (!D) { missing.push(`无节点「${depName}」`); continue; }
      if (!P) { missing.push(`无节点「${preName}」`); continue; }
      const direct = collectPrerequisites(graph, D.id, { depth: 1, includeHelpful: false });
      if (direct.some((h) => h.id === P.id)) continue;
      const revDirect = collectPrerequisites(graph, P.id, { depth: 1, includeHelpful: true });
      if (revDirect.some((h) => h.id === D.id)) {
        reversed.push(`${depName} → ${preName}（方向反了，应为 ${preName} → ${depName}）`);
        continue;
      }
      const withHelpful = collectPrerequisites(graph, D.id, { depth: 1, includeHelpful: true });
      if (withHelpful.some((h) => h.id === P.id)) {
        helpfulOnly.push(`${preName} → ${depName}（边仅为 helpful）`);
        continue;
      }
      missing.push(`${preName} → ${depName}（缺边）`);
    }
    assert.deepEqual(reversed, [], `发现方向反了的前置对：\n${reversed.join("\n")}`);
    assert.deepEqual(helpfulOnly, [], `以下金标准对只是建议边：\n${helpfulOnly.join("\n")}`);
    assert.deepEqual(missing, [], `以下金标准前置对缺边：\n${missing.join("\n")}`);
  }

  it("数学金标准对都是必需前置", () => {
    assertRequiredPairs(g, GOLDEN_PAIRS);
  });

  it("物理、化学金标准对都是必需前置", () => {
    assertRequiredPairs(full, SCIENCE_GOLDEN_PAIRS);
  });

  it("数学子图无环", () => {
    const cycles = findCycles(g);
    assert.deepEqual(cycles, [], `存在循环依赖：${cycles.join(" ; ")}`);
  });

  it("无学段倒挂（前置的学段不得晚于自身）", () => {
    const bad: string[] = [];
    for (const n of g.nodes.values()) {
      for (const pid of g.prerequisites.get(n.id) ?? []) {
        const p = g.nodes.get(pid);
        if (!p) continue;
        if ((LEVEL_RANK[p.level ?? ""] ?? 9) > (LEVEL_RANK[n.level ?? ""] ?? 9)) {
          bad.push(`${n.name}(${n.level}) → ${p.name}(${p.level})`);
        }
      }
    }
    assert.deepEqual(bad, [], `存在学段倒挂：${bad.join("；")}`);
  });

  it("无前置节点只剩「领域入口」（数学最多 10 个，防漏边回潮）", () => {
    const roots = [...g.nodes.values()].filter((n) => (g.prerequisites.get(n.id) ?? []).length === 0);
    assert.ok(
      roots.length <= 10,
      `无前置节点过多（${roots.length} 个），疑似又漏边：${roots.map((n) => n.name).join("、")}`,
    );
  });

  it("旧版数学主题族（点号 ID）中的概念有配对技能", () => {
    const famOf = (id: string): string => { const s = id.split("."); return s.length > 2 ? s.slice(0, -1).join(".") : id; };
    const fams = new Map<string, Set<string>>();
    for (const n of g.nodes.values()) {
      if (!n.id.includes(".")) continue;
      const f = famOf(n.id);
      if (!fams.has(f)) fams.set(f, new Set());
      fams.get(f)!.add(n.type);
    }
    const noSkill = [...fams.entries()].filter(([, t]) => t.has("concept") && !t.has("skill")).map(([f]) => f);
    assert.deepEqual(noSkill, [], `以下族有 concept 无 skill：${noSkill.join("、")}`);
  });
});

/** Kahn 拓扑：返回仍在环中的节点名（空数组 = 无环）。 */
function findCycles(g: BuiltinKnowledgeGraph): string[] {
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of g.nodes.keys()) { indeg.set(id, 0); adj.set(id, []); }
  for (const [from, list] of g.prerequisites) {
    for (const to of list) {
      if (!indeg.has(from) || !indeg.has(to)) continue;
      adj.get(from)!.push(to);
      indeg.set(to, (indeg.get(to) ?? 0) + 1);
    }
  }
  const q = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const removed = new Set<string>();
  while (q.length > 0) {
    const cur = q.shift()!;
    removed.add(cur);
    for (const nx of adj.get(cur) ?? []) {
      indeg.set(nx, (indeg.get(nx) ?? 0) - 1);
      if (indeg.get(nx) === 0) q.push(nx);
    }
  }
  return [...g.nodes.keys()].filter((id) => !removed.has(id)).map((id) => g.nodes.get(id)?.name ?? id);
}
