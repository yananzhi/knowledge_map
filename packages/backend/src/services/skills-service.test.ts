/**
 * skills-service.test.ts — M10 服务层（TC-M10-1..10）。
 *
 * 覆盖 M10 详细设计 §5.1：CRUD / 非法内容逐种被拒 / 路径逃逸 / 内置保护 /
 * 跨用户隔离 / effective 三态 / 上限 / 行尾归一 / 目录缺席 / delete 后 manifest 少一行。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import {
  SkillsService,
  SkillsServiceError,
  SKILL_DESCRIPTION_MAX_CHARS,
  SKILL_INSTRUCTIONS_MAX_CHARS,
  SKILL_MD_MAX_BYTES,
  type SkillsErrorCode,
} from "./skills-service.js";
import { registerFromDirectories, USER_FILE_RANK } from "../agents/skills/file-source.js";
import { createSkillRegistry } from "../agents/skills/loader.js";
import { BUILTIN_SKILL_ENTRIES } from "../agents/skills/assembly-table.js";
import { removeDirWithRetry } from "../_test-utils.js";

const TEST_DIR = path.join(process.cwd(), `data-test-m10-svc-${process.pid}-${Date.now()}`);
const USER = "u1";

function skillMd(name: string, description: string, body: string, version = 1): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: ${version}\n---\n${body}\n`;
}

const VALID = skillMd("greet", "用户打招呼时用。", "## 打招呼\n说你好。");

function svc(): SkillsService {
  return new SkillsService(TEST_DIR);
}

function skillFile(userId: string, name: string): string {
  return path.join(TEST_DIR, userId, "skills", name, "SKILL.md");
}

/** 断言抛出指定 code 的 SkillsServiceError。 */
async function expectError(
  fn: () => Promise<unknown>,
  code: SkillsErrorCode,
): Promise<SkillsServiceError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof SkillsServiceError, `应为 SkillsServiceError，实际 ${String(err)}`);
    assert.equal(err.code, code, `code 应为 ${code}，实际 ${err.code}（${err.message}）`);
    return err;
  }
  assert.fail(`应抛出 ${code}，但没有抛`);
}

describe("M10 服务层", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("TC-M10-1 CRUD 正常路径（create→read→write→list→delete）", async () => {
    const s = svc();
    const created = await s.createSkill(USER, { name: "greet", raw: VALID });
    assert.equal(created.source, "user-file");
    assert.equal(created.rank, USER_FILE_RANK);
    assert.equal(created.effective, true);
    assert.equal(created.instructions, "## 打招呼\n说你好。");
    assert.ok(await fse.pathExists(skillFile(USER, "greet")), "磁盘上应存在 SKILL.md");

    const read = await s.readSkill(USER, "greet", "user-file");
    assert.equal(read.instructions, "## 打招呼\n说你好。");
    assert.ok(read.raw.includes("name: greet"));

    const updated = await s.writeSkill(USER, {
      name: "greet",
      raw: skillMd("greet", "改过的描述。", "## 打招呼\n说你好呀。"),
    });
    assert.equal(updated.description, "改过的描述。");
    assert.equal(updated.instructionsChars, [..."## 打招呼\n说你好呀。"].length);

    const list = await s.listSkills(USER);
    const mine = list.skills.filter((x) => x.source === "user-file");
    assert.deepEqual(mine.map((x) => x.name), ["greet"]);
    assert.ok(list.skills.some((x) => x.source === "ts-builtin" && x.name === "batch"), "应含内置项");

    await s.deleteSkill(USER, "greet");
    assert.equal(await fse.pathExists(skillFile(USER, "greet")), false);
    await expectError(() => s.readSkill(USER, "greet", "user-file"), "NOT_FOUND");
  });

  it("TC-M10-2 非法内容逐种被拒（11 行表）且磁盘无新文件", async () => {
    const s = svc();
    const cases: Array<{ raw: string; name: string; code: SkillsErrorCode; label: string }> = [
      { label: "无 frontmatter", name: "a1", code: "INVALID_CONTENT", raw: "## 没有 frontmatter" },
      { label: "缺 description", name: "a2", code: "INVALID_CONTENT", raw: "---\nname: a2\n---\n正文" },
      { label: "description 空", name: "a3", code: "INVALID_CONTENT", raw: '---\nname: a3\ndescription: ""\n---\n正文' },
      { label: "正文空", name: "a4", code: "INVALID_CONTENT", raw: '---\nname: a4\ndescription: "d"\n---\n   \n' },
      { label: "块标量", name: "a5", code: "INVALID_CONTENT", raw: '---\nname: a5\ndescription: |\n  x\n---\n正文' },
      { label: "version 0", name: "a6", code: "INVALID_CONTENT", raw: '---\nname: a6\ndescription: "d"\nversion: 0\n---\n正文' },
      { label: "version x", name: "a7", code: "INVALID_CONTENT", raw: '---\nname: a7\ndescription: "d"\nversion: x\n---\n正文' },
      { label: "URL 名与 frontmatter 名不一致", name: "a8", code: "INVALID_SKILL_NAME", raw: skillMd("other-name", "d", "正文") },
      { label: "大写名", name: "A9", code: "INVALID_SKILL_NAME", raw: skillMd("A9", "d", "正文") },
      { label: "下划线名", name: "a_10", code: "INVALID_SKILL_NAME", raw: skillMd("a_10", "d", "正文") },
      { label: "路径逃逸名", name: "../evil", code: "INVALID_SKILL_NAME", raw: skillMd("../evil", "d", "正文") },
      { label: "raw 非字符串", name: "a11", code: "INVALID_CONTENT", raw: 123 as unknown as string },
      { label: "raw 空串", name: "a12", code: "INVALID_CONTENT", raw: "" },
    ];
    const usersDirBefore = await fse.pathExists(path.join(TEST_DIR, USER));
    for (const c of cases) {
      await expectError(() => s.createSkill(USER, { name: c.name, raw: c.raw }), c.code);
    }
    // 磁盘无新文件（连用户目录都不该被创建）
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER)), usersDirBefore, "非法输入不得创建用户目录");
  });

  it("TC-M10-3 路径逃逸四连：DATA_DIR 之外零副作用", async () => {
    // 隔离：本用例需要一个**只有自己会写**的父目录来做"外部零副作用"快照。
    // 不能用全局 TEST_DIR 的父目录（packages/backend/）——同一批次里其它测试文件
    // 会在那里建/删各自的 data-test-*，快照会被无关并发污染（实测并行批跑必红）。
    const escapeRoot = path.join(process.cwd(), `data-test-m10-escape-${process.pid}-${Date.now()}`);
    const dataDir = path.join(escapeRoot, "data");
    await fse.ensureDir(escapeRoot);
    const s = new SkillsService(dataDir);
    const before = (await fse.readdir(escapeRoot)).sort();
    try {
      // 六种逃逸形态全部在闸 2（kebab 白名单）被拦，路径根本没被拼出来
      for (const name of ["..", "../../config", "/etc/passwd", "C:\\evil", "a..b", ".hidden"]) {
        await expectError(
          () => s.writeSkill(USER, { name, raw: skillMd(name, "d", "正文") }),
          "INVALID_SKILL_NAME",
        );
      }
      // 非法 userId
      for (const bad of ["..", "a/b", "a b", "用户1", ""]) {
        await expectError(() => s.listSkills(bad), "INVALID_USER_ID");
      }
      const after = (await fse.readdir(escapeRoot)).sort();
      assert.deepEqual(after, before, "DATA_DIR 及其父目录不得新增任何条目");
      assert.equal(await fse.pathExists(dataDir), false, "逃逸尝试不得创建 DATA_DIR");
      assert.equal(await fse.pathExists(path.join(dataDir, USER)), false, "逃逸尝试不得创建用户目录");
    } finally {
      await removeDirWithRetry(escapeRoot);
    }
  });

  it("TC-M10-4 内置保护：write/delete 均 403 语义且不落盘", async () => {
    const s = svc();
    for (const name of ["batch", "learning", "recap"]) {
      const err = await expectError(
        () => s.writeSkill(USER, { name, raw: skillMd(name, "我的", "正文") }),
        "BUILTIN_PROTECTED",
      );
      assert.ok(err.message.includes("内置"), `文案应含"内置"：${err.message}`);
      await expectError(() => s.deleteSkill(USER, name), "BUILTIN_PROTECTED");
      assert.equal(await fse.pathExists(skillFile(USER, name)), false, `${name} 不得落盘`);
    }
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER)), false, "内置被拒时不得创建用户目录");
  });

  it("TC-M10-5 跨用户隔离", async () => {
    const s = svc();
    await s.createSkill("user-a", { name: "evil-from-a", raw: skillMd("evil-from-a", "a 的", "正文") });
    const listB = await s.listSkills("user-b");
    assert.ok(!listB.skills.some((x) => x.name === "evil-from-a"), "B 不应看见 A 的 Skill");
    await expectError(() => s.readSkill("user-b", "evil-from-a", "user-file"), "NOT_FOUND");
    assert.ok(await fse.pathExists(skillFile("user-a", "evil-from-a")), "A 的文件仍在（隔离≠删除）");
  });

  it("TC-M10-6 effective 三态（用户赢 / 内置保护 / 裁决失败降级）+ listSkills 不抛", async () => {
    const s = svc();
    // ① 用户新建不同名 ⇒ effective=true
    await s.createSkill(USER, { name: "greet", raw: VALID });
    // ② 用户在文件系统里手写一个与内置同名的文件（绕过服务层 403）⇒ effective=false + reason
    const bypass = path.join(TEST_DIR, USER, "skills", "batch", "SKILL.md");
    await fse.ensureDir(path.dirname(bypass));
    await fse.writeFile(bypass, skillMd("batch", "我的批量说明", "正文"), "utf8");

    const list = await s.listSkills(USER);
    const greet = list.skills.find((x) => x.name === "greet");
    assert.equal(greet?.effective, true);
    assert.equal(greet?.effectiveSource, "user-file");
    const shadowed = list.skills.find((x) => x.name === "batch" && x.source === "user-file");
    assert.ok(shadowed, "应列出被保护的用户文件项");
    assert.equal(shadowed?.effective, false);
    assert.ok(
      (shadowed?.reason ?? "").includes("protected builtin skill"),
      `reason 应与 warn 同源，实际：${shadowed?.reason}`,
    );
    assert.equal(shadowed?.effectiveSource, "ts-builtin");
  });

  it("与内置同名的用户 Skill 仍可删除（内置保护只针对内置定义本身）", async () => {
    const s = svc();
    const name = "physics-station-teaching";
    // 构造：用户 skills 根下已存在与内置同名的 SKILL.md（历史遗留/手写，绕过 createSkill 的 403）
    const userFile = skillFile(USER, name);
    await fse.ensureDir(path.dirname(userFile));
    await fse.writeFile(userFile, skillMd(name, "我的物理精讲。", "## 我的正文"), "utf8");

    // 列表：内置定义 + 被顶掉的用户文件并存（UI 会把后者列在「我的」并给出删除入口）
    const before = await s.listSkills(USER);
    assert.ok(before.skills.some((x) => x.name === name && x.source === "ts-builtin"), "内置定义应仍在列表中");
    const mine = before.skills.find((x) => x.name === name && x.source === "user-file");
    assert.ok(mine, "应列出同名的用户文件");
    assert.equal(mine.effective, false);
    assert.ok((mine.reason ?? "").includes("protected builtin skill"), `reason 应为内置保护，实际：${mine.reason}`);

    // 删除的只能是用户自己那份文件，内置保护不应拦截
    await s.deleteSkill(USER, name);
    assert.equal(await fse.pathExists(userFile), false, "用户同名的 SKILL.md 应被删除");

    // 内置定义本身不受影响，仍生效
    const after = await s.listSkills(USER);
    const builtin = after.skills.find((x) => x.name === name && x.source === "ts-builtin");
    assert.ok(builtin, "内置 Skill 定义应仍在");
    assert.equal(builtin.effective, true, "内置 Skill 应仍生效");
  });

  it("与内置同名的用户文件可覆盖写；用户根没有该文件时内置名仍 403", async () => {
    const s = svc();
    const name = "physics-station-teaching";
    const raw = skillMd(name, "我的描述。", "我的正文");
    // 无用户文件：目标就是内置定义本身 → 仍拒绝
    await expectError(() => s.writeSkill(USER, { name, raw }), "BUILTIN_PROTECTED");
    await expectError(() => s.previewWrite(USER, { name, raw }), "BUILTIN_PROTECTED");

    // 已存在同名用户文件（运行时被内置忽略）：覆盖写只改用户自己的文件
    const userFile = skillFile(USER, name);
    await fse.ensureDir(path.dirname(userFile));
    await fse.writeFile(userFile, skillMd(name, "旧描述。", "旧正文"), "utf8");
    const preview = await s.previewWrite(USER, { name, raw });
    assert.equal(preview.description, "我的描述。");
    const wrote = await s.writeSkill(USER, { name, raw });
    assert.equal(wrote.description, "我的描述。");
    assert.equal(wrote.instructions, "我的正文");
  });

  it("TC-M10-7 上限：文件体积 / instructions / description", async () => {
    const s = svc();
    const big = skillMd("big-one", "d", "x".repeat(SKILL_MD_MAX_BYTES));
    await expectError(() => s.createSkill(USER, { name: "big-one", raw: big }), "TOO_LARGE");

    const longInstr = skillMd("long-instr", "d", "x".repeat(SKILL_INSTRUCTIONS_MAX_CHARS + 1));
    await expectError(() => s.createSkill(USER, { name: "long-instr", raw: longInstr }), "TOO_LARGE");

    const longDesc = skillMd("long-desc", "x".repeat(SKILL_DESCRIPTION_MAX_CHARS + 1), "正文");
    await expectError(() => s.createSkill(USER, { name: "long-desc", raw: longDesc }), "TOO_LARGE");

    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER)), false, "超限不得落盘");
  });

  it("TC-M10-7b 上限之内可写（边界值不误拒）", async () => {
    const s = svc();
    const okDesc = skillMd("ok-desc", "x".repeat(SKILL_DESCRIPTION_MAX_CHARS), "正文");
    const created = await s.createSkill(USER, { name: "ok-desc", raw: okDesc });
    assert.equal(created.effective, true);
    assert.equal(created.description.length, SKILL_DESCRIPTION_MAX_CHARS);
  });

  it("TC-M10-8 行尾归一：CRLF 落盘后无 \\r", async () => {
    const s = svc();
    const crlf = VALID.replace(/\n/g, "\r\n");
    await s.createSkill(USER, { name: "greet", raw: crlf });
    const onDisk = await fse.readFile(skillFile(USER, "greet"), "utf8");
    assert.equal(onDisk.includes("\r"), false, "落盘字节不得含 CR");
    const read = await s.readSkill(USER, "greet", "user-file");
    assert.equal(read.instructions, "## 打招呼\n说你好。");
  });

  it("TC-M10-9 目录缺席 / 空目录 / 无 SKILL.md / 坏文件：listSkills 均成功", async () => {
    const s = svc();
    // ① userData 下无 skills/
    const r1 = await s.listSkills(USER);
    assert.equal(r1.userRootMissing, true);
    // ② skills/ 存在但为空
    await fse.ensureDir(path.join(TEST_DIR, USER, "skills"));
    const r2 = await s.listSkills(USER);
    assert.equal(r2.userRootMissing, false);
    assert.equal(r2.skills.filter((x) => x.source === "user-file").length, 0);
    // ③ skills/x/ 存在但无 SKILL.md
    await fse.ensureDir(path.join(TEST_DIR, USER, "skills", "x"));
    const r3 = await s.listSkills(USER);
    assert.equal(r3.skills.filter((x) => x.source === "user-file").length, 0, "无 SKILL.md 的子目录不算 Skill");
    // ④ 坏文件：列出来但 effective=false
    const badDir = path.join(TEST_DIR, USER, "skills", "broken");
    await fse.ensureDir(badDir);
    await fse.writeFile(path.join(badDir, "SKILL.md"), "no frontmatter", "utf8");
    const r4 = await s.listSkills(USER);
    const broken = r4.skills.find((x) => x.name === "broken");
    assert.ok(broken, "坏文件应仍被列出（便于用户删除）");
    assert.equal(broken?.effective, false);
    assert.ok((broken?.reason ?? "").includes("frontmatter"));
    // ⑤ delete 不存在 ⇒ NOT_FOUND
    await expectError(() => s.deleteSkill(USER, "nope"), "NOT_FOUND");
  });

  it("TC-M10-10 deleteSkill 后下一轮 manifest 少一行（端到端）", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "aaa-skill", raw: skillMd("aaa-skill", "第一个", "正文") });
    await s.createSkill(USER, { name: "bbb-skill", raw: skillMd("bbb-skill", "第二个", "正文") });

    const manifestLines = (): string[] => {
      const registry = createSkillRegistry();
      for (const def of builtinDefs()) registry.register(def);
      registerFromDirectories([{ dir: path.join(TEST_DIR, USER, "skills"), source: "user-file", rank: USER_FILE_RANK }], { registry });
      return registry.buildManifestSection().split("\n").filter((l) => l.startsWith("- "));
    };
    const before = manifestLines();
    assert.equal(before.length, builtinDefs().length + 2, `内置 Skill 加两个用户 Skill，实际 ${before.length}：${before.join(" | ")}`);
    assert.ok(before.some((l) => l.startsWith("- aaa-skill:")));

    await s.deleteSkill(USER, "aaa-skill");
    const after = manifestLines();
    assert.equal(after.length, builtinDefs().length + 1, `删一个应少一行，实际 ${after.length}`);
    assert.ok(!after.some((l) => l.startsWith("- aaa-skill:")), "被删名字不应再出现在 manifest");
  });
});

/**
 * Skill ID / 展示名分离（2026-09-18）。
 *
 * 需求：用户只起"名字"（中文也行），ID 由服务端生成且一定合法；
 * 老文件没有 `title` ⇒ 展示名回落 ID ⇒ 行为逐字节不变（上一段用例已在守）。
 */
describe("M10 服务层 — Skill ID / 展示名分离", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  /**
   * 前端口径送来的 raw：只有 title/description/version（**新建时没有 name** —— ID 由服务端盖）。
   * 编辑（PUT）时文件已经存在、前端知道 ID，故带上 `name:`；服务端的「URL 名 == frontmatter 名」
   * 守卫仍在（不允许靠正文改 ID），所以这里显式给 id。
   */
  function titledMd(title: string, description: string, body: string, id?: string): string {
    const nameLine = id === undefined ? "" : `name: ${id}\n`;
    return `---\n${nameLine}title: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\nversion: 1\n---\n${body}\n`;
  }

  it("纯中文展示名 → 服务端落出合法 ID，且 frontmatter 被盖章 name", async () => {
    const s = svc();
    const detail = await s.createSkill(USER, {
      title: "分数练习",
      raw: titledMd("分数练习", "用户要分数练习时用。", "## 出题\n先摸底。"),
    });

    assert.equal(detail.name, "skill", "纯中文推导不出英文段 ⇒ 回落 skill");
    assert.equal(detail.title, "分数练习", "展示名原样保留");
    const raw = await fse.readFile(skillFile(USER, "skill"), "utf8");
    assert.ok(raw.includes("name: skill"), `frontmatter 应被盖章 name，实际：\n${raw}`);
    assert.ok(raw.includes('title: "分数练习"'), `title 应原样保留，实际：\n${raw}`);
    // 盖章不得破坏正文
    assert.ok(raw.trimEnd().endsWith("先摸底。"));
  });

  it("中英混排保留可读英文段；再建同名 → 递增 -2（不撞、不落内置名）", async () => {
    const s = svc();
    const first = await s.createSkill(USER, {
      title: "Fraction Quiz",
      raw: titledMd("Fraction Quiz", "出分数题。", "## A"),
    });
    assert.equal(first.name, "fraction-quiz");

    const second = await s.createSkill(USER, {
      title: "Fraction Quiz",
      raw: titledMd("Fraction Quiz", "再来一套。", "## B"),
    });
    assert.equal(second.name, "fraction-quiz-2", "同名再建 → 递增后缀，不报 ALREADY_EXISTS");
    assert.equal(second.title, "Fraction Quiz");
  });

  it("展示名与内置名撞车 → 生成的 ID 不落内置名（不会掉进 BUILTIN_PROTECTED）", async () => {
    const s = svc();
    const detail = await s.createSkill(USER, {
      title: "batch",
      raw: titledMd("batch", "我的批量。", "## 我的"),
    });
    assert.equal(detail.name, "batch-2");
    assert.ok((await fse.pathExists(skillFile(USER, "batch-2"))), "应落在 batch-2");
  });

  it("改展示名 = 改 title（ID 不变，不用删+建）", async () => {
    const s = svc();
    await s.createSkill(USER, { title: "分数练习", raw: titledMd("分数练习", "d1", "## A") });
    const renamed = await s.writeSkill(USER, {
      name: "skill",
      raw: titledMd("分数闯关", "d1", "## A", "skill"),
    });
    assert.equal(renamed.name, "skill", "ID 不可变");
    assert.equal(renamed.title, "分数闯关", "展示名改成新的");
    assert.ok((await fse.pathExists(skillFile(USER, "skill"))), "文件仍在原 ID 目录下");
  });

  it("title 不落进 manifest（模型侧字节不因展示名而变）", async () => {
    const s = svc();
    await s.createSkill(USER, { title: "分数练习", raw: titledMd("分数练习", "只给模型看描述。", "## A") });
    const registry = createSkillRegistry();
    for (const def of builtinDefs()) registry.register(def);
    registerFromDirectories(
      [{ dir: path.join(TEST_DIR, USER, "skills"), source: "user-file", rank: USER_FILE_RANK }],
      { registry },
    );
    const section = registry.buildManifestSection();
    assert.ok(section.includes("skill: 只给模型看描述。"), `manifest 应只有 ID 行，实际：\n${section}`);
    assert.ok(!section.includes("分数练习"), "展示名不得进 manifest");
  });

  it("老口径（显式 name）不受影响；list 里 title 回落 ID", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "greet", raw: VALID });
    const list = await s.listSkills(USER);
    const mine = list.skills.filter((e) => e.source === "user-file");
    assert.equal(mine.length, 1);
    assert.equal(mine[0].name, "greet");
    assert.equal(mine[0].title, "greet", "没有 title ⇒ 展示名回落 ID");
  });

  it("既不给 title 也不给 name → INVALID_CONTENT", async () => {
    const s = svc();
    await expectError(() => s.createSkill(USER, { raw: VALID }), "INVALID_CONTENT");
  });
});

/** 内置三 Skill 定义（与 agent-flow 接线同源：装配表；不在本文件重复枚举 Skill 名）。 */
function builtinDefs() {
  return BUILTIN_SKILL_ENTRIES.map((e) => e.definition);
}
