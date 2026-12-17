import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fse from "fs-extra";
import path from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import { removeDirWithRetry } from "../_test-utils.js";
import { viewStateRoutes } from "./view-state-routes.js";

const TEST_DIR = path.join(process.cwd(), "data-test-view-state-api");

describe("ViewState API", () => {
  let app: Fastify.FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await fse.ensureDir(TEST_DIR);

    app = Fastify();
    app.register(cors, { origin: true });
    await app.register(viewStateRoutes, { dataDir: TEST_DIR });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  it("GET 无文件 → 200 默认空状态", async () => {
    const res = await app.inject({ method: "GET", url: "/api/view-state/u1" });
    assert.equal(res.statusCode, 200);
    const body = res.json() as { viewState: { collapsedNodeIds: string[] } };
    assert.deepEqual(body.viewState.collapsedNodeIds, []);
  });

  it("GET 非法 userId → 400（可路由但不合格式）", async () => {
    const res = await app.inject({ method: "GET", url: "/api/view-state/bad%20user" });
    assert.equal(res.statusCode, 400);
  });

  it("GET 路径穿越 → 到不了 handler（路由层归一化 404，同样安全）", async () => {
    const res = await app.inject({ method: "GET", url: "/api/view-state/../evil" });
    assert.equal(res.statusCode, 404);
  });

  it("PUT 全局包 + GET 回读一致，且带服务端时间戳", async () => {
    const put = await app.inject({
      method: "PUT",
      url: "/api/view-state/u1",
      payload: { collapsedNodeIds: ["math"], activeSessionId: "s_1" },
    });
    assert.equal(put.statusCode, 200);
    const putBody = put.json() as {
      viewState: { globalUpdatedAt?: string; activeSessionId?: string };
    };
    assert.ok(putBody.viewState.globalUpdatedAt, "服务端打戳");

    const get = await app.inject({ method: "GET", url: "/api/view-state/u1" });
    const getBody = get.json() as { viewState: typeof putBody.viewState };
    assert.equal(getBody.viewState.activeSessionId, "s_1");
    assert.equal(getBody.viewState.globalUpdatedAt, putBody.viewState.globalUpdatedAt);
  });

  it("PUT 会话包 → bySession 落盘", async () => {
    const put = await app.inject({
      method: "PUT",
      url: "/api/view-state/u1",
      payload: {
        sessionView: {
          sessionId: "s_1",
          selectedNodeId: "math",
          lastPage: null,
          activeTabId: "map",
        },
      },
    });
    assert.equal(put.statusCode, 200);
    const body = put.json() as {
      viewState: { bySession: Record<string, { selectedNodeId: string | null }> };
    };
    assert.equal(body.viewState.bySession["s_1"]?.selectedNodeId, "math");
  });

  it("PUT 非法 body → 400", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/view-state/u1",
      payload: { collapsedNodeIds: "not-an-array" },
    });
    assert.equal(res.statusCode, 400);
  });

  it("PUT 非法 userId → 400", async () => {
    const res = await app.inject({
      method: "PUT",
      url: "/api/view-state/bad%20user",
      payload: {},
    });
    assert.equal(res.statusCode, 400);
  });
});
