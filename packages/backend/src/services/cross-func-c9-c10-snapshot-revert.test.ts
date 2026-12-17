import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { GitStateService } from "./git-state-service.js";
import { MapService } from "./map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import type { MapRoot, KnowledgeNode } from "@knowledge-world/shared";

/**
 * C9 / C10 — 历史快照可回退兜底（INV-4a / INV-4b）
 *
 * 守护不变式：
 *  - INV-4b：任一破坏性写操作前已存在 Git 快照；并发/cancel 造成的半成品或数据
 *    不一致，都能通过回退到最近快照得到**结构一致**的树
 *    （parent↔children 双向一致、无孤儿、root 唯一）。
 *  - INV-4a：回退流程本身在混乱态下执行不崩、不卡死。
 *
 * 设计原则（来自旬飞，必须遵守）：
 *  并发/cancel 造成的半成品和数据不一致是**被接受的**，因为 Git 历史快照兜底。
 *  本测试守护的是：
 *    1. 程序不崩溃——不抛未捕获异常、不卡死
 *    2. 快照可回退——混乱后回退到最近 Git 快照，得到结构一致的树
 *  **不是**守护"并发下数据始终一致"。因此本测试走 mock/直接调用，不进 test-real，
 *  不用真实 LLM。
 *
 * 断言范式（按实际代码调整，已核对 git-state-service.ts line 379-384）：
 *  - revertToCommit 的 warnings 只检查 isDirty（"回退后仍有未提交的更改"），
 *    **不含**孤儿/HTML 一致性检查。所以结构一致性由外部 helper assertTreeConsistent
 *    做主断言；result.warnings 只断言其存在（混乱态下 isDirty 可能非 0，可接受）。
 *  - 混乱态本身允许不一致（不断言）；回退**后**必须结构一致。
 *
 * ⚠️ 已知 bug（已核对，测试按当前实际行为写）：
 *  restoreSnapshot（git-state-service.ts:259-348）在 targetCommitHash === HEAD 时
 *  提前 return（no-op），**不清理工作区未提交的更改**。这意味着：
 *    - 混乱态若**未提交**（模拟 cancel/crash 半成品在 routes 层 autoCommit 之前），
 *      回退到当前 HEAD 会 no-op，混乱残留在磁盘 → 树不一致。
 *    - 混乱态若**已提交**（模拟 routes 层 autoCommitIfAvailable 已把半成品提交），
 *      回退到更早的干净快照（HEAD ≠ target）会真正执行恢复 → 树一致。
 *  现实路径是后者：routes/map.ts 在 batchPermanentDelete/moveNode/cloneSubtree 后
 *  调 autoCommitIfAvailable，半成品会被提交，然后用户可回退到更早的干净快照。
 *  本测试照此现实路径：注入混乱后**显式 autoCommit**（模拟 routes 行为），再回退到
 *  baseline 快照。未提交混乱态的恢复缺口写进注释和返回，留待后续修复。
 *
 * 快照触点：batchPermanentDelete/moveNode/cloneSubtree 本身不打 git 快照，
 * 快照在 routes 层调 autoCommitIfAvailable。本测试直接调 mapService 时显式
 * gitStateService.autoCommit 制造回退点。GitStateService 与 MapService 共用同一
 * TEST_DIR（userId 子目录 = path.join(TEST_DIR, userId)）。
 */

const TEST_DIR = path.join(process.cwd(), "data-test", "cross-func-c9-c10-snapshot-revert");
const USER_ID = "test-c9-c10-user";

const SUBJECTS = [
  { id: "math", label: "数学" },
  { id: "chinese", label: "语文" },
];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

interface TreeConsistencyResult {
  ok: boolean;
  errors: string[];
}

/**
 * 校验树结构一致性：parent↔children 双向一致、children 无重复、root 唯一、无孤儿。
 *
 * 不依赖 MapService.detectOrphans（它只查 parent 指向不存在的节点，维度不够）。
 * 自己读 map.json + 遍历 nodes 目录下所有 node.json 做全量校验。
 *
 * 校验维度：
 *  1. 每个节点的 parent（若有）指向存在的节点，且对方 children 含本节点（双向一致）
 *  2. children 无重复
 *  3. root 唯一：map.children 都存在且无重复；被 map.children 引用的节点应无 parent
 *     或 parent === "root"（subject 节点）；非 root 节点的 parent 必须指向已存在节点
 *  4. 无孤儿：parent 指向不存在的节点 = 孤儿
 */
async function assertTreeConsistent(
  userId: string,
  mapService: MapService,
): Promise<TreeConsistencyResult> {
  const errors: string[] = [];
  const userDir = path.join(mapService.dataDir, userId);
  const nodesDir = path.join(userDir, "nodes");

  // 读 map.json
  let map: MapRoot;
  try {
    map = await mapService.readMap(userId);
  } catch (e) {
    return {
      ok: false,
      errors: [`无法读取 map.json: ${(e as Error).message}`],
    };
  }

  // 收集磁盘上所有 node 目录（含 node.json 的）
  const diskNodeIds: string[] = [];
  try {
    const entries = await fse.readdir(nodesDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith("_")) {
        const nodeFile = path.join(nodesDir, entry.name, "node.json");
        if (await fse.pathExists(nodeFile)) {
          diskNodeIds.push(entry.name);
        }
      }
    }
  } catch (e) {
    return {
      ok: false,
      errors: [`无法读取 nodes 目录: ${(e as Error).message}`],
    };
  }

  // 读所有节点
  const nodes: Record<string, KnowledgeNode> = {};
  for (const id of diskNodeIds) {
    try {
      const raw = await fse.readJson(path.join(nodesDir, id, "node.json"));
      nodes[id] = raw as KnowledgeNode;
    } catch (e) {
      errors.push(`无法读取 node.json: ${id}: ${(e as Error).message}`);
    }
  }

  const nodeIdSet = new Set(Object.keys(nodes));

  // --- 3. root children 校验 ---
  const rootChildIds = map.children.map((c) => c.id);
  const rootChildIdSet = new Set<string>();
  for (const cid of rootChildIds) {
    if (rootChildIdSet.has(cid)) {
      errors.push(`map.children 重复: ${cid}`);
    }
    rootChildIdSet.add(cid);
    if (!nodeIdSet.has(cid)) {
      errors.push(`map.children 引用了不存在的节点: ${cid}`);
    }
  }

  // --- 1 & 2 & 4. 逐节点校验 parent / children ---
  for (const [id, node] of Object.entries(nodes)) {
    // children 无重复
    const seen = new Set<string>();
    for (const childId of node.children ?? []) {
      if (seen.has(childId)) {
        errors.push(`节点 ${id} 的 children 重复: ${childId}`);
      }
      seen.add(childId);
      // child 必须存在
      if (!nodeIdSet.has(childId)) {
        errors.push(`节点 ${id} 的 children 引用了不存在的节点: ${childId}`);
        continue;
      }
      // 双向：child.parent 应该回指本节点
      const child = nodes[childId];
      if (child && child.parent !== id) {
        errors.push(
          `双向引用断裂: ${id}.children 含 ${childId}，但 ${childId}.parent = ${String(child.parent)}（应为 ${id}）`,
        );
      }
    }

    // parent 校验
    const parent = node.parent;
    if (parent === undefined || parent === "root" || parent === "") {
      // root-level 节点：应出现在 map.children 里
      if (!rootChildIdSet.has(id)) {
        errors.push(
          `节点 ${id} parent=${String(parent)} 但不在 map.children 中（root 唯一性破坏）`,
        );
      }
      continue;
    }

    // parent 指向存在节点 → 双向：对方 children 应含本节点
    if (!nodeIdSet.has(parent)) {
      // 孤儿：parent 指向不存在的节点
      errors.push(`孤儿节点: ${id}.parent = ${parent} 不存在`);
      continue;
    }

    const parentNode = nodes[parent];
    if (parentNode && !(parentNode.children ?? []).includes(id)) {
      errors.push(
        `双向引用断裂: ${id}.parent = ${parent}，但 ${parent}.children 不含 ${id}`,
      );
    }
  }

  return { ok: errors.length === 0, errors };
}

/**
 * 断言 fn 不抛未捕获异常、不卡死（带超时）。失败时 assert.fail。
 * 返回 fn 的返回值（若有）。
 */
async function expectNoCrash<T>(
  fn: () => Promise<T>,
  // 40s: git 子进程 + 文件锁在 Windows 高并发 smoke 下偶发挂起，15s 不够。
  // 单跑本 suite ~5s，并发下放大 6-8 倍，40s 留足余量且不掩盖真死锁（真死锁会超时）。
  timeoutMs = 40000,
): Promise<T> {
  try {
    const result = await Promise.race<T>([
      fn(),
      new Promise<T>((_, reject) =>
        setTimeout(() => reject(new Error(`timeout: operation hung after ${timeoutMs}ms`)), timeoutMs),
      ),
    ]);
    return result;
  } catch (e) {
    assert.fail(`expected no crash but: ${(e as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// 测试夹具：seed 一致初始态
// ---------------------------------------------------------------------------

interface Baseline {
  git: GitStateService;
  map: MapService;
  headFullHash: string;
}

/**
 * 建立一致初始态并打一个干净回退点。
 * 结构：
 *   root
 *   ├── math          (subject)
 *   │   └── math-algebra   (叶子)
 *   └── chinese       (subject)
 */
async function seedBaseline(): Promise<Baseline> {
  const git = new GitStateService(TEST_DIR);
  const map = new MapService(TEST_DIR);

  await map.initUser(USER_ID, SUBJECTS);

  // 加一个子节点 math-algebra 到 math 下
  await map.addNode(USER_ID, "math", {
    id: "math-algebra",
    label: "代数",
    parent: "math",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
  });

  // 打快照前先 ensureRepo + autoCommit 制造干净回退点
  await git.ensureRepo(USER_ID);
  await git.autoCommit(USER_ID, "baseline: 一致初始态");
  const head = await git.getHeadCommit(USER_ID);

  return { git, map, headFullHash: head.fullHash };
}

// ---------------------------------------------------------------------------
// C9 — 混乱后回退到最近快照得结构一致的树
// ---------------------------------------------------------------------------

describe("C9: 混乱后回退到最近快照得一致树 (INV-4b)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("混乱 A：写出孤儿节点（parent 指向不存在的 ghost）→ 回退后树一致", async () => {
    const { git, map, headFullHash } = await seedBaseline();

    // 混乱 A：模拟 cancel/并发半成品——在 root 下加一个 node X，
    // 然后用 writeNode 把 X 的 parent 改成不存在的 "ghost"。
    // addNode 会把 X 挂到 root（map.children），并写 X.parent=root；但 addNode 不会
    // 校验后续 writeNode 的篡改，所以我们直接 writeNode 篡改 parent 制造孤儿。
    // 注意：addNode 校验较严（要求 parent 存在），但 writeNode 本身不校验 parent
    // 是否存在（已在 map-service.test.ts detectOrphans 测试中验证：writeNode 接受
    // parent: "non-existent-parent"）。
    await map.addNode(USER_ID, "root", {
      id: "chaos-orphan-x",
      label: "混乱X",
      parent: "root",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    // 篡改 parent 制造孤儿（绕过 addNode 校验，直接写 node.json）
    const orphanNode = await map.readNode(USER_ID, "chaos-orphan-x");
    orphanNode.parent = "ghost-non-existent";
    await map.writeNode(USER_ID, orphanNode);

    // 混乱态本身允许不一致：这里不断言 assertTreeConsistent.ok（应为 false）
    const beforeRevert = await assertTreeConsistent(USER_ID, map);
    assert.equal(beforeRevert.ok, false, "混乱 A 注入后应不一致（前置确认混乱生效）");
    assert.ok(
      beforeRevert.errors.some((e) => e.includes("ghost-non-existent")),
      "应检测到孤儿节点",
    );

    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable 行为（见文件头注释）。
    // 提交后 HEAD ≠ baseline，restoreSnapshot 才会真正执行恢复。
    await git.autoCommit(USER_ID, "chaos: 孤儿节点半成品");

    // 回退到 baseline 快照——真实 API
    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headFullHash),
    );

    // 主断言：回退后树结构一致
    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(
      afterRevert.ok,
      "回退后树不一致: " + afterRevert.errors.join("; "),
    );

    // 回退流程完成：newCommit 存在、revertedCommitCount >= 0
    assert.ok(result.newCommit, "newCommit 应存在");
    assert.ok(
      result.revertedCommitCount >= 0,
      "revertedCommitCount 应 >= 0",
    );
    assert.ok(Array.isArray(result.warnings), "warnings 应为数组");

    // 回退后 chaos-orphan-x 应该不存在（baseline 没有它）
    const fullMap = await map.readFullMap(USER_ID);
    assert.ok(!fullMap.nodes["chaos-orphan-x"], "回退后混乱节点应被清除");
  });

  it("混乱 B：双向引用断裂（A.children 含 B，但 B.parent 不是 A）→ 回退后树一致", async () => {
    const { git, map, headFullHash } = await seedBaseline();

    // 混乱 B：在 math 下加一个子节点 broken-child，
    // 然后用 writeNode 把 broken-child.parent 改成 chinese（不是 math）。
    // 此时 math.children 仍含 broken-child，但 broken-child.parent=chinese → 双向断裂。
    await map.addNode(USER_ID, "math", {
      id: "broken-child",
      label: "断裂子节点",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    // 篡改 parent 指向另一个存在的节点（chinese），制造双向引用断裂
    const broken = await map.readNode(USER_ID, "broken-child");
    broken.parent = "chinese";
    await map.writeNode(USER_ID, broken);

    const beforeRevert = await assertTreeConsistent(USER_ID, map);
    assert.equal(beforeRevert.ok, false, "混乱 B 注入后应不一致（前置确认）");
    assert.ok(
      beforeRevert.errors.some((e) => e.includes("双向引用断裂")),
      "应检测到双向引用断裂",
    );

    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable（见文件头注释）。
    await git.autoCommit(USER_ID, "chaos: 双向引用断裂半成品");

    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headFullHash),
    );

    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(
      afterRevert.ok,
      "回退后树不一致: " + afterRevert.errors.join("; "),
    );

    assert.ok(result.newCommit, "newCommit 应存在");
    assert.ok(result.revertedCommitCount >= 0);

    // 回退后 broken-child 不应存在
    const fullMap = await map.readFullMap(USER_ID);
    assert.ok(!fullMap.nodes["broken-child"], "回退后断裂节点应被清除");
  });

  it("混乱 C：删除操作中途态（batchPermanentDelete 后手动留一个子节点目录）→ 回退后树一致", async () => {
    const { git, map, headFullHash } = await seedBaseline();

    // 先在 math-algebra 下加一个孙子节点，制造"有子节点的节点"
    await map.addNode(USER_ID, "math-algebra", {
      id: "algebra-equation",
      label: "方程",
      parent: "math-algebra",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    // 打一个新的快照（含 algebra-equation），这样 baseline 之后再多一个可回退点
    await git.autoCommit(USER_ID, "snapshot: 含 algebra-equation");
    const headWithGrandchild = await git.getHeadCommit(USER_ID);

    // 混乱 C：模拟删除中途态——调 batchPermanentDelete 删 math-algebra（会级联删
    // algebra-equation），但删完后手动把 algebra-equation 的 node.json 重新写回磁盘，
    // 模拟"删了一半"（子节点目录残留）。注意：此时 map.json / math.children 已被
    // batchPermanentDelete 正确清理，但磁盘上残留一个孤儿节点目录。
    await map.batchPermanentDelete(USER_ID, ["math-algebra"]);

    // 手动残留：把 algebra-equation 的目录 + node.json 写回磁盘（模拟 cancel 后半成品）
    const nodesDir = path.join(TEST_DIR, USER_ID, "nodes");
    const ghostDir = path.join(nodesDir, "algebra-equation");
    await fse.ensureDir(ghostDir);
    await fse.writeJson(path.join(ghostDir, "node.json"), {
      id: "algebra-equation",
      label: "方程",
      parent: "math-algebra", // parent 已被删 → 孤儿
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      _version: 1,
    });

    const beforeRevert = await assertTreeConsistent(USER_ID, map);
    assert.equal(beforeRevert.ok, false, "混乱 C 注入后应不一致（前置确认）");
    assert.ok(
      beforeRevert.errors.some((e) => e.includes("algebra-equation")),
      "应检测到残留的 algebra-equation 相关不一致",
    );

    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable（见文件头注释）。
    await git.autoCommit(USER_ID, "chaos: 删除中途态半成品");

    // 回退到含 algebra-equation 的快照
    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headWithGrandchild.fullHash),
    );

    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(
      afterRevert.ok,
      "回退后树不一致: " + afterRevert.errors.join("; "),
    );

    assert.ok(result.newCommit, "newCommit 应存在");
    assert.ok(result.revertedCommitCount >= 0);

    // 回退后 math-algebra 和 algebra-equation 都应恢复
    const fullMap = await map.readFullMap(USER_ID);
    assert.ok(fullMap.nodes["math-algebra"], "回退后 math-algebra 应恢复");
    assert.ok(
      fullMap.nodes["algebra-equation"],
      "回退后 algebra-equation 应恢复",
    );
  });

  it("revertToCommit to HEAD cleans uncommitted working tree", async () => {
    const { git, map, headFullHash } = await seedBaseline();

    // 注入未提交混乱：模拟 cancel/crash 发生在 routes 层 autoCommitIfAvailable
    // 之前——破坏性写操作已执行但没打快照。用 addNode 加一个新节点 X，
    // 写磁盘但不 autoCommit，制造 not_added 的 node 目录 + modified map.json。
    await map.addNode(USER_ID, "math", {
      id: "chaos-uncommitted-x",
      label: "未提交混乱X",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });

    // 前置确认：工作区有未提交更改（X 的 node 目录存在 + isDirty）
    const xNodeDir = path.join(TEST_DIR, USER_ID, "nodes", "chaos-uncommitted-x");
    assert.ok(
      await fse.pathExists(xNodeDir),
      "混乱注入后 X 的 node 目录应存在",
    );
    const dirtyBefore = await git.isDirty(USER_ID);
    assert.ok(dirtyBefore, "混乱注入后工作区应 isDirty");

    // 回退到当前 HEAD（= baseline）—— target === HEAD
    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headFullHash),
    );

    // 期望行为（当前应 FAIL，因 restoreSnapshot/revertToCommit target===HEAD no-op）：
    //   1. X 的 node 目录已被清理
    assert.ok(
      !(await fse.pathExists(xNodeDir)),
      "回退到 HEAD 后未提交的 X node 目录应被清理",
    );
    //   2. 树结构一致
    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(
      afterRevert.ok,
      "回退到 HEAD 后树不一致: " + afterRevert.errors.join("; "),
    );
    //   3. readFullMap 不含 X
    const fullMap = await map.readFullMap(USER_ID);
    assert.ok(
      !fullMap.nodes["chaos-uncommitted-x"],
      "回退到 HEAD 后未提交的混乱节点不应出现在 map 中",
    );

    // 回退到 HEAD 不创建新 commit（revertedCommitCount === 0）
    assert.equal(result.revertedCommitCount, 0);
  });
});

// ---------------------------------------------------------------------------
// C10 — 回退操作本身在混乱态下执行不崩 (INV-4a / 4b)
// ---------------------------------------------------------------------------

describe("C10: 回退操作本身在混乱态下不崩 (INV-4a/4b)", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("混乱 A 态下回退不抛错、不卡死，且回退后树一致", async () => {
    const { git, map, headFullHash } = await seedBaseline();

    // 注入混乱 A
    await map.addNode(USER_ID, "root", {
      id: "chaos-orphan-x",
      label: "混乱X",
      parent: "root",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    const orphanNode = await map.readNode(USER_ID, "chaos-orphan-x");
    orphanNode.parent = "ghost-non-existent";
    await map.writeNode(USER_ID, orphanNode);

    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable（见文件头注释）。
    await git.autoCommit(USER_ID, "chaos: 孤儿节点半成品");

    // 直接断言回退操作不抛错、不卡死（expectNoCrash 内部 fail on throw/timeout）
    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headFullHash),
    );
    assert.ok(result.newCommit, "newCommit 应存在");

    // 回退后树一致（呼应 C9）
    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(afterRevert.ok, "回退后树不一致: " + afterRevert.errors.join("; "));
  });

  it("混乱 B 态下回退不抛错、不卡死，且回退后树一致", async () => {
    const { git, map, headFullHash } = await seedBaseline();

    await map.addNode(USER_ID, "math", {
      id: "broken-child",
      label: "断裂子节点",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    const broken = await map.readNode(USER_ID, "broken-child");
    broken.parent = "chinese";
    await map.writeNode(USER_ID, broken);

    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable（见文件头注释）。
    await git.autoCommit(USER_ID, "chaos: 双向引用断裂半成品");

    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headFullHash),
    );
    assert.ok(result.newCommit, "newCommit 应存在");

    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(afterRevert.ok, "回退后树不一致: " + afterRevert.errors.join("; "));
  });

  it("混乱 C 态下回退不抛错、不卡死，且回退后树一致", async () => {
    const { git, map } = await seedBaseline();

    await map.addNode(USER_ID, "math-algebra", {
      id: "algebra-equation",
      label: "方程",
      parent: "math-algebra",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await git.autoCommit(USER_ID, "snapshot: 含 algebra-equation");
    const headWithGrandchild = await git.getHeadCommit(USER_ID);

    await map.batchPermanentDelete(USER_ID, ["math-algebra"]);

    const nodesDir = path.join(TEST_DIR, USER_ID, "nodes");
    const ghostDir = path.join(nodesDir, "algebra-equation");
    await fse.ensureDir(ghostDir);
    await fse.writeJson(path.join(ghostDir, "node.json"), {
      id: "algebra-equation",
      label: "方程",
      parent: "math-algebra",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
      _version: 1,
    });

    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable（见文件头注释）。
    await git.autoCommit(USER_ID, "chaos: 删除中途态半成品");

    const result = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, headWithGrandchild.fullHash),
    );
    assert.ok(result.newCommit, "newCommit 应存在");

    const afterRevert = await assertTreeConsistent(USER_ID, map);
    assert.ok(afterRevert.ok, "回退后树不一致: " + afterRevert.errors.join("; "));
  });

  it("连续回退两次都不崩，且最终树一致（time-travel in chaos state）", async () => {
    // 建立两个快照点：c1（baseline）、c2（多加一个节点 c2-node）
    const { git, map } = await seedBaseline();
    const c1Head = await git.getHeadCommit(USER_ID);
    const c1 = c1Head.fullHash;

    await map.addNode(USER_ID, "chinese", {
      id: "c2-poem",
      label: "古诗",
      parent: "chinese",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    await git.autoCommit(USER_ID, "c2: 加古诗");
    const c2Head = await git.getHeadCommit(USER_ID);

    // 再加一个节点制造混乱态（c2 之后）
    await map.addNode(USER_ID, "math", {
      id: "chaos-node",
      label: "混乱",
      parent: "math",
      status: "unvisited",
      children: [],
      relations: [],
      level: "general",
      tags: [],
    });
    // 篡改 parent 制造混乱
    const chaos = await map.readNode(USER_ID, "chaos-node");
    chaos.parent = "ghost";
    await map.writeNode(USER_ID, chaos);
    // 显式提交混乱态，模拟 routes 层 autoCommitIfAvailable（见文件头注释）。
    await git.autoCommit(USER_ID, "chaos: 孤儿节点半成品");

    // 第一次回退：到 c2（含古诗、不含 chaos-node）
    const r1 = await expectNoCrash(() =>
      git.revertToCommit(USER_ID, c2Head.fullHash),
    );
    assert.ok(r1.newCommit, "第一次回退 newCommit 应存在");
    const after1 = await assertTreeConsistent(USER_ID, map);
    assert.ok(after1.ok, "第一次回退后树不一致: " + after1.errors.join("; "));

    // 第二次回退：再回到 c1（baseline）
    const r2 = await expectNoCrash(() => git.revertToCommit(USER_ID, c1));
    assert.ok(r2.newCommit, "第二次回退 newCommit 应存在");
    const after2 = await assertTreeConsistent(USER_ID, map);
    assert.ok(after2.ok, "第二次回退后树不一致: " + after2.errors.join("; "));

    // c1 baseline 不含 c2-poem
    const fullMap = await map.readFullMap(USER_ID);
    assert.ok(!fullMap.nodes["c2-poem"], "回退到 c1 后古诗节点应不存在");
    assert.ok(!fullMap.nodes["chaos-node"], "回退后混乱节点应不存在");
  });
});

