/**
 * watcher.test.ts — M5 热加载（TC-M5-1 … TC-M5-4）。
 *
 * 设计：docs/全面skill化/4. 基础设施详细设计/M5-热加载详细设计.md。
 * 防 flake 总原则：主路径全程由 `pollOnce()` 同步驱动，不睡不等真实轮询（`debounceMs: 0` 注入 + `utimes` 拨 mtime）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createSkillRegistry, type SkillRegistry } from "./loader.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import { RECAP_SKILL } from "./recap/definition.js";
import { USER_FILE_RANK, registerFromDirectories } from "./file-source.js";
import {
  __resetSkillWatchersForTest,
  closeAllSkillWatchers,
  ensureSkillWatcher,
  type SkillRootProbe,
} from "./watcher.js";

let ROOT = "";

const WATCHER_SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "watcher.ts");

function skillText(name: string, instructions: string, description = `desc of ${name}`): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: 1\n---\n${instructions}`;
}

function skillFile(name: string): string {
  return path.join(ROOT, name, "SKILL.md");
}

function write(name: string, instructions: string, description?: string): string {
  const file = skillFile(name);
  fse.outputFileSync(file, skillText(name, instructions, description));
  return file;
}

/** 下 turn 形态：新 registry（内置 + 该根文件源）。 */
function registryFrom(root: string): SkillRegistry {
  const registry = createSkillRegistry();
  registry.register(BATCH_SKILL);
  registry.register(LEARNING_SKILL);
  registry.register(RECAP_SKILL);
  registerFromDirectories([{ dir: root, source: "user-file", rank: USER_FILE_RANK }], {
    registry,
    onWarn: () => {},
  });
  return registry;
}

/** 把 mtime 往前拨 2s：防"同一秒内两次写 + 粗粒度时间"漏检。 */
function touchFuture(file: string): void {
  const future = new Date(Date.now() + 2000);
  fs.utimesSync(file, future, future);
}

describe("M5 watcher（TC-M5-1 改文件下 turn 生效）", () => {
  beforeEach(async () => {
    ROOT = await fse.mkdtemp(path.join(os.tmpdir(), "skill-watch-"));
    __resetSkillWatchersForTest();
  });
  afterEach(async () => {
    await closeAllSkillWatchers();
    __resetSkillWatchersForTest();
    await removeDirWithRetry(ROOT);
  });

  it("改 SKILL.md → pollOnce 报该路径；下 turn registry 用 v2、本 turn registry 仍 v1", async () => {
    const file = write("greet", "v1", "greet v1");
    const watcher = ensureSkillWatcher(ROOT, { debounceMs: 0, onWarn: () => {} });
    const turn1 = registryFrom(ROOT);
    assert.equal(turn1.get("greet")!.instructions, "v1");
    assert.ok(turn1.buildManifestSection().includes("greet: greet v1"));

    fse.outputFileSync(file, skillText("greet", "v2", "greet v2"));
    touchFuture(file);

    const changed = await watcher.pollOnce();
    assert.deepEqual(changed, [file], "pollOnce 必须报出被改的 SKILL.md");
    assert.deepEqual(watcher.lastChanges(), [file]);
    assert.equal(watcher.changeSeq(), 1);

    const turn2 = registryFrom(ROOT);
    assert.equal(turn2.get("greet")!.instructions, "v2", "下 turn 生效");
    assert.ok(turn2.buildManifestSection().includes("greet: greet v2"), "下 turn manifest 行变化");
    assert.equal(turn1.get("greet")!.instructions, "v1", "本 turn 不追溯（registry 是快照）");
    assert.ok(turn1.buildManifestSection().includes("greet: greet v1"), "本 turn manifest 不变");

    // 再 poll 无变化：不重复计数、不重复报
    assert.deepEqual(await watcher.pollOnce(), []);
    assert.equal(watcher.changeSeq(), 1);
  });

  it("新增与删除 Skill 目录都被快照差捕获", async () => {
    write("keep", "keep-v1");
    const watcher = ensureSkillWatcher(ROOT, { debounceMs: 0, onWarn: () => {} });

    const added = write("later", "later-v1");
    assert.deepEqual(await watcher.pollOnce(), [added]);

    fse.removeSync(path.join(ROOT, "later"));
    assert.deepEqual(await watcher.pollOnce(), [added]);
    assert.equal(watcher.changeSeq(), 2);
  });
});

describe("M5 watcher（TC-M5-2 坏文件语义 B：缺席非旧版，修好即恢复）", () => {
  beforeEach(async () => {
    ROOT = await fse.mkdtemp(path.join(os.tmpdir(), "skill-watch-"));
    __resetSkillWatchersForTest();
  });
  afterEach(async () => {
    await closeAllSkillWatchers();
    __resetSkillWatchersForTest();
    await removeDirWithRetry(ROOT);
  });

  it("改坏 → 该 Skill 本 turn 缺席（不是旧版）、其余照常、修好即恢复", async () => {
    write("ok", "ok-v1");
    const badFile = write("bad", "bad-v1");
    const watcher = ensureSkillWatcher(ROOT, { debounceMs: 0, onWarn: () => {} });

    const turn1 = registryFrom(ROOT);
    assert.equal(turn1.get("bad")!.instructions, "bad-v1");

    // 改坏：缺 description → 解析失败跳过
    fse.outputFileSync(badFile, "---\nname: bad\nversion: 1\n---\nbad-v2\n");
    touchFuture(badFile);
    const changed = await watcher.pollOnce();
    assert.deepEqual(changed, [badFile]);

    const warns: string[] = [];
    const turn2 = createSkillRegistry();
    turn2.register(BATCH_SKILL);
    turn2.register(LEARNING_SKILL);
    turn2.register(RECAP_SKILL);
    registerFromDirectories([{ dir: ROOT, source: "user-file", rank: USER_FILE_RANK }], {
      registry: turn2,
      onWarn: (m) => warns.push(m),
    });
    assert.equal(turn2.get("ok")!.instructions, "ok-v1", "坏文件不牵连其他 Skill");
    assert.equal(turn2.get("bad"), undefined, "语义 B：坏文件本 turn 缺席，不得顶旧版");
    assert.ok(warns.some((m) => m.includes("bad")), "warn 必须含坏文件名");
    assert.equal(turn2.get("batch")!.instructions, BATCH_SKILL.instructions, "内置逐字无损");

    // 修好 → 下 turn 恢复
    write("bad", "bad-v3");
    touchFuture(badFile);
    await watcher.pollOnce();
    const turn3 = registryFrom(ROOT);
    assert.equal(turn3.get("bad")!.instructions, "bad-v3");
  });
});

describe("M5 watcher（TC-M5-3 监听失败降级：关不掉生效）", () => {
  beforeEach(async () => {
    ROOT = await fse.mkdtemp(path.join(os.tmpdir(), "skill-watch-"));
    __resetSkillWatchersForTest();
  });
  afterEach(async () => {
    await closeAllSkillWatchers();
    __resetSkillWatchersForTest();
    await removeDirWithRetry(ROOT);
  });

  it("probe 恒抛：pollOnce 返回 [] 不抛、warn 恰一次含 hot-reload disabled、changeSeq 恒 0", async () => {
    write("greet", "v1");
    const warns: string[] = [];
    const throwingProbe: SkillRootProbe = {
      snapshot: () => {
        throw new Error("probe boom");
      },
    };
    const watcher = ensureSkillWatcher(ROOT, { probe: throwingProbe, debounceMs: 0, onWarn: (m) => warns.push(m) });

    assert.deepEqual(await watcher.pollOnce(), []);
    assert.deepEqual(await watcher.pollOnce(), []);
    assert.equal(watcher.changeSeq(), 0);
    assert.equal(warns.length, 1, "同 root 只 warn 一次");
    assert.ok(warns[0].includes("hot-reload disabled"));

    // 金丝雀：watcher 观测失败不影响装配——registry 与"无 watcher 裸注册"逐字节相等
    const fromFiles = registryFrom(ROOT);
    const plain = createSkillRegistry();
    plain.register(BATCH_SKILL);
    plain.register(LEARNING_SKILL);
    plain.register(RECAP_SKILL);
    registerFromDirectories([{ dir: ROOT, source: "user-file", rank: USER_FILE_RANK }], { registry: plain, onWarn: () => {} });
    assert.equal(fromFiles.buildManifestSection(), plain.buildManifestSection());
  });

  it("根缺席：降级实例恒空 + warn 一次（用户目录常态）", async () => {
    const missing = path.join(ROOT, "no-such-root");
    const warns: string[] = [];
    const watcher = ensureSkillWatcher(missing, { debounceMs: 0, onWarn: (m) => warns.push(m) });
    assert.equal(watcher.root, path.resolve(missing));
    assert.deepEqual(await watcher.pollOnce(), []);
    assert.equal(watcher.changeSeq(), 0);
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes("hot-reload disabled"));
  });
});

describe("M5 watcher（TC-M5-4 turn 内冻结 + 无 registry 可变接口）", () => {
  beforeEach(async () => {
    ROOT = await fse.mkdtemp(path.join(os.tmpdir(), "skill-watch-"));
    __resetSkillWatchersForTest();
  });
  afterEach(async () => {
    await closeAllSkillWatchers();
    __resetSkillWatchersForTest();
    await removeDirWithRetry(ROOT);
  });

  it("turn 内改文件：已建 registry 的 get/list/manifest 全部不变", async () => {
    const file = write("greet", "v1");
    ensureSkillWatcher(ROOT, { debounceMs: 0, onWarn: () => {} });
    const turn1 = registryFrom(ROOT);
    const before = turn1.buildManifestSection();

    fse.outputFileSync(file, skillText("greet", "v2"));

    assert.equal(turn1.get("greet")!.instructions, "v1");
    assert.deepEqual(turn1.list().map((d) => d.manifest.name), ["batch", "learning", "recap", "greet"]);
    assert.equal(turn1.buildManifestSection(), before);
  });

  it("源码级断言：watcher.ts 不读内容、不引用 registry 可变接口", () => {
    const source = fse.readFileSync(WATCHER_SRC, "utf8");
    for (const forbidden of ["instructions", "description", "SkillRegistry", ".register(", "buildManifestSection"]) {
      assert.ok(!source.includes(forbidden), `watcher.ts 不得出现 "${forbidden}"（只存数字快照，不碰 registry）`);
    }
  });
});
