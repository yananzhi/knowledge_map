/**
 * skills-service-kind.test.ts — Skill kind（system/on-demand）服务层单测（重构 S2）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §1。
 * 范围：kind 分流校验（1000/50）、用量统计、load 非法文案、判重 kind 适配。
 * 既有 `skills-service.test.ts` 一字不动：缺席 load 的老行为由它继续锁定。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  SkillsService,
  SkillsServiceError,
  SKILL_SYSTEM_COUNT_CAP,
  SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS,
  SKILL_SYSTEM_WARN_CHARS,
  type SkillsErrorCode,
} from "./skills-service.js";
import { detectOverlaps } from "../agents/skills/overlap.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-svc-kind-${process.pid}-${Date.now()}`);
const USER = "u1";

function sysMd(name: string, body: string): string {
  return `---\nname: ${name}\nload: system\nversion: 1\n---\n${body}\n`;
}

function demMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: 1\n---\n${body}\n`;
}

function svc(): SkillsService {
  return new SkillsService(TEST_DIR);
}

async function expectError(fn: () => Promise<unknown>, code: SkillsErrorCode): Promise<SkillsServiceError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof SkillsServiceError, `应为 SkillsServiceError，实际 ${String(err)}`);
    assert.equal(err.code, code, `code 应为 ${code}，实际 ${err.code}（${err.message}）`);
    return err;
  }
  assert.fail(`应抛出 ${code}，但没有抛`);
}

async function seedSystems(s: SkillsService, count: number, prefix = "s"): Promise<void> {
  for (let i = 0; i < count; i++) {
    const name = `${prefix}-${String(i).padStart(2, "0")}`;
    await s.createSkill(USER, { name, raw: sysMd(name, `正文${i}`) });
  }
}

describe("服务层 kind 分流（S2）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("新建系统 Skill：免 description，正文≤1000 可过", async () => {
    const created = await svc().createSkill(USER, { name: "greet", raw: sysMd("greet", "叫用户早上好") });
    assert.equal(created.kind, "system");
    assert.equal(created.description, "");
    assert.equal(created.instructions, "叫用户早上好");
    assert.equal(created.effective, true);
    const read = await svc().readSkill(USER, "greet", "user-file");
    assert.equal(read.kind, "system");
  });

  it("系统正文超 1000 字 → TOO_LARGE（系统文案）", async () => {
    const err = await expectError(
      () => svc().createSkill(USER, { name: "big", raw: sysMd("big", "x".repeat(1001)) }),
      "TOO_LARGE",
    );
    assert.match(err.message, /系统 Skill 正文超过 1000 字上限/);
    assert.equal(SKILL_SYSTEM_INSTRUCTIONS_MAX_CHARS, 1_000);
  });

  it("按需缺 description → INVALID_CONTENT（老行为不变）", async () => {
    await expectError(
      () => svc().createSkill(USER, { name: "dem", raw: "---\nname: dem\n---\nbody" }),
      "INVALID_CONTENT",
    );
  });

  it("50 条帽：第 51 个系统被拒，删 1 个可再建", async () => {
    assert.equal(SKILL_SYSTEM_COUNT_CAP, 50);
    const s = svc();
    await seedSystems(s, 50);
    const err = await expectError(
      () => s.createSkill(USER, { name: "s-51", raw: sysMd("s-51", "多一个") }),
      "TOO_LARGE",
    );
    assert.match(err.message, /系统 Skill 已达 50 条上限/);
    await s.deleteSkill(USER, "s-00");
    const created = await s.createSkill(USER, { name: "s-51", raw: sysMd("s-51", "多一个") });
    assert.equal(created.kind, "system");
  });

  it("PUT 切换 kind：按需→系统占帽、系统→按需放帽", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "flex", raw: demMd("flex", "按需描述。", "正文") });
    const toSystem = await s.writeSkill(USER, { name: "flex", raw: sysMd("flex", "常驻正文") });
    assert.equal(toSystem.kind, "system");
    const back = await s.writeSkill(USER, { name: "flex", raw: demMd("flex", "按需描述。", "正文") });
    assert.equal(back.kind, "on-demand");

    // 满帽时切换按需→系统被拒
    await seedSystems(s, 50, "t");
    await expectError(
      () => s.writeSkill(USER, { name: "flex", raw: sysMd("flex", "常驻正文") }),
      "TOO_LARGE",
    );
  });

  it("覆盖写同名系统不重复占帽（50 满时覆盖自己可过）", async () => {
    const s = svc();
    await seedSystems(s, 50);
    const updated = await s.writeSkill(USER, { name: "s-01", raw: sysMd("s-01", "新正文内容") });
    assert.equal(updated.kind, "system");
    assert.equal(updated.instructions, "新正文内容");
  });

  it("listSkills：kind 字段 + systemUsage + lastChanged", async () => {
    const s = svc();
    const empty = await s.listSkills(USER);
    assert.equal(empty.systemUsage.count, 0);
    assert.equal(empty.systemUsage.countCap, 50);
    assert.equal(empty.systemUsage.chars, 0);
    assert.equal(empty.systemUsage.warnChars, SKILL_SYSTEM_WARN_CHARS);
    assert.equal(empty.systemLastChanged, null);

    await s.createSkill(USER, { name: "a", raw: sysMd("a", "甲乙") });
    await s.createSkill(USER, { name: "b", raw: sysMd("b", "丙") });
    await s.createSkill(USER, { name: "c", raw: demMd("c", "按需描述。", "正文") });
    const list = await s.listSkills(USER);
    const byName = new Map(list.skills.map((x) => [x.name, x]));
    assert.equal(byName.get("a")?.kind, "system");
    assert.equal(byName.get("b")?.kind, "system");
    assert.equal(byName.get("c")?.kind, "on-demand");
    assert.equal(list.systemUsage.count, 2);
    assert.equal(list.systemUsage.chars, 3);
    assert.ok(
      typeof list.systemLastChanged === "string" && !Number.isNaN(Date.parse(list.systemLastChanged)),
      `lastChanged 应为合法 ISO 时间，实际 ${list.systemLastChanged}`,
    );
  });

  it("非法 load → INVALID_CONTENT（中文文案）", async () => {
    const err = await expectError(
      () => svc().createSkill(USER, {
        name: "bad",
        raw: "---\nname: bad\ndescription: d\nload: always\n---\nbody",
      }),
      "INVALID_CONTENT",
    );
    assert.match(err.message, /load 只能是 system（常驻）或 on-demand（按需）/);
  });

  it("previewCreate/previewWrite 回带 kind", async () => {
    const s = svc();
    const p1 = await s.previewCreate(USER, { name: "ps", raw: sysMd("ps", "正文") });
    assert.equal(p1.kind, "system");
    assert.equal(p1.create, true);
    const p2 = await s.previewCreate(USER, { name: "pd", raw: demMd("pd", "描述。", "正文") });
    assert.equal(p2.kind, "on-demand");
    await s.createSkill(USER, { name: "ps", raw: sysMd("ps", "正文") });
    const p3 = await s.previewWrite(USER, { name: "ps", raw: sysMd("ps", "新正文") });
    assert.equal(p3.kind, "system");
    assert.equal(p3.create, false);
  });
});

describe("判重 kind 适配（T1：系统只比 title）", () => {
  it("系统草稿（空 description）永不报 same_description，同 title 照报", () => {
    const existing = [
      { skill_id: "a", title: "称呼习惯", description: "每次称呼用户。", source: "user-file" as const },
      { skill_id: "b", title: "其它", description: "", source: "user-file" as const },
    ];
    // 同 title → 命中 same_title
    const hits = detectOverlaps({ title: "称呼习惯", description: "" }, existing);
    assert.deepEqual(hits.map((h) => h.skill_id), ["a"]);
    assert.deepEqual(hits[0].kinds, ["same_title"]);
    // 空 description 不与任何项（含空 description 的系统项）报 same_description
    const noDesc = detectOverlaps({ title: "全新标题", description: "" }, existing);
    assert.deepEqual(noDesc, []);
  });

  it("既有系统项（空 description）不与按需草稿误报 description", () => {
    const existing = [
      { skill_id: "sys", title: "常驻项", description: "", source: "user-file" as const },
    ];
    const hits = detectOverlaps({ title: "按需新项", description: "某段触发描述。" }, existing);
    assert.deepEqual(hits, []);
  });
});
