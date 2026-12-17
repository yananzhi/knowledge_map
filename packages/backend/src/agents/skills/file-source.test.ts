/**
 * file-source.test.ts — M3 文件源 loader 单测（TC1–TC4）。
 *
 * 设计：docs/全面skill化/4. 基础设施详细设计/M3-文件源loader详细设计.md。
 * 纪律：本测试只验证"解析/注册管道"，不接线；backend 包根 `skills/**` fixture 不接生产。
 * TC4 的等价性断言是**逐字节**的：先查导出脚本再查解析器，禁止改 TS 常量迁就文件。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { removeDirWithRetry } from "../../_test-utils.js";
import { createSkillRegistry } from "./loader.js";
import type { SkillDefinition } from "./types.js";
import { BATCH_SKILL } from "./batch/definition.js";
import { LEARNING_SKILL } from "./learning/definition.js";
import { RECAP_SKILL } from "./recap/definition.js";
import {
  createMissingRootWarnFilter,
  parseSkillMarkdown,
  registerFromDirectories,
  registerFromDirectory,
  SKILL_MD_MAX_BYTES,
  SKIP_EMPTY_INSTRUCTIONS,
  SKIP_INVALID_FRONTMATTER,
  SKIP_MISSING_FRONTMATTER,
  SKIP_OVERSIZED,
  SKIP_REQUIRES_NAME_AND_DESCRIPTION,
} from "./file-source.js";

const TEST_DIR = path.join(process.cwd(), `data-test-skill-file-source-${process.pid}-${Date.now()}`);
/** fixture 落点：backend 包根 `skills/`（src 外，随代码进 git）。 */
const SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../skills");

function writeSkill(dir: string, subdir: string, content: string): string {
  const file = path.join(dir, subdir, "SKILL.md");
  fse.outputFileSync(file, content);
  return file;
}

function captureWarns(): { warns: string[]; onWarn: (m: string) => void } {
  const warns: string[] = [];
  return { warns, onWarn: (m: string) => { warns.push(m); } };
}

describe("M3 file-source（TC1 正常解析）", () => {
  it("name/description/version/instructions 逐字节解析，引号内冒号与转义保持原样", () => {
    const parsed = parseSkillMarkdown(
      [
        "---",
        'name: batch',
        'description: "中文描述带：冒号 和 \\"引号\\" 和 \\\\ 反斜杠"',
        "version: 1",
        "---",
        "## 一段",
        "正文内容",
      ].join("\n"),
    );

    assert.ok("definition" in parsed, `应解析成功，实际：${JSON.stringify(parsed)}`);
    assert.equal(parsed.definition.manifest.name, "batch");
    assert.equal(parsed.definition.manifest.description, '中文描述带：冒号 和 "引号" 和 \\ 反斜杠');
    assert.equal(parsed.definition.manifest.version, 1);
    assert.equal(parsed.definition.instructions, "## 一段\n正文内容");
  });

  it("version 缺席默认 1；未知字段忽略；单引号转义；# 注释行与空行跳过", () => {
    const parsed = parseSkillMarkdown(
      [
        "---",
        "# 注释行",
        "",
        "name: recap",
        "whenToUse: 本阶段忽略（M3 不接策略）",
        "description: 'it''s fine'",
        "---",
        "正文",
      ].join("\n"),
    );

    assert.ok("definition" in parsed);
    assert.equal(parsed.definition.manifest.version, 1);
    assert.equal(parsed.definition.manifest.description, "it's fine");
    assert.equal(parsed.definition.instructions, "正文");
  });

  it("CRLF 分隔符容错；正文不做行尾归一（\\r 保留，等价性由 TC4 兜底）", () => {
    const parsed = parseSkillMarkdown(
      "---\r\nname: crlf\r\ndescription: d\r\nversion: 2\r\n---\r\n## A\r\nbody\r\n",
    );

    assert.ok("definition" in parsed);
    assert.equal(parsed.definition.manifest.name, "crlf");
    assert.equal(parsed.definition.manifest.version, 2);
    assert.equal(parsed.definition.instructions, "## A\r\nbody");
  });

  it("正文两端空白被 trim（含 BOM），内部换行原样保留", () => {
    const parsed = parseSkillMarkdown("---\nname: trim\ndescription: d\n---\n\n  A\n\nB  \n\n");
    assert.ok("definition" in parsed);
    assert.equal(parsed.definition.instructions, "A\n\nB");
  });
});

describe("M3 file-source（TC2 坏文件 8 连 fail-open）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("8 个坏文件全进 skipped、零注册、warn 8 次、不抛错", () => {
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["no-frontmatter", "just text\n", SKIP_MISSING_FRONTMATTER],
      ["name-only", "---\nname: ok\n---\nbody", SKIP_REQUIRES_NAME_AND_DESCRIPTION],
      ["desc-only", "---\ndescription: d\n---\nbody", SKIP_REQUIRES_NAME_AND_DESCRIPTION],
      ["empty-desc", '---\nname: ok\ndescription: "   "\n---\nbody', SKIP_REQUIRES_NAME_AND_DESCRIPTION],
      ["bad-version", "---\nname: ok\ndescription: d\nversion: 1.5\n---\nbody", 'invalid version "1.5"'],
      ["empty-body", "---\nname: ok\ndescription: d\n---\n\n   \n", SKIP_EMPTY_INSTRUCTIONS],
      ["unclosed-quote", '---\nname: ok\ndescription: "oops\n---\nbody', SKIP_INVALID_FRONTMATTER],
      ["block-scalar", "---\nname: ok\ndescription: |\n  line\n---\nbody", SKIP_INVALID_FRONTMATTER],
    ];
    for (const [subdir, content] of cases) writeSkill(TEST_DIR, subdir, content);

    const { warns, onWarn } = captureWarns();
    const result = registerFromDirectory(TEST_DIR, { onWarn });

    assert.deepEqual(result.registered, []);
    assert.equal(result.skipped.length, cases.length, `skipped 应 8 条，实际 ${JSON.stringify(result.skipped)}`);
    assert.equal(warns.length, cases.length, "每个坏文件一条 warn");
    for (const [subdir, , reason] of cases) {
      const entry = result.skipped.find((s) => s.file.includes(subdir));
      assert.ok(entry, `skipped 应含 ${subdir}`);
      assert.equal(entry.reason, reason, `${subdir} reason 口径`);
    }
    assert.equal(result.skipped.filter((s) => /invalid version/.test(s.reason)).length, 1);
  });

  it("version 非法值三连：0 / x / 1.5 一律 invalid version", () => {
    for (const raw of ["0", "x", "1.5", "-1", ""]) {
      const parsed = parseSkillMarkdown(`---\nname: v\ndescription: d\nversion: ${raw}\n---\nbody`);
      assert.ok("skipped" in parsed, `version=${JSON.stringify(raw)} 应被拒`);
      assert.equal(parsed.skipped, `invalid version "${raw}"`);
    }
  });

  it("目录缺席：warn 一次 + 空注册（fail-open，用户目录常态）", () => {    const { warns, onWarn } = captureWarns();
    const missing = path.join(TEST_DIR, "does-not-exist");
    const result = registerFromDirectory(missing, { onWarn });
    assert.deepEqual(result.registered, []);
    // M4 §2.2：根缺席以 skipped 形态上报（file 即根目录），warn 文案与 reason 同源
    assert.deepEqual(result.skipped, [{ file: missing, reason: `root missing or unreadable: ${missing}` }]);
    assert.equal(warns.length, 1);
    assert.ok(warns[0].includes("root missing or unreadable"));
  });

  it("根散 *.md 与无 SKILL.md 的子目录一律忽略（无 warn、无 skipped）", () => {
    fse.outputFileSync(path.join(TEST_DIR, "loose.md"), "---\nname: loose\ndescription: d\n---\nbody");
    fse.ensureDirSync(path.join(TEST_DIR, "no-skill-file"));
    fse.outputFileSync(path.join(TEST_DIR, "no-skill-file", "README.md"), "x");

    const { warns, onWarn } = captureWarns();
    const result = registerFromDirectory(TEST_DIR, { onWarn });
    assert.deepEqual(result.registered, []);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(warns, []);
  });
});

describe("M3 file-source（TC3 name 校验 + 异义拒绝）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("非法 name 进 skipped；合法 name 按 ASCII 序注册", () => {
    const bad: ReadonlyArray<readonly [string, string, string]> = [
      ["n1", "Batch", 'invalid skill name "Batch"'],
      ["n2", "batch_skill", 'invalid skill name "batch_skill"'],
      ["n3", '" batch "', 'invalid skill name " batch "'],
      ["n4", '"批量"', 'invalid skill name "批量"'],
      // 空名走"缺 name/description"口径（非 kebab 口径），与 §2.4 表格一致
      ["n5", '""', SKIP_REQUIRES_NAME_AND_DESCRIPTION],
    ];
    for (const [subdir, value] of bad) {
      writeSkill(TEST_DIR, subdir, `---\nname: ${value}\ndescription: d\n---\nbody`);
    }
    for (const good of ["recap", "batch-2d", "a"]) {
      writeSkill(TEST_DIR, `ok-${good}`, `---\nname: ${good}\ndescription: d\n---\nbody`);
    }

    const result = registerFromDirectory(TEST_DIR, { onWarn: () => {} });
    assert.deepEqual(result.registered, ["a", "batch-2d", "recap"], "ASCII 序 = 注册序");
    assert.equal(result.skipped.length, bad.length);
    for (const [subdir, , reason] of bad) {
      const entry = result.skipped.find((s) => s.file.includes(subdir))!;
      assert.equal(entry.reason, reason, `${subdir} reason 口径`);
    }
  });

  it("在席非内置定义与文件异义 → 抛错且原定义不受影响", () => {
    // M4 §9 后：内置（ts-builtin）走"保护性跳过"不抛（见 file-source-multiroot.test.ts TC-M4-5）；
    // 这里用"在席 project-file 定义"覆盖仍然保留的抛错路径。
    const registry = createSkillRegistry();
    registry.register({
      manifest: { name: "custom", description: "在席描述", version: 1 },
      instructions: "在席指令",
      source: "project-file",
    });
    writeSkill(TEST_DIR, "custom", "---\nname: custom\ndescription: 被篡改的描述\n---\nbody");

    assert.throws(
      () => registerFromDirectory(TEST_DIR, { registry, onWarn: () => {} }),
      /异义 Skill "custom"/,
    );
    assert.equal(registry.get("custom")!.manifest.description, "在席描述");
  });

  it("内置（ts-builtin）不被文件覆盖：异文案 → 保护性跳过，原定义四维不动（M4 §9）", () => {
    const registry = createSkillRegistry();
    registry.register(BATCH_SKILL);
    writeSkill(TEST_DIR, "batch", "---\nname: batch\ndescription: 被篡改的描述\n---\nbody");

    const { warns, onWarn } = captureWarns();
    const result = registerFromDirectory(TEST_DIR, { registry, onWarn });

    assert.deepEqual(result.registered, ["batch"], "内置仍在席（名表 = registry 名序）");
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0].reason, 'protected builtin skill "batch"');
    assert.equal(warns.length, 1);
    const kept = registry.get("batch")!;
    assert.equal(kept.manifest.description, BATCH_SKILL.manifest.description);
    assert.equal(kept.manifest.version, BATCH_SKILL.manifest.version);
    assert.equal(kept.instructions, BATCH_SKILL.instructions);
    assert.equal(kept.source, undefined, "内置不得被写上 source");
  });

  it("同名同义：重复扫描幂等不抛，且仍计入 registered", () => {
    const registry = createSkillRegistry();
    registry.register(RECAP_SKILL);
    writeSkill(
      TEST_DIR,
      "recap",
      `---\nname: recap\ndescription: ${JSON.stringify(RECAP_SKILL.manifest.description)}\nversion: 1\n---\n${RECAP_SKILL.instructions}`,
    );

    const first = registerFromDirectory(TEST_DIR, { registry, onWarn: () => {} });
    assert.deepEqual(first.registered, ["recap"]);
    const second = registerFromDirectory(TEST_DIR, { registry, onWarn: () => {} });
    assert.deepEqual(second.registered, ["recap"]);
    assert.deepEqual(registry.list().map((d) => d.manifest.name), ["recap"]);
  });
});

describe("M3 file-source（TC4 三 Skill 等价性）", () => {
  const CASES: ReadonlyArray<{ readonly dir: string; readonly def: SkillDefinition }> = [
    { dir: "batch", def: BATCH_SKILL },
    { dir: "learning", def: LEARNING_SKILL },
    { dir: "recap", def: RECAP_SKILL },
  ];

  for (const { dir, def } of CASES) {
    it(`${dir}/SKILL.md 与 TS 常量四维逐字节相等（name/description/version/instructions）`, () => {
      const raw = fse.readFileSync(path.join(SKILLS_DIR, dir, "SKILL.md"), "utf8");
      assert.ok(!raw.includes("\r"), "fixture 必须 LF（.gitattributes 的 *.md eol=lf 已锁）");

      const parsed = parseSkillMarkdown(raw, `${dir}/SKILL.md`);
      assert.ok("definition" in parsed, `${dir}/SKILL.md 应解析成功，实际 skipped=${JSON.stringify(parsed)}`);
      assert.equal(parsed.definition.manifest.name, def.manifest.name, "name");
      assert.equal(parsed.definition.manifest.description, def.manifest.description, "description");
      assert.equal(parsed.definition.manifest.version, def.manifest.version, "version");
      assert.equal(parsed.definition.instructions, def.instructions, "instructions");
    });
  }

  it("registerFromDirectory(skills/)：注册三名 + manifest 与 TS 常量逐字节同源 + 重复扫描幂等", () => {
    const fromFiles = createSkillRegistry();
    const first = registerFromDirectory(SKILLS_DIR, { registry: fromFiles, onWarn: () => {} });
    assert.deepEqual(first.registered, ["batch", "learning", "recap"]);
    assert.deepEqual(first.skipped, []);
    assert.deepEqual(
      fromFiles.list().map((d) => d.manifest.name),
      ["batch", "learning", "recap"],
    );

    const fromTs = createSkillRegistry();
    fromTs.register(BATCH_SKILL);
    fromTs.register(LEARNING_SKILL);
    fromTs.register(RECAP_SKILL);
    assert.equal(fromFiles.buildManifestSection(), fromTs.buildManifestSection(), "manifest 段字节同源");
    assert.equal(fromFiles.buildManifestSection().split("\n").filter((l) => l.startsWith("- ")).length, 3);

    const second = registerFromDirectory(SKILLS_DIR, { registry: fromFiles, onWarn: () => {} });
    assert.deepEqual(second.registered, ["batch", "learning", "recap"], "重复扫描幂等");
    assert.deepEqual(second.skipped, []);
    assert.equal(fromFiles.buildManifestSection(), fromTs.buildManifestSection());
  });
});

/**
 * O3：用户 Skill 根缺席的 warn 降噪（DEV 每 turn 一条日志噪音）。
 * M4 §0 写明「用户 skills 子目录缺席是常态」，项目根缺席才是真故障 —— 故只对被过滤根降噪。
 */
describe("M10-F10: 读取侧体积上限（绕过 UI 的巨型文件降级为不生效）", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });
  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("超 SKILL_MD_MAX_BYTES 的 SKILL.md 被 skip 且 reason 可断言（同目录小文件照常注册）", () => {
    writeSkill(TEST_DIR, "ok-skill", '---\nname: ok-skill\ndescription: d\n---\n正文\n');
    const huge = path.join(TEST_DIR, "huge-skill", "SKILL.md");
    // 内容本身合法，只因体积被拒：证明闸在"读之前"而不是解析之后
    const body = "x".repeat(SKILL_MD_MAX_BYTES);
    fse.outputFileSync(huge, `---\nname: huge-skill\ndescription: d\n---\n${body}\n`);

    const { warns, onWarn } = captureWarns();
    const result = registerFromDirectory(TEST_DIR, { onWarn });

    assert.deepEqual(result.registered, ["ok-skill"], "超限文件不得进 registry");
    const entry = result.skipped.find((s) => s.file === huge);
    assert.ok(entry, `skipped 应含超限文件，实际 ${JSON.stringify(result.skipped)}`);
    assert.ok(entry.reason.startsWith(SKIP_OVERSIZED), `reason 应以 ${SKIP_OVERSIZED} 开头：${entry.reason}`);
    assert.ok(entry.reason.includes(String(SKILL_MD_MAX_BYTES)), "reason 应含上限值，便于运维 grep");
    assert.equal(warns.filter((w) => w.includes("huge-skill")).length, 1, "超限应有一条 warn（与 reason 同源）");
  });

  it("恰好等于上限的文件可注册（边界不误拒）", () => {
    const md = `---\nname: edge-skill\ndescription: d\n---\nBODY\n`;
    const pad = SKILL_MD_MAX_BYTES - Buffer.byteLength(md, "utf8");
    writeSkill(TEST_DIR, "edge-skill", md.replace("BODY", "y".repeat(4 + pad)));
    const result = registerFromDirectory(TEST_DIR);
    assert.deepEqual(result.registered, ["edge-skill"], "等于上限应通过");
  });
});

describe("O3: createMissingRootWarnFilter", () => {
  const USER_ROOT = path.join("/data", "u1", "skills");
  const PROJECT_ROOT = path.resolve("/app/resources/backend/skills");

  it("被过滤根缺席只放行首次（每进程一次），其余 warn 原样放行", () => {
    const allow = createMissingRootWarnFilter(USER_ROOT);
    const userMissing = `skill file-source: root missing or unreadable: ${USER_ROOT}`;
    const projectMissing = `skill file-source: root missing or unreadable: ${PROJECT_ROOT}`;

    assert.equal(allow(userMissing), true, "首次应放行（保留完整路径作为诊断）");
    assert.equal(allow(userMissing), false, "第二次起应被过滤——每 turn 一条是纯噪音");
    assert.equal(allow(projectMissing), true, "项目根缺席是真故障，仍要报");
    assert.equal(allow(projectMissing), true, "项目根不在过滤范围，重复也照报");
    assert.equal(
      allow("skill file-source: skipped /x/SKILL.md: missing YAML frontmatter"),
      true,
      "其它 warn 一律不受影响",
    );
  });

  it("skipped 结果不受过滤影响（信息不丢，只是不刷日志）", () => {
    const allow = createMissingRootWarnFilter(USER_ROOT);
    const warns: string[] = [];
    const result = registerFromDirectories(
      [
        { dir: SKILLS_DIR, source: "project-file", rank: 200 },
        { dir: USER_ROOT, source: "user-file", rank: 100 },
      ],
      { onWarn: (m) => { if (allow(m)) warns.push(m); } },
    );

    assert.deepEqual(result.registered, ["batch", "learning", "recap"], "用户根缺席不影响项目根注册");
    assert.deepEqual(
      result.skipped,
      [{ file: USER_ROOT, reason: `root missing or unreadable: ${USER_ROOT}` }],
      "skipped 仍保留缺席条目",
    );
    assert.equal(warns.length, 1, "只应有一条 warn（首次）");
  });
});
