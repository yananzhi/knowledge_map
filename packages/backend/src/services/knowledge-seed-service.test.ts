/**
 * knowledge-seed-service.test.ts — seed 初始化与升级（D1）的单元测试。
 *
 * 覆盖：
 *   ① 首次同步：seed 全部拷到用户目录 + 写 manifest
 *   ② 幂等：再同步不产生多余写盘
 *   ③ seed 更新 + 用户**未改** ⇒ 静默更新
 *   ④ seed 更新 + 用户**改过** ⇒ 不动，进 modified（供上层提示合并）
 *   ⑤ 用户自建文件 ⇒ 永不触碰，进 userOwned
 *   ⑥ seed 新增文件 ⇒ 补拷
 *   ⑦ seed 目录缺失 ⇒ 安全返回，不抛错
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import os from "node:os";
import {
  syncSeedToUserDir,
  listSeedFiles,
  hashContent,
  SEED_MANIFEST_FILENAME,
  type SeedManifest,
} from "./knowledge-seed-service.js";

let ROOT = "";
let SEED = "";
let USER = "";

const MATH_A = "version: 1\nnodes:\n  - id: a\n    name: A\nedges: []\n";
const MATH_B = "version: 1\nnodes:\n  - id: b\n    name: B\nedges: []\n";

async function writeSeed(rel: string, content: string): Promise<void> {
  await fse.outputFile(path.join(SEED, rel), content, "utf8");
}

async function readManifest(): Promise<SeedManifest> {
  return fse.readJSON(path.join(USER, SEED_MANIFEST_FILENAME));
}

async function readUser(rel: string): Promise<string> {
  return fse.readFile(path.join(USER, rel), "utf8");
}

describe("knowledge-seed 初始化与升级", () => {
  beforeEach(async () => {
    ROOT = path.join(os.tmpdir(), `kw-seed-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    SEED = path.join(ROOT, "seed");
    USER = path.join(ROOT, "user");
    await fse.ensureDir(SEED);
  });
  afterEach(async () => {
    await fse.remove(ROOT).catch(() => { /* 清理失败不影响断言 */ });
  });

  it("首次同步：全部拷贝 + 写 manifest（记录 seed hash）", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await writeSeed("physics/middle-school.yaml", MATH_B);

    const r = await syncSeedToUserDir(SEED, USER);
    assert.deepEqual(r.copied.sort(), ["mathematics/mathematics.yaml", "physics/middle-school.yaml"]);
    assert.equal(await readUser("mathematics/mathematics.yaml"), MATH_A);

    const m = await readManifest();
    assert.equal(m.version, 1);
    assert.equal(m.files["mathematics/mathematics.yaml"], hashContent(MATH_A));
    assert.equal(m.files["physics/middle-school.yaml"], hashContent(MATH_B));
  });

  it("幂等：用户没改过时再同步不重复拷贝", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await syncSeedToUserDir(SEED, USER);

    const r2 = await syncSeedToUserDir(SEED, USER);
    assert.deepEqual(r2.copied, [], "第二次不应再拷贝");
    assert.deepEqual(r2.updated, [], "内容没变不应更新");
    assert.deepEqual(r2.modified, []);
  });

  it("seed 更新 + 用户未改 ⇒ 静默更新为新版", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await syncSeedToUserDir(SEED, USER);

    // 发布新版 seed
    await writeSeed("mathematics/mathematics.yaml", MATH_B);
    const r = await syncSeedToUserDir(SEED, USER);

    assert.deepEqual(r.updated, ["mathematics/mathematics.yaml"], "未改过应静默更新");
    assert.equal(await readUser("mathematics/mathematics.yaml"), MATH_B);
    assert.equal((await readManifest()).files["mathematics/mathematics.yaml"], hashContent(MATH_B));
  });

  it("seed 更新 + 用户改过 ⇒ 不动，进 modified（待提示合并）", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await syncSeedToUserDir(SEED, USER);

    // 用户改了自己的副本
    const USER_EDIT = "version: 1\nnodes:\n  - id: mine\n    name: 我的节点\nedges: []\n";
    await fse.outputFile(path.join(USER, "mathematics/mathematics.yaml"), USER_EDIT, "utf8");

    // seed 也更新了
    await writeSeed("mathematics/mathematics.yaml", MATH_B);
    const r = await syncSeedToUserDir(SEED, USER);

    assert.deepEqual(r.modified, ["mathematics/mathematics.yaml"], "改过的文件应进 modified");
    assert.deepEqual(r.updated, [], "改过的文件不得被覆盖");
    assert.equal(await readUser("mathematics/mathematics.yaml"), USER_EDIT, "用户改动必须保留");
  });

  it("用户改过之后，即使 seed 没变也不覆盖", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await syncSeedToUserDir(SEED, USER);
    const USER_EDIT = MATH_A + "# 用户加的注释\n";
    await fse.outputFile(path.join(USER, "mathematics/mathematics.yaml"), USER_EDIT, "utf8");

    const r = await syncSeedToUserDir(SEED, USER);
    assert.deepEqual(r.modified, ["mathematics/mathematics.yaml"]);
    assert.equal(await readUser("mathematics/mathematics.yaml"), USER_EDIT);
  });

  it("用户自建文件 ⇒ 永不触碰，进 userOwned", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await syncSeedToUserDir(SEED, USER);

    await fse.outputFile(path.join(USER, "mathematics/my-own.yaml"), MATH_B, "utf8");
    const r = await syncSeedToUserDir(SEED, USER);

    assert.deepEqual(r.userOwned, ["mathematics/my-own.yaml"]);
    assert.equal(await readUser("mathematics/my-own.yaml"), MATH_B, "自建文件内容不得变");
  });

  it("seed 新增文件 ⇒ 补拷（老用户也能拿到新学科）", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await syncSeedToUserDir(SEED, USER);

    await writeSeed("chemistry/middle-school.yaml", MATH_B);
    const r = await syncSeedToUserDir(SEED, USER);

    assert.deepEqual(r.copied, ["chemistry/middle-school.yaml"]);
    assert.equal(await readUser("chemistry/middle-school.yaml"), MATH_B);
  });

  it("seed 目录不存在 ⇒ 安全返回空结果，不抛错", async () => {
    const r = await syncSeedToUserDir(path.join(ROOT, "nope"), USER);
    assert.deepEqual(r.copied, []);
    assert.deepEqual(r.modified, []);
  });

  it("seedDir 为 null ⇒ 安全返回", async () => {
    const r = await syncSeedToUserDir(null, USER);
    assert.deepEqual(r.copied, []);
  });

  it("listSeedFiles 只收 <subject>/<file>.yaml，跳过 manifest 与点文件", async () => {
    await writeSeed("mathematics/mathematics.yaml", MATH_A);
    await writeSeed("physics/high-school.yml", MATH_B);
    await fse.outputFile(path.join(SEED, "README.md"), "x", "utf8");
    await fse.outputFile(path.join(SEED, ".hidden.yaml"), "x", "utf8");

    const files = await listSeedFiles(SEED);
    assert.deepEqual(files, ["mathematics/mathematics.yaml", "physics/high-school.yml"]);
  });
});
