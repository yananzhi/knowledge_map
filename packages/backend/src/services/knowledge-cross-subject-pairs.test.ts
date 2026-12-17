/**
 * knowledge-cross-subject-pairs.test.ts — **跨学科**前置边的 CI 守护。
 *
 * 为什么需要它：
 * - `knowledge-golden-pairs.test.ts` 只取**数学子图**（守护的是数学图整体反向那次的教训），
 *   物理/化学节点根本不在它的视野里 ⇒ 化学→数学、物理→数学的边**没有任何回归基线**。
 * - 而实测踩过的两个坑恰恰都发生在跨学科边上：
 *   ① **悬空边被静默忽略**（`buildKnowledgeGraph` 里 `!nodes.has(...)` 直接 skip）
 *      ⇒ 引用写错 ID 不报错，只是悄悄少一条依赖；
 *   ② **必需前置被误标成 helpful** ⇒ 工具漏告，学生按清单学完仍学不会。
 *
 * 本测试对 `CROSS_SUBJECT_PAIRS` 的每条边断言：
 *   存在 + 方向正确 + 必需性正确 + 确实是跨学科边。
 * 任何一条被删掉、被改反向、或被降级成 helpful，**CI 立刻变红**。
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  loadBuiltinKnowledge,
  clearBuiltinKnowledgeCache,
  type BuiltinKnowledgeGraph,
  type KnowledgeNode,
} from "./builtin-knowledge-service.js";
import { CROSS_SUBJECT_PAIRS } from "./knowledge-cross-subject-pairs.js";

/** 学科来自 YAML 所在目录，兼容历史点号 ID 和新连字符 ID。 */
function subjectOf(graph: BuiltinKnowledgeGraph, id: string): string | undefined {
  return graph.files.find((file) => file.file === graph.fileOf.get(id))?.subject;
}

describe("跨学科依赖边：金标准守护（存在 / 方向 / 必需性）", () => {
  let g: BuiltinKnowledgeGraph;

  beforeEach(async () => {
    clearBuiltinKnowledgeCache();
    const full = await loadBuiltinKnowledge();
    assert.ok(full, "应能加载内置知识图");
    g = full;
  });

  /** 按**名称**找节点（金标准清单用名字写，避免把 id 抄错）。 */
  function byName(name: string): KnowledgeNode | undefined {
    return [...g.nodes.values()].find((n) => n.name === name);
  }

  it("每条跨学科边：两端节点都存在、边存在、方向正确、必需性正确", () => {
    const noNode: string[] = [];
    const missing: string[] = [];
    const reversed: string[] = [];
    const wrongNeed: string[] = [];

    for (const { pair, need, why } of CROSS_SUBJECT_PAIRS) {
      const [depName, preName] = pair;
      const D = byName(depName);
      const P = byName(preName);
      if (!D) { noNode.push(`无节点「${depName}」（依赖方）`); continue; }
      if (!P) { noNode.push(`无节点「${preName}」（前置）`); continue; }

      const edges = g.files.flatMap((f) => f.edges);
      const forward = edges.find((e) => e.from === P.id && e.to === D.id);
      const backward = edges.find((e) => e.from === D.id && e.to === P.id);

      if (backward && !forward) {
        reversed.push(`${depName} ← ${preName}（方向反了，应为 ${preName} → ${depName}）`);
        continue;
      }
      if (!forward) {
        // 分清两种"缺"：闭包里已有（间接覆盖，不需直接边）vs 图里完全没有。
        // 前者说明这条直接边是冗余的（不该进金标准），后者是真的缺边。
        missing.push(`${preName} → ${depName}（缺直接边；原因：${why}）`);
        continue;
      }
      if (forward.type !== need) {
        // 降级成 helpful 是最危险的一种（工具默认仍返回它，但语义从"必须先学"变成"建议一起学"）
        wrongNeed.push(
          `${preName} → ${depName}：应为 ${need}，实际 ${forward.type}${forward.type === "helpful" && need === "required" ? "（必需前置被降级 ⇒ 会漏告学生）" : ""}`,
        );
      }
    }

    assert.deepEqual(noNode, [], `金标准引用了图中不存在的节点：\n${noNode.join("\n")}`);
    assert.deepEqual(reversed, [], `发现方向反了的跨学科边：\n${reversed.join("\n")}`);
    assert.deepEqual(wrongNeed, [], `以下跨学科边的必需性与金标准不符：\n${wrongNeed.join("\n")}`);
    assert.deepEqual(missing, [], `以下跨学科金标准边缺失：\n${missing.join("\n")}`);
  });

  it("金标准对确实都是**跨学科**边（同学科内的边应进 knowledge-golden-pairs.ts）", () => {
    const sameSubject: string[] = [];
    for (const { pair } of CROSS_SUBJECT_PAIRS) {
      const [depName, preName] = pair;
      const D = byName(depName);
      const P = byName(preName);
      if (!D || !P) continue; // 缺节点由上一个用例报
      const subject = subjectOf(g, D.id);
      if (subject === subjectOf(g, P.id)) {
        sameSubject.push(`${preName} → ${depName}（同为 ${subject}，不该放在跨学科清单）`);
      }
    }
    assert.deepEqual(sameSubject, [], `以下条目不是跨学科边：\n${sameSubject.join("\n")}`);
  });

  it("金标准清单本身无重复条目", () => {
    const seen = new Set<string>();
    const dups: string[] = [];
    for (const { pair } of CROSS_SUBJECT_PAIRS) {
      const key = `${pair[1]} → ${pair[0]}`;
      if (seen.has(key)) dups.push(key);
      seen.add(key);
    }
    assert.deepEqual(dups, [], `重复条目：\n${dups.join("\n")}`);
  });
});
