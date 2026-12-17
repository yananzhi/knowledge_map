import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import Fastify, { type FastifyInstance } from "fastify";
import path from "node:path";
import { removeDirWithRetry } from "../_test-utils.js";
import { MapService } from "../services/map-service.js";
import { chatRoutes } from "./chat.js";
import { registerMapScopeHook, rewriteExplicitMapRequest } from "./request-scope.js";
import {
  FIXTURE_MAP_A,
  FIXTURE_MAP_B,
  createTwoMapsV1,
} from "../test-cases/_fixtures/multi-map/fixtures.js";

const TEST_DIR = path.join(process.cwd(), "data-test-multi-map-chat-scope");

async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, rewriteUrl: rewriteExplicitMapRequest });
  await registerMapScopeHook(app, TEST_DIR);
  app.decorate("mapService", new MapService(TEST_DIR));
  await app.register(chatRoutes);
  await app.ready();
  return app;
}

describe("routes/map-scope chat（会话按图隔离）", () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    await removeDirWithRetry(TEST_DIR);
    await createTwoMapsV1(TEST_DIR);
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await removeDirWithRetry(TEST_DIR);
  });

  async function createSession(mapId: string, title: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: `/api/users/default/maps/${mapId}/chat/sessions`,
      payload: { title },
    });
    assert.equal(res.statusCode, 200, res.body);
    return res.json().session.id as string;
  }

  it("A/B 会话互不可见，旧地址只读兼容图", async () => {
    const a = await createSession(FIXTURE_MAP_A, "A 会话");
    const b = await createSession(FIXTURE_MAP_B, "B 会话");

    const listA = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_A}/chat/sessions`,
    });
    const listB = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/chat/sessions`,
    });
    assert.equal(listA.statusCode, 200, listA.body);
    assert.equal(listB.statusCode, 200, listB.body);

    const idsA = listA.json().sessions.map((s: { id: string }) => s.id);
    const idsB = listB.json().sessions.map((s: { id: string }) => s.id);
    assert.ok(idsA.includes(a));
    assert.ok(!idsA.includes(b), "A 不应看到 B 的会话");
    assert.ok(idsB.includes(b));
    assert.ok(!idsB.includes(a), "B 不应看到 A 的会话");

    // 旧地址固定兼容图（A），不随前台变化
    const legacy = await app.inject({ method: "GET", url: "/api/chat/default/sessions" });
    assert.equal(legacy.statusCode, 200, legacy.body);
    const legacyIds = legacy.json().sessions.map((s: { id: string }) => s.id);
    assert.ok(legacyIds.includes(a));
    assert.ok(!legacyIds.includes(b));
  });

  it("删除 A 的会话不影响 B 的同名会话文件", async () => {
    const a = await createSession(FIXTURE_MAP_A, "A 会话");
    const b = await createSession(FIXTURE_MAP_B, "B 会话");

    const del = await app.inject({
      method: "DELETE",
      url: `/api/users/default/maps/${FIXTURE_MAP_A}/chat/sessions/${a}`,
    });
    assert.equal(del.statusCode, 200, del.body);

    const readB = await app.inject({
      method: "GET",
      url: `/api/users/default/maps/${FIXTURE_MAP_B}/chat/sessions/${b}`,
    });
    assert.equal(readB.statusCode, 200, readB.body);
    assert.ok(readB.json().session, "B 的会话必须还在");
  });
});
