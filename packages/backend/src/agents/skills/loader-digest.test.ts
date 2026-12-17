/**
 * loader-digest.test.ts — M2 改动 3：manifest 段 digest 门控（TC3）。
 *
 * 目的：`buildManifestSection` 结果按 registry 内容 sha256 做 content-addressed
 * 门控——内容不变则复用上次字符串（跳过重拼），输出字节与改前逐字相同。
 *
 * 语义锁说明：本文件在门控落地**前后都应全绿**（M2 是零行为变化改动，门控只省
 * CPU 不改字节）。它锁的是四条容易退化的语义：
 *   (a) 空表返回 string 类型的 ""（防 M0 的 `undefined` 静默丢 key 重演）；
 *   (b) 同内容两次调用相等，且等于手工拼接（渲染格式未漂移）；
 *   (c) 注册第三个 Skill 后必须变（防 digest 相等误命中 stale 复用）；
 *   (d) 新实例同内容相等（per-turn 新建实例，跨实例不共享缓存）。
 * loader.test.ts 的 D3 旧断言是同一渲染格式的第二道回归。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSkillRegistry } from "./loader.js";
import type { SkillDefinition } from "./types.js";

function def(name: string, description: string): SkillDefinition {
  return { manifest: { name, description, version: 1 }, instructions: `${name} instructions` };
}

const HEADER = "可用 Skill（需要时调用 activate_skill）：";

/** 手工拼接（与 loader 渲染表达式同形），用于证明输出字节未漂移。 */
function manualSection(entries: ReadonlyArray<readonly [string, string]>): string {
  if (entries.length === 0) return "";
  return `${HEADER}\n${entries.map(([n, d]) => `- ${n}: ${d}`).join("\n")}`;
}

describe("M2 manifest digest 门控（TC3）", () => {
  it("(a) 空表连调两次：皆为 string 类型的 \"\"（防 undefined 丢 key）", () => {
    const registry = createSkillRegistry();
    const first = registry.buildManifestSection();
    const second = registry.buildManifestSection();
    assert.equal(typeof first, "string");
    assert.equal(typeof second, "string");
    assert.equal(first, "");
    assert.equal(second, "");
  });

  it("(b) 注册两 Skill 连调两次：两次相等且等于手工拼接", () => {
    const registry = createSkillRegistry();
    registry.register(def("batch", "批量建页"));
    registry.register(def("learning", "系统学习"));

    const first = registry.buildManifestSection();
    const second = registry.buildManifestSection();

    assert.equal(first, second, "同内容必须命中同一字符串");
    assert.equal(first, manualSection([["batch", "批量建页"], ["learning", "系统学习"]]));
  });

  it("(c) 注册第三个 Skill 再调：必须变且含新名（防 stale 复用）", () => {
    const registry = createSkillRegistry();
    registry.register(def("batch", "批量建页"));
    registry.register(def("learning", "系统学习"));
    const before = registry.buildManifestSection();

    registry.register(def("recap", "总结回顾"));
    const after = registry.buildManifestSection();

    assert.notEqual(after, before, "内容变了必须重拼，禁止复用上次字符串");
    assert.ok(after.includes("recap"), "新 Skill 必须出现在段里");
    assert.equal(after, manualSection([["batch", "批量建页"], ["learning", "系统学习"], ["recap", "总结回顾"]]));
  });

  it("(d) 新实例同内容：与上一实例输出相等（per-turn 隔离，不共享缓存）", () => {
    const build = (): string => {
      const registry = createSkillRegistry();
      registry.register(def("batch", "批量建页"));
      registry.register(def("learning", "系统学习"));
      registry.register(def("recap", "总结回顾"));
      return registry.buildManifestSection();
    };
    assert.equal(build(), build());
  });

  it("渲染仍压平换行（digest 输入用原描述，输出用 sanitizeLine，两者不得混淆）", () => {
    const registry = createSkillRegistry();
    registry.register(def("multi", "第一行\n第二行"));
    const section = registry.buildManifestSection();
    assert.equal(section, manualSection([["multi", "第一行 第二行"]]));
    assert.ok(!section.includes("第一行\n第二行"), "描述里的换行必须被压成空格");
  });
});
