/**
 * skills-toggle.test.ts — Skill 启用开关单测（重构 S3，D5 反转）。
 *
 * 设计：docs/全面skill化/7. Skill系统重构/2-系统设计.md §1.2。
 * 范围：状态文件 IO（fail-open）→ 服务开关 → 路由 PATCH。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify, { type FastifyInstance } from "fastify";
import { removeDirWithRetry } from "../_test-utils.js";
import {
  loadSkillsState,
  saveSkillsState,
  skillsStateFilePath,
} from "./skill-state.js";
import { SkillsService, SkillsServiceError, type SkillsErrorCode } from "./skills-service.js";
import { skillsRoutes } from "../routes/skills-routes.js";

const TEST_DIR = path.join(process.cwd(), `data-test-svc-toggle-${process.pid}-${Date.now()}`);
const USER = "u1";

function skillMd(name: string, description: string, body: string): string {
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

describe("开关存储 fail-open（skill-state）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("缺席 → 全启用默认态", async () => {
    const state = await loadSkillsState(TEST_DIR, USER);
    assert.deepEqual(state.disabledSkillIds, []);
  });

  it("非法 JSON / 非法结构 → 全启用，不抛", async () => {
    const file = skillsStateFilePath(TEST_DIR, USER);
    await fse.outputFile(file, "{not json");
    assert.deepEqual((await loadSkillsState(TEST_DIR, USER)).disabledSkillIds, []);
    await fse.writeJson(file, { disabledSkillIds: "batch" });
    assert.deepEqual((await loadSkillsState(TEST_DIR, USER)).disabledSkillIds, []);
  });

  it("round-trip：去重 + 排序 + 过滤非字符串", async () => {
    await saveSkillsState(TEST_DIR, USER, ["zebra", "batch", "batch", 42 as unknown as string, ""]);
    const state = await loadSkillsState(TEST_DIR, USER);
    assert.deepEqual(state.disabledSkillIds, ["batch", "zebra"]);
  });
});

describe("服务开关（SkillsService）", () => {
  beforeEach(async () => { await removeDirWithRetry(TEST_DIR); });
  afterEach(async () => { await removeDirWithRetry(TEST_DIR); });

  it("停用用户 Skill → 列表 effective=false + reason=disabled；启用恢复", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") });
    const off = await s.setSkillEnabled(USER, "greet", false);
    assert.deepEqual(off, { name: "greet", enabled: false });
    const listed = await s.listSkills(USER);
    const row = listed.skills.find((x) => x.name === "greet" && x.source === "user-file");
    assert.equal(row?.effective, false);
    assert.equal(row?.reason, "disabled");
    assert.equal(row?.effectiveSource, null);
    // 状态文件是唯一写入：用户 skills/ 下仍只有 greet 一个目录
    assert.deepEqual(await fse.readdir(path.join(TEST_DIR, USER, "skills")), ["greet"]);

    const on = await s.setSkillEnabled(USER, "greet", true);
    assert.deepEqual(on, { name: "greet", enabled: true });
    const listed2 = await s.listSkills(USER);
    const row2 = listed2.skills.find((x) => x.name === "greet" && x.source === "user-file");
    assert.equal(row2?.effective, true);
    assert.equal(row2?.reason, null);
  });

  it("停用内置：内容只读但可停用，且不落用户文件", async () => {
    const s = svc();
    await s.setSkillEnabled(USER, "batch", false);
    const listed = await s.listSkills(USER);
    const row = listed.skills.find((x) => x.name === "batch" && x.source === "ts-builtin");
    assert.equal(row?.effective, false);
    assert.equal(row?.reason, "disabled");
    // 用户根下不得出现 batch 目录（开关只写状态文件）
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "skills", "batch")), false);
    const state = await loadSkillsState(TEST_DIR, USER);
    assert.deepEqual(state.disabledSkillIds, ["batch"]);
  });

  it("未知名 → NOT_FOUND；非法名/非法 userId → 对应 4xx", async () => {
    const s = svc();
    await expectError(() => s.setSkillEnabled(USER, "no-such-skill", false), "NOT_FOUND");
    await expectError(() => s.setSkillEnabled(USER, "Bad_Name", false), "INVALID_SKILL_NAME");
    await expectError(() => s.setSkillEnabled("../evil", "batch", false), "INVALID_USER_ID");
  });

  it("删除清掉停用标记：同名重建不再被静默停用（S8 E2E 发现）", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") });
    await s.setSkillEnabled(USER, "greet", false);
    await s.deleteSkill(USER, "greet");
    assert.deepEqual(await s.readDisabledIds(USER), new Set<string>());
    await s.createSkill(USER, { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") });
    const listed = await s.listSkills(USER);
    const row = listed.skills.find((x) => x.name === "greet" && x.source === "user-file");
    assert.equal(row?.effective, true);
    assert.equal(row?.reason, null);
  });

  it("幂等：重复置同一状态直接成功", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") });
    await s.setSkillEnabled(USER, "greet", false);
    await s.setSkillEnabled(USER, "greet", false);
    assert.deepEqual((await s.readDisabledIds(USER)), new Set(["greet"]));
  });

  it("readDisabledIds 返回拷贝：外部修改不影响存储", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") });
    await s.setSkillEnabled(USER, "greet", false);
    const ids = await s.readDisabledIds(USER);
    (ids as Set<string>).clear();
    assert.deepEqual(await s.readDisabledIds(USER), new Set(["greet"]));
  });

  it("toggle 后 systemLastChanged 非空（数据口径；UI 侧 S6 再按 count gate 展示）", async () => {
    const s = svc();
    await s.createSkill(USER, { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") });
    assert.equal((await s.listSkills(USER)).systemLastChanged, null);
    await s.setSkillEnabled(USER, "greet", false);
    const changed = (await s.listSkills(USER)).systemLastChanged;
    assert.ok(typeof changed === "string" && !Number.isNaN(Date.parse(changed)));
  });
});

describe("路由 PATCH enabled（E6）", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    app = Fastify({ logger: false });
    void app.register(skillsRoutes, { dataDir: TEST_DIR });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("翻转成功 + 列表透出 disabled", async () => {
    await app.inject({
      method: "POST",
      url: `/api/skills/${USER}`,
      payload: { name: "greet", raw: skillMd("greet", "打招呼时用。", "正文") },
    });
    const off = await app.inject({
      method: "PATCH",
      url: `/api/skills/${USER}/greet/enabled`,
      payload: { enabled: false },
    });
    assert.equal(off.statusCode, 200, off.body);
    assert.deepEqual(off.json(), { name: "greet", enabled: false });

    const list = await app.inject({ method: "GET", url: `/api/skills/${USER}` });
    const row = (list.json().skills as Array<{ name: string; source: string; effective: boolean; reason: string | null }>)
      .find((x) => x.name === "greet" && x.source === "user-file");
    assert.equal(row?.effective, false);
    assert.equal(row?.reason, "disabled");

    const on = await app.inject({
      method: "PATCH",
      url: `/api/skills/${USER}/greet/enabled`,
      payload: { enabled: true },
    });
    assert.equal(on.statusCode, 200, on.body);
  });

  it("400/404 家族：缺 enabled / 未知名 / 非法 userId / 非法名", async () => {
    const noBody = await app.inject({
      method: "PATCH",
      url: `/api/skills/${USER}/greet/enabled`,
      payload: {},
    });
    assert.equal(noBody.statusCode, 400, noBody.body);

    const badType = await app.inject({
      method: "PATCH",
      url: `/api/skills/${USER}/greet/enabled`,
      payload: { enabled: "yes" },
    });
    assert.equal(badType.statusCode, 400, badType.body);

    const unknown = await app.inject({
      method: "PATCH",
      url: `/api/skills/${USER}/no-such-skill/enabled`,
      payload: { enabled: false },
    });
    assert.equal(unknown.statusCode, 404, unknown.body);

    const badUser = await app.inject({
      method: "PATCH",
      url: "/api/skills/..%2Fetc/greet/enabled",
      payload: { enabled: false },
    });
    assert.equal(badUser.statusCode, 400, badUser.body);

    const badName = await app.inject({
      method: "PATCH",
      url: `/api/skills/${USER}/Bad_Name/enabled`,
      payload: { enabled: false },
    });
    assert.equal(badName.statusCode, 400, badName.body);
  });
});
