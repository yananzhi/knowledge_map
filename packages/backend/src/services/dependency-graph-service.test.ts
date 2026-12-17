/**
 * dependency-graph-service.test.ts — 内置依赖图服务层（后端 MVP）。
 *
 * 覆盖：seed 回退（不写盘）、save/load roundtrip、重复 ID、悬空 Edge、
 * 环、非法 type、自环。临时 dataDir，不依赖 git（commit_hash 允许为 null）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import {
  DependencyGraphError,
  DependencyGraphService,
  dependencyGraphRoots,
  deriveDomain,
  resolveGraphFilePath,
  sanitizeUploadFilename,
  seedDependencyGraph,
  uniqueGraphFilename,
  type DependencyGraphErrorCode,
} from "./dependency-graph-service.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.resolve(process.cwd(), `data-test-depgraph-svc-${process.pid}-${Date.now()}`);
const USER = "u1";

function svc(): DependencyGraphService {
  return new DependencyGraphService(TEST_DIR);
}

function graphFile(userId: string): string {
  return path.join(TEST_DIR, userId, "dependency-graph", "graph.yaml");
}

/** 断言抛出指定 code 的 DependencyGraphError。 */
async function expectError(
  fn: () => Promise<unknown>,
  code: DependencyGraphErrorCode,
): Promise<DependencyGraphError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof DependencyGraphError, `应为 DependencyGraphError，实际 ${String(err)}`);
    assert.equal(err.code, code, `code 应为 ${code}，实际 ${err.code}（${err.message}）`);
    return err;
  }
  assert.fail(`应抛出 ${code}，但没有抛`);
}

describe("dependency-graph 服务层", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("文件缺席时 GET 返回 seed（不写盘）", async () => {
    const s = svc();
    const g = await s.getGraph(USER);
    assert.equal(g.version, 1);
    assert.deepEqual(
      g.nodes.map((n) => n.id),
      ["math.arithmetic.addition", "math.arithmetic.multiplication", "math.arithmetic.division"],
    );
    assert.deepEqual(
      g.nodes.map((n) => n.type),
      ["concept", "concept", "concept"],
    );
    for (const n of g.nodes) {
      assert.equal(n.domain, "mathematics");
      assert.equal(n.level, "elementary");
      assert.ok(n.description && n.description.length > 0, "description 应为中文一句话");
    }
    assert.equal(g.edges.length, 2);
    assert.deepEqual(
      g.edges.map((e) => [e.from, e.to, e.type, e.required_level]),
      [
        ["math.arithmetic.addition", "math.arithmetic.multiplication", "required", "understand"],
        ["math.arithmetic.multiplication", "math.arithmetic.division", "required", "understand"],
      ],
    );
    assert.equal(await fse.pathExists(graphFile(USER)), false, "seed 不得写盘");
    assert.deepEqual(seedDependencyGraph(), g, "seed 应稳定可复现");
  });

  it("save/load roundtrip（写 YAML 后可读回一致）", async () => {
    const s = svc();
    const input = {
      version: 2,
      nodes: [
        {
          id: "math.arithmetic.addition",
          name: "加法",
          type: "concept",
          domain: "mathematics",
          level: "elementary",
          description: "理解把两个或多个数量合并起来的基本运算。",
        },
        {
          id: "math.arithmetic.fraction-division",
          name: "分数除法",
          type: "skill",
          domain: "mathematics",
          level: "elementary",
          description: "会做分数除法计算。",
        },
      ],
      edges: [
        {
          from: "math.arithmetic.addition",
          to: "math.arithmetic.fraction-division",
          type: "helpful",
        },
      ],
    } as const;
    const res = await s.saveGraph(USER, JSON.parse(JSON.stringify(input)));
    assert.ok(res.commit_hash === null || typeof res.commit_hash === "string", "commit_hash 为 null 或 hash（git 不可用属正常降级）");
    assert.equal(await fse.pathExists(graphFile(USER)), true, "save 后应落盘 graph.yaml");

    const back = await s.getGraph(USER);
    assert.deepEqual(back, input);
  });

  it("重复 Node ID → DUPLICATE_NODE_ID", async () => {
    const s = svc();
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [
            { id: "a.b", name: "A", type: "concept" },
            { id: "a.b", name: "A2", type: "concept" },
          ],
          edges: [],
        }),
      "DUPLICATE_NODE_ID",
    );
  });

  it("Edge 指向不存在的 Node → UNKNOWN_NODE", async () => {
    const s = svc();
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [{ id: "a.b", name: "A", type: "concept" }],
          edges: [{ from: "a.b", to: "a.missing", type: "required" }],
        }),
      "UNKNOWN_NODE",
    );
  });

  it("A→B→C→A 环 → CYCLE", async () => {
    const s = svc();
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [
            { id: "g.a", name: "A", type: "concept" },
            { id: "g.b", name: "B", type: "concept" },
            { id: "g.c", name: "C", type: "concept" },
          ],
          edges: [
            { from: "g.a", to: "g.b", type: "required" },
            { from: "g.b", to: "g.c", type: "required" },
            { from: "g.c", to: "g.a", type: "required" },
          ],
        }),
      "CYCLE",
    );
  });

  it("非法 type → INVALID_BODY", async () => {
    const s = svc();
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [{ id: "a.b", name: "A", type: "nope" }],
          edges: [],
        }),
      "INVALID_BODY",
    );
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [
            { id: "a.b", name: "A", type: "concept" },
            { id: "a.c", name: "C", type: "concept" },
          ],
          edges: [{ from: "a.b", to: "a.c", type: "nope" }],
        }),
      "INVALID_BODY",
    );
  });

  it("自环 → SELF_LOOP", async () => {
    const s = svc();
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [{ id: "a.b", name: "A", type: "concept" }],
          edges: [{ from: "a.b", to: "a.b", type: "required" }],
        }),
      "SELF_LOOP",
    );
  });

  it("非法 ID 格式 → INVALID_ID；非法 userId → INVALID_USER_ID", async () => {
    const s = svc();
    await expectError(
      () =>
        s.saveGraph(USER, {
          version: 1,
          nodes: [{ id: "-bad id!", name: "A", type: "concept" }],
          edges: [],
        }),
      "INVALID_ID",
    );
    await expectError(() => s.getGraph("../evil"), "INVALID_USER_ID");
    await expectError(() => s.saveGraph("", { version: 1, nodes: [], edges: [] }), "INVALID_USER_ID");
  });
});

describe("dependency-graph 路径护栏", () => {
  it("合法相对路径（含子目录）解析到目录内", () => {
    const abs = resolveGraphFilePath(TEST_DIR, USER, "mathematics/elementary.yaml");
    assert.equal(abs, path.join(TEST_DIR, USER, "dependency-graph", "mathematics", "elementary.yaml"));
  });

  for (const bad of ["", "../evil.yaml", "a/../../evil.yaml", "/abs.yaml", "C:/abs.yaml", "note.txt", "noext", 123, null]) {
    it(`非法路径 rejected: ${JSON.stringify(bad)}`, () => {
      assert.throws(() => resolveGraphFilePath(TEST_DIR, USER, bad), (err: unknown) => {
        assert.ok(err instanceof DependencyGraphError);
        assert.equal(err.code, "INVALID_PATH");
        return true;
      });
    });
  }
});

describe("dependency-graph 根目录浏览", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("roots 白名单含 data / project，project 指向含 package.json 的仓库根", () => {
    const roots = dependencyGraphRoots(TEST_DIR, USER);
    assert.deepEqual(roots.map((r) => r.id), ["data", "project"]);
    assert.equal(roots[0]!.path, path.resolve(TEST_DIR, USER, "dependency-graph"));
    // TEST_DIR 在 monorepo 根下，向上找 package.json 应命中仓库根（非盘符根）
    assert.notEqual(roots[1]!.path, path.parse(roots[1]!.path).root);
    assert.ok(fse.existsSync(path.join(roots[1]!.path, "package.json")), "project 根应有 package.json");
  });

  it("project 根可读取「项目根下的 tmp-depgraph-probe」yaml", async () => {
    const s = svc();
    const projectRoot = dependencyGraphRoots(TEST_DIR, USER)[1]!.path;
    const absDir = path.join(projectRoot, "tmp-depgraph-probe");
    await fse.ensureDir(absDir);
    await fse.writeFile(path.join(absDir, "probe.yaml"), "version: 1\nnodes: []\nedges: []\n", "utf8");
    try {
      const g = await s.getGraphFile(USER, "tmp-depgraph-probe/probe.yaml", "project");
      assert.deepEqual(g.nodes, []);
      const browsed = await s.browseRoot(USER, "project", "tmp-depgraph-probe");
      assert.deepEqual(browsed.files, ["tmp-depgraph-probe/probe.yaml"]);
    } finally {
      await removeDirWithRetry(absDir);
    }
  });

  it("browse 列出子目录与 yaml 文件，相对路径正确", async () => {
    const s = svc();
    await s.saveGraphFile(USER, "mathematics/elementary.yaml", {
      version: 1,
      nodes: [{ id: "a.b", name: "A", type: "concept" }],
      edges: [],
    });
    await fse.writeFile(path.join(TEST_DIR, USER, "dependency-graph", "notes.txt"), "x", "utf8");
    const top = await s.browseRoot(USER, "data", "");
    assert.deepEqual(top.dirs, ["mathematics"]);
    assert.deepEqual(top.files, []);
    const sub = await s.browseRoot(USER, "data", "mathematics");
    assert.deepEqual(sub.files, ["mathematics/elementary.yaml"]);
    assert.equal(sub.dir, "mathematics");
  });

  it("browse 越界与未知根被拒；不存在目录 404", async () => {
    const s = svc();
    await expectError(() => s.browseRoot(USER, "data", "../.."), "INVALID_PATH");
    await expectError(() => s.browseRoot(USER, "nope", ""), "INVALID_PATH");
    await expectError(() => s.browseRoot(USER, "data", "no-such-dir"), "NOT_FOUND");
  });

  it("project 根越界路径被拒（../../ 逃逸）", async () => {
    const s = svc();
    await expectError(() => s.getGraphFile(USER, "../outside.yaml", "project"), "INVALID_PATH");
    await expectError(() => s.getGraphFile(USER, "a/../../outside.yaml", "project"), "INVALID_PATH");
  });
});

describe("dependency-graph 多文件", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  const tiny = (name: string) => ({
    version: 1,
    nodes: [{ id: "g.a", name, type: "concept" as const }],
    edges: [],
  });

  it("空目录 list → []；save 后 list 按排序返回（含子目录）", async () => {
    const s = svc();
    assert.deepEqual(await s.listGraphFiles(USER), []);
    await s.saveGraphFile(USER, "b.yaml", tiny("B"));
    await s.saveGraphFile(USER, "mathematics/a.yaml", tiny("A"));
    assert.deepEqual(await s.listGraphFiles(USER), ["b.yaml", "mathematics/a.yaml"]);
  });

  it("save/load 指定文件 roundtrip；缺席读 → NOT_FOUND", async () => {
    const s = svc();
    await expectError(() => s.getGraphFile(USER, "missing.yaml"), "NOT_FOUND");
    const res = await s.saveGraphFile(USER, "sub/x.yaml", tiny("X"));
    assert.ok(res.commit_hash === null || typeof res.commit_hash === "string");
    const back = await s.getGraphFile(USER, "sub/x.yaml");
    assert.equal(back.nodes[0]?.name, "X");
  });

  it("读越界/非法后缀 → INVALID_PATH；坏 YAML → INVALID_BODY", async () => {
    const s = svc();
    await expectError(() => s.getGraphFile(USER, "../evil.yaml"), "INVALID_PATH");
    await expectError(() => s.saveGraphFile(USER, "x.txt", tiny("X")), "INVALID_PATH");
    const dir = path.join(TEST_DIR, USER, "dependency-graph");
    await fse.ensureDir(dir);
    await fse.writeFile(path.join(dir, "broken.yaml"), "{{{not yaml", "utf8");
    await expectError(() => s.getGraphFile(USER, "broken.yaml"), "INVALID_BODY");
  });
});

describe("上传文件名清洗（纯函数）", () => {
  it("保留正常 basename", () => {
    assert.equal(sanitizeUploadFilename("middle-school.yaml"), "middle-school.yaml");
  });

  it("两种分隔符都切掉，只留最后一段（防越界）", () => {
    assert.equal(sanitizeUploadFilename("../../etc/passwd.yaml"), "passwd.yaml");
    assert.equal(sanitizeUploadFilename("C:\\evil\\x.yml"), "x.yml");
    assert.equal(sanitizeUploadFilename("/abs/path/g.yaml"), "g.yaml");
  });

  it("无后缀自动补 .yaml；其它后缀拒绝", () => {
    assert.equal(sanitizeUploadFilename("math"), "math.yaml");
    assert.throws(() => sanitizeUploadFilename("notes.txt"), (e: unknown) => {
      assert.ok(e instanceof DependencyGraphError);
      assert.equal(e.code, "INVALID_PATH");
      return true;
    });
  });

  it("去掉隐藏文件前缀与控制字符", () => {
    assert.equal(sanitizeUploadFilename(".secret.yaml"), "secret.yaml");
    assert.equal(sanitizeUploadFilename("a\u0000b.yaml"), "a_b.yaml");
  });

  it("空/非字符串拒绝", () => {
    for (const bad of ["", "   ", null, undefined, 42, "..."]) {
      assert.throws(() => sanitizeUploadFilename(bad), (e: unknown) => {
        assert.ok(e instanceof DependencyGraphError);
        assert.equal(e.code, "INVALID_PATH");
        return true;
      });
    }
  });

  it("超长名截断并保留 .yaml", () => {
    const out = sanitizeUploadFilename(`${"x".repeat(300)}.yaml`);
    assert.ok(out.length <= 120);
    assert.ok(out.endsWith(".yaml"));
  });
});

describe("deriveDomain（纯函数）", () => {
  const n = (id: string, domain?: string) => ({ id, name: id, type: "concept" as const, ...(domain ? { domain } : {}) });

  it("取出现次数最多的 domain", () => {
    assert.equal(deriveDomain([n("a", "mathematics"), n("b", "mathematics"), n("c", "physics")]), "mathematics");
  });

  it("无 domain 返回 null", () => {
    assert.equal(deriveDomain([n("a"), n("b")]), null);
    assert.equal(deriveDomain([]), null);
  });

  it("做文件名安全化（小写、非法字符转连字符）", () => {
    assert.equal(deriveDomain([n("a", "Computer Science")]), "computer-science");
    assert.equal(deriveDomain([n("a", "数学")]), null);
  });
});

describe("uniqueGraphFilename（纯函数）", () => {
  it("不冲突时用原名", () => {
    assert.equal(uniqueGraphFilename("a.yaml", "mathematics", () => false), "a.yaml");
  });

  it("冲突时加学科前缀，原名完整保留", () => {
    assert.equal(
      uniqueGraphFilename("middle-school.yaml", "mathematics", (x) => x === "middle-school.yaml"),
      "mathematics-middle-school.yaml",
    );
  });

  it("前缀仍冲突则追加 -2/-3", () => {
    const taken = new Set(["a.yaml", "mathematics-a.yaml", "mathematics-a-2.yaml"]);
    assert.equal(uniqueGraphFilename("a.yaml", "mathematics", (x) => taken.has(x)), "mathematics-a-3.yaml");
  });

  it("无 domain 时前缀用 imported", () => {
    assert.equal(uniqueGraphFilename("a.yaml", null, (x) => x === "a.yaml"), "imported-a.yaml");
  });

  it("保留 .yml 后缀", () => {
    assert.equal(uniqueGraphFilename("a.yml", "physics", (x) => x === "a.yml"), "physics-a.yml");
  });
});

describe("dependency-graph 上传", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  const YAML = (domain: string) =>
    `version: 1\nnodes:\n  - id: a.b\n    name: A\n    type: concept\n    domain: ${domain}\nedges: []\n`;

  it("上传合法文件落盘到 dependency-graph 根目录，可读回", async () => {
    const s = svc();
    const res = await s.importGraphFile(USER, "my-graph.yaml", YAML("mathematics"));
    assert.equal(res.path, "my-graph.yaml");
    const back = await s.getGraphFile(USER, "my-graph.yaml");
    assert.equal(back.nodes[0]?.name, "A");
    assert.deepEqual(await s.listGraphFiles(USER), ["my-graph.yaml"]);
  });

  it("重名静默加学科前缀改名，不覆盖原文件", async () => {
    const s = svc();
    await s.importGraphFile(USER, "g.yaml", YAML("mathematics"));
    const second = await s.importGraphFile(USER, "g.yaml", YAML("physics"));
    assert.equal(second.path, "physics-g.yaml");
    // 原文件内容没被覆盖（domain 仍是第一次的 mathematics）
    const first = await s.getGraphFile(USER, "g.yaml");
    assert.equal(first.nodes[0]?.domain, "mathematics");
    assert.deepEqual(await s.listGraphFiles(USER), ["g.yaml", "physics-g.yaml"]);
  });

  it("文件名越界被清洗到目录内（不逃逸）", async () => {
    const s = svc();
    const res = await s.importGraphFile(USER, "../../escaped.yaml", YAML("mathematics"));
    assert.equal(res.path, "escaped.yaml");
    assert.deepEqual(await s.listGraphFiles(USER), ["escaped.yaml"]);
  });

  it("内容非法 → 校验错误，且不落盘任何文件", async () => {
    const s = svc();
    await expectError(
      () => s.importGraphFile(USER, "bad.yaml", "version: 1\nnodes:\n  - id: a.b\n    name: A\n    type: nope\nedges: []\n"),
      "INVALID_BODY",
    );
    assert.deepEqual(await s.listGraphFiles(USER), []);
  });

  it("成环 → CYCLE；空内容 → INVALID_BODY；超大 → TOO_LARGE；非 yaml → INVALID_PATH", async () => {
    const s = svc();
    const cyclic = `version: 1\nnodes:\n  - id: a\n    name: A\n    type: concept\n  - id: b\n    name: B\n    type: concept\nedges:\n  - from: a\n    to: b\n    type: required\n  - from: b\n    to: a\n    type: required\n`;
    await expectError(() => s.importGraphFile(USER, "c.yaml", cyclic), "CYCLE");
    await expectError(() => s.importGraphFile(USER, "e.yaml", "   "), "INVALID_BODY");
    await expectError(() => s.importGraphFile(USER, "big.yaml", "x".repeat(6 * 1024 * 1024)), "TOO_LARGE");
    await expectError(() => s.importGraphFile(USER, "n.txt", YAML("mathematics")), "INVALID_PATH");
  });
});
