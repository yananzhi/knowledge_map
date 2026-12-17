/**
 * selfcheck-routes.test.ts — POST /api/debug/selfcheck/:userId 端到端（inject）。
 *
 * 覆盖：403 无 token；400 非法 userId；200 运行自检并投进新 Session
 *（session 文件存在 + assistant 消息含报告）；checkIds 过滤。
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fse from "fs-extra";
import Fastify from "fastify";
import { MapService } from "../services/map-service.js";
import { removeDirWithRetry } from "../_test-utils.js";
import { selfcheckRoutes } from "./selfcheck-routes.js";

const TOKEN = "test-selfcheck-token";
const TEST_DIR = path.join(process.cwd(), "data-test-selfcheck-routes");
const USER = "user1";

function buildServer() {
  const app = Fastify();
  void app.register(selfcheckRoutes, { token: TOKEN, dataDir: TEST_DIR });
  return app;
}

async function seedOrphan(): Promise<void> {
  const service = new MapService(TEST_DIR);
  await service.initUser(USER, [{ id: "math", label: "数学" }]);
  await service.addNode(USER, "math", {
    id: "demo",
    label: "demo",
    parent: "math",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    html_files: ["demo.html"],
  });
  const dir = path.join(TEST_DIR, USER, "nodes", "demo");
  await fse.outputFile(path.join(dir, "demo.html"), "<h1>a</h1>");
  await fse.outputFile(path.join(dir, "demo-bak.html"), "<h1>b</h1>");
}

describe("POST /api/debug/selfcheck/:userId", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("无 token ⇒ 403", async () => {
    const app = buildServer();
    const res = await app.inject({ method: "POST", url: `/api/debug/selfcheck/${USER}` });
    assert.equal(res.statusCode, 403);
  });

  it("非法 userId ⇒ 400", async () => {
    const app = buildServer();
    const res = await app.inject({ method: "POST", url: "/api/debug/selfcheck/bad!id", query: { token: TOKEN } });
    assert.equal(res.statusCode, 400);
  });

  it("200：运行自检并投进新 Session", async () => {
    await seedOrphan();
    const app = buildServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}`,
      query: { token: TOKEN },
      payload: {},
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { sessionId: string; summary: { total: number } };
    assert.ok(typeof body.sessionId === "string" && body.sessionId.length > 0);
    assert.ok(body.summary.total >= 1);

    const sessionFile = path.join(TEST_DIR, USER, "chat-sessions", `${body.sessionId}.json`);
    assert.equal(await fse.pathExists(sessionFile), true);
    const session = (await fse.readJson(sessionFile)) as {
      messages: Array<{ role: string; content: string }>;
    };
    assert.equal(session.messages.length, 1);
    assert.equal(session.messages[0].role, "assistant");
    assert.ok(session.messages[0].content.includes("自检报告"));
    assert.ok(session.messages[0].content.includes("A4"));
  });

  it("200：同步把 view-state 的 activeSessionId 指向报告会话（否则前端按远端真理切回旧会话）", async () => {
    await seedOrphan();
    // 预置：别处（上一次会话）留在 view-state 里的全局会话指针
    const viewStatePath = path.join(TEST_DIR, USER, "view-state.json");
    await fse.outputJson(viewStatePath, {
      version: 1,
      collapsedNodeIds: [],
      activeSessionId: "s_old_session",
      globalUpdatedAt: "2020-01-01T00:00:00.000Z",
      bySession: {},
    });
    const app = buildServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}`,
      query: { token: TOKEN },
      payload: {},
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { sessionId: string };

    const viewState = (await fse.readJson(viewStatePath)) as {
      activeSessionId?: string;
      globalUpdatedAt?: string;
    };
    assert.equal(viewState.activeSessionId, body.sessionId);
    assert.ok(
      viewState.globalUpdatedAt !== undefined && viewState.globalUpdatedAt > "2020-01-01T00:00:00.000Z",
      "view-state 时间戳必须推进，否则前端 LWW 判定会忽略这次切换",
    );
  });

  it("checkIds 过滤：只跑 D1 时无 A4", async () => {
    await seedOrphan();
    const app = buildServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}`,
      query: { token: TOKEN },
      payload: { checkIds: ["D1"] },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { sessionId: string; summary: { total: number } };
    assert.equal(body.summary.total, 0);
  });
});

/** 建一个"展示页孤儿"节点：磁盘有页面，但 html_files 是空的（登记环节整个没落地）。 */
async function seedDisplayOrphan(): Promise<void> {
  const service = new MapService(TEST_DIR);
  await service.initUser(USER, [{ id: "math", label: "数学" }]);
  await service.addNode(USER, "math", {
    id: "demo",
    label: "demo",
    parent: "math",
    status: "unvisited",
    children: [],
    relations: [],
    level: "general",
    tags: [],
    html_files: [],
  });
  await fse.outputFile(path.join(TEST_DIR, USER, "nodes", "demo", "weird.html"), "<h1>w</h1>");
}

describe("POST /api/debug/selfcheck/:userId/repair", () => {
  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  afterEach(async () => {
    await removeDirWithRetry(TEST_DIR);
  });

  it("无 token ⇒ 403；参数不完整 ⇒ 400", async () => {
    const app = buildServer();
    const forbidden = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      payload: { action: "archive", nodeId: "demo", filenames: ["demo-bak.html"] },
    });
    assert.equal(forbidden.statusCode, 403);

    await seedOrphan();
    const incomplete = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      query: { token: TOKEN },
      payload: { action: "nonsense", nodeId: "demo" },
    });
    assert.equal(incomplete.statusCode, 400);
  });

  it("archive：归档孤儿 ⇒ 200 + 文件进 archive/ + 复检通过", async () => {
    await seedOrphan();
    const app = buildServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      query: { token: TOKEN },
      payload: { action: "archive", nodeId: "demo", filenames: ["demo-bak.html"] },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { ok: boolean; display: string; data: { recheck_passed: boolean } };
    assert.equal(body.ok, true);
    assert.ok(body.display.includes("归档 1 个"), `实际：${body.display}`);
    assert.equal(body.data.recheck_passed, true);
    assert.equal(
      await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "demo", "archive", "demo-bak.html")),
      true,
    );
  });

  it("adopt：认领展示页孤儿 ⇒ 200 + 登记进 html_files + 绑定显式化", async () => {
    await seedDisplayOrphan();
    const app = buildServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      query: { token: TOKEN },
      payload: { action: "adopt", nodeId: "demo", filenames: ["weird.html"] },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { ok: boolean; display: string; data: { recheck_passed: boolean } };
    assert.equal(body.ok, true);
    assert.ok(body.display.includes("认领 1 个"), `实际：${body.display}`);
    assert.equal(body.data.recheck_passed, true);

    const node = (await fse.readJson(path.join(TEST_DIR, USER, "nodes", "demo", "node.json"))) as {
      html_files: string[];
      primary_html_file?: string | null;
    };
    assert.deepEqual(node.html_files, ["weird.html"]);
    assert.equal(node.primary_html_file, "weird.html");
    // 认领后重跑自检：该节点不再有 A4
    const rerun = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}`,
      query: { token: TOKEN },
      payload: { checkIds: ["A4"] },
    });
    assert.equal(rerun.statusCode, 200);
    assert.equal((rerun.json() as { summary: { total: number } }).summary.total, 0);
  });

  it("非孤儿（已登记页）⇒ 400 + 可读理由，且未动盘", async () => {
    await seedOrphan();
    const app = buildServer();
    const res = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      query: { token: TOKEN },
      payload: { action: "archive", nodeId: "demo", filenames: ["demo.html"] },
    });
    assert.equal(res.statusCode, 400);
    assert.ok((res.json() as { error: string }).error.includes("非孤儿"));
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "demo", "demo.html")), true);
  });

  it("非法 nodeId / 路径穿越文件名 ⇒ 400，未动盘", async () => {
    await seedOrphan();
    const app = buildServer();
    const badId = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      query: { token: TOKEN },
      payload: { action: "archive", nodeId: "../../etc", filenames: ["demo-bak.html"] },
    });
    assert.equal(badId.statusCode, 400);

    const traversal = await app.inject({
      method: "POST",
      url: `/api/debug/selfcheck/${USER}/repair`,
      query: { token: TOKEN },
      payload: { action: "archive", nodeId: "demo", filenames: ["../node.json"] },
    });
    assert.equal(traversal.statusCode, 400);
    assert.equal(await fse.pathExists(path.join(TEST_DIR, USER, "nodes", "demo", "demo-bak.html")), true);
  });
});
