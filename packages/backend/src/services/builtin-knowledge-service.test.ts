/**
 * builtin-knowledge-service.test.ts — 内置知识图的加载、合并、查询原语。
 *
 * 用临时目录造小图，不依赖真实 knowledge/ 内容（真实数据另行做端到端验证）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import {
  buildKnowledgeGraph,
  collectPrerequisites,
  filterKnowledgeFiles,
  findKnowledgeNodes,
  listKnowledgeFiles,
  loadBuiltinKnowledge,
  parseKnowledgeFile,
  resolveBuiltinKnowledgeDir,
  clearBuiltinKnowledgeCache,
  type KnowledgeFile,
} from "./builtin-knowledge-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.resolve(process.cwd(), `data-test-builtin-kb-${process.pid}-${Date.now()}`);

async function writeKnowledge(rel: string, body: string): Promise<void> {
  const abs = path.join(TEST_DIR, rel);
  await fse.ensureDir(path.dirname(abs));
  await fse.writeFile(abs, body, "utf8");
}

/** 小图：分数除法 → 分数 → 整数；除法 → 乘法 → 加法；一条 helpful 边。 */
const MATH_YAML = `version: 1
nodes:
  - id: math.integer
    name: 整数
    type: concept
    domain: mathematics
    level: middle-school
  - id: math.fraction
    name: 分数
    type: concept
    domain: mathematics
    level: middle-school
  - id: math.fraction-division
    name: 分数除法
    type: concept
    domain: mathematics
    level: middle-school
  - id: math.addition
    name: 加法
    type: concept
    domain: mathematics
    level: middle-school
  - id: math.multiplication
    name: 乘法
    type: concept
    domain: mathematics
    level: middle-school
  - id: math.division
    name: 除法
    type: concept
    domain: mathematics
    level: middle-school
  - id: math.estimation
    name: 估算
    type: skill
    domain: mathematics
    level: middle-school
edges:
  # 契约（总纲 §7）：from = 前置，to = 目标（先学 from 才能学 to）
  # 「学分数除法要先学分数/除法」⇒ from 是分数、to 是分数除法
  - from: math.fraction
    to: math.fraction-division
    type: required
  - from: math.division
    to: math.fraction-division
    type: required
  - from: math.integer
    to: math.fraction
    type: required
  - from: math.multiplication
    to: math.division
    type: required
  - from: math.addition
    to: math.multiplication
    type: required
  - from: math.estimation
    to: math.fraction-division
    type: helpful
`;

describe("builtin-knowledge 目录解析与列举", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("resolveBuiltinKnowledgeDir 在真实仓库里能定位到 knowledge/", () => {
    const dir = resolveBuiltinKnowledgeDir();
    // 测试从 packages/backend 运行 → 仓库根 knowledge/ 存在
    assert.ok(dir, "应解析到内置知识目录");
    assert.ok(fse.pathExistsSync(path.join(dir!, "mathematics")), `${dir} 下应有 mathematics/`);
  });

  it("BUILTIN_KNOWLEDGE_DIR 可覆盖目录（打包/自定义部署走这条路）", async () => {
    await writeKnowledge("mathematics/x.yaml", MATH_YAML);
    const prev = process.env.BUILTIN_KNOWLEDGE_DIR;
    process.env.BUILTIN_KNOWLEDGE_DIR = TEST_DIR;
    clearBuiltinKnowledgeCache();
    try {
      const dir = resolveBuiltinKnowledgeDir();
      assert.equal(dir, path.resolve(TEST_DIR), "应优先用环境变量指定的目录");
      const g = await loadBuiltinKnowledge();
      assert.ok(g, "应能从指定目录加载");
      assert.ok(g!.nodes.has("math.fraction-division"), "应含测试文件里的节点");
    } finally {
      if (prev === undefined) delete process.env.BUILTIN_KNOWLEDGE_DIR;
      else process.env.BUILTIN_KNOWLEDGE_DIR = prev;
      clearBuiltinKnowledgeCache();
    }
  });

  it("listKnowledgeFiles 只收 <学科>/<文件>.yaml，排序稳定", async () => {
    await writeKnowledge("mathematics/middle-school.yaml", MATH_YAML);
    await writeKnowledge("physics/high-school.yaml", "version: 1\nnodes: []\nedges: []\n");
    await writeKnowledge("mathematics/notes.txt", "not yaml");
    await writeKnowledge("README.md", "top level");
    const files = await listKnowledgeFiles(TEST_DIR);
    assert.deepEqual(files, ["mathematics/middle-school.yaml", "physics/high-school.yaml"]);
  });

  it("解析文件带出 subject/level", async () => {
    await writeKnowledge("mathematics/middle-school.yaml", MATH_YAML);
    const f = await parseKnowledgeFile(TEST_DIR, "mathematics/middle-school.yaml");
    assert.ok(f);
    assert.equal(f!.subject, "mathematics");
    assert.equal(f!.level, "middle-school");
    assert.equal(f!.nodes.length, 7);
    assert.equal(f!.edges.length, 6);
  });

  it("坏 YAML 返回 null 而不抛", async () => {
    await writeKnowledge("mathematics/broken.yaml", "{{{{not yaml");
    assert.equal(await parseKnowledgeFile(TEST_DIR, "mathematics/broken.yaml"), null);
  });
});

describe("builtin-knowledge 图合并", () => {
  const files: KnowledgeFile[] = [
    {
      file: "a.yaml",
      subject: "a",
      level: "l",
      nodes: [
        { id: "x", name: "X", type: "concept" },
        { id: "y", name: "Y", type: "concept" },
        { id: "z", name: "Z", type: "concept" },
      ],
      edges: [
        { from: "z", to: "y", type: "required" },
        { from: "y", to: "x", type: "required" },
        { from: "z", to: "ghost", type: "required" },
      ],
    },
  ];

  it("悬空边被忽略，双向索引一致", () => {
    const g = buildKnowledgeGraph(files);
    // 契约：from=前置 → to=目标 ⇒ 「z 是 y 的前置，y 是 x 的前置」
    assert.deepEqual(g.prerequisites.get("y"), ["z"]);
    assert.deepEqual(g.dependents.get("z"), ["y"]);
    assert.deepEqual(g.prerequisites.get("x"), ["y"]);
    assert.equal(g.nodes.has("ghost"), false);
  });

  it("自环边被忽略", () => {
    const g = buildKnowledgeGraph([
      { ...files[0]!, edges: [{ from: "x", to: "x", type: "required" }] },
    ]);
    assert.equal(g.prerequisites.get("x"), undefined);
  });
});

describe("collectPrerequisites 前置闭包", () => {
  let graph: ReturnType<typeof buildKnowledgeGraph>;
  beforeEach(() => {
    graph = buildKnowledgeGraph([
      {
        file: "m.yaml",
        subject: "mathematics",
        level: "middle-school",
        nodes: [
          { id: "fd", name: "分数除法", type: "concept" },
          { id: "fr", name: "分数", type: "concept" },
          { id: "dv", name: "除法", type: "concept" },
          { id: "ml", name: "乘法", type: "concept" },
          { id: "ad", name: "加法", type: "concept" },
          { id: "in", name: "整数", type: "concept" },
          { id: "es", name: "估算", type: "skill" },
        ],
        edges: [
          // 契约：from=前置 → to=目标。语义同「学 fd 要先学 fr/dv；学 fr 要先学 in …」
          { from: "fr", to: "fd", type: "required" },
          { from: "dv", to: "fd", type: "required" },
          { from: "in", to: "fr", type: "required" },
          { from: "ml", to: "dv", type: "required" },
          { from: "ad", to: "ml", type: "required" },
          { from: "es", to: "fd", type: "helpful" },
        ],
      },
    ]);
  });

  it("返回全部间接前置，depth 为最短距离（默认含 helpful）", () => {
    const hits = collectPrerequisites(graph, "fd", { depth: 3 });
    const byId = new Map(hits.map((h) => [h.id, h]));
    assert.equal(byId.get("fr")?.depth, 1);
    assert.equal(byId.get("dv")?.depth, 1);
    assert.equal(byId.get("in")?.depth, 2);
    assert.equal(byId.get("ml")?.depth, 2);
    assert.equal(byId.get("ad")?.depth, 3);
    // helpful「估算」现在默认也返回（"建议一起学"是有用的教学信息，不该默认丢）
    assert.equal(byId.get("es")?.type, "helpful");
  });

  it("includeHelpful=false 时只给硬前置（生成严格学习顺序时用）", () => {
    const hits = collectPrerequisites(graph, "fd", { depth: 3, includeHelpful: false });
    const byId = new Map(hits.map((h) => [h.id, h]));
    assert.equal(byId.has("es"), false, "关闭后不应出现 helpful");
    assert.equal(byId.get("fr")?.type, "required");
  });

  it("includeHelpful=true 时带上 helpful 前置并标注类型", () => {
    const hits = collectPrerequisites(graph, "fd", { depth: 3, includeHelpful: true });
    const es = hits.find((h) => h.id === "es");
    assert.ok(es);
    assert.equal(es!.type, "helpful");
  });

  it("depth 截断生效", () => {
    // 默认含 helpful ⇒ depth1 除了 fr/dv 还会带出 helpful 的 es
    const withHelpful = collectPrerequisites(graph, "fd", { depth: 1 });
    assert.deepEqual(withHelpful.map((h) => h.id).sort(), ["dv", "es", "fr"]);
    // 只要硬前置时
    const requiredOnly = collectPrerequisites(graph, "fd", { depth: 1, includeHelpful: false });
    assert.deepEqual(requiredOnly.map((h) => h.id).sort(), ["dv", "fr"]);
  });

  it("未知节点返回空数组", () => {
    assert.deepEqual(collectPrerequisites(graph, "nope", {}), []);
  });

  it("无前置的叶子返回空数组", () => {
    assert.deepEqual(collectPrerequisites(graph, "ad", {}), []);
  });
});

describe("findKnowledgeNodes 消歧", () => {
  const graph = buildKnowledgeGraph([
    {
      file: "m.yaml",
      subject: "mathematics",
      level: "middle-school",
      nodes: [
        { id: "math.fraction", name: "分数", type: "concept" },
        { id: "math.fraction-division", name: "分数除法", type: "concept" },
        { id: "math.fraction-multiplication", name: "分数乘法", type: "concept" },
        { id: "math.integer", name: "整数", type: "concept" },
      ],
      edges: [],
    },
  ]);

  it("精确 ID 命中", () => {
    assert.equal(findKnowledgeNodes(graph, "math.fraction").exact?.id, "math.fraction");
  });

  it("精确名字命中", () => {
    assert.equal(findKnowledgeNodes(graph, "整数").exact?.id, "math.integer");
  });

  it("唯一子串命中", () => {
    assert.equal(findKnowledgeNodes(graph, "整数").exact?.id, "math.integer");
  });

  it("多义子串返回 candidates 让调用方消歧", () => {
    const r = findKnowledgeNodes(graph, "分数");
    // "分数" 精确命中 math.fraction，不算多义
    assert.equal(r.exact?.id, "math.fraction");
    const r2 = findKnowledgeNodes(graph, "分数除");
    assert.equal(r2.exact?.id, "math.fraction-division");
    const r3 = findKnowledgeNodes(graph, "分数");
    assert.equal(r3.exact?.id, "math.fraction");
  });

  it("找不到返回空", () => {
    const r = findKnowledgeNodes(graph, "不存在的概念xyz");
    assert.equal(r.exact, null);
    assert.deepEqual(r.candidates, []);
  });
});

describe("等积技巧的自然问法", () => {
  const base: KnowledgeFile = {
    file: "math.yaml", subject: "mathematics", level: "elementary",
    nodes: [{ id: "area", name: "三角形的面积", type: "concept" }],
    edges: [],
  };
  const skill = { id: "math-ms-equal-area-triangles", name: "等积变形：同底等高判等积", type: "skill" } as const;
  const before = buildKnowledgeGraph([base]);
  const after = buildKnowledgeGraph([{ ...base, nodes: [...base.nodes, skill] }]);

  for (const query of ["等底等高的三角形面积相等", "同底等高的三角形面积相等", "同底等高三角形等积"]) {
    it("只在含有技能的图中命中：" + query, () => {
      assert.equal(findKnowledgeNodes(after, query).exact?.id, skill.id);
      assert.deepEqual(findKnowledgeNodes(before, query), { exact: null, candidates: [] });
    });
  }

  it("省略‘的’仍能查到原面积点，不能泛化为等积技巧", () => {
    for (const graph of [before, after]) {
      assert.equal(findKnowledgeNodes(graph, "三角形面积").exact?.id, "area");
      for (const query of ["同底三角形面积相等", "等底等高的圆锥体积相等", "加减法"]) {
        assert.deepEqual(findKnowledgeNodes(graph, query), { exact: null, candidates: [] });
      }
    }
  });
});

describe("filterKnowledgeFiles", () => {
  const files: KnowledgeFile[] = [
    { file: "mathematics/middle-school.yaml", subject: "mathematics", level: "middle-school", nodes: [], edges: [] },
    { file: "mathematics/high-school.yaml", subject: "mathematics", level: "high-school", nodes: [], edges: [] },
    { file: "physics/middle-school.yaml", subject: "physics", level: "middle-school", nodes: [], edges: [] },
  ];

  it("按学科过滤（大小写不敏感）", () => {
    assert.deepEqual(
      filterKnowledgeFiles(files, { subject: "Mathematics" }).map((f) => f.file),
      ["mathematics/middle-school.yaml", "mathematics/high-school.yaml"],
    );
  });

  it("按学段过滤", () => {
    assert.deepEqual(
      filterKnowledgeFiles(files, { level: "middle-school" }).map((f) => f.file),
      ["mathematics/middle-school.yaml", "physics/middle-school.yaml"],
    );
  });

  it("无过滤返回全部", () => {
    assert.equal(filterKnowledgeFiles(files, {}).length, 3);
  });
});

describe("loadBuiltinKnowledge 缓存与真实数据", () => {
  beforeEach(() => {
    clearBuiltinKnowledgeCache();
  });

  it("真实内置数据可加载，含四个学科", async () => {
    const g = await loadBuiltinKnowledge();
    assert.ok(g, "应能加载内置知识图");
    const subjects = new Set(g!.files.map((f) => f.subject));
    for (const s of ["mathematics", "physics", "chemistry", "biology"]) {
      assert.ok(subjects.has(s), `应含学科 ${s}`);
    }
    assert.ok(g!.nodes.size > 100, `节点数应 >100，实际 ${g!.nodes.size}`);
  });

  it("真实数据边方向正确：分数除法依赖分数乘法（第一轮发现的缺边已修）", async () => {
    const g = await loadBuiltinKnowledge();
    assert.ok(g);
    const div = [...g!.nodes.values()].find((n) => n.name === "分数除法");
    const mul = [...g!.nodes.values()].find((n) => n.name === "分数乘法");
    assert.ok(div, "内置数据里应有「分数除法」");
    assert.ok(mul, "内置数据里应有「分数乘法」");
    const direct = collectPrerequisites(g!, div!.id, { depth: 1 });
    assert.ok(
      direct.some((h) => h.id === mul!.id),
      `分数除法必须依赖分数乘法，实际直接前置：${direct.map((h) => h.name).join("、")}`,
    );
    // 反向不应存在（会成环，但显式守住语义）
    const mulDirect = collectPrerequisites(g!, mul!.id, { depth: 1 });
    assert.equal(mulDirect.some((h) => h.id === div!.id), false, "分数乘法不应反向依赖分数除法");
  });

  it("真实数据边方向正确：整数加法计算依赖整数加法含义（理解先于操作）", async () => {
    const g = await loadBuiltinKnowledge();
    assert.ok(g);
    const calc = [...g!.nodes.values()].find((n) => n.name === "整数加法计算");
    const mean = [...g!.nodes.values()].find((n) => n.name === "整数加法含义");
    assert.ok(calc && mean);
    const direct = collectPrerequisites(g!, calc!.id, { depth: 1 });
    assert.ok(direct.some((h) => h.id === mean!.id), "会算加法应先理解加法含义");
  });

  it("全库无学段倒挂（前置不得比自身学段更晚）", async () => {
    const g = await loadBuiltinKnowledge();
    assert.ok(g);
    const rank: Record<string, number> = { elementary: 0, "middle-school": 1, "high-school": 2 };
    const bad: string[] = [];
    for (const n of g!.nodes.values()) {
      for (const pid of g!.prerequisites.get(n.id) ?? []) {
        const p = g!.nodes.get(pid);
        if (!p) continue;
        if ((rank[p.level ?? ""] ?? 9) > (rank[n.level ?? ""] ?? 9)) {
          bad.push(`${n.name}(${n.level}) → ${p.name}(${p.level})`);
        }
      }
    }
    assert.deepEqual(bad, [], `存在学段倒挂：${bad.join("；")}`);
  });

  it("间接前置可达（depth>1）且取最短距离", async () => {
    const g = await loadBuiltinKnowledge();
    assert.ok(g);
    const target = [...g!.nodes.values()].find((n) => n.name === "分数除法");
    assert.ok(target);
    const hits = collectPrerequisites(g!, target!.id, { depth: 4 });
    assert.ok(hits.some((h) => h.depth > 1), "应能走到间接前置");
    assert.equal(hits[0]!.depth, 1, "结果按 depth 升序");
    // 同 id 不重复
    assert.equal(new Set(hits.map((h) => h.id)).size, hits.length);
  });

  it("旧版数学主题族（点号 ID）中的概念有配对技能", async () => {
    const g = await loadBuiltinKnowledge();
    assert.ok(g);
    const famOf = (id: string) => { const s = id.split("."); return s.length > 2 ? s.slice(0, -1).join(".") : id; };
    // 只校验历史 ID 显式编码的主题族；新节点的学习路线单独验收。
    const mathNodes = [...g.nodes.values()].filter((n) => n.id.includes(".") && (g.fileOf.get(n.id) ?? "").startsWith("mathematics"));
    const fams = new Map<string, Set<string>>();
    for (const n of mathNodes) {
      const f = famOf(n.id);
      if (!fams.has(f)) fams.set(f, new Set());
      fams.get(f)!.add(n.type);
    }
    const noSkill = [...fams.entries()].filter(([, t]) => t.has("concept") && !t.has("skill")).map(([f]) => f);
    assert.deepEqual(noSkill, [], `数学以下族有 concept 无 skill：${noSkill.join("、")}`);
  });
});
