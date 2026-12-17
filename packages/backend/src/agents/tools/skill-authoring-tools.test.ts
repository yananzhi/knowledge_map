/**
 * skill-authoring-tools.test.ts — skill-authoring 槽位三工具（T0 前置门 / T1 机械判重 / dry_run / 落盘）。
 *
 * 工具是"聊天框创建用户 Skill"的手；权威校验仍在 `SkillsService`（本文件同时锁"工具不另起校验"）。
 * 三处结构性主张：
 *   ① T0：本 run 未调 list_skills 就 save ⇒ 拒绝且**不落盘**（不靠模型自觉）；
 *   ② T1：title / description 完全相同 ⇒ 无 `overlap_ack` 拒绝（用户坚持要重复建才放行）；
 *   ③ `read_user_skill` 不吐内置正文（判重只需 description，不开口子）。
 *
 * 用例之间用**不同 userId** 隔离（Skill 根的路径就是 `data/{userId}/skills`），避免顺序耦合。
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import {
  makeSkillAuthoringTools,
  LIST_SKILLS_TOOL_NAME,
  READ_USER_SKILL_TOOL_NAME,
  SAVE_USER_SKILL_TOOL_NAME,
} from "./skill-authoring-tools.js";
import { SkillsService } from "../../services/skills-service.js";
import { BATCH_SKILL } from "../skills/batch/definition.js";
import { removeDirWithRetry } from "../../_test-utils.js";
import type { ToolContext } from "./context.js";
import type { AgentToolDef, ToolResult } from "./types.js";

const TEST_DIR = path.join(process.cwd(), `data-test-skill-authoring-tools-${process.pid}-${Date.now()}`);

/** 每个用例一个用户 ⇒ 一个独立的 skills 根。 */
let userSeq = 0;
function newUser(): string {
  userSeq += 1;
  return `u${userSeq}`;
}

/** 每个用例一套工具实例（T0 的 `listedThisRun` 是实例级状态，故意如此）。 */
function makeTools(userId: string): Record<string, AgentToolDef> {
  return makeSkillAuthoringTools({
    userId,
    dataDir: TEST_DIR,
    skillsService: new SkillsService(TEST_DIR),
  } as unknown as ToolContext);
}

async function call(
  tools: Record<string, AgentToolDef>,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  const def = tools[name];
  assert.ok(def, `工具 ${name} 应存在`);
  return def.execute(args);
}

interface ListedItem {
  readonly skill_id: string;
  readonly title: string;
  readonly description: string;
  readonly source: string;
  readonly effective: boolean;
}

function listedSkills(result: ToolResult): readonly ListedItem[] {
  const skills = result.data?.skills;
  assert.ok(Array.isArray(skills), "list_skills 应返回 data.skills 数组");
  return skills as readonly ListedItem[];
}

function overlapsOf(result: ToolResult): readonly { readonly skill_id: string; readonly kinds: readonly string[] }[] {
  const overlaps = result.data?.overlaps;
  assert.ok(Array.isArray(overlaps), "结果应含 data.overlaps 数组");
  return overlaps as readonly { readonly skill_id: string; readonly kinds: readonly string[] }[];
}

function skillFile(userId: string, id: string): string {
  return path.join(TEST_DIR, userId, "skills", id, "SKILL.md");
}

const DRAFT = {
  title: "口算训练",
  description: "用户要求做口算限时训练时用；只是讲一道题不要用。",
  instructions: "## 口算训练\n先出 10 题，每题限时 15 秒，逐题判对错。",
} as const;

/** 用服务层落一个用户 Skill（老口径：显式给合法 ID）。 */
async function seed(userId: string, id: string, title: string, description: string, body: string): Promise<void> {
  await new SkillsService(TEST_DIR).createSkill(userId, {
    name: id,
    raw: `---\nname: ${id}\ntitle: ${JSON.stringify(title)}\ndescription: ${JSON.stringify(description)}\nversion: 1\n---\n${body}\n`,
  });
}

describe("skill-authoring 工具", () => {
  before(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);
  });

  after(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("list_skills：内置 + 我的都在，且不暴露绝对路径", async () => {
    const user = newUser();
    await seed(user, "cuoti-fupan", "错题复盘", "考试交卷后复盘错题。", "先诊断再引导。");
    const result = await call(makeTools(user), LIST_SKILLS_TOOL_NAME, {});
    assert.equal(result.success, true);
    const items = listedSkills(result);
    assert.ok(
      items.some((s) => s.skill_id === "batch" && s.source === "ts-builtin"),
      "内置 batch 必须在列表里（判重时它是最强抢单者）",
    );
    assert.ok(items.some((s) => s.source === "user-file" && s.title === "错题复盘"), "我的用户 Skill 必须在列表里");
    assert.ok(!JSON.stringify(items).includes("SKILL.md"), "不得把绝对路径吐给模型");
  });

  it("T0：没调 list_skills 就 save ⇒ 拒绝，且磁盘上什么都没写", async () => {
    const user = newUser();
    const result = await call(makeTools(user), SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT });
    assert.equal(result.success, false);
    assert.match(String(result.display), /list_skills/);
    assert.equal(await fse.pathExists(skillFile(user, "skill")), false);
  });

  it("T0 对 dry_run 同样生效", async () => {
    const user = newUser();
    const result = await call(makeTools(user), SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT, dry_run: true });
    assert.equal(result.success, false);
    assert.match(String(result.display), /list_skills/);
  });

  it("dry_run：校验通过 + 给出将要使用的 ID；不落盘", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT, dry_run: true });
    assert.equal(result.success, true);
    assert.equal(result.data?.dry_run, true);
    assert.equal(result.data?.skill_id, "skill", "纯中文标题 ⇒ ID 回落 skill（skill-id.ts 兜底段）");
    assert.deepEqual(overlapsOf(result), []);
    assert.equal(await fse.pathExists(skillFile(user, "skill")), false);
  });

  it("落盘：frontmatter 盖章 name/title/description，正文原样；回报「下一轮生效」", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    await call(tools, SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT, dry_run: true });
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT });
    assert.equal(result.success, true);
    assert.match(String(result.display), /下一轮对话生效/);
    const raw = await fse.readFile(skillFile(user, "skill"), "utf8");
    assert.match(raw, /^---\nname: skill\n/);
    assert.ok(raw.includes(`title: ${JSON.stringify(DRAFT.title)}`), `frontmatter 应含 title，实际：\n${raw}`);
    assert.ok(raw.includes(`description: ${JSON.stringify(DRAFT.description)}`));
    assert.ok(raw.includes("先出 10 题"));
  });

  it("T1：同名已有 ⇒ dry_run 报重复；无 overlap_ack 拒绝且不落盘；带 ack 才建第二个", async () => {
    const user = newUser();
    await seed(user, "skill", DRAFT.title, DRAFT.description, "旧正文");
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});

    const dry = await call(tools, SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT, dry_run: true });
    assert.equal(dry.success, true);
    const overlaps = overlapsOf(dry);
    assert.ok(
      overlaps.some((o) => o.kinds.includes("same_title")),
      `dry_run 必须报出同名重复，实际：${JSON.stringify(overlaps)}`,
    );

    const denied = await call(tools, SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT });
    assert.equal(denied.success, false, "同名且未确认 ⇒ 结构性拒绝");
    assert.match(String(denied.display), /重复|同名/);
    assert.equal(await fse.pathExists(skillFile(user, "skill-2")), false);

    const allowed = await call(tools, SAVE_USER_SKILL_TOOL_NAME, { ...DRAFT, overlap_ack: true });
    assert.equal(allowed.success, true, "用户确认后允许重复建（ID 自动去重为 skill-2）");
    assert.equal(allowed.data?.skill_id, "skill-2");
    assert.equal(await fse.pathExists(skillFile(user, "skill-2")), true);
  });

  it("T1：与内置 Skill 同 description ⇒ 报 ts-builtin 重复，未确认不落盘", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "批量出题技能",
      description: BATCH_SKILL.manifest.description,
      instructions: "按用户要求批量出题。",
    });
    assert.equal(result.success, false);
    const overlaps = overlapsOf(result);
    assert.ok(
      overlaps.some((o) => o.skill_id === "batch" && o.kinds.includes("same_description")),
      `应报与内置 batch 同描述，实际：${JSON.stringify(overlaps)}`,
    );
    assert.equal(await fse.pathExists(skillFile(user, "skill")), false);
  });

  it("read_user_skill：能读自己的；内置正文拒绝提供（D7）", async () => {
    const user = newUser();
    await seed(user, "cuoti-fupan", "错题复盘", "考试交卷后复盘错题。", "先诊断再引导。");
    const tools = makeTools(user);
    const mine = await call(tools, READ_USER_SKILL_TOOL_NAME, { skill_id: "cuoti-fupan" });
    assert.equal(mine.success, true);
    assert.ok(String(mine.data?.instructions).includes("先诊断再引导"));

    const builtin = await call(tools, READ_USER_SKILL_TOOL_NAME, { skill_id: "batch" });
    assert.equal(builtin.success, false);
    assert.match(String(builtin.display), /内置/);
  });

  it("超限与非法输入：走 SkillsService 权威文案（工具不另起一套校验）", async () => {
    const user = newUser();
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});

    const tooLongDesc = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      ...DRAFT, title: "超长描述技能", description: "描".repeat(501),
    });
    assert.equal(tooLongDesc.success, false);
    assert.match(String(tooLongDesc.display), /500/);

    const tooLongBody = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      ...DRAFT, title: "超长正文技能", instructions: "正".repeat(8_001),
    });
    assert.equal(tooLongBody.success, false);
    assert.match(String(tooLongBody.display), /8000/);

    const builtinName = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      ...DRAFT, skill_id: "batch", title: "想改内置",
    });
    assert.equal(builtinName.success, false);
    assert.match(String(builtinName.display), /内置/);
  });

  it("改已有：带 skill_id 覆盖同一个 Skill；改自己不算重复", async () => {
    const user = newUser();
    await seed(user, "skill", DRAFT.title, DRAFT.description, "旧正文");
    await seed(user, "lingyige", "单词打卡", "用户要背单词时用。", "每天 20 个。");
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});

    // title/description 与原值完全相同 ⇒ 必须不报自己重复；正文改掉以证明真的覆盖了
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      skill_id: "skill",
      title: DRAFT.title,
      description: DRAFT.description,
      instructions: "## 口算训练（改）\n先出 20 题，每题限时 10 秒。",
    });
    assert.equal(result.success, true, `改自己不该被 T1 拦，实际 display：${String(result.display)}`);
    assert.equal(result.data?.skill_id, "skill");
    assert.equal(result.data?.create, false);
    assert.deepEqual(overlapsOf(result), [], "改自己不得报自己重复");
    const raw = await fse.readFile(skillFile(user, "skill"), "utf8");
    assert.ok(raw.includes("每题限时 10 秒"));
    const dirs = (await fse.readdir(path.join(TEST_DIR, user, "skills"))).filter((n) => !n.startsWith("."));
    assert.deepEqual([...dirs].sort(), ["lingyige", "skill"], "只应覆盖，不得新建目录");
  });

  it("与已有 Skill 描述完全相同但换名字 ⇒ 仍报 same_description（防“换个名字就是新的”）", async () => {
    const user = newUser();
    await seed(user, "skill", DRAFT.title, DRAFT.description, "旧正文");
    const tools = makeTools(user);
    await call(tools, LIST_SKILLS_TOOL_NAME, {});
    const result = await call(tools, SAVE_USER_SKILL_TOOL_NAME, {
      title: "口算限时训练", // 换名字
      description: DRAFT.description, // 描述一字不差
      instructions: "另一份正文。",
    });
    assert.equal(result.success, false);
    assert.ok(overlapsOf(result).some((o) => o.kinds.includes("same_description")));
  });
});
