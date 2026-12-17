/**
 * skill-load.test.ts — Skill 加载方式（`load: system | on-demand）单测（重构 S1）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §1.1。
 * 范围：只验"解析/比对/渲染"纯函数层，不接线（接线是 S4 的事）。
 * 本文件新测零改既有文件：既有 `file-source.test.ts` / `loader.test.ts` 一字不动，
 * 缺席 load 的老行为由它们继续锁定。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createSkillRegistry } from "./loader.js";
import type { SkillDefinition } from "./types.js";
import {
  parseSkillMarkdown,
  registerFromDirectories,
  SKIP_REQUIRES_NAME_AND_DESCRIPTION,
} from "./file-source.js";

const TEST_DIR = path.join(process.cwd(), `data-test-skill-load-${process.pid}-${Date.now()}`);

function writeSkill(root: string, name: string, content: string): void {
  fse.outputFileSync(path.join(root, name, "SKILL.md"), content);
}

function def(
  name: string,
  extra: Partial<SkillDefinition & { description: string }> = {},
): SkillDefinition {
  const { description, ...rest } = extra;
  return {
    manifest: { name, description: description ?? `${name} description`, version: 1 },
    instructions: `${name} instructions`,
    ...rest,
  };
}

describe("load 解析分岔（parseSkillMarkdown）", () => {
  it("load 缺席 = on-demand：缺 description 照旧判 requires", () => {
    const parsed = parseSkillMarkdown("---\nname: ok\n---\nbody");
    assert.ok("skipped" in parsed);
    assert.equal(parsed.skipped, SKIP_REQUIRES_NAME_AND_DESCRIPTION);

    const good = parseSkillMarkdown("---\nname: ok\ndescription: d\n---\nbody");
    assert.ok("definition" in good);
    assert.equal(good.definition.load, "on-demand");
  });

  it("load: system 允许省略 description（存空串，不进清单）", () => {
    const parsed = parseSkillMarkdown("---\nname: greet\nload: system\n---\n叫用户早上好");
    assert.ok("definition" in parsed, `应解析成功，实际：${JSON.stringify(parsed)}`);
    assert.equal(parsed.definition.load, "system");
    assert.equal(parsed.definition.manifest.description, "");
    assert.equal(parsed.definition.instructions, "叫用户早上好");
  });

  it("load: system 带 description 也允许（清单不用，仅展示/兼容）", () => {
    const parsed = parseSkillMarkdown(
      "---\nname: greet\nload: system\ndescription: 备注\n---\nbody",
    );
    assert.ok("definition" in parsed);
    assert.equal(parsed.definition.load, "system");
    assert.equal(parsed.definition.manifest.description, "备注");
  });

  it("load 非法值整文件 invalid（fail-loud，不猜）", () => {
    for (const bad of ["always", "System", "ON-DEMAND", "常驻", ""]) {
      const parsed = parseSkillMarkdown(
        `---\nname: ok\ndescription: d\nload: ${bad}\n---\nbody`,
      );
      assert.ok("skipped" in parsed, `load=${JSON.stringify(bad)} 应判 invalid`);
      assert.match(
        (parsed as { skipped: string }).skipped,
        /^invalid load /,
        `load=${JSON.stringify(bad)} 的 reason 前缀`,
      );
    }
  });

  it("load: on-demand 显式写法与缺席同义", () => {
    const parsed = parseSkillMarkdown(
      "---\nname: ok\ndescription: d\nload: on-demand\n---\nbody",
    );
    assert.ok("definition" in parsed);
    assert.equal(parsed.definition.load, "on-demand");
  });
});

describe("load 进同源比对（同名同文不同 kind = 异义）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("跨根同 rank：同名同文但 load 不同 → 抛异义（拒绝静默挑一个）", () => {
    const dirA = path.join(TEST_DIR, "a");
    const dirB = path.join(TEST_DIR, "b");
    writeSkill(dirA, "dupe", "---\nname: dupe\ndescription: d\n---\nbody");
    writeSkill(dirB, "dupe", "---\nname: dupe\ndescription: d\nload: system\n---\nbody");
    assert.throws(
      () =>
        registerFromDirectories(
          [
            { dir: dirA, source: "project-file", rank: 100 },
            { dir: dirB, source: "user-file", rank: 100 },
          ],
          { onWarn: () => {} },
        ),
      /异义/,
    );
  });

  it("跨根同 rank：同名同文同 load → 不抛（幂等跳过，无 superseded）", () => {
    const dirA = path.join(TEST_DIR, "a");
    const dirB = path.join(TEST_DIR, "b");
    const content = "---\nname: dupe\ndescription: d\n---\nbody";
    writeSkill(dirA, "dupe", content);
    writeSkill(dirB, "dupe", content);
    const result = registerFromDirectories(
      [
        { dir: dirA, source: "project-file", rank: 100 },
        { dir: dirB, source: "user-file", rank: 100 },
      ],
      { onWarn: () => {} },
    );
    assert.deepEqual(result.registered, ["dupe"]);
    assert.deepEqual(result.superseded, []);
    assert.deepEqual(result.skipped, []);
  });
});

describe("registry：load 拷贝 + 常驻块渲染", () => {
  it("register/get/list 不丢 load 字段", () => {
    const registry = createSkillRegistry();
    registry.register(def("sys", { description: "备注", load: "system" }));
    registry.register(def("dem"));
    assert.equal(registry.get("sys")?.load, "system");
    assert.equal(registry.get("dem")?.load, undefined);
    assert.deepEqual(
      registry.list().map((d) => d.load ?? "on-demand"),
      ["system", "on-demand"],
    );
  });

  it("无系统 Skill 时常驻块为空串（默认态零字节）", () => {
    const registry = createSkillRegistry();
    assert.equal(registry.buildAlwaysSection(), "");
    registry.register(def("dem"));
    assert.equal(registry.buildAlwaysSection(), "");
  });

  it("常驻块只渲染 system、按 name ASCII 序、格式逐字锁定", () => {
    const registry = createSkillRegistry();
    registry.register(def("zebra", { description: "备注", load: "system" }));
    registry.register(def("dem", { description: "按需描述" }));
    registry.register({
      manifest: { name: "apple", description: "备注", version: 1 },
      instructions: "第一行\n第二行",
      load: "system",
    });
    assert.equal(
      registry.buildAlwaysSection(),
      "## 常驻要求（每次生效）\n### apple\n第一行\n第二行\n\n### zebra\nzebra instructions",
    );
    // 按需清单不受影响（system 不在清单断言内，由 S4 分区保证；此处只锁清单仍渲染按需项）
    assert.ok(registry.buildManifestSection().includes("- dem: 按需描述"));
  });
});
