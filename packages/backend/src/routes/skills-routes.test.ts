/**
 * skills-routes.test.ts — M10 路由层（TC-M10-12..16/18）。
 *
 * harness 照 batch-query-routes.test.ts（Fastify + dataDir 注入）。
 * 注：本文件只测路由自身（无全局 cookie guard 的 harness）；鉴权继承由 app.ts
 * 的全局 preHandler 提供（TC-M10-11 见文末说明，复用 auth 配置的 harness 成本高于收益）。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import path from "node:path";
import fse from "fs-extra";
import { skillsRoutes } from "./skills-routes.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { createMockModel } from "../agents/mock-llm.js";
import type { LanguageModelV3 } from "@ai-sdk/provider";

const TEST_DIR = path.join(process.cwd(), `data-test-m10-routes-${process.pid}-${Date.now()}`);
const USER = "u1";

function skillMd(name: string, description: string, body: string): string {
  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}\nversion: 1\n---\n${body}\n`;
}
const VALID = skillMd("greet", "打招呼时用。", "## 打招呼\n说你好。");

function buildServer(): FastifyInstance {
  const app = Fastify({ logger: false });
  void app.register(skillsRoutes, { dataDir: TEST_DIR });
  return app;
}

describe("M10 路由层", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    app = buildServer();
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("TC-M10-12 E1–E5 正常路径", async () => {
    // E3 新建
    const created = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}`,
      payload: { name: "greet", raw: VALID },
    });
    assert.equal(created.statusCode, 200, created.body);
    const detail = created.json();
    assert.equal(detail.name, "greet");
    assert.equal(detail.source, "user-file");
    assert.equal(detail.effective, true);
    assert.ok(typeof detail.raw === "string" && detail.raw.includes("name: greet"));
    assert.equal(detail.instructions, "## 打招呼\n说你好。");

    // E1 列表
    const list = await app.inject({ method: "GET", url: `/api/skills/${USER}` });
    assert.equal(list.statusCode, 200, list.body);
    const body = list.json();
    assert.ok(Array.isArray(body.skills));
    assert.ok(body.skills.some((s: { name: string; source: string }) => s.name === "batch" && s.source === "ts-builtin"));
    assert.ok(body.skills.some((s: { name: string; source: string }) => s.name === "greet" && s.source === "user-file"));
    assert.equal(typeof body.userRootMissing, "boolean");

    // E2 读
    const read = await app.inject({ method: "GET", url: `/api/skills/${USER}/greet` });
    assert.equal(read.statusCode, 200, read.body);
    assert.equal(read.json().name, "greet");

    // E4 覆盖写
    const updated = await app.inject({
      method: "PUT",
      url: `/api/skills/${USER}/greet`,
      payload: { raw: skillMd("greet", "改过的。", "## 新正文") },
    });
    assert.equal(updated.statusCode, 200, updated.body);
    assert.equal(updated.json().description, "改过的。");

    // E5 删除
    const deleted = await app.inject({ method: "DELETE", url: `/api/skills/${USER}/greet` });
    assert.equal(deleted.statusCode, 200, deleted.body);
    assert.deepEqual(deleted.json(), { name: "greet" });
  });

  it("TC-M10-13 400 家族：非法 userId / 非法名 / body 缺 raw / 内容非法 / 名字不一致", async () => {
    const badUser = await app.inject({ method: "GET", url: "/api/skills/..%2Fetc" });
    assert.equal(badUser.statusCode, 400, badUser.body);

    const badName = await app.inject({
      method: "PUT",
      url: `/api/skills/${USER}/Bad_Name`,
      payload: { raw: VALID },
    });
    assert.equal(badName.statusCode, 400, badName.body);
    assert.ok(badName.json().error);

    const noRaw = await app.inject({ method: "PUT", url: `/api/skills/${USER}/greet`, payload: {} });
    assert.equal(noRaw.statusCode, 400, noRaw.body);

    const noName = await app.inject({ method: "POST", url: `/api/skills/${USER}`, payload: { raw: VALID } });
    assert.equal(noName.statusCode, 400, noName.body);

    const badContent = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}`,
      payload: { name: "nofm", raw: "## 没有 frontmatter" },
    });
    assert.equal(badContent.statusCode, 400, badContent.body);

    const mismatch = await app.inject({
      method: "PUT",
      url: `/api/skills/${USER}/greet`,
      payload: { raw: skillMd("other", "d", "正文") },
    });
    assert.equal(mismatch.statusCode, 400, mismatch.body);
    assert.ok(String(mismatch.json().error).includes("mismatch"), mismatch.body);
  });

  it("TC-M10-14 403：改/删内置（且磁盘无变化）", async () => {
    for (const [method, url] of [
      ["PUT", `/api/skills/${USER}/batch`],
      ["DELETE", `/api/skills/${USER}/batch`],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        ...(method === "PUT" ? { payload: { raw: skillMd("batch", "我的", "正文") } } : {}),
      });
      assert.equal(res.statusCode, 403, `${method} ${url} → ${res.statusCode} ${res.body}`);
      assert.ok(String(res.json().error).includes("内置"), res.body);
    }
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "skills", "batch", "SKILL.md")), false);
  });

  it("TC-M10-15 404：读取/删除不存在的用户 Skill", async () => {
    const read = await app.inject({ method: "GET", url: `/api/skills/${USER}/nope` });
    assert.equal(read.statusCode, 404, read.body);
    const del = await app.inject({ method: "DELETE", url: `/api/skills/${USER}/nope` });
    assert.equal(del.statusCode, 404, del.body);
  });

  it("TC-M10-16 409：POST 已存在的用户同名 Skill", async () => {
    const first = await app.inject({ method: "POST", url: `/api/skills/${USER}`, payload: { name: "greet", raw: VALID } });
    assert.equal(first.statusCode, 200, first.body);
    const second = await app.inject({ method: "POST", url: `/api/skills/${USER}`, payload: { name: "greet", raw: VALID } });
    assert.equal(second.statusCode, 409, second.body);
  });

  it("TC-M10-18 500：dataDir 不可写（同名文件占位使 ensureDir 失败）", async () => {
    const blocked = path.join(TEST_DIR, "u500", "skills");
    await fse.ensureDir(path.dirname(blocked));
    await fse.writeFile(blocked, "not a directory", "utf8");
    const app2 = Fastify({ logger: false });
    void app2.register(skillsRoutes, { dataDir: TEST_DIR });
    await app2.ready();
    const res = await app2.inject({
      method: "POST",
      url: "/api/skills/u500",
      payload: { name: "greet", raw: VALID },
    });
    assert.equal(res.statusCode, 500, `应 500，实际 ${res.statusCode} ${res.body}`);
    await app2.close();
  });
});

describe("S16 POST /api/skills/:userId/review（R7）", () => {
  let app: FastifyInstance;
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    app = Fastify({ logger: false });
    const reviewModel = createMockModel({
      text: JSON.stringify({
        conflicts: [{ a: "草稿", b: "batch", topic: "t", why: "w", suggestion: "s" }],
        ambiguities: [],
        unexecutable: [],
        surfaces: ["batch"],
      }),
    }) as unknown as LanguageModelV3;
    void app.register(skillsRoutes, { dataDir: TEST_DIR, reviewModel });
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("正常路径：返回四节 + 概念表版本 + 无 error", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}/review`,
      payload: { kind: "on-demand", title: "草稿", description: "d", instructions: "i" },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as Record<string, unknown>;
    assert.equal((body.conflicts as unknown[]).length, 1);
    assert.deepEqual(body.surfaces, ["batch"]);
    assert.equal(body.error, undefined);
    assert.ok(typeof body.conceptsVersion === "number");
  });

  it("kind 缺席默认按需；非法 kind 400", async () => {
    const defaulted = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}/review`,
      payload: { title: "草稿", instructions: "i" },
    });
    assert.equal(defaulted.statusCode, 200, defaulted.body);
    const badKind = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}/review`,
      payload: { kind: "always", title: "草稿", instructions: "i" },
    });
    assert.equal(badKind.statusCode, 400, badKind.body);
  });

  it("缺 title/instructions 400；非法 userId 400", async () => {
    const noTitle = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}/review`,
      payload: { instructions: "i" },
    });
    assert.equal(noTitle.statusCode, 400, noTitle.body);
    const noBody = await app.inject({
      method: "POST",
      url: `/api/skills/${USER}/review`,
      payload: { title: "t" },
    });
    assert.equal(noBody.statusCode, 400, noBody.body);
    const badUser = await app.inject({
      method: "POST",
      url: "/api/skills/bad@user!/review",
      payload: { title: "t", instructions: "i" },
    });
    assert.equal(badUser.statusCode, 400, badUser.body);
  });

  it("无 reviewModel 且无 LLM 配置 ⇒ 400 NO_LLM_CONFIGURED（UI 收到即放行保存）", async () => {
    const app2 = Fastify({ logger: false });
    void app2.register(skillsRoutes, { dataDir: TEST_DIR });
    await app2.ready();
    const res = await app2.inject({
      method: "POST",
      url: `/api/skills/${USER}/review`,
      payload: { title: "草稿", instructions: "i" },
    });
    assert.equal(res.statusCode, 400, res.body);
    assert.equal(res.json().code, "NO_LLM_CONFIGURED");
    await app2.close();
  });
});
