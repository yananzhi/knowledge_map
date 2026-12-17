/**
 * knowledge-tools.test.ts — 内置依赖树查询工具（零 LLM）。
 *
 * 锁四件事：
 *  ① 正常查询返回分层前置（depth=1 直接、≥2 间接）
 *  ② 查不到时说明「未收录」，允许模型自行推断（2026-10-03 契约反转；旧行为是"禁止推测"）
 *  ③ 多义时返回候选让模型消歧，不瞎猜
 *  ④ 工具元数据：readOnly + silent（无副作用、不污染 SSE）
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { makeKnowledgeTools } from "./knowledge-tools.js";
import { clearBuiltinKnowledgeCache } from "../../services/builtin-knowledge-service.js";
import type { ToolContext } from "./context.js";

function tools() {
  // 工具只读内置数据，不需要真实 ctx；给个最小桩
  return makeKnowledgeTools({ userId: "t", dataDir: "/tmp", mapService: {} } as unknown as ToolContext);
}

describe("get_learning_prerequisites（内置依赖树查询）", () => {
  beforeEach(() => {
    clearBuiltinKnowledgeCache();
  });

  it("按名字查到分层前置：depth=1 是直接前置", async () => {
    const t = tools();
    const r = await t.get_learning_prerequisites!.execute({ concept: "分数除法" });
    assert.equal(r.success, true);
    const data = r.data as { concept: { name: string }; prerequisites: { name: string; depth: number; type: string }[]; total: number };
    assert.equal(data.concept.name, "分数除法");
    assert.ok(data.total > 0, "分数除法应有前置");
    const direct = data.prerequisites.filter((p) => p.depth === 1);
    assert.ok(direct.length > 0, "应有直接前置");
    // 第一轮发现的缺边：分数除法必须依赖分数乘法
    assert.ok(
      data.prerequisites.some((p) => p.name === "分数乘法"),
      `前置应含分数乘法，实际：${data.prerequisites.map((p) => p.name).join("、")}`,
    );
    // depth 升序
    const depths = data.prerequisites.map((p) => p.depth);
    assert.deepEqual(depths, [...depths].sort((a, b) => a - b), "应按 depth 升序");
  });

  it("按 ID 也能查到", async () => {
    const t = tools();
    const r = await t.get_learning_prerequisites!.execute({ concept: "math.ms.fraction-div" });
    assert.equal(r.success, true);
    assert.equal((r.data as { concept: { id: string } }).concept.id, "math.ms.fraction-div");
  });

  it("depth 参数生效（1 = 只有直接前置）", async () => {
    const t = tools();
    const r = await t.get_learning_prerequisites!.execute({ concept: "分数除法", depth: 1 });
    const ps = (r.data as { prerequisites: { depth: number }[] }).prerequisites;
    assert.ok(ps.length > 0);
    assert.ok(ps.every((p) => p.depth === 1), "depth=1 时不应有间接前置");
  });

  it("基础节点返回空前置，且明说不要编造", async () => {
    const t = tools();
    // 「物体的辨别与分类」是**经验型**节点（凭日常经验即可获得），允许零前置。
    // 注意：2026-10-03 全量审核后，「集合的概念」已补上 experience 前置「按确定标准分类」，
    // 不再是根；这里改用仍为真根的经验型节点。
    const r = await t.get_learning_prerequisites!.execute({ concept: "物体的辨别与分类" });
    assert.equal(r.success, true);
    const data = r.data as { prerequisites: unknown[]; total: number };
    assert.equal(data.total, 0);
    assert.ok(String(r.display).includes("没有已登记的前置"), "应说明是基础节点");
    assert.ok(String(r.display).includes("不要"), "应禁止编造前置");
  });

  it("查不到时说明「未收录」并可自行推断（不再禁止推测）", async () => {
    const t = tools();
    const r = await t.get_learning_prerequisites!.execute({ concept: "量子纠缠速成" });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("没有"), "应说明树里没有");
    // 契约反转（2026-10-03）：图没覆盖的知识点，允许模型按自己判断给前置，
    // 只是必须说明"未收录"、且不得把推断冒充成依赖树结论。
    assert.ok(String(r.display).includes("未收录"), "应说明未收录");
    assert.ok(String(r.display).includes("推断"), "应提示这是推断、非依赖树结论");
    assert.ok(
      !String(r.display).includes("不要推测"),
      "旧契约「不要推测」必须已移除（否则图外知识点会把用户挡回去）",
    );
    assert.equal(r.data, undefined, "失败时不应给出前置数据");
  });

  it("多义时仍返回可用前置（不能只回候选就完事），并给出候选消歧", async () => {
    const t = tools();
    // 「分数」在数据里对应多个真实节点（分数基本概念/分数除法/百分数…）
    // 关键契约：多义分支必须**照常返回合并前置**，否则模型手里没东西可用，
    // 只能回退去问用户（真实用例 94-101 曾因此 7/8 失败）。
    const r = await t.get_learning_prerequisites!.execute({ concept: "分数" });
    assert.equal(r.success, true);
    const data = r.data as {
      ambiguous?: boolean;
      candidates?: { id: string; name: string; level: string | null }[];
      prerequisites?: { name: string; from_candidate?: string }[];
      total?: number;
    };
    assert.equal(data.ambiguous, true, "「分数」应判为多义");
    const cands = data.candidates ?? [];
    assert.ok(cands.length > 1, "歧义时应给出多个候选");
    assert.ok(cands.every((c) => "level" in c), "候选必须带 level 字段");
    // 核心：多义也必须给前置
    const prereqs = data.prerequisites ?? [];
    assert.ok(prereqs.length > 0, `多义时也应返回合并前置，实际 ${prereqs.length} 条`);
    assert.ok(
      prereqs.every((p) => typeof p.from_candidate === "string"),
      "每条合并前置应标注来自哪个候选",
    );
  });

  it("多义且各候选都有前置：合并去重、按 depth 升序", async () => {
    const t = tools();
    const r = await t.get_learning_prerequisites!.execute({ concept: "函数" });
    assert.equal(r.success, true);
    const data = r.data as { ambiguous?: boolean; prerequisites?: { id: string; depth: number }[] };
    if (data.ambiguous) {
      const ps = data.prerequisites ?? [];
      assert.ok(ps.length > 0, "「函数」多义时应仍有前置");
      const ids = ps.map((p) => p.id);
      assert.equal(new Set(ids).size, ids.length, "合并后不应有重复 id");
      const depths = ps.map((p) => p.depth);
      assert.deepEqual(depths, [...depths].sort((a, b) => a - b), "应按 depth 升序");
    }
  });

  it("跨学段同名概念：两个函数节点都是可解析的独立节点", async () => {
    const t = tools();
    const ms = await t.get_learning_prerequisites!.execute({ concept: "函数概念" });
    const hs = await t.get_learning_prerequisites!.execute({ concept: "函数的概念" });
    assert.equal(ms.success, true);
    assert.equal(hs.success, true);
    const a = (ms.data as { concept: { id: string; level: string } }).concept;
    const b = (hs.data as { concept: { id: string; level: string } }).concept;
    assert.notEqual(a.id, b.id, "两个节点是不同实体（初中变量说 / 高中集合对应说）");
    assert.equal(a.level, "middle-school");
    assert.equal(b.level, "high-school");
  });

  it("参数非法（concept 为空）报错", async () => {
    const t = tools();
    const r = await t.get_learning_prerequisites!.execute({ concept: "" });
    assert.equal(r.success, false);
    assert.ok(String(r.display).includes("参数校验失败"));
  });

  it("元数据：readOnly（只读），且**非** silent（要能被 UI/用例观测到）", () => {
    const t = tools();
    assert.equal(t.get_learning_prerequisites!.readOnly, true);
    assert.equal(t.search_knowledge!.readOnly, true);
    // silent=true 的工具不发 tool_call_start/end ⇒ 端到端用例与 UI 都看不到它被调用，
    // 会被误判成"模型没调工具"（实测踩过）。查前置是用户可见的有意义动作，故须非 silent。
    assert.equal(t.get_learning_prerequisites!.silent, false);
    assert.equal(t.search_knowledge!.silent, false);
  });
});

describe("search_knowledge（消歧用）", () => {
  beforeEach(() => {
    clearBuiltinKnowledgeCache();
  });

  it("精确名命中", async () => {
    const t = tools();
    const r = await t.search_knowledge!.execute({ query: "分数基本概念" });
    assert.equal(r.success, true);
    const m = (r.data as { matches: { name: string }[] }).matches;
    assert.ok(m.some((x) => x.name === "分数基本概念"));
  });

  it("查不到返回空列表而不是报错", async () => {
    const t = tools();
    const r = await t.search_knowledge!.execute({ query: "不存在的知识点zzz" });
    assert.equal(r.success, true);
    assert.equal((r.data as { matches: unknown[] }).matches.length, 0);
  });
});
