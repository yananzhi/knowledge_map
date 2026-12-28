import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { CURRENT_DATA_VERSION } from "@knowledge-world/shared";
import { upgradeUserData } from "../data-migrators.js";
import { GitStateService } from "../git-state-service.js";

/** 隔离审查（P0 V14→V15 迁移）的 TDD 怀疑用例，保留为回归。
 *  前缀：BUG = 怀疑成立待修；REG = 已确认为预期行为并锁定；
 *  LIM = 已知局限（修超 P0 或动既有核心逻辑，锁定行为并说明 benign 原因）。 */

const TEST_DIR = path.join(process.cwd(), "data-test", "map-link-review-test");

async function writeNodeJson(userDir: string, nodeId: string, data: unknown): Promise<void> {
  const dir = path.join(userDir, "nodes", nodeId);
  await fse.ensureDir(dir);
  await fse.writeJson(path.join(dir, "node.json"), data as object, { spaces: 2 });
}

async function writeRaw(dir: string, rel: string, raw: string): Promise<void> {
  await fse.ensureDir(dir);
  await fse.writeFile(path.join(dir, rel), raw, "utf8");
}

/** V14 用户目录：map(14) + 一个正常节点 + 可选的特殊节点 */
async function createV14UserDir(
  userId: string,
  opts: { extraNodes?: Record<string, unknown>; rawNodes?: Record<string, string> } = {},
): Promise<string> {
  const userDir = path.join(TEST_DIR, userId);
  await fse.ensureDir(userDir);
  await fse.writeJson(
    path.join(userDir, "map.json"),
    {
      _version: 14,
      id: "root",
      label: "知识地图",
      children: [{ id: "math", label: "数学", ref: "nodes/math/node.json" }],
    },
    { spaces: 2 },
  );
  await writeNodeJson(userDir, "math", {
    _version: 14,
    id: "math",
    label: "数学",
    children: [],
    status: "unvisited",
    relations: [],
    level: "general",
    tags: [],
    node_type: "knowledge",
    html_files: [],
    guidance: null,
    primary_html_file: null,
  });
  for (const [nodeId, data] of Object.entries(opts.extraNodes ?? {})) {
    await writeNodeJson(userDir, nodeId, data);
  }
  for (const [nodeId, raw] of Object.entries(opts.rawNodes ?? {})) {
    const dir = path.join(userDir, "nodes", nodeId);
    await fse.ensureDir(dir);
    await fse.writeFile(path.join(dir, "node.json"), raw, "utf8");
  }
  return userDir;
}

async function runUpgrade(userId: string) {
  const gitService = new GitStateService(TEST_DIR);
  await gitService.ensureRepo(userId);
  return upgradeUserData(userId, TEST_DIR, gitService);
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe("review R7 [边界/类型] 非对象 node.json", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V18 fail-closed: 数组 node.json 整库回滚（不再跳过坏节点迁移其余）", async () => {
    const userDir = await createV14UserDir("r7arr", { rawNodes: { weird: "[1, 2]" } });
    const target = path.join(userDir, "nodes", "weird", "node.json");
    const before = await fse.readFile(target, "utf8");

    const result = await runUpgrade("r7arr");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /NODE_NOT_OBJECT weird/);

    assert.equal(await fse.readFile(target, "utf8"), before);
    assert.equal((await fse.readJson(path.join(userDir, "map.json")))._migration_failed, true);
  });

  it("LIM: null node.json 导致整库升级失败（下游 primary-backfill 对 null 非安全，超出 P0 范围；此处锁定：success:false + 回滚后文件原样 + map 打标）", async () => {
    const userDir = await createV14UserDir("r7null", { rawNodes: { gone: "null" } });
    const gonePath = path.join(userDir, "nodes", "gone", "node.json");
    const mathPath = path.join(userDir, "nodes", "math", "node.json");
    const goneBefore = await fse.readFile(gonePath, "utf8");
    const mathBefore = await fse.readFile(mathPath, "utf8");

    const result = await runUpgrade("r7null");
    assert.equal(result.success, false);
    assert.equal(await fse.readFile(gonePath, "utf8"), goneBefore);
    assert.equal(await fse.readFile(mathPath, "utf8"), mathBefore);
    assert.equal((await fse.readJson(path.join(userDir, "map.json")))._migration_failed, true);
  });

  it("V18 fail-closed: 数组 map.json 整库回滚且原样保留（旧 V14→V15 不再静默改写）", async () => {
    const userDir = await createV14UserDir("r7maparr");
    await fse.writeJson(path.join(userDir, "map.json"), [1, 2] as unknown as object, { spaces: 2 });

    const result = await runUpgrade("r7maparr");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /MAP_NOT_OBJECT/);

    assert.deepEqual(await fse.readJson(path.join(userDir, "map.json")), [1, 2]);
    const mathNode = await fse.readJson(path.join(userDir, "nodes", "math", "node.json"));
    assert.equal(mathNode._version, 14);
    assert.equal("link_target" in mathNode, false);
  });
});

describe("review R8 [状态转移] 写入顺序与幂等", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("REG: nodes 已到当前版本而 map=14 时，升级只补 map 版本", async () => {
    const userDir = await createV14UserDir("r8heal");
    const mathPath = path.join(userDir, "nodes", "math", "node.json");
    const mathNode = await fse.readJson(mathPath);
    mathNode._version = CURRENT_DATA_VERSION;
    mathNode.link_target = null;
    await fse.writeJson(mathPath, mathNode, { spaces: 2 });
    const archivedPath = path.join(userDir, "nodes", "_trash", "archived-math", "node.json");
    await fse.outputJson(archivedPath, { ...mathNode, id: "archived-math" }, { spaces: 2 });
    const beforeBytes = await fse.readFile(mathPath, "utf8");
    const beforeMtime = (await fse.stat(mathPath)).mtimeMs;
    const archivedBytes = await fse.readFile(archivedPath, "utf8");
    const archivedMtime = (await fse.stat(archivedPath)).mtimeMs;
    await sleep(60);

    const result = await runUpgrade("r8heal");
    assert.equal(result.success, true);

    const mapData = await fse.readJson(path.join(userDir, "map.json"));
    assert.equal(mapData._version, CURRENT_DATA_VERSION);
    assert.equal(await fse.readFile(mathPath, "utf8"), beforeBytes);
    assert.equal((await fse.stat(mathPath)).mtimeMs, beforeMtime);
    assert.equal(await fse.readFile(archivedPath, "utf8"), archivedBytes);
    assert.equal((await fse.stat(archivedPath)).mtimeMs, archivedMtime);
  });

  it("REG: map 已到当前版本时短路，旧节点仍可由读侧兼容", async () => {
    const userDir = await createV14UserDir("r8split");
    const mapPath = path.join(userDir, "map.json");
    const mapData = await fse.readJson(mapPath);
    mapData._version = CURRENT_DATA_VERSION;
    await fse.writeJson(mapPath, mapData, { spaces: 2 });

    const result = await runUpgrade("r8split");
    assert.equal(result.success, true);
    assert.equal(result.fromVersion, CURRENT_DATA_VERSION);

    const mathNode = await fse.readJson(path.join(userDir, "nodes", "math", "node.json"));
    assert.equal(mathNode._version, 14);
    assert.equal(("link_target" in mathNode), false);
  });

  it("REG: 全量迁移后 nodes 内容一致不再写盘（mtime 稳定）", async () => {
    const userDir = await createV14UserDir("r8idem");
    await runUpgrade("r8idem");
    const mathPath = path.join(userDir, "nodes", "math", "node.json");
    const beforeBytes = await fse.readFile(mathPath, "utf8");
    const beforeMtime = (await fse.stat(mathPath)).mtimeMs;
    await sleep(60);

    // map 回退到 14 模拟“nodes 已是新形状、map 待盖戳”：nodes 必须零写盘
    const mapPath = path.join(userDir, "map.json");
    const mapData = await fse.readJson(mapPath);
    assert.equal(mapData._version, CURRENT_DATA_VERSION);
    mapData._version = 14;
    await fse.writeJson(mapPath, mapData, { spaces: 2 });

    const result = await runUpgrade("r8idem");
    assert.equal(result.success, true);
    assert.equal((await fse.readJson(mapPath))._version, CURRENT_DATA_VERSION);
    assert.equal(await fse.readFile(mathPath, "utf8"), beforeBytes);
    assert.equal((await fse.stat(mathPath)).mtimeMs, beforeMtime);
  });
});

describe("review R10/R11 [错误路径] 损坏文件 fail-open", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("V18 fail-closed: 非法 JSON node.json 阻断整库迁移并回滚（坏文件原样）", async () => {
    const userDir = await createV14UserDir("r10bad", { rawNodes: { broken: "{not-json" } });
    const badPath = path.join(userDir, "nodes", "broken", "node.json");

    const result = await runUpgrade("r10bad");
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /NODE_UNREADABLE broken/);
    assert.equal(await fse.readFile(badPath, "utf8"), "{not-json");

    const mathNode = await fse.readJson(path.join(userDir, "nodes", "math", "node.json"));
    assert.equal(mathNode._version, 14);
    assert.equal("link_target" in mathNode, false);
    assert.equal((await fse.readJson(path.join(userDir, "map.json")))._migration_failed, true);
  });

  it("LIM: 非法 JSON 的 map.json 整库升级失败（fail-closed + 回滚；行为与既有各版本一致，此处锁定：不抛、坏 map 原样）", async () => {
    const userDir = await createV14UserDir("r11badmap");
    await writeRaw(userDir, "map.json", "{not-json");

    const result = await runUpgrade("r11badmap");
    assert.equal(result.success, false);
    assert.equal(await fse.readFile(path.join(userDir, "map.json"), "utf8"), "{not-json");
  });
});

describe("review R12 [一致性] 节点级 warn 必须带 userId", () => {
  let origWarn: typeof console.warn;
  let warned: string[];
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
    origWarn = console.warn;
    warned = [];
    console.warn = (...args: unknown[]): void => {
      warned.push(args.map((a) => String(a)).join(" "));
    };
  });
  afterEach(async () => {
    console.warn = origWarn;
    await removeDirWithRetry(TEST_DIR);
  });

  it("REG: V14→V15 节点迁移失败的 warn 带 userId（修自 BUG： former 只有 path；日志规范要求可搜到用户）", async () => {
    await createV14UserDir("r12warn", { rawNodes: { broken: "{not-json" } });
    const result = await runUpgrade("r12warn");
    // V18 严格校验会阻断并回滚整库，但 V14→V15 节点级迁移失败的 warn 仍应先产出。
    assert.equal(result.success, false);
    assert.match(result.error ?? "", /NODE_UNREADABLE broken/);

    const nodeWarns = warned.filter((line) => line.includes("failed to migrate node.json V14→V15"));
    assert.ok(nodeWarns.length >= 1, "应有一条节点级迁移 warn");
    for (const line of nodeWarns) {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      assert.equal(
        parsed.userId,
        "r12warn",
        `warn ctx 应带 userId 字段（path 里出现 id 不算），实际: ${line.slice(0, 300)}`,
      );
    }
  });
});

describe("review R9 [并发] 并发双跑同用户迁移", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("REG: 并发两次 upgradeUserData 都 success 且终态一致（15/补 null）", async () => {
    const userDir = await createV14UserDir("r9race");
    const gitService = new GitStateService(TEST_DIR);
    await gitService.ensureRepo("r9race");

    const [r1, r2] = await Promise.all([
      upgradeUserData("r9race", TEST_DIR, gitService),
      upgradeUserData("r9race", TEST_DIR, gitService),
    ]);
    assert.equal(r1.success, true);
    assert.equal(r2.success, true);

    assert.equal((await fse.readJson(path.join(userDir, "map.json")))._version, CURRENT_DATA_VERSION);
    const mathNode = await fse.readJson(path.join(userDir, "nodes", "math", "node.json"));
    assert.equal(mathNode._version, CURRENT_DATA_VERSION);
    assert.equal(mathNode.link_target, null);
  });
});
