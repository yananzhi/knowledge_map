/**
 * file-source-multiroot.test.ts — M4 多根 + rank + 用户目录 + 跨用户隔离 + source 标记（TC-M4-1 … TC-M4-5）。
 *
 * 设计：docs/全面skill化/4. 基础设施详细设计/M4-用户目录rank详细设计.md。
 * 纪律：不接线生产（接线在 agent-flow；本文件只测管道）；不改提示词一字（source 不进 manifest 行）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createSkillRegistry, type SkillRegistry } from "./loader.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import { RECAP_SKILL } from "./recap/definition.js";
import {
  PROJECT_FILE_RANK,
  USER_FILE_RANK,
  registerFromDirectories,
  sourceOf,
  type SkillRoot,
} from "./file-source.js";

let BASE_DIR = "";
let PROJECT = "";
let USER = "";
/** fixture 落点：backend 包根 `skills/`（src 外，随代码进 git）。 */
const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills");

function put(root: string, dir: string, content: string): void {
  fse.outputFileSync(path.join(root, dir, "SKILL.md"), content);
}

function skill(name: string, description: string, instructions = `${name} instructions`): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: 1\n---\n${instructions}`;
}

function manifestLines(registry: SkillRegistry): string[] {
  return registry
    .buildManifestSection()
    .split("\n")
    .filter((l) => l.startsWith("- "))
    .map((l) => l.slice(2));
}

function withBuiltins(): SkillRegistry {
  const registry = createSkillRegistry();
  registry.register(BATCH_SKILL);
  registry.register(LEARNING_SKILL);
  registry.register(RECAP_SKILL);
  return registry;
}

function roots(projectRank: number, userRank: number): SkillRoot[] {
  return [
    { dir: PROJECT, source: "project-file", rank: projectRank },
    { dir: USER, source: "user-file", rank: userRank },
  ];
}

describe("M4 多根注册（TC-M4-1 同名覆盖 + 行序）", () => {
  beforeEach(async () => {
    BASE_DIR = await fse.mkdtemp(path.join(os.tmpdir(), "skill-multiroot-"));
    PROJECT = path.join(BASE_DIR, "project");
    USER = path.join(BASE_DIR, "user");
    await fse.ensureDir(PROJECT);
    await fse.ensureDir(USER);
  });
  afterEach(async () => {
    await removeDirWithRetry(BASE_DIR);
  });

  it("用户高 rank 赢：文案/source/行序/skipped 与 superseded 全对齐", () => {
    put(PROJECT, "greet", skill("greet", "Project greet."));
    put(PROJECT, "p-only", skill("p-only", "P only."));
    put(USER, "greet", skill("greet", "User greet."));
    put(USER, "u-only", skill("u-only", "U only."));

    const registry = withBuiltins();
    const result = registerFromDirectories(roots(PROJECT_FILE_RANK, USER_FILE_RANK), {
      registry,
      onWarn: () => {},
    });

    // 赢家 = 用户文案 + source 标记
    assert.equal(registry.get("greet")!.manifest.description, "User greet.");
    assert.equal(sourceOf(registry.get("greet")!), "user-file");
    assert.equal(sourceOf(registry.get("p-only")!), "project-file");
    assert.equal(sourceOf(registry.get("batch")!), "ts-builtin");

    // 行序：内置三 Skill 相对序固定 → 项目新名（路径序）→ 用户新名；被覆盖的 greet 原位不动
    assert.deepEqual(result.registered, ["batch", "learning", "recap", "greet", "p-only", "u-only"]);
    assert.deepEqual(result.registered, registry.list().map((d) => d.manifest.name));
    assert.deepEqual(manifestLines(registry), [
      `batch: ${BATCH_SKILL.manifest.description}`,
      `learning: ${LEARNING_SKILL.manifest.description}`,
      `recap: ${RECAP_SKILL.manifest.description}`,
      "greet: User greet.",
      "p-only: P only.",
      "u-only: U only.",
    ]);

    // superseded 记录 + 低 rank 进 skipped（warn 同源）
    assert.deepEqual(result.superseded, [
      { name: "greet", winnerSource: "user-file", loserSource: "project-file" },
    ]);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].reason, 'superseded by higher-rank skill "greet" from user-file');
  });

  it("低/高 rank 三字段一致：高赢、只记 superseded、不抛不 warn（复制一份是合法场景）", () => {
    put(PROJECT, "same", skill("same", "Same text."));
    put(USER, "same", skill("same", "Same text."));

    const warnings: string[] = [];
    const registry = createSkillRegistry();
    const result = registerFromDirectories(roots(PROJECT_FILE_RANK, USER_FILE_RANK), {
      registry,
      onWarn: (m) => warnings.push(m),
    });

    assert.deepEqual(result.registered, ["same"]);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(warnings, []);
    assert.deepEqual(result.superseded, [
      { name: "same", winnerSource: "user-file", loserSource: "project-file" },
    ]);
    assert.equal(sourceOf(registry.get("same")!), "user-file");
  });

  it("rank 缺席：数组序隐式递增（先到者数值小），赢家与显式 rank 调用一致", () => {
    put(PROJECT, "greet", skill("greet", "Project greet."));
    put(USER, "greet", skill("greet", "User greet."));

    // 显式：project 低信任(200) → user 高信任(100) ⇒ 用户赢
    const explicit = createSkillRegistry();
    registerFromDirectories(roots(PROJECT_FILE_RANK, USER_FILE_RANK), { registry: explicit, onWarn: () => {} });

    // 缺席 rank：数组序隐式递增 ⇒ 把用户根排前面（数值小）即等价
    const implicit = createSkillRegistry();
    const result = registerFromDirectories(
      [
        { dir: USER, source: "user-file" },
        { dir: PROJECT, source: "project-file" },
      ],
      { registry: implicit, onWarn: () => {} },
    );

    assert.equal(implicit.get("greet")!.manifest.description, explicit.get("greet")!.manifest.description);
    assert.equal(sourceOf(implicit.get("greet")!), "user-file");
    assert.deepEqual(result.registered, ["greet"]);
  });
});

describe("M4 多根注册（TC-M4-2 rank 方向 + 同 rank 裁决）", () => {
  beforeEach(async () => {
    BASE_DIR = await fse.mkdtemp(path.join(os.tmpdir(), "skill-multiroot-"));
    PROJECT = path.join(BASE_DIR, "project");
    USER = path.join(BASE_DIR, "user");
    await fse.ensureDir(PROJECT);
    await fse.ensureDir(USER);
  });
  afterEach(async () => {
    await removeDirWithRetry(BASE_DIR);
  });

  it("显式对调 rank：方向只由数值定，赢家翻转", () => {
    put(PROJECT, "greet", skill("greet", "Project greet."));
    put(USER, "greet", skill("greet", "User greet."));

    const registry = createSkillRegistry();
    const result = registerFromDirectories(roots(USER_FILE_RANK, PROJECT_FILE_RANK), {
      registry,
      onWarn: () => {},
    });

    assert.equal(registry.get("greet")!.manifest.description, "Project greet.");
    assert.equal(sourceOf(registry.get("greet")!), "project-file");
    assert.deepEqual(result.superseded, [
      { name: "greet", winnerSource: "project-file", loserSource: "user-file" },
    ]);
  });

  it("同 rank 异义：抛错且原定义不受影响", () => {
    put(PROJECT, "dup", skill("dup", "From project."));
    put(USER, "dup", skill("dup", "From user."));

    const registry = createSkillRegistry();
    assert.throws(
      () => registerFromDirectories(roots(USER_FILE_RANK, USER_FILE_RANK), { registry, onWarn: () => {} }),
      /异义 Skill "dup"/,
    );
    assert.equal(registry.get("dup"), undefined, "抛错前不得落半个定义");
  });

  it("同 rank 同值：幂等跳过，不抛、不记 skipped/superseded", () => {
    put(PROJECT, "dup", skill("dup", "Same."));
    put(USER, "dup", skill("dup", "Same."));

    const registry = createSkillRegistry();
    const result = registerFromDirectories(roots(USER_FILE_RANK, USER_FILE_RANK), {
      registry,
      onWarn: () => {},
    });
    assert.deepEqual(result.registered, ["dup"]);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.superseded, []);
  });

  it("roots 空数组 → 空结果且不动在席；同 dir 传两次 → 第二次空操作", () => {
    const registry = withBuiltins();
    const empty = registerFromDirectories([], { registry, onWarn: () => {} });
    assert.deepEqual(empty.registered, ["batch", "learning", "recap"]);
    assert.deepEqual(empty.skipped, []);
    assert.deepEqual(empty.superseded, []);

    put(PROJECT, "once", skill("once", "Once."));
    const twice = registerFromDirectories(
      [
        { dir: PROJECT, source: "project-file", rank: PROJECT_FILE_RANK },
        { dir: PROJECT, source: "project-file", rank: PROJECT_FILE_RANK },
      ],
      { registry, onWarn: () => {} },
    );
    assert.deepEqual(twice.registered, ["batch", "learning", "recap", "once"]);
    assert.deepEqual(twice.skipped, []);
  });
});

describe("M4 多根注册（TC-M4-3 跨用户隔离）", () => {
  beforeEach(async () => {
    BASE_DIR = await fse.mkdtemp(path.join(os.tmpdir(), "skill-multiroot-"));
    PROJECT = path.join(BASE_DIR, "project");
    USER = path.join(BASE_DIR, "user");
    await fse.ensureDir(PROJECT);
    await fse.ensureDir(USER);
  });
  afterEach(async () => {
    await removeDirWithRetry(BASE_DIR);
  });

  it("A 用户的 Skill 不进 B 用户 registry（实例不共享 + 引用不共享 + 名表独立）", () => {
    put(USER, "evil-from-a", skill("evil-from-a", "A only."));
    const userB = path.join(BASE_DIR, "user-b");
    fse.ensureDirSync(userB);

    const registryA = withBuiltins();
    registerFromDirectories([{ dir: USER, source: "user-file", rank: USER_FILE_RANK }], {
      registry: registryA,
      onWarn: () => {},
    });
    const registryB = withBuiltins();
    const resultB = registerFromDirectories([{ dir: userB, source: "user-file", rank: USER_FILE_RANK }], {
      registry: registryB,
      onWarn: () => {},
    });

    assert.ok(registryA.get("evil-from-a"), "A 应有自己的 Skill");
    assert.equal(registryB.get("evil-from-a"), undefined, "B 不得看到 A 的 Skill");
    assert.ok(!registryB.buildManifestSection().includes("evil-from-a"));
    assert.deepEqual(resultB.registered, ["batch", "learning", "recap"]);

    // 引用隔离：取出的拷贝被篡改不影响注册表
    const leaked = registryA.get("evil-from-a")!;
    (leaked.manifest as { description: string }).description = "tampered";
    assert.equal(registryA.get("evil-from-a")!.manifest.description, "A only.");

    // 交错再注册：A 的名表不受 B 影响
    assert.deepEqual(
      registryA.list().map((d) => d.manifest.name),
      ["batch", "learning", "recap", "evil-from-a"],
    );
  });
});

describe("M4 多根注册（TC-M4-4 坏用户目录 fail-open）", () => {
  beforeEach(async () => {
    BASE_DIR = await fse.mkdtemp(path.join(os.tmpdir(), "skill-multiroot-"));
    PROJECT = path.join(BASE_DIR, "project");
    USER = path.join(BASE_DIR, "user");
    await fse.ensureDir(PROJECT);
    await fse.ensureDir(USER);
  });
  afterEach(async () => {
    await removeDirWithRetry(BASE_DIR);
  });

  it("用户根缺席：registered 与 manifest 字节等于纯项目结果（金丝雀形态）", () => {
    put(PROJECT, "p-only", skill("p-only", "P only."));
    const missingUser = path.join(BASE_DIR, "no-such-user");

    const withMissing = withBuiltins();
    const a = registerFromDirectories(
      [
        { dir: PROJECT, source: "project-file", rank: PROJECT_FILE_RANK },
        { dir: missingUser, source: "user-file", rank: USER_FILE_RANK },
      ],
      { registry: withMissing, onWarn: () => {} },
    );
    const projectOnly = withBuiltins();
    const b = registerFromDirectories([{ dir: PROJECT, source: "project-file", rank: PROJECT_FILE_RANK }], {
      registry: projectOnly,
      onWarn: () => {},
    });

    assert.deepEqual(a.registered, b.registered);
    assert.equal(withMissing.buildManifestSection(), projectOnly.buildManifestSection(), "字节级金丝雀");
    assert.deepEqual(a.skipped, [{ file: missingUser, reason: `root missing or unreadable: ${missingUser}` }]);
    assert.deepEqual(b.skipped, []);
  });

  it("用户目录里 3 个坏文件：skip 3 + ok 照常注册 + warn 计数正确，registry 可正常渲染", () => {
    put(USER, "ok", skill("ok", "Good one."));
    put(USER, "b1", "just text\n");
    put(USER, "b2", "---\nname: b2\n---\nbody");
    put(USER, "b3", '---\nname: b3\ndescription: "oops\n---\nbody');

    const warnings: string[] = [];
    const registry = withBuiltins();
    const result = registerFromDirectories([{ dir: USER, source: "user-file", rank: USER_FILE_RANK }], {
      registry,
      onWarn: (m) => warnings.push(m),
    });

    assert.deepEqual(result.registered, ["batch", "learning", "recap", "ok"]);
    assert.equal(result.skipped.length, 3);
    assert.equal(warnings.length, 3);
    assert.deepEqual(
      result.skipped.map((s) => s.reason).sort(),
      [
        "frontmatter requires name and description",
        "invalid YAML frontmatter",
        "missing YAML frontmatter",
      ].sort(),
    );
    assert.ok(registry.buildManifestSection().includes("ok: Good one."));
  });
});

describe("M4 多根注册（TC-M4-5 安全红线：用户 Skill 不能覆盖内置）", () => {
  beforeEach(async () => {
    BASE_DIR = await fse.mkdtemp(path.join(os.tmpdir(), "skill-multiroot-"));
    PROJECT = path.join(BASE_DIR, "project");
    USER = path.join(BASE_DIR, "user");
    await fse.ensureDir(PROJECT);
    await fse.ensureDir(USER);
  });
  afterEach(async () => {
    await removeDirWithRetry(BASE_DIR);
  });

  it("用户内置同名异文案 → 被忽略（protected），原定义四维相等，manifest 行数不变", () => {
    put(USER, "batch", skill("batch", "用户想覆盖 batch 的描述", "用户想覆盖的指令"));

    const warnings: string[] = [];
    const registry = withBuiltins();
    const before = registry.buildManifestSection();
    const result = registerFromDirectories([{ dir: USER, source: "user-file", rank: USER_FILE_RANK }], {
      registry,
      onWarn: (m) => warnings.push(m),
    });

    assert.deepEqual(result.registered, ["batch", "learning", "recap"]);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].reason, 'protected builtin skill "batch"');
    assert.equal(warnings.length, 1);
    assert.equal(registry.buildManifestSection(), before, "manifest 字节不动");
    assert.equal(manifestLines(registry).length, 3);

    const kept = registry.get("batch")!;
    assert.equal(kept.manifest.name, BATCH_SKILL.manifest.name);
    assert.equal(kept.manifest.description, BATCH_SKILL.manifest.description);
    assert.equal(kept.manifest.version, BATCH_SKILL.manifest.version);
    assert.equal(kept.instructions, BATCH_SKILL.instructions);
    assert.equal(sourceOf(kept), "ts-builtin");
  });

  it("文件与内置同值（M3 fixture 的生产形态）→ 幂等跳过，零 warn 零 skipped", () => {
    fse.outputFileSync(path.join(USER, "batch", "SKILL.md"), fse.readFileSync(path.join(SKILLS_DIR, "batch", "SKILL.md")));

    const warnings: string[] = [];
    const registry = withBuiltins();
    const result = registerFromDirectories([{ dir: USER, source: "user-file", rank: USER_FILE_RANK }], {
      registry,
      onWarn: (m) => warnings.push(m),
    });

    assert.deepEqual(result.registered, ["batch", "learning", "recap"]);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(warnings, []);
  });
});
